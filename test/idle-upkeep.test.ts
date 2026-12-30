/**
 * Idle cleanup of the index process (`src/index-kernel/upkeep.ts`).
 *
 * - TODO 945: deletes the accumulated orphan FTS rows (rowids in `chunk_fts` that are not in `chunks`) in batches.
 * - TODO 946: back-fills the `lossy` mark on non-UTF-8 files that were indexed before 925 (the body is not kept, and nothing is re-indexed).
 *
 * Real SQLite (encrypted, on disk) and the real disk (`~/.aios-test/<run>/`). The model is not called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import {
  INDEX_CHUNK_CAP_CURSOR,
  INDEX_FTS_ORPHAN_CURSOR,
  INDEX_FTS_REBUILD_CURSOR,
  INDEX_LOSSY_BACKFILL_CURSOR
} from '../src/common/settings-keys.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService } from '../src/index-kernel/service.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { CAPPED_MAX_DOCS, FTS_SWEEP_BATCH, FTS_SWEEP_MAX_DELETES, IdleUpkeep, UPKEEP_DONE, type BuildAnswer } from '../src/index-kernel/upkeep.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({
  default: { subscribe: async () => ({ unsubscribe: async () => {} }) }
}))

let dbDir: string
let db: Db
let store: IndexStore
let settings: AppSettingsStore

beforeEach(() => {
  dbDir = makeTestDir('upkeep-db')
  db = new Database(join(dbDir, 'aios.db'))
  db.pragma(`key='${'e'.repeat(64)}'`)
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new IndexStore(db)
  settings = new AppSettingsStore(db)
})

afterEach(() => {
  if (db.open) db.close()
  rmSync(dbDir, { recursive: true, force: true })
})

/** One real document and its two chunks (`livewordN`). */
function liveDocument(n: number): number {
  const parent = store.ensureDirectory('/tmp/aios-upkeep', 1)
  const { id } = store.upsertFsEntry({
    parentId: parent,
    name: `live${n}.txt`,
    isDirectory: false,
    ext: 'txt',
    size: 10,
    mtimeMs: 1,
    seenAt: 1
  })
  store.replaceChunks(
    id,
    [
      { shadow: `liveword${n} alpha`, byteStart: 0, byteEnd: 5, chars: 5 },
      { shadow: `liveword${n} beta`, byteStart: 5, byteEnd: 10, chars: 5 }
    ],
    { state: 'indexed', contentHash: 'h', lang: null }
  )
  return id
}

/** Plants FTS rows for rowids that are not in `chunks` (what the range-scoped cleanup from before 923 left behind). */
function plantOrphans(rowids: readonly number[]): void {
  const insert = db.prepare(`INSERT INTO chunk_fts (rowid, text) VALUES (?, ?)`)
  db.transaction(() => {
    for (const rowid of rowids) insert.run(rowid, `ghostword orphan${rowid}`)
  })()
}

const matches = (term: string): number[] =>
  db.prepare(`SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid`).pluck().all(term) as number[]
const ftsCount = (): number => db.prepare(`SELECT COUNT(*) FROM chunk_fts`).pluck().get() as number
const chunkCount = (): number => db.prepare(`SELECT COUNT(*) FROM chunks`).pluck().get() as number

function upkeepWith(
  options: { shouldYield?: () => boolean; ftsBatch?: number; now?: () => number; answer?: (path: string) => BuildAnswer } = {}
): IdleUpkeep {
  let queue: Promise<void> = Promise.resolve()
  return new IdleUpkeep({
    store,
    settings,
    enqueue: (work) => {
      const result = queue.then(work)
      queue = result.catch(() => undefined)
      return result
    },
    shouldYield: options.shouldYield ?? (() => false),
    readGate: () => async () => true,
    buildGate: () => async (path) => options.answer?.(path) ?? 'ok',
    ftsBatch: options.ftsBatch,
    now: options.now
  })
}

describe('TODO 945: IndexStore.sweepOrphanFts', () => {
  it('TODO 945: IndexStore.sweepOrphanFts: since it is a contentless_delete table, orphans can be deleted by rowid alone without the original terms; live chunks remain', () => {
    liveDocument(1)
    plantOrphans([1_000, 1_001, 1_002])
    expect(matches('ghostword')).toEqual([1_000, 1_001, 1_002])

    const result = store.sweepOrphanFts(0, 1_000)
    expect(result.removed).toBe(3)
    expect(result.last).toBe(1_002)
    expect(matches('ghostword')).toEqual([])
    expect(matches('liveword1')).toHaveLength(2)
    expect(ftsCount()).toBe(chunkCount())
    // Nothing is left after the last one is seen.
    expect(store.sweepOrphanFts(1_002, 1_000)).toEqual({ last: null, removed: 0 })
  })

  it('TODO 945: IndexStore.sweepOrphanFts: a batch is `limit` items in ascending rowid order and does not look before `after`', () => {
    plantOrphans([10, 20, 30, 40])
    expect(store.sweepOrphanFts(15, 2)).toEqual({ last: 30, removed: 2 })
    expect(matches('ghostword')).toEqual([10, 40])
  })
})

describe('TODO 945: IdleUpkeep orphan FTS row sweep', () => {
  it('cuts a step by the time budget, puts progress in app_settings, and once done never runs again via UPKEEP_DONE', async () => {
    liveDocument(1)
    liveDocument(2)
    plantOrphans(Array.from({ length: 30 }, (_, i) => 5_000 + i))
    // Each time a batch is looked at, the clock exceeds the budget (50 ms), so it is one batch per step.
    let clock = 0
    const upkeep = upkeepWith({ ftsBatch: 10, now: () => (clock += 100) })

    await upkeep.step()
    const cursor = settings.readTyped(INDEX_FTS_ORPHAN_CURSOR)
    expect(cursor).not.toBeNull()
    expect(cursor).toBeGreaterThan(0)
    expect(upkeep.finished()).toBe(false)
    expect(matches('ghostword').length).toBeGreaterThan(0)

    for (let i = 0; i < 20 && !upkeep.finished(); i += 1) await upkeep.step()
    expect(upkeep.finished()).toBe(true)
    expect(settings.readTyped(INDEX_FTS_ORPHAN_CURSOR)).toBe(UPKEEP_DONE)
    expect(matches('ghostword')).toEqual([])
    expect(matches('liveword1')).toHaveLength(2)
    expect(matches('liveword2')).toHaveLength(2)

    // The next launch (a new instance) only reads the key and does not touch the index.
    plantOrphans([9_000])
    const sweep = vi.spyOn(store, 'sweepOrphanFts')
    const next = upkeepWith()
    await next.step()
    await next.step() // The second step is the rebuild of TODO 965 (there are no documents to rebuild here), and it does not touch FTS.
    expect(sweep).not.toHaveBeenCalled()
    expect(matches('ghostword')).toEqual([9_000])
  })

  it('the number deleted in one step is bounded by FTS_SWEEP_MAX_DELETES (keeps the deletemerge rewrite inside the COMMIT small)', async () => {
    plantOrphans(Array.from({ length: 1_000 }, (_, i) => 100 + i))
    // The clock does not advance, so it is not cut off by the time budget.
    const upkeep = upkeepWith({ now: () => 0 })
    await upkeep.step()
    const left = matches('ghostword').length
    expect(1_000 - left).toBeGreaterThanOrEqual(FTS_SWEEP_MAX_DELETES)
    expect(1_000 - left).toBeLessThan(FTS_SWEEP_MAX_DELETES + FTS_SWEEP_BATCH)
  })

  it('a restart continues from the saved progress (rowids seen before are not revisited)', async () => {
    plantOrphans([100, 200, 300])
    settings.writeTyped(INDEX_FTS_ORPHAN_CURSOR, 150)
    const upkeep = upkeepWith()
    await upkeep.step()
    expect(settings.readTyped(INDEX_FTS_ORPHAN_CURSOR)).toBe(UPKEEP_DONE)
    expect(matches('ghostword')).toEqual([100])
  })

  it('when it should yield (shutdown, building, not idle) it does not touch the DB', async () => {
    plantOrphans([100])
    const sweep = vi.spyOn(store, 'sweepOrphanFts')
    const upkeep = upkeepWith({ shouldYield: () => true })
    await upkeep.step()
    expect(sweep).not.toHaveBeenCalled()
    expect(settings.readTyped(INDEX_FTS_ORPHAN_CURSOR)).toBeNull()
    expect(upkeep.finished()).toBe(false)
  })
})

describe("TODO 945: from IndexService's idle tick", () => {
  function manualTimer(): { schedule: (fn: () => void, ms: number) => () => void; fire: () => void } {
    let fns: (() => void)[] = []
    return {
      schedule: (fn) => {
        fns.push(fn)
        return () => {
          fns = fns.filter((f) => f !== fn)
        }
      },
      fire: () => {
        for (const fn of [...fns]) fn()
      }
    }
  }

  function service(idleSeconds: () => number, timer: ReturnType<typeof manualTimer>): IndexService {
    return new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      onStatus: () => {},
      idle: { idleSeconds, schedule: timer.schedule }
    })
  }

  it('the sweep advances on an idle (full speed) tick with nothing left, and does not advance on a busy (slow) tick', async () => {
    liveDocument(1)
    plantOrphans([7_000, 7_001])
    let idle = 1
    const timer = manualTimer()
    const index = service(() => idle, timer)
    await index.build()

    // While in operation (the slow stage): only merging, and the cleanup does not start.
    timer.fire()
    await index.idle()
    expect(matches('ghostword')).toEqual([7_000, 7_001])

    idle = 10_000
    timer.fire()
    await index.idle()
    expect(matches('ghostword')).toEqual([])
    expect(settings.readTyped(INDEX_FTS_ORPHAN_CURSOR)).toBe(UPKEEP_DONE)
    expect(matches('liveword1')).toHaveLength(2)
    await index.stop()
  }, 30_000)

  it('a tick after shutdown does not touch the DB (nothing is written to a closed DB, 12.9)', async () => {
    plantOrphans([7_000])
    const timer = manualTimer()
    const index = service(() => 10_000, timer)
    await index.build()
    const sweep = vi.spyOn(store, 'sweepOrphanFts')
    await index.stop()
    db.close()
    // Even if the function of a stopped timer remains in hand, it is called but does not touch the closed DB.
    expect(() => timer.fire()).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sweep).not.toHaveBeenCalled()
  }, 30_000)
})

describe('TODO 946: lossy backfill for indexed non-UTF-8 files', () => {
  let root: string | undefined
  let index: IndexService | undefined
  let fsIndexer: FsIndexer | undefined

  /** The first half is Shift_JIS (the hiragana letter is 0x82 0xA0, which is invalid as UTF-8); the second half is ASCII. */
  function shiftJis(): Buffer {
    const line = Buffer.concat([...Array.from({ length: 40 }, () => Buffer.from([0x82, 0xa0])), Buffer.from('\n')])
    return Buffer.concat([line, line, Buffer.from('the Laterword appears here\n')])
  }

  const metadataOf = (name: string): string | null =>
    (db.prepare(`SELECT metadata FROM documents WHERE source = 'fs' AND name = ?`).get(name) as { metadata: string | null })
      .metadata

  /** The shape of a DB indexed before 925: scanned and built, with the marks removed. */
  async function indexedWithoutMarks(): Promise<IndexService> {
    const dir = makeTestDir('upkeep-lossy')
    root = dir
    writeFileSync(join(dir, 'sjis.txt'), shiftJis())
    writeFileSync(join(dir, 'utf8.txt'), `${'日本語の本文です。\n'.repeat(50)}the Laterword\n`)
    writeFileSync(join(dir, 'later.txt'), shiftJis())
    const indexer = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, dir, [dir])
    fsIndexer = indexer
    const service = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      fsRules: () => indexer.exclusionRules,
      onStatus: () => {}
    })
    index = service
    await indexer.scan()
    await service.build()
    expect(metadataOf('sjis.txt')).toBe('{"lossy":true}')
    db.prepare(`UPDATE documents SET metadata = NULL WHERE source = 'fs'`).run()
    // Treat the cleanup of TODO 945 as already done (here only the back-fill is checked).
    settings.writeTyped(INDEX_FTS_ORPHAN_CURSOR, UPKEEP_DONE)
    // Treat the rebuild of TODO 965 as also done in the earlier launch (as soon as it is done, 946 is also marked done, so it is not run here).
    settings.writeTyped(INDEX_FTS_REBUILD_CURSOR, UPKEEP_DONE)
    return service
  }

  afterEach(async () => {
    await index?.stop()
    await fsIndexer?.stop()
    if (root !== undefined) removeTestDir(root)
    index = undefined
    fsIndexer = undefined
    root = undefined
  })

  it('marks only non-UTF-8 files, and once done UPKEEP_DONE; does not reindex', async () => {
    const service = await indexedWithoutMarks()
    // A file that changed after indexing (a different version): no mark is set (re-indexing sets it).
    writeFileSync(join(root as string, 'later.txt'), Buffer.concat([shiftJis(), Buffer.from('more\n')]))
    const chunksBefore = chunkCount()
    const replace = vi.spyOn(store, 'replaceChunks')
    const upkeep = upkeepWith()
    for (let i = 0; i < 20 && !upkeep.finished(); i += 1) await upkeep.step()
    expect(upkeep.finished()).toBe(true)
    expect(settings.readTyped(INDEX_LOSSY_BACKFILL_CURSOR)).toBe(UPKEEP_DONE)
    expect(metadataOf('sjis.txt')).toBe('{"lossy":true}')
    expect(metadataOf('utf8.txt')).toBeNull()
    expect(metadataOf('later.txt')).toBeNull()
    expect(replace).not.toHaveBeenCalled()
    expect(chunkCount()).toBe(chunksBefore)

    // Since the mark is set, the snippet is cut from the decoded string (the display path of 925).
    const result = await service.search('Laterword', 'files', {})
    const hit = result.hits.find((h) => h.title === 'sjis.txt')
    expect(hit?.snippet).toContain('Laterword')
  }, 30_000)

  it('a file refused by the read choke point (exclusion, realpath) is not read', async () => {
    await indexedWithoutMarks()
    let queue: Promise<void> = Promise.resolve()
    const asked: string[] = []
    const upkeep = new IdleUpkeep({
      store,
      settings,
      enqueue: (work) => (queue = queue.then(work)),
      shouldYield: () => false,
      readGate: () => async (path) => {
        asked.push(path)
        return false
      }
    })
    for (let i = 0; i < 20 && !upkeep.finished(); i += 1) await upkeep.step()
    expect(upkeep.finished()).toBe(true)
    expect(asked.some((path) => path.endsWith('/sjis.txt'))).toBe(true)
    expect(metadataOf('sjis.txt')).toBeNull()
  }, 30_000)

  it('if shutdown happens while reading, it does not touch the closed DB and does not save progress (12.9)', async () => {
    await indexedWithoutMarks()
    let yieldNow = false
    let release: () => void = () => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let queue: Promise<void> = Promise.resolve()
    const upkeep = new IdleUpkeep({
      store,
      settings,
      // As with `IndexService.enqueue`, work queued after the end is not run.
      enqueue: (work) => (yieldNow ? Promise.resolve() : (queue = queue.then(work))),
      shouldYield: () => yieldNow,
      readGate: () => async () => {
        await blocked
        return true
      }
    })
    const step = upkeep.step()
    await new Promise((resolve) => setTimeout(resolve, 20))
    // End: set the yield mark, and return the reads after closing the DB.
    yieldNow = true
    await index?.stop()
    await fsIndexer?.stop()
    db.close()
    release()
    await expect(step).resolves.toBeUndefined()
    expect(upkeep.finished()).toBe(false)
  }, 30_000)
})

describe('TODO 1566: documents that stopped at the old limit of 260 chunks', () => {
  let home: string
  beforeEach(() => {
    home = makeTestDir('upkeep-cap')
  })
  afterEach(() => {
    removeTestDir(home)
  })

  it('are indexed again once, and the word at the end of the file is found', async () => {
    // About 200 KB of 520 character lines: the old limit stopped at two thirds of it.
    writeFileSync(join(home, 'long.log'), `${Array.from({ length: 390 }, (_, i) => `${i} ${'x '.repeat(258)}`).join('\n')}\ntailword\n`)
    writeFileSync(join(home, 'short.md'), 'tailword in a short note\n')
    const fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, home, [home])
    const index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      fsRules: () => fs.exclusionRules,
      onStatus: () => {}
    })
    const found = async (): Promise<string[]> => (await index.search('tailword', 'files')).hits.map((hit) => hit.title).sort()
    try {
      await fs.scan()
      await index.build()
      expect(await found()).toEqual(['long.log', 'short.md'])
      const idOf = (name: string): number => db.prepare(`SELECT id FROM documents WHERE name = ?`).pluck().get(name) as number
      // The row as the old version left it: nothing after chunk 260.
      const dropped = db.prepare(`SELECT id FROM chunks WHERE document_id = ? AND seq >= 260`).pluck().all(idOf('long.log')) as number[]
      expect(dropped.length).toBeGreaterThan(50)
      for (const id of dropped) {
        db.prepare(`DELETE FROM chunk_fts WHERE rowid = ?`).run(id)
        db.prepare(`DELETE FROM chunks WHERE id = ?`).run(id)
      }
      expect(await found()).toEqual(['short.md'])
      const stateOf = (name: string): string => db.prepare(`SELECT index_state FROM documents WHERE name = ?`).pluck().get(name) as string

      const upkeep = upkeepWith()
      for (let i = 0; i < 20 && !upkeep.finished(); i += 1) await upkeep.step()
      expect(upkeep.finished()).toBe(true)
      expect(settings.readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(UPKEEP_DONE)
      expect(stateOf('long.log')).toBe('pending')
      expect(stateOf('short.md')).toBe('indexed')
      await index.build()
      expect(await found()).toEqual(['long.log', 'short.md'])

      // It has more than 260 chunks now, and the next launch leaves it alone.
      const again = upkeepWith()
      for (let i = 0; i < 20 && !again.finished(); i += 1) await again.step()
      expect(again.finished()).toBe(true)
      expect(stateOf('long.log')).toBe('indexed')
    } finally {
      await index.stop()
      await fs.stop()
    }
  })

  /** Indexed documents with exactly `chunks` chunks each. */
  function documentsOf(count: number, chunks: number): number[] {
    const parent = store.ensureDirectory('/tmp/aios-upkeep-cap', 1)
    return Array.from({ length: count }, (_, n) => {
      const { id } = store.upsertFsEntry({ parentId: parent, name: `c${chunks}-${n}.txt`, isDirectory: false, ext: 'txt', size: 10, mtimeMs: 1, seenAt: 1 })
      store.replaceChunks(id, Array.from({ length: chunks }, (_, i) => ({ shadow: 'w', byteStart: i, byteEnd: i + 1, chars: 1 })), {
        state: 'indexed',
        contentHash: 'h',
        lang: null
      })
      return id
    })
  }
  const pending = (): number[] => db.prepare(`SELECT id FROM documents WHERE index_state = 'pending' ORDER BY id`).pluck().all() as number[]
  /** Steps until the pass has moved (the earlier cleanups take a step or two when they have nothing to do). */
  async function stepUntilCapped(upkeep: IdleUpkeep): Promise<void> {
    const before = pending().length
    for (let i = 0; i < 10 && pending().length === before && !upkeep.finished(); i += 1) await upkeep.step()
  }

  it('go on in the next step and after a restart, a few documents at a time, and only those cut exactly at the old limit', async () => {
    const capped = documentsOf(CAPPED_MAX_DOCS * 2 + 3, 260)
    documentsOf(1, 259)
    documentsOf(1, 261)
    const first = upkeepWith({ now: () => 0 })
    await stepUntilCapped(first)
    expect(pending()).toEqual(capped.slice(0, CAPPED_MAX_DOCS))
    expect(settings.readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(capped[CAPPED_MAX_DOCS - 1])
    await first.step()
    expect(pending()).toEqual(capped.slice(0, CAPPED_MAX_DOCS * 2))

    const second = upkeepWith({ now: () => 0 })
    await stepUntilCapped(second)
    expect(pending()).toEqual(capped)
    for (let i = 0; i < 5 && !second.finished(); i += 1) await second.step()
    expect(settings.readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(UPKEEP_DONE)
  })

  it('one on a disk that is away is not forgotten when the app quits in the middle of the pass', async () => {
    const capped = documentsOf(CAPPED_MAX_DOCS + 5, 260)
    const first = upkeepWith({ now: () => 0, answer: (path) => (path.endsWith('/c260-0.txt') ? 'away' : 'ok') })
    await stepUntilCapped(first)
    expect(pending()).toEqual(capped.slice(1, CAPPED_MAX_DOCS + 1))
    // Quit here. The next launch can read it.
    const second = upkeepWith({ now: () => 0 })
    for (let i = 0; i < 10 && !second.finished(); i += 1) await second.step()
    expect(pending()).toEqual(capped)
    expect(settings.readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(UPKEEP_DONE)
  })
})
