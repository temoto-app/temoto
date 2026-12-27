/**
 * TODO 1530: what is cut before the store masks it. A secret that crosses the cut must not leave its front in the DB: the `tool_use` summary of the
 * other backend, and the one-line texts that were cut raw. Everything goes through the real mapper / parser and the real store, and is read back.
 */
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../src/common/migrations.js'
import { PRE_REDACT_CHARS, redactBeforeCut } from '../src/common/redact.js'
import { answeredInput } from '../src/main/approval/questions.js'
import { loadOpenCodeTable } from '../src/main/session/adapter-opencode/compat.js'
import { OpenCodeEventMapper } from '../src/main/session/adapter-opencode/events.js'
import { MAX_TODO_TEXT_CHARS } from '../src/main/session/adapter/builtins.js'
import { parseEvent, toolUsePayload } from '../src/main/session/adapter/parse.js'
import { sentAttachmentsOf } from '../src/main/session/sent-attachments.js'
import { ThreadStore } from '../src/main/session/store.js'
import type { AiosEvent } from '../src/shared/agent.js'
import type { Attachment, Thread } from '../src/shared/thread.js'

const SECRET = 'S3cretSeed0123456789abcdef'
const PEM = `-----BEGIN PRIVATE KEY-----\n${`${SECRET}/AAAA\n`.repeat(8)}-----END PRIVATE KEY-----`
const table = loadOpenCodeTable()

let db: InstanceType<typeof Database>
let store: ThreadStore
let thread: Thread

beforeEach(() => {
  db = new Database(':memory:')
  runMigrations(db)
  store = new ThreadStore(db, '/Users/tester')
  thread = store.createThread({ id: 't1', title: 't', cwd: '/Users/tester/w', allowedDirs: [], retention: 'forever', backend: 'agent-cli', modelId: null, thinking: null })
})
afterEach(() => db.close())

/** The stored rows, as written. */
const rows = (): string[] => (db.prepare('SELECT payload FROM thread_events ORDER BY seq').all() as { payload: string }[]).map((row) => row.payload)
const save = (events: readonly AiosEvent[]): void => void store.appendEvents(thread, 's1', events)

/** One tool call of the other backend, as its server reports it. Returns the summary sent to the window, after storing the event. */
function call(tool: string, input: Record<string, unknown>): string {
  let seq = 0
  const mapper = new OpenCodeEventMapper(table, { sessionId: 's1', threadId: 't1', backendSessionId: 'ses_x', now: () => 1, newId: () => `s1:${(seq += 1)}` })
  mapper.map({ type: table.events.toolInputStarted, data: { sessionID: 'ses_x', id: 'call_1', name: tool } })
  const { events } = mapper.map({ type: table.events.toolCalled, data: { sessionID: 'ses_x', id: 'call_1', input } })
  save(events)
  const event = events[0]
  if (event?.kind !== 'tool_use') throw new Error('no tool_use')
  return event.payload.summary
}
const storedSummary = (): string => (JSON.parse(rows()[0]!) as { summary: string }).summary

function expectNoSecret(): void {
  expect(rows().length).toBeGreaterThan(0)
  // Any piece of it: a cut leaves the front.
  expect(rows().join('\n')).not.toContain(SECRET.slice(0, 6))
}

describe('the tool_use summary of the other backend', () => {
  const pad = (length: number): string => `deploy ${'x'.repeat(length)} `
  const crossing: [string, string][] = [
    ['a PEM key', `${pad(120)}'${PEM}'`],
    ['a password in a URL', `${pad(140)}postgres://user:${SECRET.repeat(4)}@db.example/app`],
    ['a short value whose pattern has a minimum length', `${pad(180)}token=${SECRET}`],
    ['a signed token', `${pad(150)}eyJ${SECRET}.${SECRET}.${SECRET}`]
  ]
  for (const [name, command] of crossing) {
    it(`a secret across the cut: ${name}`, () => {
      expect(command.slice(0, 200)).toContain(SECRET.slice(0, 6))
      const sent = call('shell', { command })
      expect(sent).not.toContain(SECRET.slice(0, 6))
      expectNoSecret()
      expect(storedSummary().startsWith('deploy xxx')).toBe(true)
      expect(storedSummary().length).toBeLessThanOrEqual(201)
    })
  }

  it('the first line of code with a key that ends on a later line', () => {
    call('execute', { code: `const key = \`${PEM.replace('\n', '')}\`\nrun(key)` })
    expectNoSecret()
    expect(storedSummary()).toContain('const key = ')
  })

  it('without a secret it is as before', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['shell', { command: 'git status' }, 'git status'],
      ['shell', { command: 'x'.repeat(200) }, 'x'.repeat(200)],
      ['shell', { command: 'ab '.repeat(100) + 'c' }, `${'ab '.repeat(100).slice(0, 200)}…`],
      ['edit', { filePath: '/a/b.ts', oldString: 'x' }, '/a/b.ts'],
      ['execute', { code: '\n// c\nreturn 1' }, '// c'],
      ['todowrite', { todos: [] }, 'todowrite']
    ]
    for (const [tool, input, expected] of cases) {
      db.exec('DELETE FROM thread_events')
      expect(call(tool, input)).toBe(expected)
      expect(storedSummary()).toBe(expected)
    }
  })
})

describe('a -p after a line continuation (TODO 1530)', () => {
  const command = `mysql \\\n    -h db.example \\\r\n    -p${SECRET} app`
  const stored = (): { summary: string; input: { command: string } } => JSON.parse(rows()[0]!) as { summary: string; input: { command: string } }

  it('the other backend: neither the summary nor the arguments keep it', () => {
    call('shell', { command })
    expectNoSecret()
    expect(stored().input.command).toBe('mysql \\\n    -h db.example \\\r\n    -p[redacted] app')
    expect(stored().summary).toBe('mysql \\ -h db.example \\ -p[redacted] app')
  })

  it('the first backend: the same', () => {
    save([{ id: 'e1', sessionId: 's1', threadId: 't1', ts: 1, actor: 'main', kind: 'tool_use', payload: toolUsePayload('Bash', 'tu-1', { command }) } as AiosEvent])
    expectNoSecret()
    expect(stored().input.command).toBe('mysql \\\n    -h db.example \\\r\n    -p[redacted] app')
    expect(stored().summary).toBe('mysql \\ -h db.example \\ -p[redacted] app')
  })
})

describe('other texts that are cut before the store', () => {
  it('a tool argument whose first 64 KB are almost all masked: the secret that crosses their end leaves nothing (security review)', () => {
    const begin = '-----BEGIN PRIVATE KEY-----'
    const end = '-----END PRIVATE KEY-----'
    const command = `${begin}${'A'.repeat(PRE_REDACT_CHARS - begin.length - end.length - 60)}${end} postgres://user:${SECRET.repeat(4)}@db/app ${'tail '.repeat(1_000)}`
    save([{ id: 'e1', sessionId: 's1', threadId: 't1', ts: 1, actor: 'main', kind: 'tool_use', payload: toolUsePayload('Bash', 'tu-1', { command }) } as AiosEvent])
    expectNoSecret()
    expect(rows()[0]).toContain('postgres://user:[redacted]@db/app')
  })

  /** A text whose cut at `max` falls inside the key. */
  const long = (max: number): string => `${'x'.repeat(max - 60)} ${PEM}`

  it('the work list, the description and result of a subtask', () => {
    const event = (id: string, kind: string, payload: unknown): AiosEvent => ({ id, sessionId: 's1', threadId: 't1', ts: 1, actor: 'main', kind, payload }) as AiosEvent
    const use = toolUsePayload('TodoWrite', 'tu-1', { todos: [{ content: long(MAX_TODO_TEXT_CHARS), activeForm: long(MAX_TODO_TEXT_CHARS), status: 'pending' }] })
    expect(use.todos).toHaveLength(1)
    const ctx = { sessionId: 's1', threadId: 't1', now: () => 1, newId: () => 'x' }
    const started = parseEvent(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'a', description: long(1000) }), ctx)
    const ended = parseEvent(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'a', status: 'completed', summary: long(1000) }), ctx)
    save([event('e1', 'tool_use', use), ...started.map((e) => ({ ...e, id: 'e2' })), ...ended.map((e) => ({ ...e, id: 'e3' }))])
    expect(rows()).toHaveLength(3)
    expectNoSecret()
  })

  it('a question: its label in the answer, and the record of an automatic choice', () => {
    const question = { question: long(80), header: '', multiSelect: false, options: [{ label: 'A', description: '' }] }
    const { summary } = answeredInput({}, [question] as unknown as Parameters<typeof answeredInput>[1], { [question.question]: ['A'] })
    expect(summary).toContain('→ A')
    const outcome = { kind: 'allowed', by: 'user', answer: summary, autoPicked: true, autoPick: { question: long(1000), options: [long(1000), 'B'], recommended: 0, chosen: 0, waitedMs: 1 } }
    save([{ id: 'e1', sessionId: 's1', threadId: 't1', ts: 1, actor: 'main', kind: 'permission_request', payload: { requestId: 'r', toolUseId: null, toolName: 'Ask', summary: '', input: {}, requestedAt: 1, decidedAt: 2, outcome } } as AiosEvent])
    expectNoSecret()
  })

  it('the name of a sent image', () => {
    const attachments = sentAttachmentsOf([{ kind: 'image', name: `${'x'.repeat(215)} postgres://user:${SECRET.repeat(4)}@db` } as unknown as Attachment], () => true)
    save([{ id: 'e1', sessionId: 's1', threadId: 't1', ts: 1, actor: 'main', kind: 'user_text', payload: { text: 'see', attachments } } as AiosEvent])
    expect(rows()[0]).toContain('xxxx')
    expectNoSecret()
  })

  it('a text that fits is not touched before the store (the running conversation shows it as it was)', () => {
    expect(redactBeforeCut(`token=${SECRET}`, 200)).toBe(`token=${SECRET}`)
    expect(redactBeforeCut(`token=${SECRET}`, 20)).toBe('token=[redacted]')
  })

  it('only as much of a huge text as the cut can reach is masked', () => {
    expect(redactBeforeCut(`token=${SECRET} ${'x '.repeat(2_000_000)}`, 300).length).toBeLessThan(300 + PRE_REDACT_CHARS)
  })
})
