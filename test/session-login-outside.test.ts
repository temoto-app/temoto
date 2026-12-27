/**
 * TODO 1507: aios started logged out, then the user logged in outside aios. The next send must go through.
 *
 * Everything goes in through the public entry points of `SessionManager` with the **real** CLI adapter, whose stored status is what went
 * stale. Only the child processes are replaced: `execFile` answers `--version` and the login state, and `spawn` of the adapter returns a
 * fake session. Neither the CLI nor the model is started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import type { AgentStatus } from '../src/shared/agent.js'
import type { AgentInput, AgentSession, SpawnHandlers, SpawnOptions } from '../src/main/session/types.js'
import type { SessionManagerDeps } from '../src/main/session/manager.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import type { GatewayServer } from '../src/main/approval/server.js'

type Callback = (err: Error | null, stdout: string, stderr: string) => void

/** What the replaced public subcommands answer. `hold` keeps the login check from answering until `release`. */
const cli = vi.hoisted(() => ({
  loggedIn: false,
  authCalls: 0,
  broken: false,
  hold: false,
  held: [] as Array<() => void>
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: vi.fn((_command: string, args: readonly string[], _options: unknown, callback: Callback) => {
    if (args.includes('--version')) {
      queueMicrotask(() => callback(null, '2.1.280 (test)\n', ''))
      return
    }
    cli.authCalls += 1
    const answer = (): void => {
      if (cli.broken) callback(new Error('check failed'), '', 'boom')
      else callback(null, JSON.stringify({ loggedIn: cli.loggedIn, authMethod: cli.loggedIn ? 'test' : 'none' }), '')
    }
    if (cli.hold) cli.held.push(answer)
    else queueMicrotask(answer)
  })
}))

const { ClaudeCodeAdapter } = await import('../src/main/session/adapter/index.js')
const { SessionManager } = await import('../src/main/session/manager.js')
const { runMigrations } = await import('../src/common/migrations.js')

class FakeSession implements AgentSession {
  readonly sent: AgentInput[] = []
  alive = true
  constructor(
    readonly sessionId: string,
    readonly handlers: SpawnHandlers
  ) {}
  send(input: AgentInput): void {
    this.sent.push(input)
  }
  async interrupt(): Promise<void> {}
  abort(): void {}
  async stop(): Promise<void> {
    if (!this.alive) return
    this.alive = false
    this.handlers.onExit({ code: 0, signal: null, sawResult: true, requested: true })
  }
  async switchSettings(): Promise<boolean> {
    return true
  }
  async setPlanMode(): Promise<boolean> {
    return true
  }
}

let db: Db
let adapter: InstanceType<typeof ClaudeCodeAdapter>
let manager: InstanceType<typeof SessionManager>
let dir: string
let statuses: AgentStatus[]
let sessions: FakeSession[]

function build(): InstanceType<typeof SessionManager> {
  const fs = {
    homePath: dir,
    homeUri: `file://${dir}`,
    defaultReferenceDirs: () => [],
    isReferenceable: () => true,
    assertAllowed: (uri: string) => decodeURIComponent(uri.replace('file://', ''))
  } as unknown as FsAccess
  const index = {
    indexConversationEvents: () => undefined,
    removeThread: () => undefined,
    removeAllConversations: () => undefined
  } as unknown as IndexClient
  const gateway = {
    socketPath: '/tmp/aios-test-login-outside.sock',
    issueToken: () => 'token',
    revokeToken: () => undefined
  } as unknown as GatewayServer
  const deps: SessionManagerDeps = {
    db,
    adapters: [adapter],
    fs,
    index,
    gateway,
    gatewayCommand: '/bin/false',
    gatewayConfigDir: '/tmp/aios-test-login-outside-mcp',
    events: {
      onEvents: () => undefined,
      onThreadsChanged: () => undefined,
      onThreadChanged: () => undefined,
      onApprovalsChanged: () => undefined,
      onAgentStatus: (next) => statuses.push(next)
    }
  }
  return new SessionManager(deps)
}

const sentTexts = (): string[] => sessions.flatMap((s) => s.sent.map((input) => (input as { text?: string }).text ?? ''))
const NOT_LOGGED_IN = /aios-reason:agent-not-logged-in/

beforeEach(async () => {
  Object.assign(cli, { loggedIn: false, authCalls: 0, broken: false, hold: false, held: [] })
  dir = mkdtempSync(join(tmpdir(), 'aios-login-outside-'))
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  sessions = []
  statuses = []
  adapter = new ClaudeCodeAdapter()
  vi.spyOn(adapter, 'spawn').mockImplementation(async (options: SpawnOptions, handlers: SpawnHandlers) => {
    const session = new FakeSession(options.sessionId, handlers)
    sessions.push(session)
    return session
  })
  vi.spyOn(adapter, 'listModels').mockResolvedValue([])
  // Reads the keychain item's attributes; not part of this test.
  vi.spyOn(adapter, 'recordAuthDiagnostics').mockResolvedValue(undefined)
  manager = build()
  // The detection at launch: logged out, and that is what the adapter keeps.
  expect((await manager.agentStatus()).loggedIn).toBe(false)
  expect(cli.authCalls).toBe(1)
})

afterEach(async () => {
  vi.useRealTimers()
  for (const answer of cli.held.splice(0)) answer()
  await manager.stop()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('a login done outside aios after a logged-out launch (TODO 1507)', () => {
  it('the first send goes through, once, and every window is told about the login', async () => {
    const thread = await manager.createThread({})
    cli.loggedIn = true
    expect((await manager.send(thread.id, { text: 'hello' })).kind).toBe('sent')
    expect(sentTexts()).toEqual(['hello'])
    expect(cli.authCalls).toBe(2)
    expect(statuses.at(-1)?.loggedIn).toBe(true)
  })

  it('a refused send, then the login, then the same send again: it goes through', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const thread = await manager.createThread({})
    await expect(manager.send(thread.id, { text: 'hello' })).rejects.toThrow(NOT_LOGGED_IN)
    expect(sessions).toHaveLength(0)
    cli.loggedIn = true
    vi.setSystemTime(Date.now() + 10_000)
    await manager.send(thread.id, { text: 'hello' })
    expect(sentTexts()).toEqual(['hello'])
  })

  it('a scheduled run goes through too', async () => {
    cli.loggedIn = true
    await manager.runScheduledJob({ jobId: 'job', name: 'Job', cwd: null, prompt: 'nightly', modelId: null, thinking: null, approvalStrict: false })
    expect(sentTexts()).toEqual(['nightly'])
  })

  it('really logged out: refused as before, one check per send, and a burst of sends does not pile up checks', async () => {
    const threads = await Promise.all([1, 2, 3].map(() => manager.createThread({})))
    const results = await Promise.allSettled(threads.map((t) => manager.send(t.id, { text: 'hello' })))
    for (const result of results) {
      expect(result.status).toBe('rejected')
      expect(String((result as PromiseRejectedResult).reason)).toMatch(NOT_LOGGED_IN)
    }
    // One at launch, one shared by the three; the repeat right after is answered from the adapter's throttle.
    expect(cli.authCalls).toBe(2)
    await expect(manager.send(threads[0]!.id, { text: 'hello' })).rejects.toThrow(NOT_LOGGED_IN)
    expect(cli.authCalls).toBe(2)
    expect(sessions).toHaveLength(0)
  })

  it('a logged-in state is not checked again before a send', async () => {
    cli.loggedIn = true
    await manager.recheckLogin()
    const before = cli.authCalls
    const thread = await manager.createThread({})
    await manager.send(thread.id, { text: 'hello' })
    expect(cli.authCalls).toBe(before)
  })

  it('a check that fails or throws falls back to the refusal', async () => {
    const thread = await manager.createThread({})
    cli.loggedIn = true
    cli.broken = true
    await expect(manager.send(thread.id, { text: 'hello' })).rejects.toThrow(NOT_LOGGED_IN)
    vi.spyOn(adapter, 'recheckLogin').mockRejectedValueOnce(new Error('spawn failed'))
    await expect(manager.send(thread.id, { text: 'hello' })).rejects.toThrow(NOT_LOGGED_IN)
    expect(sessions).toHaveLength(0)
  })

  it('a check that does not answer does not hold the send; its late answer lets the next send through', async () => {
    const thread = await manager.createThread({})
    cli.loggedIn = true
    cli.hold = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const refused = expect(manager.send(thread.id, { text: 'hello' })).rejects.toThrow(NOT_LOGGED_IN)
    await vi.advanceTimersByTimeAsync(5_000)
    await refused
    expect(sessions).toHaveLength(0)
    vi.useRealTimers()

    cli.hold = false
    for (const answer of cli.held.splice(0)) answer()
    await vi.waitFor(() => expect(statuses.at(-1)?.loggedIn).toBe(true))
    await manager.send(thread.id, { text: 'hello' })
    expect(sentTexts()).toEqual(['hello'])
    expect(cli.authCalls).toBe(2)
  })

  it('shutting down during the check starts nothing', async () => {
    const thread = await manager.createThread({})
    cli.hold = true
    cli.loggedIn = true
    const send = expect(manager.send(thread.id, { text: 'hello' })).rejects.toThrow(/shutting down/)
    await vi.waitFor(() => expect(cli.held).toHaveLength(1))
    const stopped = manager.stop()
    for (const answer of cli.held.splice(0)) answer()
    await send
    await stopped
    expect(sessions).toHaveLength(0)
  })
})
