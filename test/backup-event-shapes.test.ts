/**
 * TODO 1456 (generalizing the TODO 1417 regression): every shape a writer can give a persisted event survives the save choke point
 * (`ThreadStore.toPersistable`) AND the backup check (`checkEvent` / `EVENT_FIELDS`). The model is not called.
 *
 * 1417 was a writer-correct / checker-wrong mismatch: `subtask_finished.toolUseId` is `string | null` in the payload type, the checker
 * accepted only a string, and the backup silently dropped the row. Here, for every kind in `EVENT_FIELDS`:
 * - real shapes: the stream-json fixture and the writers' own functions (`parseEvent`, `stoppedSubtaskEvents`) feed the store;
 * - typed hand-written payloads cover what no fixture produces, each with a full variant, a minimal variant (every nullable field
 *   null, every optional field omitted) and one variant per nullable / optional field, so a checker that rejects `null` or a missing
 *   field for ONE field is named by the failing case;
 * - the set of kinds with an example must equal the set of kinds in `EVENT_FIELDS` (a new kind without an example fails).
 */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3-multiple-ciphers'
import { describe, expect, it } from 'vitest'
import type { AiosEvent, JsonValue } from '../src/shared/agent.js'
import { runMigrations } from '../src/common/migrations.js'
import { ThreadStore } from '../src/main/session/store.js'
import { checkEvent, EVENT_FIELDS } from '../src/main/data-transfer/format.js'
import { parseEvent } from '../src/main/session/adapter/parse.js'
import { stoppedSubtaskEvents } from '../src/main/session/stop-subtasks.js'

const TS = 1_700_000_000_000
const THREAD = 'shapes'

type Source = 'fixture' | 'function' | 'handwritten'
type Payload = Record<string, JsonValue | undefined>

interface Case {
  readonly label: string
  readonly kind: string
  readonly source: Source
  readonly event: AiosEvent
  /** The nullable fields this case sets to null (a case is a known gap when one of them is in KNOWN_GAPS). */
  readonly nulled?: readonly string[]
}

interface Example {
  readonly kind: string
  readonly actor?: 'main' | 'subagent'
  readonly payload: Payload
  /** Fields whose payload type allows `null`: each one is also tried as null on its own, and all together in the minimal variant. */
  readonly nullable: readonly string[]
  /** Fields whose payload type is optional (`?`): each one is also tried omitted on its own, and all together in the minimal variant. */
  readonly optional: readonly string[]
}

/** The payload types' "may be null / may be absent" fields, written by hand per kind (the compiler checks `payload` against the event union below). */
const EXAMPLES: readonly Example[] = [
  { kind: 'user_text', payload: { text: 'hi', messageId: 'm-1' }, nullable: [], optional: ['messageId', 'attachments'] },
  { kind: 'assistant_text', payload: { text: 'hello', messageId: 'm-2' }, nullable: [], optional: ['messageId', 'attachments'] },
  {
    kind: 'tool_use',
    payload: {
      toolUseId: 'tu-1',
      name: 'Read',
      summary: 'a.ts',
      input: { file_path: '/a.ts' },
      truncated: false,
      messageId: 'm-3',
      planTransition: 'enter',
      planFile: '/p.md',
      skill: 's',
      plan: 'p',
      progress: { kind: 'read', label: 'Reading' },
      todos: [{ content: 'c', activeForm: null, status: 'pending' }]
    },
    nullable: [],
    optional: ['messageId', 'planTransition', 'planFile', 'skill', 'plan', 'progress', 'todos']
  },
  {
    kind: 'tool_use',
    actor: 'subagent',
    payload: { toolUseId: 'tu-2', name: 'Grep', summary: 'x', input: { pattern: 'x' }, truncated: true },
    nullable: [],
    optional: ['messageId']
  },
  { kind: 'tool_result', payload: { toolUseId: 'tu-1', ok: true, bytes: 3, text: 'BODY' }, nullable: [], optional: ['text'] },
  { kind: 'skill_loaded', payload: { uri: 'file:///a/SKILL.md' }, nullable: [], optional: [] },
  {
    kind: 'permission_request',
    payload: {
      requestId: 'r-1',
      toolUseId: 'tu-1',
      toolName: 'Bash',
      summary: 'ls',
      input: { command: 'ls' },
      requestedAt: TS,
      decidedAt: TS + 1,
      outcome: { kind: 'allowed', by: 'user', answer: 'yes' },
      planLines: 4
    },
    nullable: ['toolUseId', 'decidedAt'],
    optional: ['planLines']
  },
  {
    kind: 'permission_request',
    payload: {
      requestId: 'r-2',
      toolUseId: null,
      toolName: 'Bash',
      summary: 'ls',
      input: {},
      requestedAt: TS,
      decidedAt: null,
      outcome: { kind: 'pending' }
    },
    nullable: ['toolUseId', 'decidedAt'],
    optional: []
  },
  {
    kind: 'permission_request',
    payload: {
      requestId: 'r-3',
      toolUseId: 'tu-3',
      toolName: 'Bash',
      summary: 'rm',
      input: {},
      requestedAt: TS,
      decidedAt: TS,
      outcome: { kind: 'denied', by: 'system', message: 'no' }
    },
    nullable: [],
    optional: []
  },
  {
    kind: 'result',
    payload: {
      ok: true,
      subtype: 'success',
      turns: 1,
      durationMs: 5,
      costUsd: 0,
      usage: { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 0, cacheReadTokens: 0 },
      stopReason: 'end_turn',
      denials: [{ toolName: 'Bash', toolUseId: null }],
      text: 'done',
      interrupted: true,
      authFailed: true,
      authFailureKind: 'login',
      cacheTtlMs: 300000,
      contextWindows: [{ model: 'm', contextWindow: 200000 }]
    },
    nullable: ['stopReason', 'text'],
    optional: ['interrupted', 'authFailed', 'authFailureKind', 'cacheTtlMs', 'contextWindows']
  },
  { kind: 'error', payload: { message: 'boom', code: 'E1', origin: 'exit' }, nullable: ['code'], optional: [] },
  {
    kind: 'settings_changed',
    payload: { modelId: 'm', thinking: 'high', scope: 'thread', via: 'live' },
    nullable: ['modelId', 'thinking'],
    optional: ['via']
  },
  {
    kind: 'session_started',
    payload: {
      backendSessionId: 'b-1',
      backendVersion: '1.0.0',
      model: 'm',
      cwd: '/w',
      reportedPermissionMode: 'default',
      tools: ['Read'],
      toolServers: ['aios'],
      resumed: false,
      commands: ['/help'],
      skills: ['s']
    },
    nullable: ['backendVersion', 'model', 'cwd', 'reportedPermissionMode', 'commands', 'skills'],
    optional: ['mcpServers', 'gatewayConflict', 'commands', 'skills']
  },
  {
    kind: 'turn_usage',
    payload: { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 4, model: 'm' },
    nullable: ['model'],
    optional: []
  },
  {
    kind: 'rate_limit',
    payload: {
      status: 'rejected',
      windowType: 'five_hour',
      resetsAt: 1_789_924_200,
      usingOverage: true,
      windows: { fiveHour: { utilization: 1.2, resetsAt: null } }
    },
    nullable: ['windowType', 'resetsAt'],
    optional: ['windows']
  },
  { kind: 'conversation_reset', payload: {}, nullable: [], optional: [] },
  {
    kind: 'context_compacted',
    payload: { trigger: 'auto', preTokens: 10, postTokens: 5 },
    nullable: ['trigger', 'preTokens', 'postTokens'],
    optional: []
  },
  {
    kind: 'subtask_started',
    payload: { taskId: 't-1', toolUseId: 'tu-1', description: 'd', subagentType: 'x', isSubagent: true, isBackgroundShell: false, backgrounded: true },
    nullable: ['toolUseId', 'subagentType'],
    optional: ['backgrounded']
  },
  {
    kind: 'subtask_finished',
    payload: {
      taskId: 't-1',
      toolUseId: 'tu-1',
      status: 'completed',
      summary: 's',
      usage: { totalTokens: 1, toolUses: 2, durationMs: 3 },
      outputFile: '/tmp/o'
    },
    nullable: ['toolUseId', 'summary', 'usage', 'outputFile'],
    optional: []
  },
  {
    kind: 'shell_run',
    payload: { command: 'ls', stdout: 'a', stderr: '', exitCode: 0, status: 'ok', truncated: false, durationMs: 4, errorCode: null },
    nullable: ['exitCode', 'errorCode'],
    optional: []
  },
  {
    kind: 'hook_run',
    payload: { hookId: 'h-1', hookName: 'pre', hookEvent: 'PreToolUse', outcome: 'success', exitCode: 0 },
    nullable: ['hookId', 'hookEvent', 'exitCode'],
    optional: []
  },
  { kind: 'outside_write', payload: { toolUseId: 'tu-1', path: '/main/a.ts', scope: 'worktree' }, nullable: [], optional: [] },
  { kind: 'commands_changed', payload: { commands: ['/a', '/b'] }, nullable: [], optional: [] },
  { kind: 'unknown', payload: { raw: '{"type":"zzz"}', hint: 'zzz' }, nullable: ['hint'], optional: [] }
]

/**
 * Mismatches this test found and the checker still has. Each label must be asserted with `it.fails`, and the entry removed the moment the
 * checker is fixed. Empty: `unknown.hint` (found by TODO 1456) was fixed in the same wave.
 */
const KNOWN_GAPS: ReadonlySet<string> = new Set<string>()

function isKnownGap(c: Case): boolean {
  return (c.nulled ?? []).some((field) => KNOWN_GAPS.has(`${c.kind}.${field}`))
}

function without(payload: Payload, field: string): Payload {
  return Object.fromEntries(Object.entries(payload).filter(([name]) => name !== field))
}

function build(ex: Example, label: string, payload: Payload, nulled: readonly string[] = []): Case {
  const event = {
    id: randomUUID(),
    sessionId: 's-1',
    threadId: THREAD,
    ts: TS,
    actor: ex.actor ?? 'main',
    ...(ex.actor === 'subagent' ? { parentToolUseId: 'tu-parent' } : {}),
    kind: ex.kind,
    payload
  } as unknown as AiosEvent
  return { label, kind: ex.kind, source: 'handwritten', event, nulled }
}

function handwrittenCases(): Case[] {
  const cases: Case[] = []
  for (const [index, ex] of EXAMPLES.entries()) {
    const name = `${ex.kind}#${index}${ex.actor === 'subagent' ? ' (subagent)' : ''}`
    cases.push(build(ex, `${name}: full`, ex.payload))
    let minimal: Payload = ex.payload
    for (const field of ex.nullable) minimal = { ...minimal, [field]: null }
    for (const field of ex.optional) minimal = without(minimal, field)
    cases.push(build(ex, `${name}: minimal`, minimal, ex.nullable))
    for (const field of ex.nullable) cases.push(build(ex, `${name}: ${field}=null`, { ...ex.payload, [field]: null }, [field]))
    for (const field of ex.optional) cases.push(build(ex, `${name}: ${field} omitted`, without(ex.payload, field)))
  }
  return cases
}

const parseCtx = {
  sessionId: 's-1',
  threadId: THREAD,
  now: () => TS,
  newId: () => randomUUID()
} as never

function realCases(): Case[] {
  const cases: Case[] = []
  const add = (source: Source, label: string, events: readonly AiosEvent[]): void => {
    for (const [i, event] of events.entries()) cases.push({ label: `${label}[${i}]:${event.kind}`, kind: event.kind, source, event })
  }
  // The real one-turn stream (paths, ids and signatures replaced): the writer's own events, as the adapter parses them.
  const lines = readFileSync(new URL('./fixtures/stream-session.jsonl', import.meta.url), 'utf8').split('\n').filter((l) => l.trim() !== '')
  for (const [i, line] of lines.entries()) add('fixture', `stream-session:${i}`, parseEvent(line, parseCtx))
  // Writers that make subtask_finished with a null toolUseId (TODO 1417).
  add(
    'function',
    'task_notification',
    parseEvent(
      JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', output_file: '/tmp/b1.output', summary: 'done' }),
      parseCtx
    )
  )
  add(
    'function',
    'stoppedSubtaskEvents',
    stoppedSubtaskEvents(
      new Map([
        ['t-2', { taskId: 't-2', toolUseId: null, description: 'd', subagentType: null, status: 'running', startedAt: 1, usage: null, usageAt: null, lastToolName: null, activity: null, model: null }]
      ]) as never,
      { threadId: THREAD, sessionId: 's-1', ts: TS + 1 }
    )
  )
  add('function', 'unknown-line', parseEvent('{"type":"zzz_future_type","x":1}', parseCtx))
  return cases
}

function persist(cases: readonly Case[]): { kind: string; actor: 'main' | 'subagent'; ts: number; parentToolUseId?: string; payload: JsonValue }[] {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  const store = new ThreadStore(db, '/Users/alice')
  const thread = store.createThread({
    id: THREAD,
    title: 't',
    cwd: '/Users/alice/p',
    allowedDirs: [],
    retention: 'forever',
    backend: 'agent-cli',
    modelId: null,
    thinking: null
  })
  const rows: ReturnType<typeof persist> = []
  for (const c of cases) {
    // One event per call, so the rows of a case are those added since the last call (an event the gate refuses leaves none).
    const before = rows.length
    store.appendEvents(thread, 's-1', [c.event])
    const page = store.exportEventsPage(THREAD, 0, 1_000_000)
    rows.splice(before, rows.length, ...page.events.slice(before))
  }
  db.close()
  return rows
}

const handwritten = handwrittenCases()
const real = realCases()

describe('backup event shapes (TODO 1456)', () => {
  it('has an example for exactly the kinds in EVENT_FIELDS (a new kind without an example fails)', () => {
    const covered = new Set([...handwritten, ...real].map((c) => c.kind))
    const persisted = new Set(Object.keys(EVENT_FIELDS))
    // Kinds the gate never saves (deltas, progress...) are in `real` but not in EVENT_FIELDS; they must save nothing.
    for (const kind of persisted) expect(covered.has(kind), `no example for ${kind}`).toBe(true)
    const handwrittenKinds = new Set(handwritten.map((c) => c.kind))
    expect([...handwrittenKinds].sort()).toEqual([...persisted].sort())
  })

  it('saves every handwritten case as exactly one row of its own kind', () => {
    const rows = persist(handwritten)
    expect(rows).toHaveLength(handwritten.length)
    expect(rows.map((r) => r.kind)).toEqual(handwritten.map((c) => c.kind))
  })

  it('every handwritten shape passes checkEvent after the save gate (known gaps excluded)', () => {
    const rows = persist(handwritten)
    const failures = handwritten.flatMap((c, i) => {
      if (isKnownGap(c)) return []
      const checked = checkEvent(rows[i])
      return checked.ok ? [] : [`${c.label} -> ${'skip' in checked && checked.skip ? 'unknown kind' : (checked as { field: string }).field}`]
    })
    expect(failures).toEqual([])
  })

  it('every event a real writer produced passes checkEvent when the gate saves it', () => {
    const toSave = real.filter((c) => Object.prototype.hasOwnProperty.call(EVENT_FIELDS, c.kind))
    const rows = persist(toSave)
    // A real event may be refused by the gate (ephemeral kinds, filtered rows); what it does save must be accepted.
    const failures = rows.flatMap((row, i) => {
      const checked = checkEvent(row)
      return checked.ok ? [] : [`${toSave[i]?.label ?? i} -> ${(checked as { field?: string }).field ?? 'skip'}`]
    })
    expect(failures).toEqual([])
    expect(rows.length).toBeGreaterThan(0)
  })

  it('the real writers cover the subtask_finished null toolUseId shape', () => {
    const finished = real.filter((c) => c.kind === 'subtask_finished' && (c.event.payload as { toolUseId: unknown }).toolUseId === null)
    expect(finished.length).toBeGreaterThanOrEqual(2)
  })

  // Found by this test (TODO 1456): `UnknownPayload.hint` is `string | null` and `toPersistable` copies it, but EVENT_FIELDS wanted a string,
  // so a backup dropped such a row. Fixed by accepting null.
  it('accepts an unknown event whose hint is null', () => {
    const c = handwritten.find((x) => x.kind === 'unknown' && x.nulled?.includes('hint') === true && x.label.endsWith('hint=null'))!
    const rows = persist([c])
    expect(checkEvent(rows[0]).ok).toBe(true)
  })
})
