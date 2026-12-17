/**
 * TODO 1415 stage 2: the work list (item 118) and context usage (item 60) of the listed threads are restored after the first list,
 * a `seq` range at a time (`src/main/session/runtime-restore.ts`), instead of inside `SessionManager.start()`.
 *
 * Guards: (1) the ranged walk gives exactly what the one-statement reads (`latestTodos` / `latestTurnUsage`) give, for every shape
 * of thread (deciding row in the newest / oldest range, a reset after the list, no row at all), (2) the manager ends with the same
 * runtime values as the on-demand path it replaces, (3) order, drop and stop behave, and (4) a stopped walk started again gives the
 * same result (the walk writes nothing, so a crash leaves nothing to repair).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { ThreadStore } from '../src/main/session/store.js'
import { RuntimeRestore, type RuntimeRestoreHost } from '../src/main/session/runtime-restore.js'
import { SessionManager } from '../src/main/session/manager.js'
import type { AgentAdapter, AgentSession } from '../src/main/session/types.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import type { GatewayServer } from '../src/main/approval/server.js'
import { AGENT_FEATURES, type AgentFeature, type AgentStatus, type TurnUsagePayload } from '../src/shared/agent.js'
import type { ThreadSummary, TodoList } from '../src/shared/thread.js'

let db: Db
let store: ThreadStore

/** Rows of one thread: `[kind, payload]` in seq order (seq = index + 1). */
type Row = [kind: string, payload: Record<string, unknown>]

const todo = (label: string): Row => [
  'tool_use',
  { toolUseId: `tu-${label}`, name: 'TodoWrite', input: {}, todos: [{ content: label, activeForm: null, status: 'pending' }] }
]
const usage = (input: number): Row => [
  'turn_usage',
  { model: 'm', inputTokens: input, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 }
]
const text = (t: string): Row => ['assistant_text', { text: t }]
const tool = (): Row => ['tool_use', { toolUseId: 'x', name: 'Read', input: { file_path: '/tmp/a' } }]
const reset = (): Row => ['conversation_reset', {}]
const compacted = (): Row => ['context_compacted', {}]

function addThread(id: string, rows: readonly Row[], lastEventAt: number): void {
  store.createThread({
    id,
    title: id,
    cwd: '/Users/tester/work',
    allowedDirs: [],
    retention: 'forever',
    backend: 'fake',
    modelId: null,
    thinking: null
  })
  db.prepare('UPDATE threads SET last_event_at = ? WHERE id = ?').run(lastEventAt, id)
  const insert = db.prepare(
    `INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, payload, payload_bytes)
     VALUES (?, ?, 's', ?, ?, ?, 'main', ?, ?)`
  )
  rows.forEach(([kind, payload], i) => {
    const json = JSON.stringify(payload)
    insert.run(`${id}-${i}`, id, i + 1, 1000 + i, kind, json, json.length)
  })
}

/** Threads covering the shapes the ranged walk must agree on. Window 3 in the tests below, so most cross several ranges. */
function fixture(): void {
  addThread('newest-todo', [text('a'), usage(1), tool(), todo('late'), usage(2)], 900)
  addThread('oldest-todo', [todo('early'), usage(3), ...Array.from({ length: 10 }, () => tool()), text('z')], 800)
  addThread('reset-after-todo', [todo('gone'), usage(4), tool(), tool(), reset(), text('after')], 700)
  addThread('compacted-last', [usage(5), tool(), tool(), tool(), compacted()], 600)
  addThread('empty', [], 500)
  addThread('only-text', [text('1'), text('2'), text('3'), text('4'), text('5'), text('6'), text('7')], 400)
  // Broken JSON in a tool row: neither path may throw, and both skip it.
  addThread('broken', [todo('ok'), usage(6), tool()], 300)
  db.prepare(
    `INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, payload, payload_bytes)
     VALUES ('broken-x', 'broken', 's', 99, 2000, 'tool_use', 'main', '{not json', 9)`
  ).run()
}

function storeHost(committed: Map<string, { todos: TodoList | null; usage: TurnUsagePayload | null }>, stopped = (): boolean => false): RuntimeRestoreHost & { statements: number } {
  const host = {
    statements: 0,
    stopped,
    lastEventSeq: (id: string) => {
      host.statements += 1
      return store.lastEventSeq(id)
    },
    latestTodosBetween: (id: string, floor: number, ceil: number) => {
      host.statements += 1
      return store.latestTodosBetween(id, floor, ceil)
    },
    latestTurnUsageBetween: (id: string, floor: number, ceil: number) => {
      host.statements += 1
      return store.latestTurnUsageBetween(id, floor, ceil)
    },
    commit: (id: string, todos: TodoList | null, u: TurnUsagePayload | null) => {
      committed.set(id, { todos, usage: u })
    }
  }
  return host
}

const immediate = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

beforeEach(() => {
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new ThreadStore(db, '/Users/tester')
  fixture()
})
afterEach(() => db.close())

describe('RuntimeRestore (TODO 1415)', () => {
  it('the ranged walk gives the same work list and usage as the one-statement reads, for every thread shape', async () => {
    const committed = new Map<string, { todos: TodoList | null; usage: TurnUsagePayload | null }>()
    const ids = store.listThreadIds()
    const stats = await new RuntimeRestore(ids, storeHost(committed), { windowRows: 3, sliceMs: 0, yieldToLoop: immediate }).run()
    expect(stats.restored).toBe(ids.length)
    expect(stats.stopped).toBe(false)
    for (const id of ids) {
      expect(committed.get(id), id).toEqual({ todos: store.latestTodos(id), usage: store.latestTurnUsage(id) })
    }
    // The shapes really differ (the fixture is not all-null).
    expect(committed.get('oldest-todo')?.todos?.items[0]?.content).toBe('early')
    expect(committed.get('newest-todo')?.usage?.inputTokens).toBe(2)
    expect(committed.get('reset-after-todo')).toEqual({ todos: null, usage: null })
    expect(committed.get('broken')?.todos?.items[0]?.content).toBe('ok')
  })

  it('walks in list order (newest first) and moves a thread a window opens to the front', async () => {
    const order: string[] = []
    const host: RuntimeRestoreHost = {
      ...storeHost(new Map()),
      commit: (id) => order.push(id)
    }
    const ids = store.listThreadIds()
    expect(ids[0]).toBe('newest-todo')
    const restore = new RuntimeRestore(ids, host, { windowRows: 3, sliceMs: 0, yieldToLoop: immediate })
    restore.prioritize('broken')
    await restore.run()
    expect(order[0]).toBe('broken')
    expect(order.slice(1)).toEqual(ids.filter((id) => id !== 'broken'))
  })

  it('a dropped thread is not committed (its rows changed under the walk), and has() turns false', async () => {
    const committed = new Map<string, { todos: TodoList | null; usage: TurnUsagePayload | null }>()
    const restore = new RuntimeRestore(store.listThreadIds(), storeHost(committed), {
      windowRows: 3,
      sliceMs: 0,
      yieldToLoop: immediate
    })
    expect(restore.has('oldest-todo')).toBe(true)
    const running = restore.run()
    restore.drop('oldest-todo')
    expect(restore.has('oldest-todo')).toBe(false)
    await running
    expect(committed.has('oldest-todo')).toBe(false)
    expect(committed.has('newest-todo')).toBe(true)
  })

  it('stops before the next statement once the host is stopped; a new walk then gives the same result as an uninterrupted one', async () => {
    let stopped = false
    const partial = new Map<string, { todos: TodoList | null; usage: TurnUsagePayload | null }>()
    const host = storeHost(partial, () => stopped)
    const restore = new RuntimeRestore(store.listThreadIds(), host, {
      windowRows: 2,
      sliceMs: 0,
      yieldToLoop: async () => {
        await immediate()
        // Shutdown begins in the middle of the walk (after a few slices).
        if (host.statements > 6) stopped = true
      }
    })
    const stats = await restore.run()
    expect(stats.stopped).toBe(true)
    expect(stats.restored).toBeLessThan(store.listThreadIds().length)
    const statementsAtStop = host.statements
    await immediate()
    expect(host.statements).toBe(statementsAtStop)
    expect(restore.has('only-text')).toBe(false)

    // Next launch: a fresh walk over the same rows.
    const again = new Map<string, { todos: TodoList | null; usage: TurnUsagePayload | null }>()
    await new RuntimeRestore(store.listThreadIds(), storeHost(again), { windowRows: 2, sliceMs: 0, yieldToLoop: immediate }).run()
    for (const id of store.listThreadIds()) {
      expect(again.get(id), id).toEqual({ todos: store.latestTodos(id), usage: store.latestTurnUsage(id) })
    }
  })

  it('gives the loop back once a slice has used its time', async () => {
    let clock = 0
    let yields = 0
    const host = storeHost(new Map())
    const original = host.latestTodosBetween
    host.latestTodosBetween = (id, floor, ceil) => {
      clock += 5
      return original(id, floor, ceil)
    }
    const stats = await new RuntimeRestore(store.listThreadIds(), host, {
      windowRows: 1,
      sliceMs: 10,
      now: () => clock,
      yieldToLoop: async () => {
        yields += 1
        await immediate()
      }
    }).run()
    expect(yields).toBeGreaterThan(3)
    // A slice never runs a statement after its budget is used (5 ms each, budget 10 ms).
    expect(stats.maxSliceMs).toBeLessThanOrEqual(15)
  })
})

class FakeAdapter implements AgentAdapter {
  readonly id = 'fake'
  readonly label = 'Fake'
  readonly transcripts = null
  async listModels(): Promise<readonly { id: string; label: string }[]> {
    return []
  }
  supports(): boolean {
    return true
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
  async spawn(): Promise<AgentSession> {
    throw new Error('not used')
  }
}

function makeManager(lists: ThreadSummary[][], rows: ThreadSummary[]): SessionManager {
  return new SessionManager({
    db,
    store,
    adapters: [new FakeAdapter()],
    fs: { homePath: '/Users/tester', homeUri: 'file:///Users/tester', defaultReferenceDirs: () => [], isReferenceable: () => true } as unknown as FsAccess,
    index: { pruneConversations: () => undefined, indexConversationEvents: () => undefined, removeThread: () => undefined } as unknown as IndexClient,
    gateway: { socketPath: '/tmp/aios-test.sock', issueToken: () => 'token', revokeToken: () => undefined } as unknown as GatewayServer,
    gatewayCommand: '/bin/false',
    gatewayConfigDir: '/tmp/aios-test-mcp',
    scratchRoot: '/nonexistent/aios-test-scratch',
    events: {
      onEvents: () => undefined,
      onThreadsChanged: (list) => lists.push([...list]),
      onThreadChanged: (summary) => rows.push(summary),
      onApprovalsChanged: () => undefined,
      onAgentStatus: () => undefined
    }
  })
}

const runtimeValues = (list: readonly ThreadSummary[]): Record<string, unknown> =>
  Object.fromEntries(list.map((s) => [s.thread.id, { todos: s.runtime.todos, contextUsage: s.runtime.contextUsage }]))

describe('SessionManager.start() restores work lists and context usage after the first list (TODO 1415)', () => {
  it('the first list does not read them; once the restore ends, the list equals the on-demand path', async () => {
    const lists: ThreadSummary[][] = []
    const rows: ThreadSummary[] = []
    const manager = makeManager(lists, rows)
    await manager.start()
    // The first list went out with nulls (nothing read yet), in the same order and with the same threads.
    expect(lists).toHaveLength(1)
    expect(lists[0]!.every((s) => s.runtime.todos === null && s.runtime.contextUsage === null)).toBe(true)
    await manager.waitForRuntimeRestore()
    const restored = runtimeValues(manager.listSummaries())
    // No window shows any thread, so nothing was pushed row by row.
    expect(rows).toHaveLength(0)

    // The path it replaces: a manager that never ran `start()` reads each thread on demand.
    const reference = makeManager([], [])
    expect(restored).toEqual(runtimeValues(reference.listSummaries()))
    expect((restored['oldest-todo'] as { todos: TodoList | null }).todos?.items[0]?.content).toBe('early')
    await manager.stop()
    await reference.stop()
  })

  it('a thread a window opens is restored first and pushed to it; one reached while hidden is pushed when it is opened', async () => {
    const lists: ThreadSummary[][] = []
    const rows: ThreadSummary[] = []
    const manager = makeManager(lists, rows)
    await manager.start()
    manager.openThread('broken', 7)
    await manager.waitForRuntimeRestore()
    const pushed = rows.filter((s) => s.thread.id === 'broken')
    expect(pushed.at(-1)?.runtime.todos?.items[0]?.content).toBe('ok')
    expect(rows.some((s) => s.thread.id === 'oldest-todo')).toBe(false)
    // Opened after the restore reached it: told now (the window holds the null of the first list).
    manager.openThread('oldest-todo', 8)
    expect(rows.filter((s) => s.thread.id === 'oldest-todo').at(-1)?.runtime.todos?.items[0]?.content).toBe('early')
    await manager.stop()
  })

  it('a log cleared during the restore is read again on demand, not overwritten by the walk', async () => {
    const manager = makeManager([], [])
    await manager.start()
    manager.clearLog('oldest-todo')
    await manager.waitForRuntimeRestore()
    const summary = manager.listSummaries().find((s) => s.thread.id === 'oldest-todo')
    expect(summary?.runtime.todos).toBeNull()
    expect(summary?.runtime.contextUsage).toBeNull()
    await manager.stop()
  })
})
