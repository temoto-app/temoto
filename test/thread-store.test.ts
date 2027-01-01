/**
 * Integration test of `ThreadStore`. **It uses the real encrypted DB code as is** (Phase 1 finding: the native module is an N-API prebuild, so it runs in plain Node).
 *
 * What is confirmed here:
 * - The contents of `tool_result` are not saved (constraint 10).
 * - Deltas (assistant / thinking) are not saved (4.3.1).
 * - Redaction runs before saving. It applies **to the user's messages too**.
 * - With `retention = 'none'`, not a single row is written.
 * - An ordinary resume does not add `sessions` rows (spike 1).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import type { AiosEvent } from '../src/shared/agent.js'
import type { Thread } from '../src/shared/thread.js'
import { MIGRATIONS, runMigrations } from '../src/common/migrations.js'
import { ThreadStore, threadCwdName, type ThreadRecord } from '../src/main/session/store.js'
import { ApprovalBroker } from '../src/main/approval/broker.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { scratchCwd } from '../src/main/session/scratch.js'
import { foldPath } from '../src/common/uri.js'
import { join } from 'node:path'

/** The home for tests. It does not depend on the real machine's `homedir()` (used to derive T18's display names). */
const HOME = '/Users/tester'

let db: Db
let store: ThreadStore
let thread: Thread

beforeEach(() => {
  // In memory. PRAGMA key cannot be used in memory, so no key is set (8.2).
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new ThreadStore(db, HOME)
  thread = store.createThread({
    id: 'thread-1',
    title: 'Test',
    cwd: '/Users/tester/work',
    allowedDirs: ['/Users/tester/work'],
    retention: 'forever',
    backend: 'agent-cli',
    modelId: null,
    thinking: null
  })
})

afterEach(() => {
  db.close()
})

function event(partial: Partial<AiosEvent> & Pick<AiosEvent, 'kind' | 'payload'>): AiosEvent {
  return {
    id: partial.id ?? `e${Math.random()}`,
    sessionId: 'session-1',
    threadId: 'thread-1',
    ts: Date.now(),
    actor: 'main',
    ...partial
  } as AiosEvent
}

describe('ThreadStore — thread', () => {
  it('can be created and read back, and the reference scope is returned as a URI', () => {
    expect(thread.title).toBe('Test')
    expect(thread.cwdUri).toBe('file:///Users/tester/work')
    expect(thread.allowedDirUris).toEqual(['file:///Users/tester/work'])
    expect(thread.retention).toBe('forever')
    // The records are the same 3 as the plain CLI (item 109). They are not read at startup (4.6.4).
    expect(thread.settingSources).toEqual(['user', 'project', 'local'])
    expect(thread.backend).toBe('agent-cli')
    expect(thread.modelId).toBeNull()
    expect(thread.thinking).toBeNull()
  })

  it('strict mode is false by default and can be saved and read back (migration 9 / T12)', () => {
    expect(thread.approvalStrict).toBe(false)
    const strict = store.createThread({
      id: 'thread-strict',
      title: 'Strict',
      cwd: '/Users/tester/work',
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null,
      approvalStrict: true
    })
    expect(strict.approvalStrict).toBe(true)
    expect(store.setStrict('thread-strict', false)).toBe(true)
    expect(store.getThread('thread-strict')?.approvalStrict).toBe(false)
  })

  it('the display name of cwd is derived from the row and delivered, and the path is only a name (T18 / TODO 22)', () => {
    expect(thread.cwdName).toBe('work')
    // A thread in the dump (T19) shows neither a UUID nor even a label (TODO 62).
    const scratch = store.createThread({
      id: '7a851af7-8169-4bfa-ae3a-64caa3624db4',
      title: 'Disposable',
      cwd: scratchCwd(HOME, '7a851af7-8169-4bfa-ae3a-64caa3624db4'),
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    expect(scratch.cwdName).toBe('')
    expect(store.getThread(scratch.id)?.cwdName).toBe('')
    const names = store.listThreads().map((t) => t.cwdName)
    expect(names).toContain('work')
    // Even after saving and reading back, it is re-derived (no column was added).
    store.setTitle(thread.id, 'Renamed')
    expect(store.getThread(thread.id)?.cwdName).toBe('work')
  })

  it('the rainbow of the working directory is handed out in order of appearance and persisted (item 108)', () => {
    // The color of the first thread (created in beforeEach, cwd = /Users/tester/work) is 0.
    expect(thread.rainbow).toBe(0)
    const second = store.createThread({
      id: 'thread-2',
      title: 'Second',
      cwd: '/Users/tester/git/foo',
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    // The second cwd is new, so it gets 8, the farthest on the hue wheel.
    expect(second.rainbow).toBe(8)
    // Another thread with the same cwd has the same color (it is already in the table).
    const third = store.createThread({
      id: 'thread-3',
      title: 'Same place',
      cwd: '/Users/tester/git/foo',
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    expect(third.rainbow).toBe(8)
    // Still the same value after reading back (persisted).
    expect(store.getThread(second.id)?.rainbow).toBe(8)
    // A ThreadStore rebuilt on the table (equivalent to a restart) also reads the same value.
    const restarted = new ThreadStore(db, HOME)
    expect(restarted.getThread(second.id)?.rainbow).toBe(8)
  })

  it('no affiliation (scratch) and old rows without a cwd have no rainbow and do not pollute the table (item 108 / 58)', () => {
    const scratch = store.createThread({
      id: 'scratch-thread',
      title: 'Disposable',
      cwd: scratchCwd(HOME, 'scratch-thread'),
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    expect(scratch.rainbow).toBeNull()
    const table = new AppSettingsStore(db).readJson<Record<string, number>>('thread.rainbowTable')
    // The folded path of the dump is not in the table (it would grow without bound if written). The table holds only the one entry for thread-1 created in beforeEach (cwd = /Users/tester/work).
    expect(Object.keys(table ?? {})).toEqual([foldPath('/Users/tester/work')])
  })

  it('the approval default is the default when absent, and an empty array stays empty (T12 / T40)', () => {
    // T40: the default is 'ask as little as possible'. This applies when there is no setting.
    expect(store.readApprovalPolicy().autoAllowAll).toBe(true)
    expect(store.readApprovalPolicy().autoAllowTools).toEqual(['Bash', 'WebFetch', 'WebSearch'])
    store.writeApprovalPolicy({ autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: ['sudo'] })
    expect(store.readApprovalPolicy()).toEqual({
      autoAllowAll: false,
      autoAllowTools: [],
      bashDenyPatterns: ['sudo'],
      // TODO 1029: with no non-asking destinations, it is empty. Writing it with the key omitted does not touch the saved value.
      // (TODO 1048: the non-asking push destination of 1013 was removed together with its key.)
      sshAllowedHosts: [],
      // TODO 1106: the OS sandbox allow list defaults to (npm's registry and GitHub, ~/.npm) when absent.
      sandboxAllowedDomains: ['registry.npmjs.org', 'github.com', '*.github.com'],
      sandboxAllowWrite: ['~/.npm'],
      // TODO 1175: full delegation mode is false when absent.
      fullDelegation: false
    })
    store.writeApprovalPolicy({ autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: [], sshAllowedHosts: ['WinBox', 'a b'] })
    expect(store.readApprovalPolicy().sshAllowedHosts).toEqual(['winbox'])
    store.writeApprovalPolicy({ autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: [] })
    expect(store.readApprovalPolicy().sshAllowedHosts).toEqual(['winbox'])
  })

  it('model / thinking / the origin of the setting can be saved and read back (migration 7)', () => {
    const created = store.createThread({
      id: 'thread-2',
      title: 't',
      cwd: '/Users/tester/other',
      allowedDirs: [],
      retention: 'forever',
      settingSources: ['user', 'project'],
      backend: 'agent-cli',
      modelId: 'some-model',
      thinking: 'medium'
    })
    expect(created.modelId).toBe('some-model')
    expect(created.thinking).toBe('medium')
    expect(created.settingSources).toEqual(['user', 'project'])
    expect(store.setModelAndThinking('thread-2', null, 'off')).toBe(true)
    const reloaded = store.getThread('thread-2')
    expect(reloaded?.thinking).toBe('off')
    expect(reloaded?.modelId).toBeNull()
    // Per-column UPDATE (item 83) does not touch other columns.
    expect(reloaded?.settingSources).toEqual(['user', 'project'])
  })

  it('the ViewerPane memory is none by default, and can be written and read back (migration 12 / item 63)', () => {
    const columns = db.prepare(`PRAGMA table_info(threads)`).all() as { name: string }[]
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['last_viewer_uri', 'last_viewer_highlight'])
    )
    expect(db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(12)
    expect(thread.lastViewerUri).toBeNull()
    expect(thread.lastViewerHighlight).toBeNull()

    expect(store.setViewerState('thread-1', 'file:///Users/tester/work/a.cpp', 'needle')).toBe(true)
    const [reloaded] = store.listThreads()
    expect(reloaded?.lastViewerUri).toBe('file:///Users/tester/work/a.cpp')
    expect(reloaded?.lastViewerHighlight).toBe('needle')

    // Closed (item 70) = none. If the uri is null, the search term is not kept either.
    store.setViewerState('thread-1', null, 'needle')
    expect(store.getThread('thread-1')?.lastViewerUri).toBeNull()
    expect(store.getThread('thread-1')?.lastViewerHighlight).toBeNull()
  })

  it('writing the ViewerPane memory does not move updated_at (does not change the list order)', () => {
    db.prepare(`UPDATE threads SET updated_at = 1 WHERE id = 'thread-1'`).run()
    store.setViewerState('thread-1', 'file:///Users/tester/work/a.cpp', null)
    expect(store.getThread('thread-1')?.updatedAt).toBe(1)
    // A thread with no row cannot be written to.
    expect(store.setViewerState('no-such-thread', null, null)).toBe(false)
  })

  it('per-column UPDATE keeps the ViewerPane memory (not erased by updates of other columns)', () => {
    store.setViewerState('thread-1', 'file:///Users/tester/work/b.py', 'q')
    store.setTitle('thread-1', 'Renamed')
    const reloaded = store.getThread('thread-1')
    expect(reloaded?.title).toBe('Renamed')
    expect(reloaded?.lastViewerUri).toBe('file:///Users/tester/work/b.py')
    expect(reloaded?.lastViewerHighlight).toBe('q')
  })

  it('list and update', () => {
    store.setTitle('thread-1', 'After change')
    expect(store.setUnread('thread-1', true)).toBe(true)
    // A write that does not change the value returns false (judged by the UPDATE's condition).
    expect(store.setUnread('thread-1', true)).toBe(false)
    const [reloaded] = store.listThreads()
    expect(reloaded?.title).toBe('After change')
    expect(reloaded?.unread).toBe(true)
  })

})

describe('ThreadStore — soft delete (item 64)', () => {
  function rawThread(id: string): { id: string; deleted_at: number | null } | undefined {
    return db.prepare(`SELECT id, deleted_at FROM threads WHERE id = ?`).get(id) as
      | { id: string; deleted_at: number | null }
      | undefined
  }

  it('after deletion it is not in the list and getThread is null, the row remains with deleted_at set', () => {
    expect(rawThread('thread-1')?.deleted_at).toBeNull()
    expect(store.removeThread('thread-1', 1234)).toBe(true)
    expect(store.listThreads()).toHaveLength(0)
    expect(store.getThread('thread-1')).toBeNull()
    expect(rawThread('thread-1')).toEqual({ id: 'thread-1', deleted_at: 1234 })
  })

  it('timeline and session rows are not removed (CASCADE does not run)', () => {
    store.recordSession({
      id: 'internal-1',
      threadId: 'thread-1',
      backendSessionId: 'backend-1',
      forkedFrom: null,
      backendVersion: null
    })
    store.appendEvents(thread, 'session-1', [event({ kind: 'user_text', payload: { text: 'hi' } })])
    store.removeThread('thread-1')
    const count = (table: string): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE thread_id = ?`).get('thread-1') as {
        n: number
      }).n
    expect(count('thread_events')).toBe(1)
    expect(count('sessions')).toBe(1)
  })

  it('deleting twice keeps the first time, and a nonexistent id gives false', () => {
    store.removeThread('thread-1', 1000)
    expect(store.removeThread('thread-1', 2000)).toBe(false)
    expect(rawThread('thread-1')?.deleted_at).toBe(1000)
    expect(store.removeThread('no-such-thread')).toBe(false)
  })

  it('writes neither saves nor the display memory to a deleted thread', () => {
    store.removeThread('thread-1', 1000)
    expect(store.setTitle('thread-1', 'Revived')).toBe(false)
    expect(store.setUnread('thread-1', true)).toBe(false)
    expect(store.touchLastEvent('thread-1', 5000)).toBe(false)
    expect(store.addAllowedDir('thread-1', '/Users/tester/x')).toBe(false)
    expect(store.setViewerState('thread-1', 'file:///Users/tester/work/a.py', null)).toBe(false)
    const row = db.prepare(`SELECT title, last_viewer_uri FROM threads WHERE id = ?`).get('thread-1')
    expect(row).toEqual({ title: 'Test', last_viewer_uri: null })
    expect(store.getThread('thread-1')).toBeNull()
  })

  it('also disappears from the index read paths (body, title, startup list)', () => {
    store.appendEvents(thread, 'session-1', [
      event({ id: 'ev-1', kind: 'user_text', payload: { text: 'A vanishing remark' } })
    ])
    expect(store.eventText('ev-1')?.text).toBe('A vanishing remark')
    expect(store.threadTitle('thread-1')).toBe('Test')
    expect(store.indexableEvents().map((e) => e.id)).toEqual(['ev-1'])

    store.removeThread('thread-1')
    expect(store.eventText('ev-1')).toBeNull()
    expect(store.threadTitle('thread-1')).toBeNull()
    // The list that is streamed to the index at every startup. If it stays here, search will return at the next startup.
    expect(store.indexableEvents()).toHaveLength(0)
  })

  it('TODO 863: liveEventIds / liveThreadIds do not say a deleted thread or removed row exists', () => {
    store.appendEvents(thread, 'session-1', [
      event({ id: 'ev-a', kind: 'user_text', payload: { text: 'a' } }),
      event({ id: 'ev-b', kind: 'user_text', payload: { text: 'b' } })
    ])
    // Input beyond the number of ids in one statement (200), and ids that do not exist. The order is the input order.
    const many = [...Array.from({ length: 250 }, (_, i) => `missing-${i}`), 'ev-b', 'ev-a']
    expect(store.liveEventIds(many)).toEqual(['ev-b', 'ev-a'])
    expect(store.liveEventIds([])).toEqual([])
    expect([...store.liveThreadIds()]).toEqual(['thread-1'])
    store.clearTimeline('thread-1')
    expect(store.liveEventIds(['ev-a'])).toEqual([])
    store.appendEvents(thread, 'session-1', [
      event({ id: 'ev-c', kind: 'user_text', payload: { text: 'c' } })
    ])
    store.removeThread('thread-1')
    expect(store.liveEventIds(['ev-c'])).toEqual([])
    expect(store.liveThreadIds().size).toBe(0)
    store.restoreThread('thread-1')
    expect(store.liveEventIds(['ev-c'])).toEqual(['ev-c'])
  })

  it('retention keeps applying to deleted threads too', () => {
    const days = { ...thread, retention: 'days' as const, retentionDays: 7 }
    store.setRetention('thread-1', 'days', 7)
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000
    store.appendEvents(days, 's1', [
      event({ id: 'old', ts: old, kind: 'user_text', payload: { text: 'Old' } }),
      event({ id: 'new', kind: 'user_text', payload: { text: 'New' } })
    ])
    store.removeThread('thread-1')
    expect(store.applyRetention()).toBe(1)
    const ids = (
      db.prepare(`SELECT id FROM thread_events WHERE thread_id = ?`).all('thread-1') as {
        id: string
      }[]
    ).map((row) => row.id)
    expect(ids).toEqual(['new'])
  })

  it('TODO 860: applyRetention reports the boundary of all threads that have retention (even without removed rows)', () => {
    const now = Date.now()
    store.setRetention('thread-1', 'days', 7)
    const reported: { threadId: string; before: number | null }[] = []
    // Notify even when no rows were removed: if the notice for what was removed at the previous startup never reached the index, pick it up again.
    expect(store.applyRetention(now, (threadId, before) => reported.push({ threadId, before }))).toBe(0)
    expect(reported).toEqual([{ threadId: 'thread-1', before: now - 7 * 24 * 60 * 60 * 1000 }])
    reported.length = 0
    store.setRetention('thread-1', 'none', null)
    store.applyRetention(now, (threadId, before) => reported.push({ threadId, before }))
    expect(reported).toEqual([{ threadId: 'thread-1', before: null }])
  })
})

describe('ThreadStore — restore of deleted (item 191)', () => {
  function rawThread(id: string): { id: string; deleted_at: number | null; updated_at: number } | undefined {
    return db
      .prepare(`SELECT id, deleted_at, updated_at FROM threads WHERE id = ?`)
      .get(id) as { id: string; deleted_at: number | null; updated_at: number } | undefined
  }

  it('delete → disappears from the list → appears in the deleted list → restore → returns to the list and disappears from deleted', () => {
    store.removeThread('thread-1', 1234)
    expect(store.listThreads()).toHaveLength(0)
    const deleted = store.listDeletedThreads()
    expect(deleted).toHaveLength(1)
    expect(deleted[0]).toMatchObject({ id: 'thread-1', title: 'Test', deletedAt: 1234 })

    expect(store.restoreThread('thread-1')).toBe(true)
    expect(store.listThreads().map((t) => t.id)).toEqual(['thread-1'])
    expect(store.getThread('thread-1')).not.toBeNull()
    expect(store.listDeletedThreads()).toHaveLength(0)
  })

  it('restore does not move updated_at', () => {
    const before = rawThread('thread-1')!.updated_at
    store.removeThread('thread-1')
    expect(store.restoreThread('thread-1')).toBe(true)
    expect(rawThread('thread-1')!.updated_at).toBe(before)
    expect(rawThread('thread-1')!.deleted_at).toBeNull()
  })

  it('a double restore and a nonexistent id give false, and restoring a thread that was not deleted is also false', () => {
    store.removeThread('thread-1')
    expect(store.restoreThread('thread-1')).toBe(true)
    expect(store.restoreThread('thread-1')).toBe(false)
    expect(store.restoreThread('no-such-thread')).toBe(false)

    const other = store.createThread({
      id: 'thread-2',
      title: 'Another thread',
      cwd: '/Users/tester/other',
      allowedDirs: ['/Users/tester/other'],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    expect(other.id).toBe('thread-2')
    expect(store.restoreThread('thread-2')).toBe(false)
  })

  it('the deleted list is newest deletion first', () => {
    store.createThread({
      id: 'thread-2',
      title: 'Number 2',
      cwd: '/Users/tester/two',
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    store.removeThread('thread-1', 1000)
    store.removeThread('thread-2', 2000)
    expect(store.listDeletedThreads().map((t) => t.id)).toEqual(['thread-2', 'thread-1'])
  })
})

describe('ThreadStore — what may and may not be saved', () => {
  it('does not save the content of tool_result (constraint 10)', () => {
    store.appendEvents(thread, 'session-1', [
      event({
        id: 'tr',
        kind: 'tool_result',
        payload: { toolUseId: 't1', ok: true, bytes: 4096, text: 'SECRET FILE CONTENTS' }
      })
    ])
    const raw = db.prepare(`SELECT payload FROM thread_events WHERE id = 'tr'`).get() as {
      payload: string
    }
    expect(raw.payload).not.toContain('SECRET FILE CONTENTS')
    expect(raw.payload).toContain('4096')

    const [restored] = store.readTimeline('thread-1')
    if (restored?.kind !== 'tool_result') throw new Error('wrong kind')
    // After restoring, only the length and the success flag remain. The UI draws 'omitted (N KB)'.
    expect(restored.payload.text).toBeUndefined()
    expect(restored.payload.bytes).toBe(4096)
    expect(restored.payload.ok).toBe(true)
  })

  it('does not save delta (body, thinking) (4.3.1)', () => {
    const written = store.appendEvents(thread, 'session-1', [
      event({ kind: 'assistant_delta', payload: { text: 'abc' } }),
      event({ kind: 'thinking_delta', payload: { text: 'I see' } }),
      event({ kind: 'assistant_text', payload: { text: 'abc' } })
    ])
    expect(written.written).toBe(1)
    const kinds = store.readTimeline('thread-1').map((e) => e.kind)
    expect(kinds).toEqual(['assistant_text'])
  })

  it("code-review of TODO 686: previewChanged is true only when the parent's user_text / assistant_text is written", () => {
    // A child's message (actor subagent) is not used as the list preview: previewChanged is false even though written > 0.
    const child = store.appendEvents(thread, 'session-1', [
      event({ kind: 'assistant_text', actor: 'subagent', payload: { text: 'Child remark' } })
    ])
    expect(child.written).toBe(1)
    expect(child.previewChanged).toBe(false)
    // Other kinds such as tool_use are also false.
    const tool = store.appendEvents(thread, 'session-1', [
      event({ kind: 'tool_use', payload: { toolUseId: 't1', name: 'Read', summary: 'x', input: {}, truncated: false } })
    ])
    expect(tool.written).toBe(1)
    expect(tool.previewChanged).toBe(false)
    // The parent's user_text / assistant_text are true.
    const parent = store.appendEvents(thread, 'session-1', [event({ kind: 'user_text', payload: { text: 'Parent remark' } })])
    expect(parent.written).toBe(1)
    expect(parent.previewChanged).toBe(true)
  })

  it('turn_usage remains because it is only numbers and the model name, and latestTurnUsage returns the last one (item 60)', () => {
    const usage = (id: string, cacheRead: number, actor: 'main' | 'subagent' = 'main') =>
      event({
        id,
        kind: 'turn_usage',
        actor,
        payload: { model: 'model-x', inputTokens: 2, outputTokens: 1, cacheCreationTokens: 10, cacheReadTokens: cacheRead }
      })
    expect(store.latestTurnUsage('thread-1')).toBeNull()
    const written = store.appendEvents(thread, 'session-1', [usage('u1', 100), usage('u2', 200), usage('u3', 999, 'subagent')])
    expect(written.written).toBe(3)
    // A subagent's entries are a separate context, so main's last one (u2) is returned.
    expect(store.latestTurnUsage('thread-1')).toEqual({
      model: 'model-x',
      inputTokens: 2,
      outputTokens: 1,
      cacheCreationTokens: 10,
      cacheReadTokens: 200
    })
  })

  it('a quoted value after a key, also one in a subscript, is masked before it is saved (TODO 1547 (14))', () => {
    store.appendEvents(thread, 'session-1', [
      event({ id: 'q1', kind: 'user_text', payload: { text: 'token = "SECSECSEC two" and os.environ["TOKEN"] = "SECSECSEC three"' } })
    ])
    expect(store.eventText('q1')?.text).toBe('token = "[redacted]" and os.environ["TOKEN"] = "[redacted]"')
  })

  it('the model / thinking switch (settings_changed) goes through toPersistable and remains (T7)', () => {
    const written = store.appendEvents(thread, 'session-1', [
      event({
        id: 'sc',
        kind: 'settings_changed',
        payload: { modelId: 'some-model', thinking: 'high', scope: 'message' }
      })
    ])
    expect(written.written).toBe(1)
    const restored = store.readTimeline('thread-1')[0]
    if (restored?.kind !== 'settings_changed') throw new Error('wrong kind')
    expect(restored.payload).toEqual({
      modelId: 'some-model',
      thinking: 'high',
      scope: 'message'
    })
    // Not a message body, so it is not in the index (not among the kinds in 6.1).
    expect(store.eventText('sc')).toBeNull()
  })

  it('cacheTtlMs of result (TODO 466) is only a number so it goes through toPersistable and remains, and the body (text) is dropped', () => {
    store.appendEvents(thread, 'session-1', [
      event({
        id: 'r1',
        kind: 'result',
        payload: {
          ok: true,
          subtype: 'success',
          turns: 1,
          durationMs: 1234,
          costUsd: 0,
          usage: { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 4 },
          stopReason: null,
          denials: [],
          text: 'Body of the last reply',
          cacheTtlMs: 3_600_000
        }
      })
    ])
    const restored = store.readTimeline('thread-1')[0]
    if (restored?.kind !== 'result') throw new Error('wrong kind')
    expect(restored.payload.cacheTtlMs).toBe(3_600_000)
    expect(restored.payload.text).toBeNull()
  })

  it('runs redaction before saving (also on user messages)', () => {
    store.appendEvents(thread, 'session-1', [
      event({ id: 'u', kind: 'user_text', payload: { text: 'api_key=abcd1234efgh5678 to try' } }),
      event({
        id: 'a',
        kind: 'assistant_text',
        payload: { text: 'Understood. Using Bearer abcdefghij0123456789' }
      }),
      event({
        id: 't',
        kind: 'tool_use',
        payload: {
          toolUseId: 't1',
          name: 'Bash',
          summary: 'curl -H "Authorization: Bearer sk-abc123DEF456ghi789"',
          input: { command: 'curl -H "Authorization: Bearer sk-abc123DEF456ghi789"' },
          truncated: false
        }
      })
    ])
    const rows = db.prepare(`SELECT payload FROM thread_events`).all() as { payload: string }[]
    const all = rows.map((r) => r.payload).join('\n')
    expect(all).not.toContain('abcd1234efgh5678')
    expect(all).not.toContain('abcdefghij0123456789')
    expect(all).not.toContain('sk-abc123DEF456ghi789')
    expect(all).toContain('[redacted]')
    // The context remains.
    expect(all).toContain(' to try')
  })

  it('TODO 1531: PGPASSWORD, curl -u, --password and mysqladmin -p are masked in a message, an answer and the arguments of a tool', () => {
    const command = 'PGPASSWORD="S3cret a"b psql; curl -s \\\n  -u me:"S3cret" https://a.test; login --password S3cret\\ x; mysqladmin -pS3cret ping'
    store.appendEvents(thread, 'session-1', [
      event({ id: 'u', kind: 'user_text', payload: { text: `run ${command}` } }),
      event({ id: 'a', kind: 'assistant_text', payload: { text: `I ran ${command}` } }),
      event({ id: 't', kind: 'tool_use', payload: { toolUseId: 't1', name: 'Bash', summary: command, input: { command, list: [command] }, truncated: false } })
    ])
    const rows = db.prepare(`SELECT payload FROM thread_events`).all() as { payload: string }[]
    expect(rows).toHaveLength(3)
    for (const { payload } of rows) {
      expect(payload).not.toContain('S3cret')
      expect(payload).toContain('PGPASSWORD=[redacted] psql; curl -s')
      expect(payload).toContain('login --password [redacted]; mysqladmin -p[redacted] ping')
    }
  })

  it('TODO 1544: a quoted value of password= with blanks is masked whole in a message, an answer and the arguments of a tool', () => {
    const command = `login --password="S3cret one S3cret"; x password='S3cret two S3cret' && bash -c "password=\\"S3cret S3cret\\" y"`
    store.appendEvents(thread, 'session-1', [
      event({ id: 'u', kind: 'user_text', payload: { text: `run ${command}` } }),
      event({ id: 'a', kind: 'assistant_text', payload: { text: `I ran ${command}` } }),
      event({ id: 't', kind: 'tool_use', payload: { toolUseId: 't1', name: 'Bash', summary: command, input: { command, list: [command] }, truncated: false } })
    ])
    const rows = db.prepare(`SELECT payload FROM thread_events`).all() as { payload: string }[]
    expect(rows).toHaveLength(3)
    for (const { payload } of rows) {
      expect(payload).not.toMatch(/S3cret|one|two/)
      expect(payload).toContain(`password='[redacted]' && bash -c`)
    }
  })

  it('TODO 1547: a prefixed string and one with an escaped quote are masked whole in a message, an answer and the arguments of a tool', () => {
    const command = `password = b"S3cret one S3cret"; PASSWORD=$'S3cret S3cret' x; password = 'it\\'s S3cret two' y`
    store.appendEvents(thread, 'session-1', [
      event({ id: 'u', kind: 'user_text', payload: { text: `run ${command}` } }),
      event({ id: 'a', kind: 'assistant_text', payload: { text: `I ran ${command}` } }),
      event({ id: 't', kind: 'tool_use', payload: { toolUseId: 't1', name: 'Bash', summary: command, input: { command, list: [command] }, truncated: false } })
    ])
    const rows = db.prepare(`SELECT payload FROM thread_events`).all() as { payload: string }[]
    expect(rows).toHaveLength(3)
    for (const { payload } of rows) {
      expect(payload).not.toMatch(/S3cret|one|two/)
      expect(payload).toContain(`PASSWORD=[redacted]'[redacted]' x; password = [redacted] y`)
    }
  })

  it('TODO 1547: a string of a program after another key is masked whole in a message, an answer and the arguments of a tool', () => {
    const command = `SECRET_KEY = b"S3cret one S3cret"; token=$'S3cret S3cret' x; secret = 'it\\'s S3cret two' y`
    store.appendEvents(thread, 'session-1', [
      event({ id: 'u', kind: 'user_text', payload: { text: `run ${command}` } }),
      event({ id: 'a', kind: 'assistant_text', payload: { text: `I ran ${command}` } }),
      event({ id: 't', kind: 'tool_use', payload: { toolUseId: 't1', name: 'Bash', summary: command, input: { command, list: [command] }, truncated: false } })
    ])
    const rows = db.prepare(`SELECT payload FROM thread_events`).all() as { payload: string }[]
    expect(rows).toHaveLength(3)
    for (const { payload } of rows) {
      expect(payload).not.toMatch(/S3cret|one|two/)
      expect(payload).toContain(`token=$'[redacted]' x; secret = '[redacted]' y`)
    }
  })

  it('TODO 403: does not save the child model (subagentModel) specified by the parent (runtime only)', () => {
    store.appendEvents(thread, 'session-1', [
      event({
        id: 'spawn',
        kind: 'tool_use',
        payload: {
          toolUseId: 'agent-1',
          name: 'Agent',
          summary: 'd',
          input: { description: 'd' },
          truncated: false,
          subagentModel: 'sonnet'
        }
      })
    ])
    const restored = store.readTimeline('thread-1')[0]
    if (restored?.kind !== 'tool_use') throw new Error('wrong kind')
    expect(restored.payload.toolUseId).toBe('agent-1')
    expect('subagentModel' in restored.payload).toBe(false)
  })

  it('item 93: for background work, keeps only the start and the end, and runs redaction on the description and summary', () => {
    store.appendEvents(thread, 'session-1', [
      event({
        id: 's',
        kind: 'subtask_started',
        payload: {
          taskId: 'a',
          toolUseId: 'tu-a',
          description: 'investigate with token=abcd1234efgh5678',
          subagentType: 'general-purpose',
          isSubagent: true,
          isBackgroundShell: false
        }
      }),
      event({
        id: 'p',
        kind: 'subtask_progress',
        payload: {
          taskId: 'a',
          toolUseId: 'tu-a',
          description: null,
          activity: null,
          subagentType: null,
          status: null,
          usage: { totalTokens: 1, toolUses: 1, durationMs: 1 },
          lastToolName: 'Read',
          summary: 'In progress'
        }
      }),
      event({
        id: 'f',
        kind: 'subtask_finished',
        payload: {
          taskId: 'a',
          toolUseId: 'tu-a',
          status: 'completed',
          summary: 'Got the result with Bearer abcdefghij0123456789',
          usage: { totalTokens: 100, toolUses: 3, durationMs: 900 },
          outputFile: '/tmp/tasks/a.output'
        }
      })
    ])
    const rows = db.prepare(`SELECT kind, payload FROM thread_events ORDER BY seq`).all() as {
      kind: string
      payload: string
    }[]
    expect(rows.map((r) => r.kind)).toEqual(['subtask_started', 'subtask_finished'])
    const all = rows.map((r) => r.payload).join('\n')
    expect(all).not.toContain('abcd1234efgh5678')
    expect(all).not.toContain('abcdefghij0123456789')
    expect(all).toContain('[redacted]')
    const finished = JSON.parse(rows[1]?.payload ?? '{}') as Record<string, unknown>
    expect(finished['usage']).toEqual({ totalTokens: 100, toolUses: 3, durationMs: 900 })
    expect(finished['outputFile']).toBe('/tmp/tasks/a.output')
    // Not a message body, so it is not in conversation search either.
    expect(store.eventText('s')).toBeNull()
  })

  it("writes no row at all with retention='none'", () => {
    const secret: Thread = { ...thread, retention: 'none' }
    store.setRetention('thread-1', 'none', null)
    const written = store.appendEvents(secret, 'session-1', [
      event({ kind: 'user_text', payload: { text: 'Confidential work' } })
    ])
    expect(written.written).toBe(0)
    expect(written.previewChanged).toBe(false)
    expect(store.readTimeline('thread-1')).toHaveLength(0)
  })

  it('an unknown event keeps a hint, and JSON without a body remains as is (4.6 / D-8)', () => {
    store.appendEvents(thread, 'session-1', [
      event({ id: 'x', kind: 'unknown', payload: { raw: '{"type":"future"}', hint: 'future' } })
    ])
    const [restored] = store.readTimeline('thread-1')
    if (restored?.kind !== 'unknown') throw new Error('wrong kind')
    expect(restored.payload.hint).toBe('future')
    expect(restored.payload.raw).toBe('{"type":"future"}')
  })

  it('an unknown event is saved with the fields that could carry a body dropped (review D-8, 2026-09-27)', () => {
    const raw = JSON.stringify({
      type: 'future_tool',
      tool_use_id: 't1',
      content: 'secret body text',
      nested: { result: { text: 'more secret text' }, stdout: 'stdout body', keep: 'kept' }
    })
    store.appendEvents(thread, 'session-1', [event({ id: 'x', kind: 'unknown', payload: { raw, hint: 'future_tool' } })])
    const [restored] = store.readTimeline('thread-1')
    if (restored?.kind !== 'unknown') throw new Error('wrong kind')
    expect(restored.payload.raw).not.toContain('secret body text')
    expect(restored.payload.raw).not.toContain('more secret text')
    expect(restored.payload.raw).not.toContain('stdout body')
    expect(restored.payload.raw).toContain('t1')
    expect(restored.payload.raw).toContain('kept')
    // The body must not remain in the saved raw data (`row.payload`) itself either.
    const rows = db
      .prepare(`SELECT payload FROM thread_events WHERE thread_id = 'thread-1'`)
      .all() as { payload: string }[]
    for (const row of rows) {
      expect(row.payload).not.toContain('secret body text')
    }
  })

  it('unparsable raw data is discarded without keeping the body (review D-8)', () => {
    store.appendEvents(thread, 'session-1', [
      event({ id: 'x', kind: 'unknown', payload: { raw: '{not json, "prompt": "secret"', hint: 'invalid-json' } })
    ])
    const [restored] = store.readTimeline('thread-1')
    if (restored?.kind !== 'unknown') throw new Error('wrong kind')
    expect(restored.payload.hint).toBe('invalid-json')
    expect(restored.payload.raw).toBe('')
  })

  it('overwrites the approval outcome in the same row (pending → denied)', () => {
    const base = {
      requestId: 'r1',
      toolUseId: 't1',
      toolName: 'Bash',
      summary: 'rm -rf x',
      input: { command: 'rm -rf x' },
      requestedAt: 1000
    }
    store.appendEvents(thread, 'session-1', [
      event({ id: 'p', kind: 'permission_request', payload: { ...base, decidedAt: null, outcome: { kind: 'pending' } } })
    ])
    store.appendEvents(thread, 'session-1', [
      event({
        id: 'p',
        kind: 'permission_request',
        payload: {
          ...base,
          decidedAt: 2000,
          outcome: { kind: 'denied', by: 'user', message: 'The user denied it' }
        }
      })
    ])
    const timeline = store.readTimeline('thread-1')
    expect(timeline).toHaveLength(1)
    const [item] = timeline
    if (item?.kind !== 'permission_request') throw new Error('wrong kind')
    expect(item.payload.outcome).toEqual({
      kind: 'denied',
      by: 'user',
      message: 'The user denied it'
    })
  })

  it('applies redaction to the denial order and the answer to a choice question (TODO 749)', () => {
    const base = {
      requestId: 'r2',
      toolUseId: 't2',
      toolName: 'Bash',
      summary: 'rm -rf x',
      input: { command: 'rm -rf x' },
      requestedAt: 1000
    }
    store.appendEvents(thread, 'session-1', [
      event({
        id: 'd',
        kind: 'permission_request',
        payload: {
          ...base,
          decidedAt: 2000,
          outcome: { kind: 'denied', by: 'user', message: 'Use password=hunter2 instead' }
        }
      })
    ])
    store.appendEvents(thread, 'session-1', [
      event({
        id: 'a',
        kind: 'permission_request',
        payload: {
          ...base,
          requestId: 'r3',
          toolUseId: 't3',
          decidedAt: 3000,
          outcome: { kind: 'allowed', by: 'user', answer: 'Other: PASSWORD: s3cr3t!' }
        }
      })
    ])
    const timeline = store.readTimeline('thread-1')
    const denied = timeline.find((e) => e.id === 'd')
    const allowed = timeline.find((e) => e.id === 'a')
    if (denied?.kind !== 'permission_request') throw new Error('wrong kind')
    if (allowed?.kind !== 'permission_request') throw new Error('wrong kind')
    expect(denied.payload.outcome).toMatchObject({ kind: 'denied' })
    if (denied.payload.outcome.kind !== 'denied') throw new Error('wrong outcome kind')
    expect(denied.payload.outcome.message).not.toContain('hunter2')
    expect(allowed.payload.outcome).toMatchObject({ kind: 'allowed' })
    if (allowed.payload.outcome.kind !== 'allowed') throw new Error('wrong outcome kind')
    expect(allowed.payload.outcome.answer).not.toContain('s3cr3t')
    // The body (secret) must not remain in the saved raw data either.
    const rows = db
      .prepare(`SELECT payload FROM thread_events WHERE thread_id = 'thread-1' AND id IN ('d', 'a')`)
      .all() as { payload: string }[]
    for (const row of rows) {
      expect(row.payload).not.toContain('hunter2')
      expect(row.payload).not.toContain('s3cr3t')
    }
  })
})

describe('ThreadStore — session', () => {
  it('a normal resume adds no row (spike 1: the ID does not change with --resume)', () => {
    store.recordSession({
      id: 's1',
      threadId: 'thread-1',
      backendSessionId: 'backend-abc',
      forkedFrom: null,
      backendVersion: '2.1.207'
    })
    store.recordSession({
      id: 's2',
      threadId: 'thread-1',
      backendSessionId: 'backend-abc', // Same, since it is a resume.
      forkedFrom: null,
      backendVersion: '2.1.207'
    })
    const count = db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }
    expect(count.n).toBe(1)
    expect(store.latestBackendSessionId('thread-1')).toBe('backend-abc')
  })

  it('the cumulative turn count and cost are counted on the aios side', () => {
    store.recordSession({
      id: 's1',
      threadId: 'thread-1',
      backendSessionId: 'backend-abc',
      forkedFrom: null,
      backendVersion: null
    })
    store.addTurn('backend-abc', 0.0168)
    store.addTurn('backend-abc', 0.0168)
    const totals = store.sessionTotals('thread-1')
    expect(totals.turns).toBe(2)
    expect(totals.costUsd).toBeCloseTo(0.0336, 5)
  })

  it('turns after a resume are also accumulated in the same row (the internal ID is reassigned)', () => {
    // `--resume` does not change the backend's session_id, so the row stays as one. aios's internal session ID is renewed at every launch, so it **cannot be the key**.
    store.recordSession({
      id: 'internal-1',
      threadId: 'thread-1',
      backendSessionId: 'backend-abc',
      forkedFrom: null,
      backendVersion: null
    })
    store.addTurn('backend-abc', 0.01)
    store.recordSession({
      id: 'internal-2', // The new internal ID assigned by the resume.
      threadId: 'thread-1',
      backendSessionId: 'backend-abc',
      forkedFrom: null,
      backendVersion: null
    })
    store.addTurn('backend-abc', 0.02)

    const totals = store.sessionTotals('thread-1')
    expect(totals.turns).toBe(2)
    expect(totals.costUsd).toBeCloseTo(0.03, 5)
  })
})

describe('ThreadStore — retention and bulk delete (4.3.1)', () => {
  it('drops rows older than N days', () => {
    store.setRetention('thread-1', 'days', 7)
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000
    store.appendEvents({ ...thread, retention: 'days', retentionDays: 7 }, 's1', [
      event({ id: 'old', ts: old, kind: 'user_text', payload: { text: 'Old' } }),
      event({ id: 'new', kind: 'user_text', payload: { text: 'New' } })
    ])
    store.applyRetention()
    const ids = store.readTimeline('thread-1').map((e) => e.id)
    expect(ids).toEqual(['new'])
  })

  it('deleting the whole conversation log keeps the thread', () => {
    store.appendEvents(thread, 's1', [event({ kind: 'user_text', payload: { text: 'hi' } })])
    store.clearAllTimelines()
    expect(store.readTimeline('thread-1')).toHaveLength(0)
    expect(store.getThread('thread-1')).not.toBeNull()
  })
})

describe('ThreadStore — settings', () => {
  it('the default follows the recommendation of spike 5', () => {
    const settings = store.readSettings()
    expect(settings.maxConcurrent).toBe(5)
    expect(settings.maxConcurrentCap).toBe(8)
    expect(settings.defaultRetention).toBe('forever')
  })

  it('can be saved and read back', () => {
    store.writeSettings({ ...store.readSettings(), maxConcurrent: 3 })
    expect(store.readSettings().maxConcurrent).toBe(3)
  })
})

describe('persistence of approval rules (T22 / T40, `approval.rules` of `app_settings`)', () => {
  /** Creates one 'always allow'. It goes through the Broker, so the real path is used as is. */
  async function always(
    broker: ApprovalBroker,
    toolName: string,
    input: object,
    threadId = 'thread-1'
  ): Promise<void> {
    const pending = broker.request({
      threadId,
      threadTitle: 'Test',
      toolName,
      summary: '',
      input: input as never
    })
    broker.decide(broker.list()[0]!.id, { kind: 'allow-always' })
    await pending
  }

  const STOP_ALL = { autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: [] }

  function makeBroker(target: ThreadStore = store): ApprovalBroker {
    return new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, STOP_ALL, target)
  }

  it('Always allow → takes effect with a new ThreadStore + Broker (a round trip across a restart)', async () => {
    await always(makeBroker(), 'Bash', { command: './build.sh  all' })

    // 'Restart': the ThreadStore and the Broker are rebuilt on the same DB.
    const broker = makeBroker(new ThreadStore(db, HOME))
    const rules = broker.listRules()
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({ toolName: 'Bash', command: './build.sh all' })
    expect(
      await broker.request({
        threadId: 'thread-1',
        threadTitle: 'Test',
        toolName: 'Bash',
        summary: '',
        input: { command: './build.sh all' } as never
      })
    ).toMatchObject({ by: 'rule' })
  })

  /** The point of T40. If it does not work across threads, this change means nothing. */
  it('**also takes effect in another thread** (T40: does not ask again in a new thread)', async () => {
    const broker = makeBroker()
    await always(broker, 'Bash', { command: './build.sh all' }, 'thread-1')
    store.createThread({
      id: 'thread-2',
      title: 'Other',
      cwd: '/Users/tester/work',
      allowedDirs: [],
      retention: 'forever',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    expect(
      await broker.request({
        threadId: 'thread-2',
        threadTitle: 'Other',
        toolName: 'Bash',
        summary: '',
        input: { command: './build.sh all' } as never
      })
    ).toMatchObject({ by: 'rule' })
  })

  it('the rules remain even when the thread is deleted (since it is an app-wide setting)', async () => {
    await always(makeBroker(), 'Read', { file_path: '/a' })
    expect(store.loadApprovalRules()).toHaveLength(1)
    store.removeThread('thread-1')
    expect(store.loadApprovalRules()).toHaveLength(1)
  })

  it('passes even for a request touching outside the working folder (the rules have no notion of location — T40)', async () => {
    const broker = makeBroker()
    await always(broker, 'Write', { file_path: join(HOME, 'proj', 'a.txt') })
    expect(
      await broker.request({
        threadId: 'thread-1',
        threadTitle: 'Test',
        toolName: 'Write',
        summary: '',
        input: { file_path: '/tmp/something.txt' } as never,
        cwd: join(HOME, 'proj')
      })
    ).toMatchObject({ by: 'rule' })
  })

  it('the same request after the rule exists is not queued (no room for a second row)', async () => {
    const broker = makeBroker()
    await always(broker, 'Read', { file_path: '/a' })
    // The second time, the rule matches and passes immediately, so there is no chance to press 'always allow' in the first place.
    expect(
      await broker.request({
        threadId: 'thread-1',
        threadTitle: 'Test',
        toolName: 'Read',
        summary: '',
        input: { file_path: '/b' } as never
      })
    ).toMatchObject({ by: 'rule' })
    expect(broker.listRules()).toHaveLength(1)
    expect(store.loadApprovalRules()).toHaveLength(1)
  })

  it('drops broken JSON and elements of the wrong shape', () => {
    const settings = new AppSettingsStore(db)
    settings.write('approval.rules', '{broken')
    expect(store.loadApprovalRules()).toHaveLength(0)

    settings.writeJson('approval.rules', [
      { id: 'ok', toolName: 'Read', command: null, createdAt: 1 },
      { id: '', toolName: 'Read', command: null, createdAt: 1 },
      { id: 'x', toolName: 'Read', command: null, createdAt: 'someday' },
      { id: 'y', toolName: 'Read', command: 7, createdAt: 1 },
      'just a string',
      null
    ])
    expect(store.loadApprovalRules().map((r) => r.id)).toEqual(['ok'])
  })

  it('with migration 11 the thread column is gone (only one place to keep it)', () => {
    const columns = db.prepare(`PRAGMA table_info(threads)`).all() as { name: string }[]
    expect(columns.map((c) => c.name)).not.toContain('approval_rules')
  })

  it('the default is an empty array', () => {
    expect(store.loadApprovalRules()).toEqual([])
  })
})

describe('threadCwdName (T18 / TODO 22)', () => {
  it('returns the trailing directory name', () => {
    expect(threadCwdName('/Users/tester/git/hoge', HOME)).toBe('hoge')
  })

  it('the home itself is ~', () => {
    expect(threadCwdName(HOME, HOME)).toBe('~')
    // A trailing / and case differences are folded as the same (APFS is case-insensitive by default).
    expect(threadCwdName('/Users/tester/', HOME)).toBe('~')
    expect(threadCwdName('/users/tester', HOME)).toBe('~')
  })

  it('does not mix a trailing slash into the name', () => {
    expect(threadCwdName('/Users/tester/git/hoge/', HOME)).toBe('hoge')
    expect(threadCwdName('/Users/tester/git/hoge//', HOME)).toBe('hoge')
  })

  it('scratch is an empty string, and shows neither a UUID nor a label (T19 / TODO 62)', () => {
    const id = '7a851af7-8169-4bfa-ae3a-64caa3624db4'
    expect(threadCwdName(scratchCwd(HOME, id), HOME)).toBe('')
    // A thread that chose another thread's dump is treated the same way.
    expect(threadCwdName(scratchCwd(HOME, 'ffffffff-0000-0000-0000-000000000000'), HOME)).toBe('')
    // TODO 1314: a profile's own root is a scratch root too, and the shared one stays recognised.
    expect(threadCwdName(`/tmp/ud/scratch/${id}`, HOME, '/tmp/ud/scratch')).toBe('')
    expect(threadCwdName(scratchCwd(HOME, id), HOME, '/tmp/ud/scratch')).toBe('')
    expect(threadCwdName(`/tmp/ud/scratch/${id}`, HOME)).toBe(id)
    // The root of the dump itself, two levels down, and a false prefix match are not folded.
    expect(threadCwdName('/Users/tester/aios/scratch', HOME)).toBe('scratch')
    expect(threadCwdName(`/Users/tester/aios/scratch/${id}/out`, HOME)).toBe('out')
    expect(threadCwdName('/Users/tester/aios/scratchy/hoge', HOME)).toBe('hoge')
  })

  it('an old row without a cwd is an empty string (the caller draws nothing)', () => {
    expect(threadCwdName('', HOME)).toBe('')
    expect(threadCwdName('   ', HOME)).toBe('')
  })

  it('only the root shows as / (basename becomes empty)', () => {
    expect(threadCwdName('/', HOME)).toBe('/')
  })
})

describe('ThreadStore — one list row held in columns (item 75, migration 14)', () => {
  const text = (kind: 'user_text' | 'assistant_text', body: string): AiosEvent =>
    event({ kind, payload: { text: body } } as Parameters<typeof event>[0])

  function recordOf(id: string): ThreadRecord {
    const found = store.listThreadRecords().find((r) => r.thread.id === id)
    if (found === undefined) throw new Error('not listed')
    return found
  }

  it('addTurn advances the session row and the thread row together', () => {
    store.recordSession({
      id: 's1',
      threadId: 'thread-1',
      backendSessionId: 'b1',
      forkedFrom: null,
      backendVersion: null
    })
    store.addTurn('b1', 0.01)
    store.addTurn('b1', 0.02)
    const record = recordOf('thread-1')
    expect(record.turns).toBe(2)
    expect(record.costUsd).toBeCloseTo(0.03, 5)
    // Does not disagree with the recounted breakdown.
    expect(store.sessionTotals('thread-1').turns).toBe(record.turns)
    expect(store.sessionTotals('thread-1').costUsd).toBeCloseTo(record.costUsd, 10)
    expect(record.latestBackendSessionId).toBe('b1')
    expect(store.getThreadRecord('thread-1')).toEqual(record)
  })

  it('the preview is decided by the last message and matches previewOf (a recount)', () => {
    expect(recordOf('thread-1').preview).toBeNull()
    store.appendEvents(thread, null, [text('user_text', 'Question  here\nnext line')])
    expect(recordOf('thread-1').preview).toBe('Question here next line')
    // A kind that is not a message does not move the preview.
    store.appendEvents(thread, null, [
      event({
        kind: 'tool_result',
        payload: { toolUseId: 't', ok: true, bytes: 3, text: 'x' }
      } as Parameters<typeof event>[0])
    ])
    expect(recordOf('thread-1').preview).toBe('Question here next line')
    store.appendEvents(thread, null, [text('assistant_text', 'a'.repeat(300))])
    expect(recordOf('thread-1').preview).toBe('a'.repeat(120))
    expect(recordOf('thread-1').preview).toBe(store.previewOf('thread-1'))
  })

  it('the preview is built from the text after redaction', () => {
    const secret = 'sk-ant-api03-' + 'x'.repeat(40)
    store.appendEvents(thread, null, [text('user_text', `The key is ${secret}`)])
    expect(recordOf('thread-1').preview).not.toContain(secret)
    expect(recordOf('thread-1').preview).toBe(store.previewOf('thread-1'))
  })

  it('deleting the conversation log also deletes the preview (one / all / retention)', () => {
    store.appendEvents(thread, null, [text('user_text', 'Not kept')])
    store.clearTimeline('thread-1')
    expect(recordOf('thread-1').preview).toBeNull()

    store.appendEvents(thread, null, [text('user_text', 'Not kept')])
    store.clearAllTimelines()
    expect(recordOf('thread-1').preview).toBeNull()

    // With an N-day retention, if the last message is dropped, it returns to the last one among those kept.
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    store.appendEvents(thread, null, [
      { ...text('user_text', 'Old but kept'), ts: now - 2 * day },
      { ...text('assistant_text', 'Newer but dropped'), ts: now - 10 * day }
    ])
    store.setRetention('thread-1', 'days', 5)
    store.applyRetention(now)
    expect(recordOf('thread-1').preview).toBe('Old but kept')
  })

  it("a thread with retention='none' has no preview (since no row is written)", () => {
    const none = store.createThread({
      id: 'thread-none',
      title: 'n',
      cwd: '/w',
      allowedDirs: [],
      retention: 'none',
      backend: 'agent-cli',
      modelId: null,
      thinking: null
    })
    store.appendEvents(none, null, [text('user_text', 'Not written')])
    expect(recordOf('thread-none').preview).toBeNull()
  })

  it('for an existing DB, migration 14 backfills the cumulative values and the preview once (does not fail even with a broken payload)', () => {
    const old = new Database(':memory:')
    for (const migration of MIGRATIONS.filter((m) => m.version <= 13)) old.exec(migration.up)
    old.pragma('user_version = 13')
    const insertThread = old.prepare(`
      INSERT INTO threads (id, title, cwd, allowed_dirs, retention, unread, archived,
                           setting_sources, backend, approval_strict, created_at, updated_at)
      VALUES (?, 't', '/w', '[]', 'forever', 0, 0, '["project"]', 'agent-cli', 0, 1, 1)`)
    for (const id of ['a', 'b', 'c']) insertThread.run(id)
    const insertSession = old.prepare(
      `INSERT INTO sessions (id, thread_id, backend_session_id, started_at, turns, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    insertSession.run('s1', 'a', 'b1', 1, 2, 0.5)
    insertSession.run('s2', 'a', 'b2', 2, 3, 0.25)
    const insertEvent = old.prepare(`
      INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, payload, payload_bytes)
      VALUES (?, ?, NULL, ?, 1, ?, 'main', ?, 0)`)
    insertEvent.run('e1', 'a', 1, 'user_text', JSON.stringify({ text: 'First' }))
    insertEvent.run('e2', 'a', 2, 'assistant_text', JSON.stringify({ text: 'Last  answer' }))
    insertEvent.run('e3', 'a', 3, 'tool_use', JSON.stringify({ name: 'Read' }))
    insertEvent.run('e4', 'b', 1, 'user_text', '{broken')

    expect(runMigrations(old)).toBe(MIGRATIONS[MIGRATIONS.length - 1]!.version)
    const rows = old.prepare(`SELECT id, turns, cost_usd, preview FROM threads ORDER BY id`).all()
    expect(rows).toEqual([
      { id: 'a', turns: 5, cost_usd: 0.75, preview: 'Last  answer' },
      { id: 'b', turns: 0, cost_usd: 0, preview: null },
      { id: 'c', turns: 0, cost_usd: 0, preview: null }
    ])
    // The reader normalizes it (SQL backfill cannot fold whitespace). The latest session is in started_at order.
    const migrated = new ThreadStore(old, HOME)
    expect(migrated.getThreadRecord('a')?.preview).toBe('Last answer')
    expect(migrated.getThreadRecord('a')?.latestBackendSessionId).toBe('b2')
    old.close()
  })
})
