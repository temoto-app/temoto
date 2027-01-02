/**
 * TODO 526 (wave 26 bundle C): physical deletion (main side) of threads that got no input and no answer for 3 minutes.
 *
 * - Pure functions and a small box (`src/main/session/abandoned.ts`): the set of per-window drafts, narrowing of the IPC values, and how candidates are picked.
 * - `ThreadStore.abandonedThreads` / `purgeAbandonedThread`: the conditions are in SQL, and the delete re-checks the same conditions at the moment of deletion.
 *   sessions / thread_events go away through `ON DELETE CASCADE`.
 * - `SessionManager.purgeAbandonedThreads`: keeps threads that an open window, a Composer draft, a non-zero setting, a finished run, or the scratch area still needs.
 *   After a delete, the index RPC (`index.removeThread`) and a full push run.
 *
 * The DB is a real in-memory one (with migrations). Neither the CLI nor the model is started (the Adapter is a minimal stub).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { ABANDONED_THREAD_TTL_MS, DEFAULT_ABANDONED_THREAD_TTL_MS } from '../src/common/settings-keys.js'
import { ThreadStore } from '../src/main/session/store.js'
import { SessionManager, type SessionManagerDeps } from '../src/main/session/manager.js'
import { ScheduledJobStore, type LaterOrigin } from '../src/main/schedule/store.js'
import { JobScheduler } from '../src/main/schedule/scheduler.js'
import { ComposerDraftRegistry, asThreadIdList, pickAbandoned } from '../src/main/session/abandoned.js'
import { scratchCwd } from '../src/main/session/scratch.js'
import type { AgentAdapter } from '../src/main/session/types.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import type { GatewayServer } from '../src/main/approval/server.js'
import type { ThreadSummary } from '../src/shared/thread.js'

const MINUTE = 60_000

describe('ComposerDraftRegistry', () => {
  it('replaces everything per window and answers has if any window holds it', () => {
    const r = new ComposerDraftRegistry()
    r.report(1, ['a', 'b'])
    r.report(2, ['c'])
    expect(r.has('a')).toBe(true)
    expect(r.has('c')).toBe(true)
    r.report(1, ['b'])
    expect(r.has('a')).toBe(false)
    expect(r.has('b')).toBe(true)
    r.report(2, [])
    expect(r.has('c')).toBe(false)
  })
  it("forgets a window's entries when the window closes", () => {
    const r = new ComposerDraftRegistry()
    r.report(1, ['a'])
    r.report(2, ['a'])
    r.close(1)
    expect(r.has('a')).toBe(true)
    r.close(2)
    expect(r.has('a')).toBe(false)
  })
})

describe('asThreadIdList', () => {
  it('keeps only the strings of an array', () => {
    expect(asThreadIdList(['a', 1, '', null, 'b', 'x'.repeat(201)])).toEqual(['a', 'b'])
    expect(asThreadIdList('a')).toEqual([])
    expect(asThreadIdList(undefined)).toEqual([])
    expect(asThreadIdList(['a', 'b', 'c'], 2)).toEqual(['a', 'b'])
  })
})

describe('pickAbandoned', () => {
  const candidates = [
    { id: 'old', createdAt: 0 },
    { id: 'edge', createdAt: 7 * MINUTE },
    { id: 'new', createdAt: 9 * MINUTE }
  ]
  it('only rows at least ttl old and not protected', () => {
    expect(pickAbandoned(candidates, 10 * MINUTE, 3 * MINUTE, () => false)).toEqual(['old', 'edge'])
    expect(pickAbandoned(candidates, 10 * MINUTE, 3 * MINUTE, (id) => id === 'old')).toEqual(['edge'])
  })
  it('deletes nothing when ttl is 0 or less or NaN', () => {
    expect(pickAbandoned(candidates, 10 * MINUTE, 0, () => false)).toEqual([])
    expect(pickAbandoned(candidates, 10 * MINUTE, -1, () => false)).toEqual([])
    expect(pickAbandoned(candidates, 10 * MINUTE, Number.NaN, () => false)).toEqual([])
  })
})

let db: Db

function openDb(): Db {
  const d = new Database(':memory:')
  d.pragma('foreign_keys = ON')
  runMigrations(d)
  return d
}

function create(
  store: ThreadStore,
  id: string,
  extra: Partial<Parameters<ThreadStore['createThread']>[0]> = {},
  cwd = '/Users/tester/work'
): void {
  store.createThread({
    id,
    title: '',
    titleAuto: true,
    cwd,
    allowedDirs: [cwd],
    retention: 'forever',
    backend: 'fake',
    modelId: null,
    thinking: null,
    ...extra
  })
}

describe('ThreadStore: abandoned threads (TODO 526)', () => {
  let store: ThreadStore
  beforeEach(() => {
    db = openDb()
    store = new ThreadStore(db, '/Users/tester')
  })
  afterEach(() => db.close())

  const future = (): number => Date.now() + MINUTE

  it('only rows with a provisional title and no send or reply are candidates, and rows created after the cutoff are excluded', () => {
    create(store, 'plain')
    create(store, 'named', { title: 'Name', titleAuto: false })
    create(store, 'scheduled', { scheduleJobId: 'job-1' })
    create(store, 'forked', {
      forkOrigin: { threadId: 'x', title: 'x', eventId: 'e', backendSessionId: null, responseId: null } as never
    })
    create(store, 'sent')
    store.touchLastEvent('sent', Date.now())
    create(store, 'deleted')
    store.removeThread('deleted')
    expect(store.abandonedThreads(future()).map((t) => t.id)).toEqual(['plain'])
    expect(store.abandonedThreads(Date.now() - MINUTE)).toEqual([])
  })

  it('a row with events or a session is not a candidate (a double check independent of the retention setting)', () => {
    create(store, 'with-session')
    store.recordSession({ id: 's1', threadId: 'with-session', backendSessionId: 'b1', forkedFrom: null, backendVersion: null })
    create(store, 'with-event')
    db.prepare(
      `INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, parent_tool_use_id, payload, payload_bytes)
       VALUES ('e1', 'with-event', NULL, 1, 1, 'user_text', 'main', NULL, '{"text":"x"}', 12)`
    ).run()
    expect(store.abandonedThreads(future())).toEqual([])
  })

  it('purge physically deletes rows and they do not appear in the deleted list; a row that no longer matches at deletion time is kept', () => {
    create(store, 'a')
    create(store, 'b')
    const cutoff = future()
    // A send came in after the candidates were read.
    store.touchLastEvent('b', Date.now())
    expect(store.purgeAbandonedThread('a', cutoff)).toBe(true)
    expect(store.purgeAbandonedThread('b', cutoff)).toBe(false)
    expect(store.getThread('a')).toBeNull()
    expect(store.listDeletedThreads()).toEqual([])
    expect(db.prepare(`SELECT COUNT(*) AS n FROM threads WHERE id = 'a'`).get()).toEqual({ n: 0 })
    expect(store.getThread('b')).not.toBeNull()
  })

  it('defaults to 3 minutes and can be changed through the app_settings value', () => {
    expect(store.abandonedThreadTtlMs()).toBe(DEFAULT_ABANDONED_THREAD_TTL_MS)
    expect(DEFAULT_ABANDONED_THREAD_TTL_MS).toBe(3 * MINUTE)
    new AppSettingsStore(db).writeTyped(ABANDONED_THREAD_TTL_MS, 0)
    expect(store.abandonedThreadTtlMs()).toBe(0)
  })
})

describe('SessionManager.purgeAbandonedThreads (TODO 526)', () => {
  let store: ThreadStore
  let manager: SessionManager
  let home: string
  let tombstoned: string[]
  let fullLists: (readonly ThreadSummary[])[]
  let sandboxAvailable: boolean
  let models: { id: string }[]
  let roles: Map<string, object>

  function build(): SessionManager {
    const adapter = {
      id: 'fake',
      label: 'Fake',
      transcripts: null,
      listModels: async () => models,
      getStatus: async () => ({ features: { 'os-sandbox': sandboxAvailable } }),
      supports: () => true,
      contextWindow: () => null,
      spawn: async () => {
        throw new Error('not used')
      }
    } as unknown as AgentAdapter
    const deps: SessionManagerDeps = {
      db,
      store,
      adapters: [adapter],
      fs: {
        homePath: home,
        defaultReferenceDirs: () => [],
        rulesReceived: true,
        assertAllowed: (uri: string) => fileURLToPath(uri),
        allowedInTime: async (uri: string) => {
          const path = fileURLToPath(uri)
          const found = statSync(path, { throwIfNoEntry: false })
          return { path, kind: found === undefined ? 'missing' : found.isDirectory() ? 'directory' : 'file' }
        }
      } as unknown as FsAccess,
      index: {
        removeThread: (threadId: string) => tombstoned.push(threadId),
        indexConversationEvents: () => undefined,
        scanCwd: () => undefined
      } as unknown as IndexClient,
      gateway: {} as unknown as GatewayServer,
      roles: { get: (id: string) => roles.get(id) ?? null } as unknown as NonNullable<SessionManagerDeps['roles']>,
      gatewayCommand: '/bin/false',
      gatewayConfigDir: '/tmp/aios-test-mcp',
      events: {
        onEvents: () => undefined,
        onThreadsChanged: (list) => fullLists.push(list),
        onThreadChanged: () => undefined,
        onApprovalsChanged: () => undefined,
        onAgentStatus: () => undefined
      }
    }
    return new SessionManager(deps)
  }

  beforeEach(() => {
    db = openDb()
    home = mkdtempSync(join(tmpdir(), 'aios-526-'))
    store = new ThreadStore(db, home)
    tombstoned = []
    fullLists = []
    sandboxAvailable = true
    models = []
    roles = new Map()
    manager = build()
  })
  afterEach(async () => {
    await manager.stop()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  const later = (): number => Date.now() + 4 * MINUTE

  it('deletes untouched threads older than 3 minutes and emits the index RPC and a full broadcast', () => {
    create(store, 'idle', {}, join(home, 'work'))
    expect(manager.purgeAbandonedThreads(Date.now())).toBe(0)
    expect(manager.purgeAbandonedThreads(later())).toBe(1)
    expect(store.getThread('idle')).toBeNull()
    expect(tombstoned).toEqual(['idle'])
    expect(fullLists).toHaveLength(1)
    expect(fullLists[0]?.some((s) => s.thread.id === 'idle')).toBe(false)
    // If nothing was deleted, nothing is broadcast.
    expect(manager.purgeAbandonedThreads(later())).toBe(0)
    expect(fullLists).toHaveLength(1)
  })

  it('does not delete a thread while it is open (selected) in any window; deletes it after the window closes', () => {
    create(store, 'open', {}, join(home, 'work'))
    manager.openThread('open', 7)
    expect(manager.purgeAbandonedThreads(later())).toBe(0)
    manager.closeView(7)
    expect(manager.purgeAbandonedThreads(later())).toBe(1)
  })

  it('TODO 1416: the counts behind the restart blocker are all zero when nothing is live (numbers and state names only)', () => {
    create(store, 'quiet', {}, join(home, 'work'))
    expect(manager.restartBlocker()).toBeNull()
    expect(manager.restartBlockerDetail()).toEqual({
      lives: 0,
      alive: 0,
      busyStates: '',
      pendingApprovals: 0,
      subtasks: 0,
      backgroundShells: 0,
      orphans: 0,
      restarting: 0,
      shellRuns: 0
    })
  })

  it('does not delete while the Composer has a draft', () => {
    create(store, 'drafted', {}, join(home, 'work'))
    manager.reportComposerDrafts(3, ['drafted'])
    expect(manager.purgeAbandonedThreads(later())).toBe(0)
    manager.reportComposerDrafts(3, [])
    expect(manager.purgeAbandonedThreads(later())).toBe(1)
  })

  it('TODO 1337 item 3: a viewer draft (the file on screen or one elsewhere in the table) no longer stops the idle restart; it is a draft to carry, checked per window', () => {
    expect(manager.restartBlocker()).toBeNull()
    expect(manager.hasDrafts()).toBe(false)
    // The file on screen has no draft (reportDraft is null), but the table has two from other files.
    manager.reportDraft(3, null)
    manager.reportStoredViewerDrafts(3, ['file:///Work/B.md', 'file:///Work/C.md'])
    expect(manager.restartBlocker()).toBeNull()
    expect(manager.hasDrafts()).toBe(true)
    expect([...manager.draftsOfView(3).viewerUris].sort()).toEqual(['file:///work/b.md', 'file:///work/c.md'])
    manager.reportStoredViewerDrafts(3, [])
    expect(manager.hasDrafts()).toBe(false)
    // Forget it when the window closes or is reloaded.
    manager.reportStoredViewerDrafts(4, ['file:///Work/D.md'])
    expect(manager.hasDrafts()).toBe(true)
    manager.closeView(4)
    expect(manager.hasDrafts()).toBe(false)
    expect(manager.draftsOfView(4).viewerUris.size).toBe(0)
    // The file being edited counts too (folded with the table's URIs).
    manager.reportDraft(3, 'file:///Work/A.md')
    manager.reportStoredViewerDrafts(3, ['file:///work/a.md'])
    expect(manager.hasDrafts()).toBe(true)
    expect([...manager.draftsOfView(3).viewerUris]).toEqual(['file:///work/a.md'])
    expect(manager.restartBlocker()).toBeNull()
    manager.reportDraft(3, null)
  })

  it('TODO 1361: names the files whose viewer drafts hold the restart, tells the listener on every report and close, and not after stop', () => {
    const changed = vi.fn()
    manager.onViewerDraftsChanged(changed)
    manager.reportStoredViewerDrafts(3, ['file:///Work/B.md'])
    manager.reportDraft(4, 'file:///Work/A.md')
    expect(manager.viewerDraftUris().sort()).toEqual(['file:///Work/A.md', 'file:///Work/B.md'])
    expect(changed).toHaveBeenCalledTimes(2)
    manager.closeView(4)
    expect(changed).toHaveBeenCalledTimes(3)
    expect(manager.viewerDraftUris()).toEqual(['file:///Work/B.md'])
    manager.reportStoredViewerDrafts(3, [])
    expect(manager.viewerDraftUris()).toEqual([])
    expect(manager.restartBlocker()).toBeNull()
    manager.onViewerDraftsChanged(null)
  })

  it('TODO 1333: the Composer draft does not block the idle restart (it is carried); activityBlocker never looks at drafts; the carried threads are protected from the purge', () => {
    manager.reportComposerDrafts(3, ['x'])
    expect(manager.restartBlocker()).toBeNull()
    expect(manager.activityBlocker()).toBeNull()
    expect(manager.hasDrafts()).toBe(true)
    expect([...manager.draftsOfView(3).composerThreads]).toEqual(['x'])
    manager.reportStoredViewerDrafts(3, ['file:///Work/B.md', 'file:///Work/C.md'])
    expect(manager.activityBlocker()).toBeNull()
    manager.reportStoredViewerDrafts(3, [])
    manager.reportComposerDrafts(3, [])
    // The carried threads are protected from the purge until released.
    create(store, 'carried', {}, join(home, 'work'))
    const release = manager.holdCarriedComposerDrafts(['carried'])
    expect(manager.purgeAbandonedThreads(later())).toBe(0)
    release()
    expect(manager.purgeAbandonedThreads(later())).toBe(1)
  })

  it('does not delete when the scratch directory already exists (leaves the contents to sweepScratch / manual deletion)', () => {
    create(store, 'scratchy', {}, scratchCwd(home, 'scratchy'))
    create(store, 'scratch-none', {}, scratchCwd(home, 'scratch-none'))
    mkdirSync(scratchCwd(home, 'scratchy'), { recursive: true })
    expect(manager.purgeAbandonedThreads(later())).toBe(1)
    expect(store.getThread('scratchy')).not.toBeNull()
    expect(store.getThread('scratch-none')).toBeNull()
  })

  it('does not delete when the setting is 0', async () => {
    await manager.stop()
    new AppSettingsStore(db).writeTyped(ABANDONED_THREAD_TTL_MS, 0)
    manager = build()
    create(store, 'keep', {}, join(home, 'work'))
    expect(manager.purgeAbandonedThreads(later())).toBe(0)
    expect(store.getThread('keep')).not.toBeNull()
  })

  it('does not touch the DB after shutdown (12.9)', async () => {
    create(store, 'late', {}, join(home, 'work'))
    await manager.stop()
    expect(manager.purgeAbandonedThreads(later())).toBe(0)
    expect(store.getThread('late')).not.toBeNull()
  })

  describe('TODO 1573: a conversation that holds a "send later"', () => {
    const SECOND = 1_000
    let clock: number
    let sent: string[]
    let jobs: ScheduledJobStore
    let scheduler: JobScheduler

    /** The same wiring as `index.ts`; only the send itself is a recorder that fails like `SessionManager.send` on a missing conversation. */
    function schedule(): JobScheduler {
      return new JobScheduler(
        jobs,
        {
          run: async () => 'unused',
          resume: async () => undefined,
          sendLater: async (threadId, text) => {
            if (store.getThread(threadId) === null) throw new Error('thread not found')
            store.touchLastEvent(threadId, clock)
            sent.push(text)
          },
          isThreadInterrupted: () => false,
          isThreadBusy: () => false,
          hasRoom: () => true,
          laterThreads: manager.laterThreads
        },
        { autoRun: true, now: () => clock, schedule: () => () => undefined }
      )
    }

    const settle = async (): Promise<void> => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
    }

    beforeEach(() => {
      clock = Date.now()
      sent = []
      jobs = new ScheduledJobStore(db)
      scheduler = schedule()
    })

    it('created -> reserved -> more than 3 minutes -> purge -> its time: the conversation is still there and the message is sent', async () => {
      create(store, 'reserved', {}, join(home, 'work'))
      const at = clock + 180 * MINUTE
      clock += 9 * SECOND
      scheduler.reserveLater('reserved', { text: 'start the work', attachments: [], at })
      clock += 4 * MINUTE
      expect(manager.purgeAbandonedThreads(clock)).toBe(0)
      expect(store.getThread('reserved')).not.toBeNull()
      clock = at + SECOND
      scheduler.tick()
      await settle()
      expect(sent).toEqual(['start the work'])
      expect(scheduler.overview().laterSends).toEqual([])
    })

    it('a reservation that could not be sent keeps the conversation too; cancelled or put back, the empty conversation is deleted as before', () => {
      for (const id of ['failed', 'cancelled', 'taken']) create(store, id, {}, join(home, 'work'))
      const at = clock + 60 * MINUTE
      const reserve = (id: string): string => scheduler.reserveLater(id, { text: id, attachments: [], at }).id
      const failed = reserve('failed')
      jobs.disable(failed, clock)
      jobs.recordResult(failed, 'failed', null, 'x')
      const cancelled = reserve('cancelled')
      const taken = reserve('taken')
      expect(manager.purgeAbandonedThreads(later())).toBe(0)
      scheduler.remove(cancelled)
      expect(scheduler.takeLater(taken)?.text).toBe('taken')
      expect(manager.purgeAbandonedThreads(later())).toBe(2)
      expect(store.getThread('failed')).not.toBeNull()
      scheduler.remove(failed)
      expect(manager.purgeAbandonedThreads(later())).toBe(1)
    })

    it('a reservation made between reading the candidates and deleting keeps the row; a broken reservation row breaks nothing', () => {
      create(store, 'raced', {}, join(home, 'work'))
      create(store, 'plain', {}, join(home, 'work'))
      db.prepare(
        `INSERT INTO scheduled_jobs (id, name, enabled, kind, spec, action, anchor_at, created_at, updated_at) VALUES ('b', 'b', 1, 'later', '{', '{', 0, 0, 0)`
      ).run()
      const cutoff = clock + MINUTE
      expect(store.abandonedThreads(cutoff).map((t) => t.id).sort()).toEqual(['plain', 'raced'])
      scheduler.reserveLater('raced', { text: 'x', attachments: [], at: clock + MINUTE })
      expect(store.purgeAbandonedThread('raced', cutoff)).toBe(false)
      expect(store.purgeAbandonedThread('plain', cutoff)).toBe(true)
    })

    it('names a conversation without a title from the message, like a first send; cancelling takes the title back and the purge deletes it', () => {
      create(store, 'untitled', {}, join(home, 'work'))
      const title = (): string | undefined => store.getThread('untitled')?.title
      const at = clock + MINUTE
      const file = { uri: 'file:///Users/tester/a.txt', name: 'a.txt', kind: 'reference', mediaType: null, bytes: 1 } as const
      const first = scheduler.reserveLater('untitled', { text: `\n${'x'.repeat(70)}\nsecond line`, attachments: [], at }).id
      expect(title()).toBe('x'.repeat(60))
      const second = scheduler.reserveLater('untitled', { text: 'the other one', attachments: [], at }).id
      expect(title()).toBe('x'.repeat(60))
      scheduler.remove(first)
      expect(title()).toBe('the other one')
      const third = scheduler.reserveLater('untitled', { text: '', attachments: [file], at }).id
      scheduler.takeLater(second)
      expect(title()).toBe('@/Users/tester/a.txt')
      scheduler.remove(third)
      expect(title()).toBe('')
      expect(manager.purgeAbandonedThreads(later())).toBe(1)
    })

    it('the title from a reservation is redacted, gives way to the first real send, and never replaces a name given by hand', () => {
      create(store, 'a', {}, join(home, 'work'))
      create(store, 'named', { title: 'Mine', titleAuto: false }, join(home, 'work'))
      const at = clock + MINUTE
      const secret = `ghp_${'a1B2c3D4e5'.repeat(4)}`.slice(0, 40)
      scheduler.reserveLater('a', { text: `use ${secret}`, attachments: [], at })
      expect(store.getThread('a')?.title).not.toContain(secret)
      expect(store.getThread('a')?.title).toContain('use ')
      // What a send does.
      expect(store.setAutoTitle('a', 'sent first')).toBe(true)
      const other = scheduler.reserveLater('a', { text: 'later', attachments: [], at }).id
      scheduler.remove(other)
      expect(store.getThread('a')?.title).toBe('sent first')
      scheduler.remove(scheduler.reserveLater('named', { text: 'later', attachments: [], at }).id)
      expect(store.getThread('named')?.title).toBe('Mine')
      // Renamed while the reservation waits: the name stays, and so does the conversation.
      create(store, 'renamed', {}, join(home, 'work'))
      const waiting = scheduler.reserveLater('renamed', { text: 'later', attachments: [], at }).id
      manager.rename('renamed', 'By hand')
      scheduler.remove(waiting)
      expect(store.getThread('renamed')?.title).toBe('By hand')
      expect(manager.purgeAbandonedThreads(later())).toBe(0)
    })

    it('at launch, a reservation made before this version names its conversation', () => {
      create(store, 'old', {}, join(home, 'work'))
      jobs.createLater('old', 'from before', [], clock + 60 * MINUTE, clock)
      scheduler.start()
      expect(store.getThread('old')?.title).toBe('from before')
    })

    it('a conversation continued from one with a reservation title does not fix that title', async () => {
      create(store, 'source', {}, join(home, 'work'))
      const event = { id: 'e1', sessionId: '', threadId: 'source', ts: 1, actor: 'main', kind: 'user_text', payload: { text: 'hi' } } as const
      store.appendEvents(store.getThread('source')!, null, [event])
      scheduler.reserveLater('source', { text: 'the scheduled message', attachments: [], at: clock + MINUTE })
      const next = await manager.handoff('source')
      expect(next.title).toBe('')
      expect(store.setAutoTitle(next.id, 'sent')).toBe(true)
    })

    describe('whose conversation is already gone', () => {
      const AT = 60 * MINUTE
      const file = { uri: 'file:///Users/tester/a.txt', name: 'a.txt', kind: 'reference', mediaType: null, bytes: 1 } as const
      let work: string
      const all = (): readonly { id: string; title: string; cwdUri: string }[] => store.listThreads()
      /** What an older version left behind: the conversation is deleted, its reservation is not. */
      const origin = (cwd: string | null, extra: Partial<LaterOrigin> = {}): LaterOrigin => ({
        cwd,
        backend: 'fake',
        modelId: null,
        thinking: null,
        approvalStrict: false,
        osSandbox: false,
        roleId: null,
        ...extra
      })
      const lose = (id: string, from: LaterOrigin | null): string =>
        jobs.createLater(id, 'the lost message', [file], clock + AT, clock, {}, from).id
      const lineOf = async (id: string): Promise<string[]> =>
        (await manager.timeline(id)).events.map((e) => (e.kind === 'error' ? e.payload.message : e.kind))

      beforeEach(() => {
        work = join(home, 'work')
        mkdirSync(work)
      })

      it('at launch it comes back as an unread conversation in the same folder, with the line, and nothing is sent', async () => {
        const id = lose('gone', origin(work))
        scheduler.start()
        // Its time comes while the recovery is still running, and the app wakes up too.
        clock += AT + SECOND
        scheduler.tick()
        scheduler.wake()
        await settle()
        scheduler.tick()
        await settle()
        expect(sent).toEqual([])
        expect(all()).toHaveLength(1)
        const thread = store.getThread(all()[0]!.id)!
        expect(thread).toMatchObject({ title: '@/Users/tester/a.txt', unread: true })
        expect(fileURLToPath(thread.cwdUri)).toBe(work)
        expect(await lineOf(thread.id)).toEqual(['aios-reason:later-recovered'])
        const view = { id, threadId: thread.id, recovered: true, failed: true }
        expect(scheduler.overview().laterSends).toMatchObject([view])

        // Not opened before the app quits: the next launch neither sends it nor makes a second conversation, and the purge leaves it.
        await scheduler.stop()
        scheduler = schedule()
        scheduler.start()
        await settle()
        expect(all()).toHaveLength(1)
        expect(await lineOf(thread.id)).toEqual(['aios-reason:later-recovered'])
        expect(manager.purgeAbandonedThreads(later())).toBe(0)
        expect(scheduler.overview().laterSends).toMatchObject([view])

        // Handed out once; the row goes with it, and the conversation stays.
        expect(scheduler.takeLater(id)).toEqual({ text: 'the lost message', attachments: [file] })
        expect(scheduler.takeLater(id)).toBeNull()
        expect(jobs.list()).toEqual([])
        manager.reportComposerDrafts(3, [thread.id])
        expect(manager.purgeAbandonedThreads(later())).toBe(0)
        manager.reportComposerDrafts(3, [])
        expect(manager.purgeAbandonedThreads(later())).toBe(0)
        expect(store.getThread(thread.id)?.title).toBe('@/Users/tester/a.txt')
      })

      it('found only when its time comes: recovered instead of sent, and a used-up failure from an older version at the next launch', async () => {
        const due = lose('gone', origin(work))
        clock += AT + SECOND
        scheduler.tick()
        await settle()
        expect(sent).toEqual([])
        expect(all()).toHaveLength(1)
        scheduler.takeLater(due)
        const failed = lose('gone-too', origin(work))
        jobs.disable(failed, clock)
        jobs.recordResult(failed, 'failed', null, 'thread not found')
        scheduler.start()
        await settle()
        expect(all()).toHaveLength(2)
        expect(scheduler.overview().laterSends).toMatchObject([{ id: failed, recovered: true }])
      })

      it('an unknown or missing folder gives a conversation without one and says so; a scratch conversation comes back as one', async () => {
        lose('unknown', null)
        lose('removed', origin(join(home, 'removed')))
        lose('scratch', origin(null))
        scheduler.start()
        await settle()
        expect(all()).toHaveLength(3)
        for (const thread of all()) expect(fileURLToPath(thread.cwdUri)).toBe(scratchCwd(home, thread.id))
        await vi.waitFor(async () => {
          const lines: string[] = []
          for (const { id } of all()) for (const e of (await manager.timeline(id)).events) if (e.kind === 'error') lines.push(e.payload.message)
          expect(lines.sort()).toEqual(['aios-reason:later-recovered', 'aios-reason:later-recovered-no-folder', 'aios-reason:later-recovered-no-folder'])
        })
      })

      it('a reservation remembers the folder of its conversation', async () => {
        create(store, 'real', {}, work)
        scheduler.reserveLater('real', { text: 'x', attachments: [], at: clock + AT })
        db.prepare(`DELETE FROM threads WHERE id = 'real'`).run()
        scheduler.start()
        await settle()
        expect(all().map((t) => [t.title, fileURLToPath(t.cwdUri)])).toEqual([['x', work]])
      })

      it('a conversation in the deleted list is not gone: no new one is made, and restoring it brings the reservation back', async () => {
        create(store, 'trashed', {}, work)
        const id = scheduler.reserveLater('trashed', { text: 'x', attachments: [], at: clock + AT }).id
        store.removeThread('trashed')
        scheduler.start()
        await settle()
        expect(all()).toEqual([])
        store.restoreThread('trashed')
        expect(scheduler.overview().laterSends).toMatchObject([{ id, threadId: 'trashed', failed: false }])
      })

      it('the new conversation that is gone as well, unopened: the next launch makes another, and the message still comes out', async () => {
        const id = lose('gone', origin(work))
        scheduler.start()
        await settle()
        db.prepare(`DELETE FROM threads`).run()
        for (let launch = 0; launch < 2; launch += 1) {
          scheduler = schedule()
          scheduler.start()
          await settle()
          expect(all()).toHaveLength(1)
        }
        expect(fileURLToPath(all()[0]!.cwdUri)).toBe(work)
        expect(scheduler.overview().laterSends).toMatchObject([{ id, threadId: all()[0]!.id, recovered: true }])
        expect(scheduler.takeLater(id)?.text).toBe('the lost message')
      })

      it('the message, the unread mark and the line are written together or not at all', async () => {
        const id = lose('gone', origin(work))
        const write = vi.spyOn(store, 'appendEvents').mockImplementationOnce(() => {
          throw new Error('disk full')
        })
        scheduler.start()
        await settle()
        expect(write).toHaveBeenCalledTimes(1)
        expect(jobs.get(id)).toMatchObject({ enabled: true, action: { threadId: 'gone' } })
        // The empty conversation does not stay behind for the retries to pile up.
        expect(all()).toHaveLength(0)
        scheduler = schedule()
        scheduler.start()
        await settle()
        expect(all()).toHaveLength(1)
        expect(store.getThread(all()[0]!.id)?.unread).toBe(true)
        expect(await lineOf(all()[0]!.id)).toEqual(['aios-reason:later-recovered'])
      })

      it('keeps the OS sandbox, the strict mode, the Teammate and the Model of the conversation, as recorded when reserving', async () => {
        models = [{ id: 'm1' }]
        roles.set('mate', { id: 'mate', cwd: null, modelId: null, thinking: null, approvalStrict: true })
        create(store, 'kept', { osSandbox: true, approvalStrict: true, roleId: 'mate', modelId: 'm1' }, work)
        // Switched off by hand under a strict Teammate: stays off.
        create(store, 'loose', { roleId: 'mate' }, work)
        for (const id of ['kept', 'loose']) scheduler.reserveLater(id, { text: id, attachments: [], at: clock + AT })
        db.prepare(`DELETE FROM threads`).run()
        scheduler.start()
        await settle()
        const byTitle = (title: string): object | undefined => store.listThreads().find((t) => t.title === title)
        expect(byTitle('kept')).toMatchObject({ osSandbox: true, approvalStrict: true, roleId: 'mate', modelId: 'm1', backend: 'fake' })
        expect(byTitle('loose')).toMatchObject({ approvalStrict: false, roleId: 'mate' })
        expect(byTitle('loose')).not.toHaveProperty('osSandbox')
      })

      it('never opens the folder with less protection: no record means the sandbox is ON and no folder; a sandbox that is not available means no folder', async () => {
        lose('unknown', null)
        scheduler.start()
        await settle()
        const unknown = store.listThreads()[0]!
        expect(unknown).toMatchObject({ osSandbox: true })
        expect(fileURLToPath(unknown.cwdUri)).toBe(scratchCwd(home, unknown.id))
        db.prepare(`DELETE FROM scheduled_jobs`).run()
        db.prepare(`DELETE FROM threads`).run()
        sandboxAvailable = false
        // Not strict when reserved: without the sandbox it had, the conversation starts strict.
        lose('sandboxed', origin(work, { osSandbox: true, approvalStrict: false }))
        scheduler = schedule()
        scheduler.start()
        await settle()
        const thread = store.listThreads()[0]!
        expect(thread).not.toHaveProperty('osSandbox')
        expect(thread.approvalStrict).toBe(true)
        expect(fileURLToPath(thread.cwdUri)).toBe(scratchCwd(home, thread.id))
        expect(await lineOf(thread.id)).toEqual(['aios-reason:later-recovered-no-folder'])
      })

      it('its time comes and the conversation cannot be made as it was (sandboxed, and its backend, Model and Teammate gone): made at once without a folder', async () => {
        lose('gone', origin(work, { backend: 'left', modelId: 'left', roleId: 'left', approvalStrict: true, osSandbox: true }))
        clock += AT + SECOND
        scheduler.tick()
        await settle()
        expect(all()).toHaveLength(1)
        const thread = store.getThread(all()[0]!.id)!
        expect(thread).toMatchObject({ backend: 'fake', modelId: null, approvalStrict: true })
        expect(await lineOf(thread.id)).toEqual(['aios-reason:later-recovered-no-folder'])
        expect(scheduler.overview().laterSends).toMatchObject([{ threadId: thread.id, recovered: true }])
      })

      it('keeps the folder when only something else of the conversation is gone (no sandbox wanted); with a sandbox wanted the folder is given up', async () => {
        lose('gone', origin(work))
        const make = vi.spyOn(manager, 'createThread').mockRejectedValueOnce(new Error('model-not-selectable'))
        scheduler.start()
        await settle()
        expect(make).toHaveBeenCalledTimes(2)
        expect(all().map((t) => fileURLToPath(t.cwdUri))).toEqual([work])
        expect(await lineOf(all()[0]!.id)).toEqual(['aios-reason:later-recovered'])
        db.prepare(`DELETE FROM scheduled_jobs`).run()
        db.prepare(`DELETE FROM threads`).run()
        lose('boxed', origin(work, { osSandbox: true }))
        make.mockClear()
        make.mockRejectedValueOnce(new Error('model-not-selectable'))
        scheduler = schedule()
        scheduler.start()
        await settle()
        const thread = store.listThreads()[0]!
        expect(fileURLToPath(thread.cwdUri)).toBe(scratchCwd(home, thread.id))
        expect(thread).toMatchObject({ osSandbox: true })
        make.mockRestore()
      })

      it('an attachment that cannot be turned into a path does not stop the message from coming back', async () => {
        const odd = { ...file, uri: 'https://example.com/a.txt' }
        const id = jobs.createLater('gone', 'the lost message', [odd], clock + AT, clock, {}, origin(work)).id
        scheduler.start()
        await settle()
        expect(all()).toHaveLength(1)
        expect(jobs.get(id)).toMatchObject({ action: { threadId: all()[0]!.id } })
      })

      it('an old conversation with an empty working folder comes back without one, not in the root folder', async () => {
        create(store, 'blank', {}, '')
        scheduler.reserveLater('blank', { text: 'x', attachments: [], at: clock + AT })
        db.prepare(`DELETE FROM threads`).run()
        scheduler.start()
        await settle()
        expect(all().map((t) => fileURLToPath(t.cwdUri))).toEqual([scratchCwd(home, all()[0]!.id)])
      })

      it('a recovery that fails, or is cut off by a cancel or the shutdown, keeps the message whole and leaves no conversation', async () => {
        const id = lose('gone', origin(work))
        const make = vi.spyOn(manager, 'createThread').mockRejectedValue(new Error('no'))
        scheduler.start()
        await settle()
        // As it was, in the folder with the defaults, without the folder, there with the defaults.
        expect(make).toHaveBeenCalledTimes(4)
        expect(jobs.get(id)).toMatchObject({ enabled: true, action: { threadId: 'gone', text: 'the lost message' } })
        make.mockRestore()
        clock += AT + SECOND
        scheduler.tick()
        scheduler.remove(id)
        await settle()
        expect(all()).toEqual([])
        const next = lose('gone', origin(work))
        clock += AT + SECOND
        manager.beginStop()
        scheduler.tick()
        await scheduler.stop()
        expect(jobs.get(next)).toMatchObject({ enabled: true, action: { threadId: 'gone' } })
        expect(all()).toEqual([])
      })
    })
  })
})
