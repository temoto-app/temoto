/**
 * Review of TODO 1458: a disk that does not answer (ARCHITECTURE.md 4.4.2.1). "No answer" is neither "there" nor "gone":
 * the scan goes on without that disk, nothing of it is removed, and it is tried again as soon as it answers.
 *
 * The dead network mount is a fake: `lstat` of a path in `stuck` never returns, and its synchronous version (which would hold the whole JS thread)
 * is recorded. The real `/Volumes` is not touched and `diskutil` is replaced by injection. The model is not called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, openSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { INDEX_CHUNK_CAP_CURSOR, INDEX_FTS_REBUILD_CURSOR, INDEX_LOSSY_BACKFILL_CURSOR } from '../src/common/settings-keys.js'
import { pathToUri } from '../src/common/uri.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexService } from '../src/index-kernel/service.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { UPKEEP_DONE, type IdleUpkeep } from '../src/index-kernel/upkeep.js'
import type { ScanStatus } from '../src/shared/types.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

const fake = vi.hoisted(() => ({ stuck: new Map<string, (() => void)[]>(), syncCalls: [] as string[], asyncCalls: 0 }))

vi.mock('@parcel/watcher', () => ({ default: { subscribe: async () => ({ unsubscribe: async () => {} }) } }))
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    if (fake.stuck.has(String(path))) fake.syncCalls.push(String(path))
    return (original.lstatSync as (p: string, ...r: unknown[]) => unknown)(path, ...rest)
  }) as typeof original.lstatSync
  return { ...original, lstatSync, default: { ...original, lstatSync } }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = (async (path: string, ...rest: unknown[]) => {
    const waiting = fake.stuck.get(String(path))
    if (waiting !== undefined) {
      fake.asyncCalls += 1
      await new Promise<void>((resolve) => waiting.push(resolve))
    }
    return (original.lstat as (p: string, ...r: unknown[]) => Promise<unknown>)(path, ...rest)
  }) as typeof original.lstat
  return { ...original, lstat, default: { ...original, lstat } }
})

/** Far above what the `lstat` of a healthy disk takes on a loaded machine: a test waits this long only for a disk that really hangs. */
const ANSWER_LIMIT_MS = 1_000

let base: string
let home: string
let volumesDir: string
let db: Db
let store: IndexStore
let service: FsIndexer
let probe: (path: string) => Promise<string | null>
let tick: () => void
let onStatus: ((status: ScanStatus) => void) | null

const nas = (): string => join(volumesDir, 'Nas')
const disk = (): string => join(volumesDir, 'Disk')
const has = (path: string): boolean => store.findByPath(path) !== null
const allowed = (): readonly string[] => service.exclusionRules.allowedVolumes ?? []
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
/** Fails instead of waiting for ever when the operation is stuck. */
const soon = async <T>(work: Promise<T>, ms = 15_000): Promise<T | 'stuck'> => Promise.race([work, wait(ms).then(() => 'stuck' as const)])
/** Until the volume check and the scan that run now are over (read only: no fixed wait, which a loaded machine would outlast). */
const settled = async (): Promise<void> => {
  const running = service as unknown as { volumeOps: ReadonlySet<Promise<unknown>>; scanTask: Promise<void> | null }
  while (running.volumeOps.size > 0) await Promise.allSettled([...running.volumeOps])
  await running.scanTask
}
/** Runs `during` while a scan is held in the middle of the home directory, after its start and before the volumes (`after`: once it goes on). */
const inTheMiddleOfAScan = async (during: () => Promise<void>, after: () => Promise<void> = async () => undefined): Promise<void> => {
  const held = join(home, 'held.md')
  writeFileSync(held, '# held\n')
  fake.stuck.set(held, [])
  const scan = service.rescan()
  await vi.waitFor(() => expect(fake.stuck.get(held)).toHaveLength(1), { timeout: 15_000 })
  await during()
  answerAgain(held)
  await after()
  await scan
}
const answerAgain = (path: string): void => {
  const waiting = fake.stuck.get(path) ?? []
  fake.stuck.delete(path)
  for (const resolve of waiting) resolve()
}
const runState = (root: string): string | undefined => store.latestScanRuns().find((run) => run.root === root)?.state

beforeEach(async () => {
  fake.stuck.clear()
  fake.syncCalls.length = 0
  fake.asyncCalls = 0
  base = makeTestDir('volume-no-answer')
  home = join(base, 'home')
  volumesDir = join(base, 'Volumes')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(nas(), 'docs'), { recursive: true })
  mkdirSync(disk())
  writeFileSync(join(nas(), 'docs', 'n.md'), 'sharedword on the volume\n')
  writeFileSync(join(disk(), 'd.md'), '# d\n')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new IndexStore(db)
  probe = async (path) => `UUID:${path}`
  tick = () => undefined
  onStatus = null
  service = new FsIndexer(
    db,
    { onScanStatus: (status) => onStatus?.(status), onFileChanges: () => {} },
    store,
    home,
    [home],
    { volumesDir, probeUuid: (path) => probe(path), answerLimitMs: ANSWER_LIMIT_MS },
    {
      enabled: true,
      schedule: (fn) => {
        tick = fn
        return () => undefined
      }
    }
  )
  await service.start()
  await service.setVolumeAllowed(pathToUri(nas()), true)
  await service.rescan()
  await service.setVolumeAllowed(pathToUri(disk()), true)
  await service.rescan()
  await settled()
  expect(has(join(nas(), 'docs', 'n.md'))).toBe(true)
  expect(allowed()).toHaveLength(2)
})

afterEach(async () => {
  for (const path of [...fake.stuck.keys()]) answerAgain(path)
  await service.stop()
  db.close()
  removeTestDir(base)
})

/** One round of the scheduler, with whatever it started. */
const round = async (): Promise<void> => {
  tick()
  await settled()
}

/** The volume check of one round, during a scan that is being held. */
const tickOnly = async (): Promise<void> => {
  tick()
  const { volumeOps } = service as unknown as { volumeOps: ReadonlySet<Promise<unknown>> }
  while (volumeOps.size > 0) await Promise.allSettled([...volumeOps])
}

describe('a mount whose lstat does not return', () => {
  it('a scan still walks the home directory and the other disks, keeps the rows, and catches up when it answers', async () => {
    writeFileSync(join(home, 'new.md'), '# new\n')
    writeFileSync(join(disk(), 'new.md'), '# new\n')
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    fake.stuck.set(nas(), [])
    expect(await soon(service.rescan())).toBeUndefined()
    expect(service.getScanStatus().state).toBe('done')
    expect(has(join(home, 'new.md'))).toBe(true)
    expect(has(join(disk(), 'new.md'))).toBe(true)
    expect(has(join(nas(), 'docs', 'n.md'))).toBe(true)
    expect(allowed()).toEqual([disk()])
    // The JS thread never waits for it, and the thread pool is not filled with one more stuck call per check.
    expect(fake.syncCalls).toEqual([])
    await round()
    await round()
    expect(fake.asyncCalls).toBe(1)
    expect(fake.syncCalls).toEqual([])

    // It was not walked, so it is not recorded as done, but that does not start a scan every minute either.
    expect(runState(nas())).toBe('aborted')
    expect(service.plan()).toBeNull()

    answerAgain(nas())
    // The hung call itself has to return first.
    await vi.waitFor(
      async () => {
        await round()
        expect(allowed()).toHaveLength(2)
      },
      { timeout: 15_000 }
    )
    await round()
    expect(has(join(nas(), 'docs', 'late.md'))).toBe(true)
    expect(runState(nas())).toBe('done')
  })

  it('stop() does not wait for it, nor for a slow UUID check', async () => {
    fake.stuck.set(nas(), [])
    probe = () => new Promise(() => undefined)
    void service.rescan()
    await vi.waitFor(() => expect(fake.asyncCalls).toBe(1), { timeout: 15_000 })
    expect(await soon(service.stop())).toBeUndefined()
  })

  it('a search neither waits for it on every hit nor drops its rows', async () => {
    writeFileSync(join(home, 'mine.md'), 'sharedword at home\n')
    await service.rescan()
    const index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      onStatus: () => undefined,
      fsRules: () => service.exclusionRules,
      fsAbsent: (path) => service.isAbsentVolumePath(path),
      fsAbsentRoots: () => service.absentVolumeRoots()
    })
    try {
      await index.build()
      expect((await index.search('sharedword', 'files')).hits).toHaveLength(2)
      fake.stuck.set(nas(), [])
      const found = await soon(index.search('sharedword', 'files'))
      expect(found === 'stuck' ? found : found.hits.map((hit) => hit.title)).toEqual(['mine.md'])
      expect(fake.syncCalls).toEqual([])
      await index.idle()
      expect(has(join(nas(), 'docs', 'n.md'))).toBe(true)
    } finally {
      await index.stop()
    }
  })
})

describe('a UUID check that does not answer once', () => {
  it('the next tick checks again, and the disk is walked then instead of being recorded as done', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    probe = async (path) => (path === nas() ? null : `UUID:${path}`)
    await service.scan()
    expect(allowed()).toEqual([disk()])
    expect(runState(nas())).toBe('aborted')
    probe = async (path) => `UUID:${path}`
    await round()
    expect([...allowed()].sort()).toEqual([disk(), nas()])
    await round()
    expect(has(join(nas(), 'docs', 'late.md'))).toBe(true)
  })

  it('keeps retrying at growing intervals, without asking again about the disks that are fine', async () => {
    const asked: string[] = []
    probe = async (path) => {
      asked.push(path)
      return path === nas() ? null : `UUID:${path}`
    }
    await service.scan()
    asked.length = 0
    for (let i = 0; i < 7; i += 1) await round()
    expect(asked.filter((path) => path === disk())).toEqual([])
    // Rounds 1, 3 and 7, two attempts each.
    expect(asked.filter((path) => path === nas())).toHaveLength(6)
  })

  it('a different UUID is an answer: not asked again until the mount changes', async () => {
    let asked = 0
    probe = async (path) => {
      asked += 1
      return path === nas() ? 'UUID-OTHER' : `UUID:${path}`
    }
    await service.scan()
    expect(runState(nas())).toBe('done')
    asked = 0
    await round()
    expect(asked).toBe(0)
    expect(allowed()).toEqual([disk()])
  })
})

describe('the state of a volume changes while a scan runs', () => {
  const file = (): string => join(nas(), 'docs', 'n.md')
  const off = (): string => join(base, 'Nas.off')
  const catchesUp = async (): Promise<void> => {
    for (let i = 0; i < 2; i += 1) await round()
    expect([...allowed()].sort()).toEqual([disk(), nas()])
    expect(has(join(nas(), 'docs', 'late.md'))).toBe(true)
    expect(runState(nas())).toBe('done')
  }

  it('back in force after a missing answer: the rules this scan started with exclude it, so it is left for the next one', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    probe = async (path) => (path === nas() ? null : `UUID:${path}`)
    await inTheMiddleOfAScan(async () => {
      expect(allowed()).toEqual([disk()])
      probe = async (path) => `UUID:${path}`
      await tickOnly()
      expect(allowed()).toHaveLength(2)
    })
    expect(has(file())).toBe(true)
    expect(runState(nas())).toBe('aborted')
    await catchesUp()
  })

  it('plugged back in: the same', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    renameSync(nas(), off())
    await inTheMiddleOfAScan(async () => {
      renameSync(off(), nas())
      await tickOnly()
      expect(allowed()).toHaveLength(2)
    })
    expect(has(file())).toBe(true)
    await catchesUp()
  })

  it('revoked and allowed again: the scan of the revocation does not clean up what is allowed now', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    const held = join(home, 'held.md')
    writeFileSync(held, '# held\n')
    fake.stuck.set(held, [])
    await service.setVolumeAllowed(pathToUri(nas()), false)
    await vi.waitFor(() => expect(fake.stuck.get(held)).toHaveLength(1), { timeout: 15_000 })
    await service.setVolumeAllowed(pathToUri(nas()), true)
    answerAgain(held)
    await settled()
    expect(has(file())).toBe(true)
    await catchesUp()
    // Revoked for good, its rows do go.
    await service.setVolumeAllowed(pathToUri(nas()), false)
    await settled()
    expect(has(file())).toBe(false)
    expect(has(join(disk(), 'd.md'))).toBe(true)
  })

  it('revoked before its turn and allowed again before the cleanup: the rows stay, and the next scan walks it (TODO 1482)', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    // Away when the scan takes its rules, so they exclude it.
    renameSync(nas(), off())
    // On the disk walked after it (the order of the settings), so its turn is over when the scan is held here.
    const held = join(disk(), 'held.md')
    writeFileSync(held, '# held\n')
    fake.stuck.set(held, [])
    await inTheMiddleOfAScan(async () => {
      renameSync(off(), nas())
      await service.setVolumeAllowed(pathToUri(nas()), false)
    }, async () => {
      await vi.waitFor(() => expect(fake.stuck.get(held)).toHaveLength(1), { timeout: 15_000 })
      await service.setVolumeAllowed(pathToUri(nas()), true)
      answerAgain(held)
    })
    await settled()
    expect(has(file())).toBe(true)
    await catchesUp()
  })

  it('revoked while the scan waits for its answer, and allowed again before the cleanup: the next scan walks it', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    const held = join(disk(), 'held.md')
    writeFileSync(held, '# held\n')
    fake.stuck.set(held, [])
    await inTheMiddleOfAScan(async () => {
      fake.stuck.set(nas(), [])
    }, async () => {
      await vi.waitFor(() => expect(fake.stuck.get(nas())).toHaveLength(1), { timeout: 15_000 })
      await service.setVolumeAllowed(pathToUri(nas()), false)
      answerAgain(nas())
      await vi.waitFor(() => expect(fake.stuck.get(held)).toHaveLength(1), { timeout: 15_000 })
      await service.setVolumeAllowed(pathToUri(nas()), true)
      answerAgain(held)
    })
    await settled()
    expect(has(file())).toBe(true)
    await catchesUp()
  })

  it('revoked before its turn and not allowed again: its rows go with the next scan', async () => {
    renameSync(nas(), off())
    await inTheMiddleOfAScan(async () => {
      renameSync(off(), nas())
      await service.setVolumeAllowed(pathToUri(nas()), false)
    })
    await settled()
    await round()
    expect(has(file())).toBe(false)
    expect(has(join(disk(), 'd.md'))).toBe(true)
    expect(service.plan()).toBeNull()
  })

  it('a home directory that is itself a mounted volume is walked without an allowance', async () => {
    const mount = join(volumesDir, 'HomeDisk')
    mkdirSync(mount)
    writeFileSync(join(mount, 'h.md'), '# h\n')
    const other = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, mount, [mount], { volumesDir, probeUuid: (path) => probe(path) })
    try {
      await other.scan({ deep: false, roots: [mount] })
      expect(has(join(mount, 'h.md'))).toBe(true)
    } finally {
      await other.stop()
    }
  })

  it('two checks at once, the first without an answer: the rules follow the last one', async () => {
    // Unplugged and plugged back in within a minute: the mount is a new one.
    renameSync(nas(), off())
    cpSync(off(), nas(), { recursive: true })
    let silent = 2
    probe = async (path) => (path === nas() && silent-- > 0 ? null : `UUID:${path}`)
    tick()
    await service.rescan()
    await settled()
    expect(silent).toBeLessThan(0)
    expect([...allowed()].sort()).toEqual([disk(), nas()])
    await service.rescan()
    expect(has(file())).toBe(true)
  })

  /** Ejected after the first batch of the volume was written: `docs` has not been opened (breadth-first). */
  const ejectedInTheMiddle = async (eject: () => void): Promise<void> => {
    for (let i = 0; i < 2_500; i += 1) writeFileSync(join(nas(), `bulk-${i}.txt`), 'x')
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    onStatus = (status) => {
      if (status.state !== 'scanning' || status.indexed < 2_000) return
      onStatus = null
      eject()
    }
    await service.rescan()
    expect(onStatus).toBeNull()
    expect(runState(nas())).toBe('aborted')
    expect(has(join(nas(), 'docs', 'late.md'))).toBe(false)
  }

  it('ejected in the middle of the walk, and still away at the next tick: walked when it is back', async () => {
    await ejectedInTheMiddle(() => renameSync(nas(), off()))
    await round()
    await round()
    expect(allowed()).toEqual([disk()])
    // Away, it does not start a scan every minute.
    expect(service.plan()).toBeNull()
    renameSync(off(), nas())
    await catchesUp()
    expect(store.subtreeIds(store.findByPath(nas()) as number)).toHaveLength(2_504)
  })

  it('left without an answer, then ejected and scanned: walked when it is back', async () => {
    writeFileSync(join(nas(), 'docs', 'late.md'), '# late\n')
    probe = async (path) => (path === nas() ? null : `UUID:${path}`)
    await service.rescan()
    expect(runState(nas())).toBe('aborted')
    probe = async (path) => `UUID:${path}`
    renameSync(nas(), off())
    await service.rescan()
    expect(has(file())).toBe(true)
    renameSync(off(), nas())
    await catchesUp()
  })

  it('a volume that was walked to its end and then ejected is not walked again just because it is back', async () => {
    renameSync(nas(), off())
    await service.rescan()
    expect(runState(nas())).toBe('done')
    renameSync(off(), nas())
    await round()
    expect(allowed()).toHaveLength(2)
    expect(service.plan()).toBeNull()
  })
})

/**
 * Review of TODO 1566 (and the same path of TODO 965): the idle cleanup puts documents back to `pending`, and the build drops the chunks of what it
 * cannot read. Such a document keeps its chunks. Only one on a disk that is away is waited for and taken up again at a later launch.
 */
describe('the idle cleanup while some files are out of reach', () => {
  const off = (): string => join(base, 'Nas.off')
  const body = (word: string): string => `${Array.from({ length: 390 }, (_, i) => `${i} ${'x '.repeat(258)}`).join('\n')}\n${word}\n`
  const settings = (): AppSettingsStore => new AppSettingsStore(db)
  const idOf = (name: string): number => db.prepare(`SELECT id FROM documents WHERE name = ?`).pluck().get(name) as number
  const stateOf = (name: string): string => db.prepare(`SELECT index_state FROM documents WHERE name = ?`).pluck().get(name) as string
  const chunksOf = (name: string): number => db.prepare(`SELECT COUNT(*) FROM chunks WHERE document_id = ?`).pluck().get(idOf(name)) as number
  const oldest = (name: string): number => db.prepare(`SELECT min(id) FROM chunks WHERE document_id = ?`).pluck().get(idOf(name)) as number
  const open: IndexService[] = []
  /** One launch of the index process. */
  const launch = (): IndexService => {
    const index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      onStatus: () => undefined,
      fsRules: () => service.exclusionRules,
      fsAbsent: (path) => service.isAbsentVolumePath(path),
      fsAbsentRoots: () => service.absentVolumeRoots()
    })
    open.push(index)
    return index
  }
  /** Runs the cleanup of this launch to its end, with the builds it asks for. */
  const cleanUp = async (index: IndexService): Promise<void> => {
    const { upkeep } = index as unknown as { upkeep: IdleUpkeep }
    for (let i = 0; i < 50 && !upkeep.finished(); i += 1) {
      await upkeep.step()
      await index.build()
    }
    expect(upkeep.finished()).toBe(true)
  }
  /** Drops what is after chunk 260: the row as the version before 1566 left it. */
  const cutAtTheOldLimit = (name: string): void => {
    const ids = db.prepare(`SELECT id FROM chunks WHERE document_id = ? AND seq >= 260`).pluck().all(idOf(name)) as number[]
    for (const id of ids) {
      db.prepare(`DELETE FROM chunk_fts WHERE rowid = ?`).run(id)
      db.prepare(`DELETE FROM chunks WHERE id = ?`).run(id)
    }
    expect(chunksOf(name)).toBe(260)
  }
  const found = async (index: IndexService, word: string): Promise<string[]> =>
    (await index.search(word, 'files')).hits.map((hit) => hit.title).sort()

  beforeEach(async () => {
    writeFileSync(join(nas(), 'docs', 'big.log'), body('tailword'))
    writeFileSync(join(home, 'big-home.log'), body('tailword'))
    await service.rescan()
    await launch().build()
    expect(chunksOf('big.log')).toBeGreaterThan(300)
  })
  afterEach(async () => {
    if (existsSync(nas())) {
      chmodSync(join(nas(), 'docs'), 0o755)
      if (existsSync(file())) chmodSync(file(), 0o644)
    }
    for (const index of open.splice(0)) await index.stop()
  })

  const file = (): string => join(nas(), 'docs', 'big.log')
  /** The version before 1566 cut every file at 260 chunks, and the terms of all of them are to be rebuilt (TODO 965 / 1152). */
  const beforeTheUpdate = (...names: string[]): number => {
    names.forEach(cutAtTheOldLimit)
    store.raiseFtsRebuildBelow()
    settings().writeTyped(INDEX_FTS_REBUILD_CURSOR, 0)
    settings().removeTyped(INDEX_LOSSY_BACKFILL_CURSOR)
    return store.ftsRebuildBelow()
  }

  /** Waiting would not bring these back as far as the cleanup can tell, unlike an ejected disk. */
  const unreadable: readonly [string, () => void][] = [
    ['evicted by the cloud storage', () => (rmSync(file()), closeSync(openSync(file(), 'w')), truncateSync(file(), 200_000))],
    ['that is gone', () => rmSync(file())],
    ['without permission', () => chmodSync(file(), 0o000)],
    ['in a folder without permission', () => chmodSync(join(nas(), 'docs'), 0o000)]
  ]
  it.each(unreadable)('a file %s keeps its chunks and does not keep the two passes from ending in one launch', async (_name, lose) => {
    const below = beforeTheUpdate('big.log', 'big-home.log')
    lose()
    const index = launch()
    const { upkeep } = index as unknown as { upkeep: IdleUpkeep }
    // Up to the end of the rebuild: a round that waits for nothing also settles the pass of TODO 946, without reading the files for it.
    for (let i = 0; i < 20 && settings().readTyped(INDEX_FTS_REBUILD_CURSOR) !== UPKEEP_DONE; i += 1) await upkeep.step()
    expect(settings().readTyped(INDEX_FTS_REBUILD_CURSOR)).toBe(UPKEEP_DONE)
    expect(settings().readTyped(INDEX_LOSSY_BACKFILL_CURSOR)).toBe(UPKEEP_DONE)
    await index.build()
    await cleanUp(index)
    expect(settings().readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(UPKEEP_DONE)
    expect([stateOf('big.log'), chunksOf('big.log')]).toEqual(['indexed', 260])
    expect(oldest('big-home.log')).toBeGreaterThan(below)
    expect(chunksOf('big-home.log')).toBeGreaterThan(300)
  })

  it('a disk that leaves while a file of it is being checked is waited for', async () => {
    beforeTheUpdate('big.log')
    // The folder has been found present, and then the file cannot be opened because the disk has gone.
    const index = launch()
    const real = service.isAbsentVolumePath.bind(service)
    let asked = 0
    vi.spyOn(service, 'isAbsentVolumePath').mockImplementation(async (path) => {
      const answer = await real(path)
      if (path === join(nas(), 'docs') && (asked += 1) === 1) renameSync(nas(), off())
      return answer
    })
    await cleanUp(index)
    expect(asked).toBeGreaterThan(0)
    expect([stateOf('big.log'), chunksOf('big.log')]).toEqual(['indexed', 260])
    expect(settings().readTyped(INDEX_FTS_REBUILD_CURSOR)).toBe(0)
    expect(settings().readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(0)
  })

  it('chunk limit (TODO 1566): a file on an ejected disk keeps its chunks, and a later launch indexes the rest', async () => {
    cutAtTheOldLimit('big.log')
    cutAtTheOldLimit('big-home.log')
    renameSync(nas(), off())
    await cleanUp(launch())
    expect([stateOf('big.log'), chunksOf('big.log')]).toEqual(['indexed', 260])
    expect(chunksOf('big-home.log')).toBeGreaterThan(300)
    expect(settings().readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(0)
    const homeChunks = db.prepare(`SELECT min(id) FROM chunks WHERE document_id = ?`).pluck().get(idOf('big-home.log'))

    renameSync(off(), nas())
    await service.rescan()
    const later = launch()
    await cleanUp(later)
    expect(await found(later, 'tailword')).toEqual(['big-home.log', 'big.log'])
    expect(settings().readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(UPKEEP_DONE)
    // What was done in the first launch is not done again.
    expect(db.prepare(`SELECT min(id) FROM chunks WHERE document_id = ?`).pluck().get(idOf('big-home.log'))).toBe(homeChunks)
  })

  it('chunk limit: a document that has exactly 260 chunks by the new rule as well is indexed again only once, while a disk stays away', async () => {
    writeFileSync(join(home, 'natural.log'), Array.from({ length: 260 }, () => 'y'.repeat(950)).join('\n'))
    await service.rescan()
    await launch().build()
    expect(chunksOf('natural.log')).toBe(260)
    cutAtTheOldLimit('big.log')
    renameSync(nas(), off())
    await cleanUp(launch())
    const once = oldest('natural.log')
    for (let i = 0; i < 2; i += 1) await cleanUp(launch())
    expect(oldest('natural.log')).toBe(once)
    expect(chunksOf('big.log')).toBe(260)

    // The one that was away is still taken up.
    renameSync(off(), nas())
    await service.rescan()
    await cleanUp(launch())
    expect(chunksOf('big.log')).toBeGreaterThan(300)
    expect(oldest('natural.log')).toBe(once)
    expect(settings().readTyped(INDEX_CHUNK_CAP_CURSOR)).toBe(UPKEEP_DONE)
  })

  it('rebuild of the terms (TODO 965 / 1152): a file on an ejected disk keeps its chunks, and a later launch rebuilds it', async () => {
    const chunks = chunksOf('big.log')
    store.raiseFtsRebuildBelow()
    const below = store.ftsRebuildBelow()
    settings().writeTyped(INDEX_FTS_REBUILD_CURSOR, 0)
    renameSync(nas(), off())
    await cleanUp(launch())
    expect([stateOf('big.log'), chunksOf('big.log')]).toEqual(['indexed', chunks])
    expect(oldest('big-home.log')).toBeGreaterThan(below)
    expect(settings().readTyped(INDEX_FTS_REBUILD_CURSOR)).toBe(0)

    renameSync(off(), nas())
    await service.rescan()
    await cleanUp(launch())
    expect([stateOf('big.log'), chunksOf('big.log')]).toEqual(['indexed', chunks])
    expect(oldest('big.log')).toBeGreaterThan(below)
    expect(settings().readTyped(INDEX_FTS_REBUILD_CURSOR)).toBe(UPKEEP_DONE)
  })
})
