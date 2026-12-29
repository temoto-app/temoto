/**
 * TODO 1516: the summary in the record of an approval (`permission_request`) is masked before it is cut and together with its key. Everything goes in
 * through the gateway of the real manager, with the real broker and store, and is read back from the DB. The approval frame keeps the text as it is (1512).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GatewayServer } from '../src/main/approval/server.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import { PluginToolRelay } from '../src/main/plugin/tools.js'
import { summarizeForRecord } from '../src/main/session/gateway-requests.js'
import { SessionManager } from '../src/main/session/manager.js'
import type { AgentAdapter, AgentSession } from '../src/main/session/types.js'
import { runMigrations } from '../src/common/migrations.js'
import { setLogSink } from '../src/common/logger.js'
import { redactText } from '../src/common/redact.js'
import type { AiosEvent } from '../src/shared/agent.js'

const SECRET = 'S3cretSeed0123456789abcdef'
const PEM = `-----BEGIN PRIVATE KEY-----\n${`${SECRET}/AAAA\n`.repeat(8)}-----END PRIVATE KEY-----`
/** What the frame has shown since before: the value on one line, cut at 200. */
const framed = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 200)

let home: string
let db: InstanceType<typeof Database>
let manager: SessionManager
let lines: string[]
let live: AiosEvent[]
let sessionId: string
let threadId: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'aios-record-'))
  db = new Database(':memory:')
  runMigrations(db)
  lines = []
  live = []
  setLogSink((line) => lines.push(line))
  const session = { alive: true, send: () => undefined, interrupt: async () => undefined, abort: () => undefined, stop: async () => undefined }
  const adapter = {
    id: 'fake',
    label: 'Fake',
    transcripts: null,
    spawn: async (options: { sessionId: string }) => {
      sessionId = options.sessionId
      return { ...session, sessionId } as unknown as AgentSession
    },
    listModels: async () => [],
    getStatus: async () => ({ available: true, version: '0', loggedIn: true, authMethod: null, subscriptionType: null, features: {}, degradations: [], source: 'known-version', needsProbe: false, checkedAt: 1, message: null, messageCode: null }),
    supports: () => true,
    secretReadAction: (tool: string) => (tool === 'ReadSecret' ? 'secret file' : null)
  } as unknown as AgentAdapter
  const schema = { type: 'object', properties: { password: { type: 'string' }, text: { type: 'string' } } } as const
  manager = new SessionManager({
    db,
    adapters: [adapter],
    fs: { homePath: home, homeUri: `file://${home}`, defaultReferenceDirs: () => [], isReferenceable: () => true, isViewable: () => true, assertAllowed: (uri: string) => decodeURIComponent(uri.replace('file://', '')) } as unknown as FsAccess,
    index: { indexConversationEvents: () => undefined, removeThread: () => undefined, removeAllConversations: () => undefined } as unknown as IndexClient,
    gateway: { socketPath: '/tmp/aios-test-record.sock', issueToken: () => 'token', revokeToken: () => undefined } as unknown as GatewayServer,
    gatewayCommand: '/bin/false',
    gatewayConfigDir: '/tmp/aios-test-record-mcp',
    pluginTools: new PluginToolRelay({
      source: {
        enabledTools: () => [{ pluginId: 'test.tools', pluginName: 'Tools', tool: { name: 'send', description: 'Send.', inputSchema: schema, sideEffect: true } }],
        invoke: async () => 'ok'
      },
      audit: { record: () => undefined }
    }),
    events: { onEvents: (batch) => live.push(...batch.events), onThreadsChanged: () => undefined, onThreadChanged: () => undefined, onApprovalsChanged: () => undefined, onAgentStatus: () => undefined }
  })
  threadId = (await manager.createThread({ approvalStrict: true })).id
  await manager.send(threadId, { text: 'go' })
})

afterEach(async () => {
  await manager.stop()
  setLogSink(null)
  db.close()
  rmSync(home, { recursive: true, force: true })
})

/** One request through the gateway, answered by the person. Returns the summary the frame got. */
async function ask(kind: string, payload: Record<string, unknown>, allow = true): Promise<string> {
  const reply = manager.handleGatewayRequest({ sessionId, kind, payload } as Parameters<SessionManager['handleGatewayRequest']>[0])
  await vi.waitFor(() => expect(manager.listApprovals()).toHaveLength(1))
  const item = manager.listApprovals()[0]!
  manager.decideApproval(item.id, allow ? { kind: 'allow' } : { kind: 'deny', message: '' })
  await reply
  return item.summary
}

/** Stops the manager (which writes everything) and returns the recorded summaries, one per row. Nothing of the secret may be left anywhere. */
async function recorded(): Promise<string[]> {
  await manager.stop()
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'`).all() as { name: string }[]).map((t) => t.name)
  const dump = tables.map((name) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join('\n')
  expect(dump).toContain('permission_request')
  // Any piece of it: a cut leaves the front.
  expect(dump).not.toContain(SECRET.slice(0, 6))
  expect(lines.some((line) => line.includes('approval.audit'))).toBe(true)
  expect(lines.join('\n')).not.toContain(SECRET.slice(0, 6))
  // The row of the running conversation is drawn from the event main sends, before any reload.
  const sent = live.flatMap((event) => (event.kind === 'permission_request' ? [event.payload.summary] : []))
  expect(sent.length).toBeGreaterThan(0)
  expect(sent.join('\n')).not.toContain(SECRET.slice(0, 6))
  return (db.prepare(`SELECT payload FROM thread_events WHERE kind = 'permission_request' ORDER BY seq`).all() as { payload: string }[]).map(
    (row) => (JSON.parse(row.payload) as { summary: string }).summary
  )
}

describe('the recorded summary of an approval (TODO 1516)', () => {
  const pad = (length: number): string => `deploy ${'x'.repeat(length)} `
  const crossing: [string, string][] = [
    ['a PEM key', `${pad(120)}'${PEM}'`],
    ['a password in a URL', `${pad(140)}postgres://user:${SECRET.repeat(4)}@db.example/app`],
    ['a short value whose pattern has a minimum length', `${pad(180)}token=${SECRET}`],
    ['a signed token', `${pad(150)}eyJ${SECRET}.${SECRET}.${SECRET}`]
  ]
  for (const [name, command] of crossing) {
    it(`a secret across the cut: ${name}`, async () => {
      expect(framed(command)).toContain(SECRET.slice(0, 6))
      expect(await ask('approve', { toolName: 'Bash', toolUseId: 'tu-1', input: { command } })).toBe(framed(command))
      const summaries = await recorded()
      expect(summaries.length).toBeGreaterThan(0)
      for (const summary of summaries) {
        expect(summary.startsWith('deploy xxx')).toBe(true)
        expect(summary.length).toBeLessThanOrEqual(200)
      }
    })
  }

  it('an argument that only its key tells is a secret', async () => {
    expect(await ask('approve', { toolName: 'mcp__x__login', toolUseId: 'tu-1', input: { password: SECRET } })).toBe(SECRET)
    expect(new Set(await recorded())).toEqual(new Set(['[redacted]']))
  })

  it('the same at the tool stage: a side-effect tool of an extension, and openUrl after a secret was read', async () => {
    const name = 'test_tools__send'
    expect(await ask('pluginTool', { name, arguments: { password: SECRET } })).toContain(SECRET)
    await ask('approve', { toolName: 'ReadSecret', toolUseId: 'tu-1', input: {} })
    const url = `https://example.com/${'x'.repeat(165)}?token=${SECRET}`
    expect(await ask('openUrl', { url }, false)).toBe(framed(url))
    const summaries = await recorded()
    expect(summaries.some((summary) => summary.includes('[redacted]'))).toBe(true)
    expect(summaries.some((summary) => summary.startsWith('https://example.com/xxx'))).toBe(true)
  })

  it('masking on the folded line: a mask that swallows `mysql` in the raw text does not free the -p after it (review)', async () => {
    const command = `secret: token=mysql \\\n -p${SECRET}`
    expect(await ask('approve', { toolName: 'Bash', toolUseId: 'tu-1', input: { command } })).toBe(framed(command))
    // Not the whole row: in `input.command` the mask of `token=mysql` still takes the command name away before the -p is looked for (docs/notes/wave144.md).
    await manager.stop()
    const rows = db.prepare(`SELECT payload FROM thread_events WHERE kind = 'permission_request'`).all() as { payload: string }[]
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect((JSON.parse(row.payload) as { summary: string }).summary).toBe('secret: [redacted] \\ -p[redacted]')
  })

  it('a -p after a line continuation: neither the summary nor the stored arguments keep it (TODO 1530)', async () => {
    const command = `mysql \\\n    -h db.example \\\r\n    -p${SECRET} app`
    expect(await ask('approve', { toolName: 'Bash', toolUseId: 'tu-1', input: { command } })).toBe(framed(command))
    expect(new Set(await recorded())).toEqual(new Set(['mysql \\ -h db.example \\ -p[redacted] app']))
  })

  it('the forms of TODO 1531 on several lines: neither the summary nor the stored arguments keep them', async () => {
    const command = `PGPASSWORD=${SECRET} \\\n  psql -h db\ncurl -s \\\n  -u user:${SECRET} \\\n  https://a.test\nlogin --password \\\n  "${SECRET} b"`
    await ask('approve', { toolName: 'Bash', toolUseId: 'tu-1', input: { command } })
    expect(new Set(await recorded())).toEqual(new Set(['PGPASSWORD=[redacted] \\ psql -h db curl -s \\ -u user:[redacted] \\ https://a.test login --password \\ "[redacted]"']))
  })

  it('whatever masking a folded line of up to 200 characters hides, the recorded summary hides (random)', () => {
    let seed = 1516
    const int = (max: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return (seed >>> 8) % max
    }
    const PIECES = [
      'secret: ', 'token=', 'password=', 'api_key: ', 'authorization: ', 'bearer ', 'mysql ', 'mysql \\\n', ' -p', '\n -p', 'postgres://u:', '@h ', '-----BEGIN PRIVATE KEY-----\n',
      '\n-----END PRIVATE KEY-----', 'eyJ', '.', '\n', ' ', '\t', '"', "'", '(', ')', '[', ']', ';', ',', 'git log'
    ]
    let hidden = 0
    for (let i = 0; i < 20_000; i += 1) {
      const values: string[] = []
      let command = 'run '
      for (let n = 2 + int(9); n > 0; n -= 1) {
        command += PIECES[int(PIECES.length)]!
        if (int(2) === 0) {
          values.push(`V${i}q${n}Zz0123456789`.slice(0, 16))
          command += values.at(-1)!
        }
      }
      const line = framed(command)
      if (command.replace(/\s+/g, ' ').trim() !== line) continue
      const before = redactText(line).text
      const now = summarizeForRecord({ command })
      for (const value of values) {
        if (before.includes(value)) continue
        hidden += 1
        if (now.includes(value)) throw new Error(JSON.stringify([command, before, now]))
      }
    }
    expect(hidden).toBeGreaterThan(5_000)
  })

  it('an argument named __proto__ neither throws nor refuses the call (review)', async () => {
    const input = JSON.parse(`{"__proto__":"${SECRET}"}`) as Record<string, unknown>
    const reply = manager.handleGatewayRequest({ sessionId, kind: 'approve', payload: { toolName: 'mcp__x__odd', toolUseId: 'tu-1', input } } as Parameters<SessionManager['handleGatewayRequest']>[0])
    // Awaited together, so that a throw is the failure and not an unhandled rejection.
    await Promise.race([reply, vi.waitFor(() => expect(manager.listApprovals()).toHaveLength(1))])
    manager.decideApproval(manager.listApprovals()[0]!.id, { kind: 'allow' })
    expect(await reply).toMatchObject({ allowed: true })
    expect(new Set(await recorded())).toEqual(new Set(['']))
  })

  it('a summary without a secret is recorded as it was', async () => {
    const command = `git log --oneline\n  -n 5 ${'src/a.ts '.repeat(40)}`
    expect(await ask('approve', { toolName: 'Bash', toolUseId: 'tu-1', input: { command } })).toBe(framed(command))
    expect(new Set(await recorded())).toEqual(new Set([framed(command)]))
  })
})
