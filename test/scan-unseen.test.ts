/**
 * TODO 1458: a scan must not clean up what it could not see (ARCHITECTURE.md 4.4.2.1 / 6.2.2).
 *
 * - An allowed volume ejected (or swapped for another disk of the same name) while the app runs: its rows stay, and the other disk is not walked.
 * - A folder that could not be opened, or whose entries could not be examined: its rows stay, and the next incremental scan opens it again.
 *
 * The real `/Volumes` is not touched: `volumesDir` is a temporary directory and `diskutil` is replaced by injection. The model is not called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, lstatSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { pathToUri } from '../src/common/uri.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexService } from '../src/index-kernel/service.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { volumeIdentity, VolumeRegistry } from '../src/index-kernel/volumes.js'
import type { ScanStatus } from '../src/shared/types.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

let base: string
let home: string
let volumesDir: string
let db: Db
let store: IndexStore
let service: FsIndexer
let uuid: string | null
let probe: () => Promise<string | null>
let onStatus: ((status: ScanStatus) => void) | null
let rulesSent: (readonly string[])[]

const ext = (): string => join(volumesDir, 'Ext')
const off = (): string => join(base, 'Ext.off')
const has = (path: string): boolean => store.findByPath(path) !== null
const incremental = (): Promise<void> => service.scan({ deep: false, roots: [home] })
const mtimeOf = (path: string): number =>
  db.prepare(`SELECT mtime_ms FROM documents WHERE id = ?`).pluck().get(store.findByPath(path)) as number

const makeService = (): FsIndexer =>
  new FsIndexer(
    db,
    {
      onScanStatus: (status) => onStatus?.(status),
      onFileChanges: () => {},
      onRules: (allowed) => rulesSent.push(allowed)
    },
    store,
    home,
    [home],
    { volumesDir, probeUuid: () => probe() }
  )

beforeEach(() => {
  base = makeTestDir('scan-unseen')
  home = join(base, 'home')
  volumesDir = join(base, 'Volumes')
  mkdirSync(join(home, 'docs', 'secret'), { recursive: true })
  mkdirSync(volumesDir)
  writeFileSync(join(home, 'docs', 'secret', 'a.md'), '# a\n')
  writeFileSync(join(home, 'docs', 'secret', 'b.md'), '# b\n')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new IndexStore(db)
  uuid = 'UUID-1'
  probe = async () => uuid
  onStatus = null
  rulesSent = []
  service = makeService()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await service.stop()
  db.close()
  removeTestDir(base)
})

describe('TODO 1458: an allowed volume ejected or swapped while the app runs', () => {
  beforeEach(async () => {
    mkdirSync(join(ext(), 'docs'), { recursive: true })
    writeFileSync(join(ext(), 'docs', 'v.md'), 'volumeword\n')
    await service.setVolumeAllowed(pathToUri(ext()), true)
    // Joins the rescan that allowing started.
    await service.rescan()
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
  })

  /** Another disk mounted under the same name. */
  const swap = (): void => {
    renameSync(ext(), off())
    mkdirSync(join(ext(), 'private'), { recursive: true })
    writeFileSync(join(ext(), 'private', 'other.md'), '# someone else\n')
    uuid = 'UUID-2'
  }
  const swapBack = (): void => {
    rmSync(ext(), { recursive: true })
    renameSync(off(), ext())
    uuid = 'UUID-1'
  }

  it('a deep scan while it is ejected keeps the rows, and the scan after it returns brings them up to date', async () => {
    renameSync(ext(), off())
    await service.rescan()
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    expect(service.exclusionRules.allowedVolumes).toEqual([])
    expect(rulesSent.at(-1)).toEqual([])

    writeFileSync(join(off(), 'docs', 'new.md'), '# new\n')
    rmSync(join(off(), 'docs', 'v.md'))
    renameSync(off(), ext())
    await service.rescan()
    expect(has(join(ext(), 'docs', 'new.md'))).toBe(true)
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(false)
    expect(rulesSent.at(-1)).toEqual([ext()])
  })

  it('another disk with the same name is not walked, by a deep scan or by a subtree scan', async () => {
    swap()
    await expect(service.scanSubtree(join(ext(), 'private'))).resolves.toMatchObject({ state: 'skipped' })
    expect(has(join(ext(), 'private', 'other.md'))).toBe(false)
    await service.rescan()
    expect(has(join(ext(), 'private', 'other.md'))).toBe(false)
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    expect(service.listVolumes()[0]).toMatchObject({ allowed: true, uuidMismatch: true })
    swapBack()
  })

  it('swapped in the middle of the walk: nothing of the other disk is recorded and the old rows stay', async () => {
    for (let i = 0; i < 2_500; i += 1) writeFileSync(join(ext(), `bulk-${i}.txt`), 'x')
    await service.rescan()
    const before = store.subtreeIds(store.findByPath(ext()) as number).length
    onStatus = (status) => {
      // The first batch of the volume has been written. `docs` has not been opened yet (breadth-first).
      if (status.state !== 'scanning' || status.indexed < 2_000) return
      onStatus = null
      swap()
      mkdirSync(join(ext(), 'docs'))
      writeFileSync(join(ext(), 'docs', 'other.md'), '# someone else\n')
    }
    await service.rescan()
    expect(onStatus).toBeNull()
    expect(has(join(ext(), 'docs', 'other.md'))).toBe(false)
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    expect(store.subtreeIds(store.findByPath(ext()) as number)).toHaveLength(before)
    swapBack()
  })

  it.each([true, false])('ejected in the middle of a scan (deep: %s): a file deleted from a folder already recorded goes with the next incremental scan (TODO 1471)', async (deep) => {
    writeFileSync(join(ext(), 'docs', 'old.md'), '# old\n')
    for (let i = 0; i < 2_500; i += 1) writeFileSync(join(ext(), `bulk-${i}.txt`), 'x')
    await service.rescan()
    rmSync(join(ext(), 'docs', 'old.md'))
    const internals = service as unknown as { transaction(fn: () => void): void }
    const original = internals.transaction.bind(service)
    internals.transaction = (fn) => {
      original(fn)
      // The row of `docs` carries the new mtime from here on, whichever batch it was in.
      if (existsSync(ext()) && mtimeOf(join(ext(), 'docs')) === Math.round(statSync(join(ext(), 'docs')).mtimeMs)) renameSync(ext(), off())
    }
    try {
      await service.scan({ deep, roots: [ext()] })
    } finally {
      internals.transaction = original
    }
    expect(existsSync(ext())).toBe(false)
    expect(has(join(ext(), 'docs', 'old.md'))).toBe(true)
    renameSync(off(), ext())
    await service.scan({ deep: false, roots: [ext()] })
    expect(has(join(ext(), 'docs', 'old.md'))).toBe(false)
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
  })

  /** Another disk that got the same device and inode numbers (macOS reuses them): the same directory with other contents and an older creation time. */
  const swapSameNumbers = (): void => {
    const before = lstatSync(ext())
    for (const name of readdirSync(ext())) rmSync(join(ext(), name), { recursive: true })
    mkdirSync(join(ext(), 'docs'))
    writeFileSync(join(ext(), 'docs', 'other.md'), '# someone else\n')
    // Setting the mtime before the creation time moves the creation time back.
    utimesSync(ext(), new Date(1_000_000_000_000), new Date(1_000_000_000_000))
    const after = lstatSync(ext())
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
    expect(after.birthtimeMs).not.toBe(before.birthtimeMs)
    uuid = 'UUID-2'
  }

  it('a subtree scan through a link in the home directory checks the disk the link leads to', async () => {
    const link = join(home, 'link')
    symlinkSync(join(ext(), 'docs'), link)
    await expect(service.scanSubtree(link)).resolves.toMatchObject({ state: 'done' })
    swapSameNumbers()
    await expect(service.scanSubtree(link)).resolves.toMatchObject({ state: 'skipped' })
    expect(has(join(ext(), 'docs', 'other.md'))).toBe(false)
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    expect(service.listVolumes()[0]).toMatchObject({ uuidMismatch: true })
  })

  it('swapped while a subtree scan walks: nothing of the other disk is recorded and the old rows stay', async () => {
    const docs = join(ext(), 'docs')
    mkdirSync(join(docs, 'deep'))
    writeFileSync(join(docs, 'deep', 'kept.md'), '# kept\n')
    for (let i = 0; i < 1_200; i += 1) writeFileSync(join(docs, `bulk-${i}.txt`), 'x')
    await service.rescan()
    writeFileSync(join(docs, 'added.txt'), 'x')
    const internals = service as unknown as { transaction(fn: () => void): void }
    const original = internals.transaction.bind(service)
    let writes = 0
    internals.transaction = (fn) => {
      original(fn)
      writes += 1
      // The root row and the first batch are in. `deep` has not been opened yet (breadth-first).
      if (writes !== 2) return
      swap()
      mkdirSync(join(docs, 'deep'), { recursive: true })
      writeFileSync(join(docs, 'deep', 'other.md'), '# someone else\n')
    }
    try {
      await expect(service.scanSubtree(docs)).resolves.toMatchObject({ state: 'skipped' })
    } finally {
      internals.transaction = original
    }
    expect(writes).toBe(2)
    expect(has(join(docs, 'deep', 'other.md'))).toBe(false)
    expect(has(join(docs, 'deep', 'kept.md'))).toBe(true)
    expect(has(join(docs, 'v.md'))).toBe(true)
    swapBack()
    await expect(service.scanSubtree(docs)).resolves.toMatchObject({ state: 'done' })
    expect(has(join(docs, 'added.txt'))).toBe(true)
  })

  it('swapped between the walk and the cleanup of an incremental scan: the rows are not compared with the other disk', async () => {
    writeFileSync(join(ext(), 'docs', 'old.md'), '# old\n')
    await service.rescan()
    rmSync(join(ext(), 'docs', 'old.md'))
    const internals = service as unknown as { sweepChangedDirs(...args: unknown[]): Promise<number> }
    const original = internals.sweepChangedDirs.bind(service)
    internals.sweepChangedDirs = (...args) => {
      swap()
      mkdirSync(join(ext(), 'docs'))
      return original(...args)
    }
    try {
      await service.scan({ deep: false, roots: [ext()] })
    } finally {
      internals.sweepChangedDirs = original
    }
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    // The cleanup that was skipped is made up for once the disk is back.
    swapBack()
    await service.scan({ deep: false, roots: [ext()] })
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    expect(has(join(ext(), 'docs', 'old.md'))).toBe(false)
  })

  it('ejected while a folder of it is being listed: its rows are not removed', async () => {
    const internals = service as unknown as { presentNames(path: string): Promise<unknown> }
    const original = internals.presentNames.bind(service)
    internals.presentNames = async (path) => {
      renameSync(ext(), off())
      return original(path)
    }
    await service.listDirectory(pathToUri(join(ext(), 'docs')))
    internals.presentNames = original
    // Back before the diffs are looked at: only the listing itself could know that it had read nothing.
    renameSync(off(), ext())
    await service.enqueueChanges([])
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
  })

  it('a queued diff is not applied to a disk that was swapped in the meantime', async () => {
    swap()
    await service.enqueueChanges([
      { type: 'delete', path: join(ext(), 'docs') },
      { type: 'create', path: join(ext(), 'private') }
    ])
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    expect(has(join(ext(), 'private'))).toBe(false)
    swapBack()
  })

  it('opening a linked folder does not make rows under the link', async () => {
    symlinkSync(join(ext(), 'docs'), join(home, 'link'))
    await service.rescan()
    const listed = await service.listDirectory(pathToUri(join(home, 'link')))
    expect(listed.entries.map((entry) => entry.name)).toEqual(['v.md'])
    await service.enqueueChanges([])
    expect(has(join(home, 'link', 'v.md'))).toBe(false)
  })

  it('a UUID check that throws shuts the volume out instead of leaving the previous answer', async () => {
    probe = async () => {
      throw new Error('spawn failed')
    }
    await service.rescan()
    expect(service.exclusionRules.allowedVolumes).toEqual([])
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    probe = async () => uuid
    await service.rescan()
    expect(service.exclusionRules.allowedVolumes).toEqual([ext()])
  })

  it('the same device and inode numbers with another creation time is another disk', async () => {
    const registry = new VolumeRegistry(new AppSettingsStore(db), { volumesDir, probeUuid: async () => uuid })
    await registry.refresh()
    expect(registry.isPresent(ext())).toBe(true)
    // Ordinary writes do not change the identity.
    writeFileSync(join(ext(), 'more.md'), '# more\n')
    expect(registry.isPresent(ext())).toBe(true)
    swapSameNumbers()
    expect(registry.isPresent(ext())).toBe(false)
    expect(registry.isAbsentPath(join(ext(), 'docs', 'v.md'))).toBe(true)
    // A home directory on that disk is in scope by itself, not through the allowance.
    const atHome = new VolumeRegistry(new AppSettingsStore(db), { volumesDir, probeUuid: async () => uuid, home: join(ext(), 'me') })
    await atHome.refresh()
    expect(atHome.isAbsentPath(join(ext(), 'me', 'a.md'))).toBe(false)
    expect(atHome.isAbsentPath(join(ext(), 'docs', 'v.md'))).toBe(true)
  })

  it('the periodic check follows an eject and a return without a scan', async () => {
    const check = (): Promise<void> => (service as unknown as { checkVolumes(): Promise<void> }).checkVolumes()
    const sent = rulesSent.length
    await check()
    expect(rulesSent).toHaveLength(sent)
    renameSync(ext(), off())
    await check()
    expect(rulesSent.at(-1)).toEqual([])
    renameSync(off(), ext())
    await check()
    expect(rulesSent.at(-1)).toEqual([ext()])
    expect(rulesSent).toHaveLength(sent + 2)
  })

  it('browsing the volume while it is away neither drops its rows nor adds those of the other disk', async () => {
    renameSync(ext(), off())
    expect((await service.listDirectory(pathToUri(ext()))).entries).toEqual([])
    await service.enqueueChanges([])
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    renameSync(off(), ext())
    await service.rescan()

    swap()
    await service.listDirectory(pathToUri(ext())).catch(() => undefined)
    await service.enqueueChanges([])
    expect(has(join(ext(), 'private'))).toBe(false)
    expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
    swapBack()
  })

  it('a search hit or a body build while it is away does not drop the rows', async () => {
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
    const search = async (): Promise<number> => (await index.search('volumeword', 'files')).hits.length
    try {
      await index.build()
      expect(await search()).toBe(1)
      renameSync(ext(), off())
      // Before the ejection has been noticed (the rules still allow the volume), and after.
      expect(await search()).toBe(0)
      await index.idle()
      expect(has(join(ext(), 'docs', 'v.md'))).toBe(true)
      await service.rescan()
      expect(await search()).toBe(0)
      await index.idle()
      renameSync(off(), ext())
      await service.rescan()
      expect(await search()).toBe(1)

      // A body that waits while the volume is away is retried later instead of being given up as "no body".
      const id = store.findByPath(join(ext(), 'docs', 'v.md')) as number
      db.prepare(`UPDATE documents SET index_state = 'pending' WHERE id = ?`).run(id)
      renameSync(ext(), off())
      await service.rescan()
      await index.build()
      expect(db.prepare(`SELECT index_state FROM documents WHERE id = ?`).pluck().get(id)).toBe('failed')
      renameSync(off(), ext())
      await service.rescan()
      await index.build()
      expect(await search()).toBe(1)
    } finally {
      await index.stop()
    }
  })
})

describe('review of TODO 1458: the rules change while a hit is being judged', () => {
  it('a volume that comes back between the look at the rules and the look at the disk keeps its rows', async () => {
    mkdirSync(ext())
    writeFileSync(join(ext(), 'v.md'), 'volumeword\n')
    await service.setVolumeAllowed(pathToUri(ext()), true)
    await service.rescan()
    const open = service.exclusionRules
    renameSync(ext(), off())
    await service.rescan()
    const shut = service.exclusionRules
    renameSync(off(), ext())
    let rules = open
    let looks = 0
    let armed = false
    const index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      onStatus: () => undefined,
      fsRules: () => rules,
      // Shut out right after the first look (at the folder), and back in force during the second one.
      fsAbsent: async () => {
        if (armed) rules = (looks += 1) === 1 ? shut : open
        return false
      }
    })
    try {
      await index.build()
      armed = true
      await index.search('volumeword', 'files')
      await index.idle()
      expect(looks).toBeGreaterThan(1)
      expect(has(join(ext(), 'v.md'))).toBe(true)
    } finally {
      await index.stop()
    }
  })
})

describe('review of TODO 1458: rows that are kept but cannot be shown do not hide the others from search', () => {
  /** A short body ranks above a long one, so the rows that cannot be shown come first. */
  const strong = 'hiddenword hiddenword hiddenword\n'
  const weak = `${'plain words about something else entirely. '.repeat(40)}hiddenword\n`
  let index: IndexService
  beforeEach(() => {
    index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      onStatus: () => undefined,
      fsRules: () => service.exclusionRules,
      fsAbsent: (path) => service.isAbsentVolumePath(path),
      fsAbsentRoots: () => service.absentVolumeRoots()
    })
    writeFileSync(join(home, 'mine.md'), weak)
    writeFileSync(join(home, 'Mine2.md'), weak.replace('hiddenword', 'HiddenWord'))
  })
  afterEach(async () => {
    chmodSync(join(home, 'docs', 'secret'), 0o755)
    await index.stop()
  })
  const titles = async (query: string): Promise<string[]> =>
    (await index.search(query, 'files')).hits.map((hit) => hit.title).sort()

  // 120 is over the 50 discarded candidates, 700 also over the number of rows one query fetches and over the re-reads of a query with capitals.
  it.each([120, 700])('%i files on an ejected volume', async (count) => {
    mkdirSync(ext())
    for (let i = 0; i < count; i += 1) writeFileSync(join(ext(), `v${i}.md`), i % 2 === 0 ? strong : strong.replaceAll('hidden', 'Hidden').replaceAll('word', 'Word'))
    await service.setVolumeAllowed(pathToUri(ext()), true)
    await service.rescan()
    await index.build()
    renameSync(ext(), off())
    // Before the ejection has been noticed (the rules still allow the volume), and after.
    for (const noticed of [false, true]) {
      if (noticed) await service.rescan()
      const found = await index.search('hiddenword', 'files')
      expect(found.hits.map((hit) => hit.title).sort()).toEqual(['Mine2.md', 'mine.md'])
      expect(found).toMatchObject({ total: 2, truncated: false })
      expect(await titles('HiddenWord')).toEqual(['Mine2.md'])
      await index.idle()
    }
    expect(store.subtreeIds(store.findByPath(ext()) as number)).toHaveLength(count + 1)
    renameSync(off(), ext())
    await service.rescan()
    expect((await index.search('hiddenword', 'files')).total).toBeGreaterThan(50)
  })

  it.each(['', 'sub'])('files in a folder whose permission is gone (secret/%s)', async (sub) => {
    const dir = join(home, 'docs', 'secret', sub)
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 300; i += 1) writeFileSync(join(dir, `s${i}.md`), strong)
    writeFileSync(join(dir, 'Cap.md'), strong.replaceAll('hiddenword', 'HiddenWord'))
    await service.rescan()
    await index.build()
    const rows = store.subtreeIds(store.findByPath(join(home, 'docs', 'secret')) as number).length
    chmodSync(join(home, 'docs', 'secret'), 0o000)
    await service.rescan()
    const found = await index.search('hiddenword', 'files')
    expect(found.hits.map((hit) => hit.title).sort()).toEqual(['Mine2.md', 'mine.md'])
    expect(found.total).toBe(2)
    expect(await titles('HiddenWord')).toEqual(['Mine2.md'])
    await index.idle()
    expect(store.subtreeIds(store.findByPath(join(home, 'docs', 'secret')) as number)).toHaveLength(rows)

    // Back again: everything is found without a deep scan.
    chmodSync(join(home, 'docs', 'secret'), 0o755)
    await incremental()
    await index.build()
    expect((await index.search('hiddenword', 'files', { limit: 200 })).hits).toHaveLength(200)
    // A folder that is really gone is still dropped.
    rmSync(join(home, 'docs', 'secret'), { recursive: true })
    await index.search('hiddenword', 'files')
    await index.idle()
    expect(store.subtreeIds(store.findByPath(join(home, 'docs', 'secret')) as number).length).toBeLessThan(rows)
    mkdirSync(join(home, 'docs', 'secret'))
  })
})

describe('TODO 1458: a folder that could not be read', () => {
  const secret = (): string => join(home, 'docs', 'secret')
  const lock = (mode: number): void => chmodSync(secret(), mode)
  afterEach(() => lock(0o755))

  // 000 fails in `opendir`; 444 lists the names but every `lstat` fails.
  it.each([0o000, 0o444])('mode %o: a deep scan keeps the rows, and the next incremental scan catches up', async (mode) => {
    await service.rescan()
    // Added after the first scan, so only a scan that opens the folder can find it. The folder's own mtime is recorded while it is locked.
    writeFileSync(join(secret(), 'c.md'), '# c\n')
    rmSync(join(secret(), 'b.md'))
    lock(mode)
    await service.rescan()
    expect(has(join(secret(), 'a.md'))).toBe(true)

    lock(0o755)
    // `docs` itself has not changed: the scan must still get through it.
    await incremental()
    expect(has(join(secret(), 'a.md'))).toBe(true)
    expect(has(join(secret(), 'c.md'))).toBe(true)
    expect(has(join(secret(), 'b.md'))).toBe(false)
  })

  it('an incremental scan that meets a changed folder it cannot open does not prune it later', async () => {
    await service.rescan()
    writeFileSync(join(secret(), 'c.md'), '# c\n')
    // `docs` must look changed, or the incremental scan would not reach the folder at all.
    utimesSync(join(home, 'docs'), new Date(), new Date(Date.now() + 5_000))
    lock(0o000)
    await incremental()
    // Still locked on the next run: the retry goes on.
    await incremental()
    lock(0o755)
    await incremental()
    expect(has(join(secret(), 'c.md'))).toBe(true)
  })

  it('the same for a subtree scan (a thread created on the parent)', async () => {
    await service.rescan()
    writeFileSync(join(secret(), 'c.md'), '# c\n')
    lock(0o000)
    await service.scanSubtree(join(home, 'docs'))
    lock(0o755)
    await incremental()
    expect(has(join(secret(), 'c.md'))).toBe(true)
  })

  it('a watch event on the folder itself does not make it look walked', async () => {
    await service.rescan()
    lock(0o000)
    await service.rescan()
    expect(mtimeOf(secret())).toBe(0)
    lock(0o755)
    await service.enqueueChanges([{ type: 'update', path: secret() }])
    expect(mtimeOf(secret())).toBe(0)
    await incremental()
    expect(mtimeOf(secret())).toBe(Math.round(statSync(secret()).mtimeMs))
  })

  it('a folder that is really gone, next to a locked one, is still cleaned up', async () => {
    mkdirSync(join(home, 'docs', 'gone'))
    writeFileSync(join(home, 'docs', 'gone', 'x.md'), 'x')
    await service.rescan()
    // Two scans that start in the same millisecond cannot be told apart by `seen_at`.
    await new Promise((done) => setTimeout(done, 5))
    rmSync(join(home, 'docs', 'gone'), { recursive: true })
    lock(0o000)
    await service.rescan()
    expect(has(join(home, 'docs', 'gone'))).toBe(false)
    expect(has(join(secret(), 'a.md'))).toBe(true)
  })

  it('opening a folder that has contents but no child rows asks for the repair', async () => {
    await service.rescan()
    for (const name of ['a.md', 'b.md']) store.removeSubtree(store.findByPath(join(secret(), name)) as number)
    const listed = await service.listDirectory(pathToUri(secret()))
    expect(listed.entries.map((entry) => entry.name)).toEqual(['a.md', 'b.md'])
    await service.enqueueChanges([])
    expect(has(join(secret(), 'a.md'))).toBe(true)
    expect(has(join(secret(), 'b.md'))).toBe(true)
  })
})

describe('TODO 1489: what a stopped or truncated scan left over is made up for by the next incremental scan', () => {
  const docs = (): string => join(home, 'docs')
  const secret = (): string => join(docs(), 'secret')
  const touch = (dir: string, at: string): void => utimesSync(dir, new Date(at), new Date(at))
  type Inner = Record<'sweepChangedDirs' | 'dropDeletedDuringScan', (...args: unknown[]) => Promise<unknown>> & {
    abortAutoScan(reason: string): void
  }
  /** Runs `interrupt` right after `method` has started (it is then at its first `await`). */
  const during = (method: 'sweepChangedDirs' | 'dropDeletedDuringScan', interrupt: () => void): void => {
    const inner = service as unknown as Inner
    const original = inner[method].bind(service)
    vi.spyOn(inner, method).mockImplementationOnce((...args) => {
      const running = original(...args)
      interrupt()
      return running
    })
  }
  const heat = (): void => (service as unknown as Inner).abortAutoScan('test')

  /** Changes `secret`, and its parent too: otherwise the incremental scan does not get there. */
  const change = (): void => {
    rmSync(join(secret(), 'b.md'))
    touch(secret(), '2020-01-01T00:00:00Z')
    touch(docs(), '2020-01-01T00:00:00Z')
  }

  for (const method of ['sweepChangedDirs', 'dropDeletedDuringScan'] as const) {
    it(`an incremental scan interrupted during its cleanup (${method})`, async () => {
      await service.rescan()
      change()
      during(method, heat)
      await service.scan({ deep: false, auto: true, roots: [home] })
      expect(has(join(secret(), 'b.md'))).toBe(true)

      await incremental()
      expect(has(join(secret(), 'b.md'))).toBe(false)
      expect(has(join(secret(), 'a.md'))).toBe(true)
      // The real mtimes are back: the scan after this one prunes again.
      expect(mtimeOf(docs())).toBe(Date.parse('2020-01-01T00:00:00Z'))
      expect(mtimeOf(secret())).toBe(Date.parse('2020-01-01T00:00:00Z'))
    })
  }

  it('a folder that was walked but could not be read again in the cleanup', async () => {
    const quiet = join(home, 'quiet', 'deep')
    mkdirSync(quiet, { recursive: true })
    await service.rescan()
    change()
    // The cleanup is at the first folder (the root) at this point.
    during('sweepChangedDirs', () => chmodSync(secret(), 0o000))
    const forget = vi.spyOn(store, 'forgetDirectoryMtimes')
    try {
      await incremental()
      expect(has(join(secret(), 'b.md'))).toBe(true)
      // As long as it stays unreadable, each scan opens only the way to it.
      for (let i = 0; i < 2; i += 1) {
        forget.mockClear()
        const statuses: ScanStatus[] = []
        onStatus = (status) => statuses.push(status)
        await incremental()
        expect(statuses.at(-1)).toMatchObject({ state: 'done', seen: 3 })
        const reopened = new Set(forget.mock.calls.flatMap(([ids]) => ids))
        expect(reopened).toEqual(new Set([store.findByPath(docs()), store.findByPath(secret())]))
      }
    } finally {
      chmodSync(secret(), 0o755)
    }
    await incremental()
    expect(has(join(secret(), 'b.md'))).toBe(false)
    expect(has(join(secret(), 'a.md'))).toBe(true)
    expect(mtimeOf(secret())).toBe(Date.parse('2020-01-01T00:00:00Z'))
    // Readable again: nothing is set back any more.
    forget.mockClear()
    await incremental()
    expect(forget).not.toHaveBeenCalled()
  })

  it('a subtree scan stopped by shutdown during its cleanup', async () => {
    mkdirSync(join(secret(), 'sub'))
    await service.rescan()
    // `docs` has not changed for the index. Two changed folders: the second one is not read any more.
    const docsBefore = new Date(mtimeOf(docs())).toISOString()
    change()
    touch(docs(), docsBefore)
    touch(join(secret(), 'sub'), '2020-01-01T00:00:00Z')
    during('sweepChangedDirs', () => void service.stop())
    await expect(service.scanSubtree(secret())).resolves.toEqual({ state: 'skipped', reason: 'stopped' })
    await service.stop()
    expect(has(join(secret(), 'b.md'))).toBe(true)

    service = makeService()
    await incremental()
    expect(has(join(secret(), 'b.md'))).toBe(false)
  })

  it('a truncated subtree scan below a parent that has not changed', async () => {
    const repo = join(docs(), 'repo')
    for (const dir of ['d0', 'd1', 'd2']) mkdirSync(join(repo, dir), { recursive: true })
    await service.rescan()
    const docsBefore = mtimeOf(docs())
    for (const dir of ['d0', 'd1', 'd2']) writeFileSync(join(repo, dir, 'note.md'), 'x')
    touch(join(repo, 'd2'), '2020-01-01T00:00:00Z')

    await expect(service.scanSubtree(repo, { maxEntries: 3 })).resolves.toMatchObject({ state: 'truncated' })
    expect(has(join(repo, 'd2', 'note.md'))).toBe(false)
    await incremental()
    for (const dir of ['d0', 'd1', 'd2']) expect(has(join(repo, dir, 'note.md'))).toBe(true)
    expect(mtimeOf(docs())).toBe(docsBefore)
  })
})

describe('TODO 1458: volumeIdentity', () => {
  it('a file system that keeps no creation time (0 on FAT / exFAT) still gets a stable identity', () => {
    const fat = volumeIdentity({ dev: 1, ino: 2, birthtimeMs: 0 })
    expect(fat).toBe(volumeIdentity({ dev: 1, ino: 2, birthtimeMs: Number.NaN }))
    expect(fat).toBe(volumeIdentity({ dev: 1, ino: 2, birthtimeMs: -1 }))
    expect(fat).not.toBe(volumeIdentity({ dev: 1, ino: 2, birthtimeMs: 5 }))
  })
})
