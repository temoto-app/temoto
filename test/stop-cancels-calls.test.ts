/**
 * TODO 1388 review fix 2-1 (and TODO 1407 (6)): the ■ stop and the interrupt (Cmd+Enter) stop the gateway calls of the stopped turn even
 * when no approval card is open - through `SessionManager.interrupt` / `sendInterrupt`, not by calling the Broker directly. Covered for the
 * browser tools (a call waiting in the conversation's queue behind another, and the guard of the operation in progress) and for an
 * extension's side-effect tool (`createReplyDraft` while its preview is read). A call that arrives after the stop is the next turn's and runs.
 * The harness is a copy of the minimal fake Adapter of `session-stop.test.ts`; neither the model nor Electron is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import type { AgentStatus, ThinkingLevel } from '../src/shared/agent.js'
import { AGENT_FEATURES, type AgentFeature } from '../src/shared/agent.js'
import { runMigrations } from '../src/common/migrations.js'
import { SessionManager, type SessionManagerDeps } from '../src/main/session/manager.js'
import type { AgentAdapter, AgentInput, AgentSession, SpawnHandlers, SpawnOptions } from '../src/main/session/types.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import type { GatewayServer } from '../src/main/approval/server.js'
import type { GatewayAgentBrowser } from '../src/main/session/gateway-browser.js'
import type { GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import type { ProposalCallResult, ResolvedPluginTool } from '../src/main/plugin/tools.js'
import type { AgentOperationGuard } from '../src/main/web/agent-operate.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'

class FakeSession implements AgentSession {
  readonly sent: AgentInput[] = []
  alive = true
  interrupts = 0
  constructor(
    readonly sessionId: string,
    readonly handlers: SpawnHandlers
  ) {}
  send(input: AgentInput): void {
    this.sent.push(input)
  }
  async interrupt(): Promise<void> {
    this.interrupts += 1
  }
  abort(): void {}
  async stop(): Promise<void> {
    if (!this.alive) return
    this.alive = false
    this.handlers.onExit({ code: 0, signal: null, sawResult: true, requested: true })
  }
  async switchSettings(target: { modelId: string | null; thinking: ThinkingLevel | null }): Promise<boolean> {
    return target.modelId === null && target.thinking === null
  }
}

class FakeAdapter implements AgentAdapter {
  readonly id = 'fake'
  readonly label = 'Fake'
  readonly transcripts = null
  readonly sessions: FakeSession[] = []
  readonly spawn = vi.fn(async (options: SpawnOptions, handlers: SpawnHandlers): Promise<AgentSession> => {
    const session = new FakeSession(options.sessionId, handlers)
    this.sessions.push(session)
    return session
  })
  async listModels(): Promise<readonly { id: string; label: string }[]> {
    return []
  }
  async getStatus(): Promise<AgentStatus> {
    const features = {} as Record<AgentFeature, boolean>
    for (const feature of AGENT_FEATURES) features[feature] = true
    return {
      available: true,
      version: '0.0.0',
      loggedIn: true,
      authMethod: null,
      subscriptionType: null,
      features,
      degradations: [],
      source: 'known-version',
      needsProbe: false,
      checkedAt: Date.now(),
      message: null,
      messageCode: null
    }
  }
  supports(): boolean {
    return true
  }
}

/** A gate the test opens by hand. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

let db: Db
let adapter: FakeAdapter
let manager: SessionManager
let dir: string

function build(extra: Partial<SessionManagerDeps>): SessionManager {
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
  const gateway = { socketPath: '/tmp/aios-test.sock', issueToken: () => 'token', revokeToken: () => undefined } as unknown as GatewayServer
  return new SessionManager({
    db,
    adapters: [adapter],
    fs,
    index,
    gateway,
    gatewayCommand: '/bin/false',
    gatewayConfigDir: '/tmp/aios-test-mcp',
    events: {
      onEvents: () => undefined,
      onThreadsChanged: () => undefined,
      onThreadChanged: () => undefined,
      onApprovalsChanged: () => undefined,
      onAgentStatus: () => undefined
    },
    ...extra
  } as SessionManagerDeps)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aios-stop-calls-'))
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  adapter = new FakeAdapter()
})

afterEach(async () => {
  await manager.stop()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A conversation shown in window 7 with a turn running (no approval card open). Returns its id and the session id the gateway uses. */
async function runningTurn(): Promise<{ threadId: string; sessionId: string }> {
  const thread = await manager.createThread({})
  manager.openThread(thread.id, 7)
  await manager.send(thread.id, { text: 'First' }, 'human')
  const session = adapter.sessions.at(-1)
  if (session === undefined) throw new Error('no session')
  return { threadId: thread.id, sessionId: session.sessionId }
}

/** The AI's tab `a1` on a site with the operate consent; `operate` is held until the test opens the gate. */
function browser(): { agent: GatewayAgentBrowser; calls: string[]; held: ReturnType<typeof gate> } {
  const calls: string[] = []
  const held = gate()
  const addresses = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
  const agent: GatewayAgentBrowser = {
    tabs: () => [{ tabId: 'a1', url: 'https://shop.example/', title: 'Shop' }],
    shown: () => true,
    snapshot: async () => ({ ok: true, url: 'https://shop.example/', loading: false, text: '', elements: 0, protectedFields: 0, clipped: false }),
    navigate: async () => ({ ok: true, url: 'https://shop.example/', loading: false, failed: false }),
    scroll: async () => ({ ok: true, url: 'https://shop.example/', atTop: true, atBottom: false }),
    text: async () => ({ ok: true, url: 'https://shop.example/', title: 'Shop', text: '', clipped: false, loading: false, settled: true }),
    historyTarget: () => null,
    site: (viewId, tabId, url) => addresses.siteOf(viewId === null || tabId === null ? null : 1, url),
    innerHosts: () => addresses.innerHosts(1),
    touched: () => false,
    pageUrl: () => 'https://shop.example/',
    operate: async (_viewId, _tabId, op, guard: AgentOperationGuard) => {
      calls.push(`operate:${op.kind === 'key' ? op.key : op.ref}`)
      await held.wait
      calls.push(`stopped:${guard.stopped()}`)
      return { ok: true, url: 'https://shop.example/', loading: false, navigated: false, dialog: null, sent: null, blocked: [], fileChooser: false, unattended: false, unsettled: false } as never
    },
    hosts: { has: () => true, grant: () => undefined }
  }
  return { agent, calls, held }
}

function webTabsOf(agent: GatewayAgentBrowser): GatewayRequestHost['webTabs'] {
  return {
    list: () => [{ tabId: 'a1', url: 'https://shop.example/', title: 'Shop', active: true, agent: true }],
    read: async () => ({ ok: false, reason: 'closed' }),
    agent
  } as unknown as GatewayRequestHost['webTabs']
}

const STOPS: [string, (threadId: string) => Promise<unknown>][] = [
  ['the stop (■)', (threadId) => manager.interrupt(threadId)],
  ['an interrupt (Cmd+Enter)', (threadId) => manager.sendInterrupt(threadId, { text: 'Instead' }, 'human')]
]

describe('review fix 2-1: a stop or an interrupt with no approval card open stops the browser calls of that turn', () => {
  it.each(STOPS)('%s: the press in progress sees the stop, and the press queued behind it never runs', async (_name, stop) => {
    const { agent, calls, held } = browser()
    manager = build({ webTabs: webTabsOf(agent) })
    const { threadId, sessionId } = await runningTurn()
    const first = manager.handleGatewayRequest({ sessionId, kind: 'browserClick', payload: { tabId: 'a1', ref: 'e1' } })
    const second = manager.handleGatewayRequest({ sessionId, kind: 'browserClick', payload: { tabId: 'a1', ref: 'e2' } })
    await vi.waitFor(() => expect(calls).toEqual(['operate:e1']))
    expect(manager.listApprovals()).toEqual([])
    await stop(threadId)
    held.open()
    expect(await first).toMatchObject({ error: expect.stringContaining('stopped') })
    expect(await second).toMatchObject({ error: expect.stringContaining('stopped') })
    expect(calls).toEqual(['operate:e1', 'stopped:true'])
  })

  it('a call that arrives after the stop belongs to the next turn and runs', async () => {
    const { agent, calls, held } = browser()
    held.open()
    manager = build({ webTabs: webTabsOf(agent) })
    const { threadId, sessionId } = await runningTurn()
    await manager.interrupt(threadId)
    const result = await manager.handleGatewayRequest({ sessionId, kind: 'browserClick', payload: { tabId: 'a1', ref: 'e1' } })
    expect(result).toMatchObject({ ok: true })
    expect(calls).toEqual(['operate:e1', 'stopped:false'])
  })
})

function replyDraftTool(): ResolvedPluginTool {
  return {
    pluginId: 'aios.gmail',
    exposedName: 'aios_gmail__createReplyDraft',
    declaration: {
      name: 'createReplyDraft',
      description: 'd',
      inputSchema: {},
      sideEffect: true,
      proposal: { eventKeyArg: 'threadId', bodyArg: 'body' }
    } as unknown as ResolvedPluginTool['declaration'],
    sideEffect: true,
    pendingConsent: [],
    consentTargets: [],
    bundled: true,
    fingerprint: 'a'.repeat(64),
    identity: 'bundled'
  }
}

describe('review fix 2-1: the same stop reaches an extension tool reading its preview (TODO 1407 (6))', () => {
  it.each(STOPS)('%s while createReplyDraft reads its preview: no approval and nothing runs', async (_name, stop) => {
    const tool = replyDraftTool()
    const args = { threadId: '18c0ffee', body: 'Sure' }
    const held = gate()
    let previewing = false
    const ran: unknown[] = []
    const preview: ProposalCallResult = {
      ok: true,
      value: { heading: 'Lunch', fields: [{ label: 'To', value: 'alice@example.com' }], material: { to: 'alice@example.com' } }
    } as unknown as ProposalCallResult
    const pluginTools = {
      list: () => [],
      lookup: () => tool,
      prepare: () => ({ ok: true, tool, args }),
      recordDenied: () => undefined,
      run: async (...called: unknown[]) => {
        ran.push(called)
        return { text: 'created' }
      },
      grantConsent: () => true,
      previewProposal: async () => {
        previewing = true
        await held.wait
        return preview
      },
      executeProposal: async (...called: unknown[]) => {
        ran.push(called)
        return { ok: true, value: { created: true } }
      }
    } as unknown as SessionManagerDeps['pluginTools']
    manager = build({ pluginTools })
    const { threadId, sessionId } = await runningTurn()
    const call = manager.handleGatewayRequest({
      sessionId,
      kind: 'pluginTool',
      payload: { name: 'aios_gmail__createReplyDraft', arguments: args, toolUseId: 'tu-1' }
    })
    await vi.waitFor(() => expect(previewing).toBe(true))
    expect(manager.listApprovals()).toEqual([])
    await stop(threadId)
    held.open()
    // Any card that still came up is counted and refused, so the call always returns.
    const cards: string[] = []
    for (let round = 0; round < 20; round++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      for (const item of manager.listApprovals()) {
        cards.push(item.toolName)
        manager.decideApproval(item.id, { kind: 'deny' })
      }
    }
    const result = (await call) as { error?: string }
    expect(result.error).toBeDefined()
    expect(cards).toEqual([])
    expect(ran).toEqual([])
  })
})
