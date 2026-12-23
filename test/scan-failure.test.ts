/**
 * TODO 1472: a scan that fails as a whole (a DB error) ends in the `error` state (ARCHITECTURE.md 6.2.1). It does not reject, the next scan can run,
 * and the periodic run tries again at growing intervals instead of every minute.
 *
 * The broken DB is a fake: reading the settings throws. The model is not called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import type { ScanStatus } from '../src/shared/types.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({ default: { subscribe: async () => ({ unsubscribe: async () => {} }) } }))

const MINUTE = 60_000

let base: string
let home: string
let db: Db
let store: IndexStore
let service: FsIndexer
let now: number
let tick: () => void
let statuses: ScanStatus[]

const breakDb = (): { restore(): void; reads(): number } => {
  const spy = vi.spyOn(AppSettingsStore.prototype, 'readTyped').mockImplementation(() => {
    throw new Error('disk I/O error')
  })
  return { restore: () => spy.mockRestore(), reads: () => spy.mock.calls.length }
}
const scanTask = (): Promise<void> | null => (service as unknown as { scanTask: Promise<void> | null }).scanTask

beforeEach(async () => {
  base = makeTestDir('scan-failure')
  home = join(base, 'home')
  mkdirSync(home)
  writeFileSync(join(home, 'a.md'), '# a\n')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new IndexStore(db)
  now = Date.now()
  statuses = []
  service = new FsIndexer(
    db,
    { onScanStatus: (status) => statuses.push(status), onFileChanges: () => {} },
    store,
    home,
    [home],
    { volumesDir: join(base, 'Volumes'), probeUuid: async () => null },
    {
      enabled: true,
      now: () => now,
      schedule: (fn) => {
        tick = fn
        return () => undefined
      }
    },
    { now: () => now }
  )
  await service.start()
  await scanTask()
  expect(service.getScanStatus().state).toBe('done')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await service.stop()
  db.close()
  removeTestDir(base)
})

describe('TODO 1472: a scan that fails as a whole', () => {
  it('a failure before the walk ends in the error state, and the next scan runs', async () => {
    const broken = breakDb()
    await expect(service.rescan()).resolves.toBeUndefined()
    expect(statuses.at(-1)).toMatchObject({ state: 'error', message: 'disk I/O error' })
    broken.restore()

    writeFileSync(join(home, 'b.md'), '# b\n')
    await service.rescan()
    expect(service.getScanStatus()).toMatchObject({ state: 'done', message: null })
    expect(store.findByPath(join(home, 'b.md'))).not.toBeNull()
    // A subtree scan waits for `scanning` to be over.
    mkdirSync(join(home, 'sub'))
    await expect(service.scanSubtree(join(home, 'sub'))).resolves.toMatchObject({ state: 'done' })
  })

  it('the periodic run neither throws nor tries every minute, and recovers by itself', async () => {
    const broken = breakDb()
    const decide = vi.spyOn(service, 'decide')
    for (let i = 0; i < 30; i += 1) {
      now += MINUTE
      expect(() => tick()).not.toThrow()
      await scanTask()
    }
    // Waits of 0.5, 1, 2, 4, 8, 10 and 10 minutes, rounded up to the tick.
    expect(decide).toHaveBeenCalledTimes(7)
    // No scan has failed, so the state stays that of the last one.
    expect(service.getScanStatus()).toMatchObject({ state: 'done', message: null })
    broken.restore()

    // Due again: the last completed scan is a day old.
    writeFileSync(join(home, 'b.md'), '# b\n')
    now += 25 * 60 * MINUTE
    tick()
    await scanTask()
    expect(service.getScanStatus().state).toBe('done')
    expect(store.findByPath(join(home, 'b.md'))).not.toBeNull()
  })

  it('a scan that keeps failing in the middle is not started every minute either, and a completed one resets the wait', async () => {
    const scan = vi.spyOn(service, 'scan')
    const failing = vi.spyOn(store, 'ensureRoot').mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    now += 25 * 60 * MINUTE
    for (let i = 0; i < 8; i += 1) {
      tick()
      await scanTask()
      now += MINUTE
    }
    // At 0, 1, 2 and 4 minutes.
    expect(scan).toHaveBeenCalledTimes(4)
    failing.mockRestore()
    // The one the user asks for does not wait.
    await service.rescan()
    expect(service.getScanStatus().state).toBe('done')

    scan.mockClear()
    now += 25 * 60 * MINUTE
    tick()
    await scanTask()
    expect(scan).toHaveBeenCalledTimes(1)
  })

  it('one failed look at whether a scan is due leaves no error behind, also while a scan runs', async () => {
    const broken = breakDb()
    now += MINUTE
    tick()
    broken.restore()
    for (let i = 0; i < 5; i += 1) {
      now += MINUTE
      tick()
      await scanTask()
    }
    expect(service.getScanStatus().state).toBe('done')

    statuses.length = 0
    const rescan = service.rescan()
    const again = breakDb()
    tick()
    again.restore()
    expect(service.getScanStatus().state).toBe('scanning')
    await rescan
    expect(statuses.map((status) => status.state)).not.toContain('error')
  })

  it('a clock that is set back does not hold the periodic run for that long', async () => {
    const failing = vi.spyOn(store, 'ensureRoot').mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    await service.rescan()
    failing.mockRestore()
    now -= 30 * 24 * 60 * MINUTE
    tick()
    await scanTask()
    expect(service.getScanStatus().state).toBe('done')
  })

  it('ending the protected-folder deferral on a DB that fails does not reject, and the catch-up scan follows later', async () => {
    // Past the record of the first scan, which is taken with the real clock.
    now += MINUTE
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const deferring = new FsIndexer(
      db,
      { onScanStatus: () => {}, onFileChanges: () => {} },
      store,
      home,
      [home],
      { volumesDir: join(base, 'Volumes'), probeUuid: async () => null },
      {},
      { now: () => now, tccDeferral: true, tccCheckMs: 60 * MINUTE }
    )
    try {
      const inner = deferring as unknown as { tccDeferUntil: number }
      inner.tccDeferUntil = now + MINUTE
      const broken = breakDb()
      const write = vi.spyOn(AppSettingsStore.prototype, 'writeTyped').mockImplementation(() => {
        throw new Error('disk I/O error')
      })
      await expect(deferring.releaseTccDeferral('button')).resolves.toBeUndefined()
      // Unhandled rejections are reported after the microtasks.
      await new Promise((done) => setTimeout(done, 20))
      broken.restore()
      write.mockRestore()
      expect(unhandled).not.toHaveBeenCalled()
      expect(deferring.getScanStatus().state).not.toBe('error')
      expect(deferring.plan()).toMatchObject({ reason: 'tcc-released' })
    } finally {
      process.off('unhandledRejection', unhandled)
      await deferring.stop()
    }
  })
})

describe('TODO 1489: the scan after one that failed in the middle', () => {
  const parent = (): string => join(home, 'parent')
  const nested = (): string => join(parent(), 'mid', 'nested')
  const incremental = (): Promise<void> => service.scan({ deep: false, roots: [home] })
  const has = (path: string): boolean => store.findByPath(path) !== null
  const fail = (): never => {
    throw new Error('database or disk is full')
  }

  beforeEach(async () => {
    mkdirSync(nested(), { recursive: true })
    writeFileSync(join(nested(), 'before.md'), 'x')
    await service.rescan()
    expect(has(join(nested(), 'before.md'))).toBe(true)
    rmSync(join(nested(), 'before.md'))
    writeFileSync(join(nested(), 'after.md'), 'x')
    utimesSync(nested(), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'))
  })

  /** What the failed scan left is made up for by an incremental scan, although `parent` and `mid` have not changed. */
  const expectCaughtUp = async (): Promise<void> => {
    expect(service.getScanStatus()).toMatchObject({ state: 'error' })
    expect(has(join(nested(), 'before.md'))).toBe(true)
    await incremental()
    expect(service.getScanStatus().state).toBe('done')
    expect(has(join(nested(), 'after.md'))).toBe(true)
    expect(has(join(nested(), 'before.md'))).toBe(false)
  }

  it('a deep scan that failed in its cleanup', async () => {
    vi.spyOn(store, 'removeStale').mockImplementationOnce(async () => fail())
    await service.rescan()
    await expectCaughtUp()
  })

  it('a deep scan whose write failed: the rows of the batch that was rolled back are not trusted', async () => {
    // Enough entries next to `nested` for its row to be in a batch before the one that fails.
    for (let i = 0; i < 2_500; i += 1) writeFileSync(join(parent(), 'mid', `bulk-${i}.txt`), 'x')
    await service.rescan()
    rmSync(join(nested(), 'after.md'))
    mkdirSync(join(nested(), 'new'))
    writeFileSync(join(nested(), 'new', 'inside.md'), 'x')
    const real = store.transaction.bind(store)
    let batches = 0
    vi.spyOn(store, 'transaction').mockImplementation((fn) =>
      real(() => {
        fn()
        batches += 1
        if (batches === 2) fail()
      })
    )
    await service.rescan()
    vi.restoreAllMocks()
    expect(service.getScanStatus()).toMatchObject({ state: 'error' })
    // Not even the id remembered for the row that does not exist any more.
    expect(has(join(nested(), 'new'))).toBe(false)
    await incremental()
    expect(service.getScanStatus().state).toBe('done')
    expect(has(join(nested(), 'after.md'))).toBe(false)
    expect(has(join(nested(), 'new', 'inside.md'))).toBe(true)
  })

  it('a DB that cannot be written at that moment either: the next scan sets the folders back first', async () => {
    vi.spyOn(store, 'removeStale').mockImplementationOnce(async () => fail())
    const forget = vi.spyOn(store, 'forgetDirectoryMtimes').mockImplementation(async () => fail())
    await service.rescan()
    // Still failing on the next one: nothing is given up.
    await incremental()
    forget.mockRestore()
    await expectCaughtUp()
  })

  it('a subtree scan that could not set the folders back: the next subtree scan does it, without waiting for a full one', async () => {
    vi.spyOn(store, 'removeMissingChildren').mockImplementationOnce(async () => fail())
    const forget = vi.spyOn(store, 'forgetDirectoryMtimes').mockImplementation(async () => fail())
    const mid = join(parent(), 'mid')
    await expect(service.scanSubtree(mid)).resolves.toEqual({ state: 'skipped', reason: 'failed' })
    // Still not writable: this one is not held up by it.
    await expect(service.scanSubtree(mid)).resolves.toMatchObject({ state: 'done' })
    expect(has(join(nested(), 'before.md'))).toBe(true)
    forget.mockRestore()
    await expect(service.scanSubtree(mid)).resolves.toMatchObject({ state: 'done', removed: 1 })
    expect(has(join(nested(), 'before.md'))).toBe(false)
  })

  it('a subtree scan that failed in its cleanup', async () => {
    vi.spyOn(store, 'removeMissingChildren').mockImplementationOnce(async () => fail())
    await expect(service.scanSubtree(nested())).resolves.toEqual({ state: 'skipped', reason: 'failed' })
    expect(has(join(nested(), 'before.md'))).toBe(true)
    await incremental()
    expect(has(join(nested(), 'before.md'))).toBe(false)
  })
})
