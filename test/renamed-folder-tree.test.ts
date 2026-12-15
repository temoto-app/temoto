/**
 * Regression for a folder that lists only one of its five entries after it was renamed outside the app (TODO 1423).
 *
 * The owner's steps: an agent's shell unpacked a ZIP, renamed the folder that was open in the tree with `mv`, then overwrote one file
 * inside it with `cp`. FSEvents reports a rename of a directory as delete (old path) + create (new path) and says nothing about the
 * children. The watch diff wrote only the new folder's own row (with its current mtime), the `cp` added a row for the one file, and the
 * listing trusted the index rows, so only that file was shown. A restart did not help: the incremental scan prunes a directory whose
 * mtime matches its row, so the children were never walked again.
 *
 * What is checked here:
 * 1. After the rename + overwrite, the listing shows all five entries (and the old path does not).
 * 2. The index fills in the renamed folder's subtree (file-name search finds the new path), and an incremental scan after a "restart"
 *    keeps it complete.
 * 3. An index that is already in the broken state (folder row present, children missing) is listed from the disk and repaired.
 * 4. External create / delete / rename inside the folder reaches the listing.
 *
 * The real SQLite (in memory) and the real disk (`~/.aios-test/<run>/`). No model is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { log } from '../src/common/logger.js'
import { FsIndexer, outermostPaths } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({
  default: { subscribe: async () => ({ unsubscribe: async () => {} }) }
}))

const FIVE = ['sample_mcore', 'sample_output', 'HOWTO_pmu_sample_quad_ja.txt', 'quad_pmu.diff', 'SHA256SUMS.txt']

let root: string
let pkg: string
let oldDir: string
let newDir: string
let db: Db
let store: IndexStore
let fs: FsIndexer

function makeIndexer(): FsIndexer {
  store = new IndexStore(db)
  return new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, root, [root])
}

beforeEach(async () => {
  root = makeTestDir('renamed-folder')
  pkg = join(root, 'pkg_20261214')
  oldDir = join(pkg, 'pmu_sample_itron_quad_20261211')
  newDir = join(pkg, 'pmu_sample_itron_quad_20261214')
  mkdirSync(join(oldDir, 'sample_mcore', 'quad', 'core0'), { recursive: true })
  mkdirSync(join(oldDir, 'sample_output'), { recursive: true })
  writeFileSync(join(oldDir, 'HOWTO_pmu_sample_quad_ja.txt'), 'howto\n')
  writeFileSync(join(oldDir, 'SHA256SUMS.txt'), 'sums\n')
  writeFileSync(join(oldDir, 'quad_pmu.diff'), 'diff\n')
  writeFileSync(join(oldDir, 'sample_mcore', 'quad', 'core0', 'pmu_isr_sample.c'), 'int main;\n')
  writeFileSync(join(oldDir, 'sample_output', 'out.txt'), 'out\n')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  fs = makeIndexer()
  await fs.scan()
})

afterEach(async () => {
  await fs.stop()
  if (db.open) db.close()
  removeTestDir(root)
})

const names = async (dir: string): Promise<string[]> =>
  (await fs.listDirectory(pathToUri(dir))).entries.map((entry) => entry.name).sort()

/** The owner's steps (3) and (4), as the watch reports them: delete old + create new, then an update of the overwritten file. */
async function renameAndOverwrite(): Promise<void> {
  renameSync(oldDir, newDir)
  await fs.enqueueChanges([
    { type: 'delete', path: oldDir },
    { type: 'create', path: newDir }
  ])
  writeFileSync(join(newDir, 'SHA256SUMS.txt'), 'sums 2\n')
  await fs.enqueueChanges([{ type: 'update', path: join(newDir, 'SHA256SUMS.txt') }])
}

const indexed = (path: string): boolean => store.fsRowAt(path) !== null

describe('a folder renamed outside the app (TODO 1423)', () => {
  it('lists all five entries of the renamed folder', async () => {
    expect(await names(oldDir)).toEqual([...FIVE].sort())
    await renameAndOverwrite()
    expect(await names(newDir)).toEqual([...FIVE].sort())
    // The old path does not stick: its listing is empty and the parent shows only the new name.
    expect(await names(oldDir)).toEqual([])
    // A folder that is gone answers an empty listing, not a refusal: the renderer's refresh of the old path replaces its children.
    expect((await fs.listDirectory(pathToUri(oldDir))).reason).toBeNull()
    expect(await names(pkg)).toEqual(['pmu_sample_itron_quad_20261214'])
  })

  it('the index fills in the renamed subtree, and an incremental scan after a restart keeps it', async () => {
    await renameAndOverwrite()
    const deep = join(newDir, 'sample_mcore', 'quad', 'core0', 'pmu_isr_sample.c')
    await vi.waitFor(() => expect(indexed(deep)).toBe(true), { timeout: 5000 })
    expect(indexed(join(newDir, 'HOWTO_pmu_sample_quad_ja.txt'))).toBe(true)
    expect(indexed(join(oldDir, 'HOWTO_pmu_sample_quad_ja.txt'))).toBe(false)

    // "Restart": a new indexer on the same database, and the launch-time incremental scan.
    await fs.stop()
    fs = makeIndexer()
    await fs.scan({ deep: false })
    expect(await names(newDir)).toEqual([...FIVE].sort())
    const found = (await fs.searchFiles('pmu_isr_sample')).entries.map((entry) => entry.uri)
    expect(found).toEqual([pathToUri(deep)])
  })

  it('an index already in the broken state is listed from the disk and repaired', async () => {
    // Reproduce the state the owner's machine is in: the folder row with its current mtime and one child, nothing else.
    renameSync(oldDir, newDir)
    await fs.enqueueChanges([{ type: 'delete', path: oldDir }])
    const now = Date.now()
    db.transaction(() => {
      const parentId = store.ensureDirectory(pkg, now)
      const dir = store.upsertFsEntry({
        parentId,
        name: 'pmu_sample_itron_quad_20261214',
        isDirectory: true,
        ext: '',
        size: 0,
        mtimeMs: statSync(newDir).mtimeMs,
        seenAt: now
      })
      store.upsertFsEntry({
        parentId: dir.id,
        name: 'SHA256SUMS.txt',
        isDirectory: false,
        ext: 'txt',
        size: 5,
        mtimeMs: statSync(join(newDir, 'SHA256SUMS.txt')).mtimeMs,
        seenAt: now
      })
    })()
    // A restart's incremental scan prunes the folder (same mtime), so it stays broken in the index.
    await fs.stop()
    fs = makeIndexer()
    await fs.scan({ deep: false })
    expect(indexed(join(newDir, 'HOWTO_pmu_sample_quad_ja.txt'))).toBe(false)

    // The rows and the names added from the disk come in the listing's order (directories first, then by name).
    const listing = await fs.listDirectory(pathToUri(newDir))
    expect(listing.entries.map((entry) => entry.name)).toEqual(FIVE)
    expect(listing.entries.find((entry) => entry.name === 'HOWTO_pmu_sample_quad_ja.txt')?.size).toBe(6)
    await vi.waitFor(() => expect(indexed(join(newDir, 'HOWTO_pmu_sample_quad_ja.txt'))).toBe(true), {
      timeout: 5000
    })
    await vi.waitFor(
      () => expect(indexed(join(newDir, 'sample_mcore', 'quad', 'core0', 'pmu_isr_sample.c'))).toBe(true),
      { timeout: 5000 }
    )
    expect((await fs.listDirectory(pathToUri(newDir))).live).toBe(false)
  })

  it('external create / delete / rename inside the folder reaches the listing', async () => {
    await renameAndOverwrite()
    // Step (5) and (6): a ZIP is made and moved into a new folder; a stray file is deleted. Some events are lost on purpose.
    writeFileSync(join(newDir, 'pkg.zip'), 'zip\n')
    mkdirSync(join(newDir, 'archive'))
    renameSync(join(newDir, 'pkg.zip'), join(newDir, 'archive', 'pkg.zip'))
    rmSync(join(newDir, 'quad_pmu.diff'))
    renameSync(join(newDir, 'sample_output'), join(newDir, 'sample_output_old'))
    await fs.enqueueChanges([{ type: 'create', path: join(newDir, 'archive') }])
    expect(await names(newDir)).toEqual(
      ['archive', 'HOWTO_pmu_sample_quad_ja.txt', 'SHA256SUMS.txt', 'sample_mcore', 'sample_output_old'].sort()
    )
    expect(await names(join(newDir, 'archive'))).toEqual(['pkg.zip'])
    expect(await names(join(newDir, 'sample_output_old'))).toEqual(['out.txt'])
  })
})

describe('repairs asked by the listing (TODO 1423, review)', () => {
  it('a name without a row directly under a scan root is added to the index too (the root itself is never walked as a subtree)', async () => {
    writeFileSync(join(root, 'dropped-in.txt'), 'x\n')
    mkdirSync(join(root, 'moved-in', 'inner'), { recursive: true })
    writeFileSync(join(root, 'moved-in', 'inner', 'deep-in.txt'), 'x\n')
    expect(await names(root)).toEqual(['moved-in', 'pkg_20261214', 'dropped-in.txt'].sort())
    await vi.waitFor(() => expect(indexed(join(root, 'dropped-in.txt'))).toBe(true), { timeout: 5000 })
    await vi.waitFor(() => expect(indexed(join(root, 'moved-in', 'inner', 'deep-in.txt'))).toBe(true), { timeout: 5000 })
  }, 15_000)

  it('a listing that keeps finding the same names without rows logs and asks for a repair at most once a minute', async () => {
    const info = vi.spyOn(log, 'info')
    try {
      writeFileSync(join(pkg, 'late.txt'), 'x\n')
      for (let i = 0; i < 5; i += 1) await fs.listDirectory(pathToUri(pkg))
      const logged = info.mock.calls.filter(([event]) => event === 'fs.list.unindexed')
      expect(logged.length).toBe(1)
    } finally {
      info.mockRestore()
    }
  })
})

describe('walks queued by the watch (TODO 1423, review)', () => {
  type Queue = { queueSubtreeScan(path: string): Promise<unknown> }
  const spyQueue = () => vi.spyOn(fs as unknown as Queue, 'queueSubtreeScan')

  it('an empty new folder gets its real mtime and no walk', async () => {
    const queued = spyQueue()
    const dir = join(pkg, 'empty-new')
    mkdirSync(dir)
    utimesSync(dir, 1_700_000_000, 1_700_000_000)
    await fs.enqueueChanges([{ type: 'create', path: dir }])
    expect(store.fsRowAt(dir)?.mtimeMs).toBe(1_700_000_000_000)
    expect(queued).not.toHaveBeenCalled()
  })

  it('sibling folders that arrive together are walked as one subtree of their parent', async () => {
    const queued = spyQueue()
    const dirs = Array.from({ length: 20 }, (_, i) => join(pkg, `moved-${i}`))
    for (const dir of dirs) {
      mkdirSync(join(dir, 'inner'), { recursive: true })
      writeFileSync(join(dir, 'inner', 'f.txt'), 'x\n')
    }
    await fs.enqueueChanges(dirs.map((path) => ({ type: 'create' as const, path })))
    expect(queued.mock.calls.map(([path]) => path)).toEqual([pkg])
    for (const dir of dirs) {
      await vi.waitFor(() => expect(indexed(join(dir, 'inner', 'f.txt'))).toBe(true), { timeout: 5000 })
    }
  }, 20_000)

  it('directly under a scan root (which is never walked as a subtree), at most a few walks per round; the rest stay at mtime 0', async () => {
    const queued = spyQueue()
    const dirs = Array.from({ length: 20 }, (_, i) => join(root, `top-${String(i).padStart(2, '0')}`))
    for (const dir of dirs) {
      mkdirSync(dir)
      writeFileSync(join(dir, 'f.txt'), 'x\n')
    }
    await fs.enqueueChanges(dirs.map((path) => ({ type: 'create' as const, path })))
    expect(queued.mock.calls.length).toBeLessThanOrEqual(8)
    expect(queued.mock.calls.length).toBeGreaterThan(0)
    const waiting = dirs.filter((dir) => !queued.mock.calls.some(([path]) => path === dir))
    // Left for the next incremental scan: their rows do not match the disk, so it opens them.
    for (const dir of waiting) expect(store.fsRowAt(dir)?.mtimeMs).toBe(0)
  })
})

describe('when the walk of a new folder does not happen (TODO 1423, review)', () => {
  it('a skipped walk leaves mtime 0, and the next incremental scan opens the folder once and writes the real mtime', async () => {
    const dir = join(pkg, 'skipped-walk')
    mkdirSync(join(dir, 'inner'), { recursive: true })
    writeFileSync(join(dir, 'inner', 'f.txt'), 'x\n')
    // As if the gate / the deferral / a shutdown skipped it.
    const queued = vi
      .spyOn(fs as unknown as { queueSubtreeScan(path: string): Promise<unknown> }, 'queueSubtreeScan')
      .mockResolvedValue({ state: 'skipped', reason: 'stopped' })
    await fs.enqueueChanges([{ type: 'create', path: dir }])
    expect(queued).toHaveBeenCalledTimes(1)
    expect(store.fsRowAt(dir)?.mtimeMs).toBe(0)
    queued.mockRestore()
    await fs.scan({ deep: false })
    expect(indexed(join(dir, 'inner', 'f.txt'))).toBe(true)
    expect(store.fsRowAt(dir)?.mtimeMs).toBe(Math.round(statSync(dir).mtimeMs))
  })

  it('a folder that reappears while its own walk is running is walked again (not merged into the running walk)', async () => {
    type Walker = { walkSubtree(path: string, limits: object): Promise<unknown> }
    const walker = fs as unknown as Walker
    const original = walker.walkSubtree.bind(fs)
    let release!: () => void
    const gate = new Promise<void>((done) => {
      release = done
    })
    let first = true
    const walks = vi.spyOn(walker, 'walkSubtree').mockImplementation(async (path, limits) => {
      if (first) {
        first = false
        await gate
      }
      return original(path, limits)
    })
    const dir = join(pkg, 'again')
    mkdirSync(dir)
    writeFileSync(join(dir, 'old.txt'), 'x\n')
    await fs.enqueueChanges([{ type: 'create', path: dir }])
    await vi.waitFor(() => expect(walks).toHaveBeenCalledTimes(1))
    // Replaced while the first walk is held: a delete + create of the same path.
    rmSync(dir, { recursive: true })
    mkdirSync(join(dir, 'fresh'), { recursive: true })
    writeFileSync(join(dir, 'fresh', 'new.txt'), 'x\n')
    await fs.enqueueChanges([
      { type: 'delete', path: dir },
      { type: 'create', path: dir }
    ])
    release()
    await vi.waitFor(() => expect(indexed(join(dir, 'fresh', 'new.txt'))).toBe(true), { timeout: 5000 })
    expect(walks).toHaveBeenCalledTimes(2)
  })
})

describe('repair backoff (TODO 1423, review)', () => {
  it('the wait doubles while the same names keep coming back without rows', async () => {
    let now = 1_000_000
    await fs.stop()
    store = new IndexStore(db)
    fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, root, [root], {}, {}, { now: () => now })
    // Stands in for a name the index never makes a row for.
    vi.spyOn(fs, 'enqueueChanges').mockResolvedValue(undefined)
    writeFileSync(join(pkg, 'never.txt'), 'x\n')
    const info = vi.spyOn(log, 'info')
    const asked = async (at: number): Promise<number> => {
      now = at
      const before = info.mock.calls.filter(([event]) => event === 'fs.list.unindexed').length
      await fs.listDirectory(pathToUri(pkg))
      return info.mock.calls.filter(([event]) => event === 'fs.list.unindexed').length - before
    }
    try {
      expect(await asked(1_000_000)).toBe(1)
      expect(await asked(1_000_000 + 59_000)).toBe(0)
      expect(await asked(1_000_000 + 61_000)).toBe(1)
      // The same count came back: now two minutes.
      expect(await asked(1_000_000 + 61_000 + 100_000)).toBe(0)
      expect(await asked(1_000_000 + 61_000 + 121_000)).toBe(1)
    } finally {
      info.mockRestore()
    }
  })
})

describe('outermostPaths (TODO 1423)', () => {
  it('keeps only the outermost of nested new directories (case and duplicates folded)', () => {
    expect(outermostPaths(['/a/b/c', '/a/b', '/a/bc', '/A/B/d', '/x', '/a/b'])).toEqual(['/a/b', '/a/bc', '/x'])
    expect(outermostPaths([])).toEqual([])
  })
})
