/**
 * Regression for the optimizations of the index build loop (P5 / P2 / P3 / P4).
 *
 * Each one pins down by machine a "fact settled by investigation" in the performance TODO file at the repository root (`TODO.*.md`).
 * The model is not called. Time is not claimed (the counts are kept small): claims about speed are measured on the `scripts/bench/` side.
 *
 * - **P5**: nested transactions were stopped. SAVEPOINT forces an FTS5 flush.
 * - **P2**: N documents = one transaction. The number of flushes is the stop time as it is.
 * - **P3**: raises `crisismerge` and cuts the merge into steps with `mergeStep`.
 * - **P4**: the build is put under the same idle judgment as the scan (6.2.2).
 * - **TODO 434** (revision of P4): idle runs at full speed, slow while in operation (N% of one core), and heat or Low Power waits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService, type IndexIdlePolicy } from '../src/index-kernel/service.js'
import { SLOW_DUTY_PERCENT, SlowPacer, decidePace, restMsFor } from '../src/index-kernel/pace.js'
import { log } from '../src/common/logger.js'
import type { IndexStatus } from '../src/shared/search.js'
import { makeTestDir } from './helpers/tmp.js'

let dbDir: string
let root: string
let db: Db
let store: IndexStore
/** SQL picked up by `new Database(file, { verbose })`. It is the evidence for P5 / P2. */
let sql: string[]

function openDb(): void {
  dbDir = makeTestDir('loop-db')
  sql = []
  db = new Database(join(dbDir, 'aios.db'), {
    verbose: (statement?: unknown) => {
      if (typeof statement === 'string') sql.push(statement)
    }
  })
  db.pragma(`key='${'d'.repeat(64)}'`)
  runMigrations(db)
  store = new IndexStore(db)
}

beforeEach(() => {
  openDb()
})

afterEach(() => {
  db.close()
  rmSync(dbDir, { recursive: true, force: true })
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
})

/** A call of the same shape as the scan / watch diff application (`FsService.applyChanges`). */
function applyChangesShaped(): void {
  const parent = store.ensureDirectory('/tmp/aios-p5', 1)
  const doomed = store.upsertFsEntry({
    parentId: parent,
    name: 'gone',
    isDirectory: true,
    ext: '',
    size: 0,
    mtimeMs: 1,
    seenAt: 1
  })
  sql = []
  store.transaction(() => {
    store.removeSubtree(doomed.id)
    const dir = store.ensureDirectory('/tmp/aios-p5/sub', 2)
    store.upsertFsEntry({
      parentId: dir,
      name: 'a.txt',
      isDirectory: false,
      ext: 'txt',
      size: 10,
      mtimeMs: 2,
      seenAt: 2
    })
    store.upsertFsEntry({
      parentId: dir,
      name: 'b.txt',
      isDirectory: false,
      ext: 'txt',
      size: 10,
      mtimeMs: 2,
      seenAt: 2
    })
  })
}

describe('P5: stop nested transactions', () => {
  it('issues no SAVEPOINT at all inside an outer transaction', () => {
    applyChangesShaped()
    const savepoints = sql.filter((s) => /^\s*SAVEPOINT\b/i.test(s))
    expect(savepoints).toEqual([])
    expect(sql.filter((s) => /^\s*BEGIN\b/i.test(s))).toHaveLength(1)
    expect(sql.filter((s) => /^\s*COMMIT\b/i.test(s))).toHaveLength(1)
  })

  it('without an outer one, opens its own transaction as before', () => {
    store.ensureDirectory('/tmp/aios-p5b', 1)
    sql = []
    store.markSkippedBulk([store.ensureRoot()])
    expect(sql.filter((s) => /^\s*BEGIN\b/i.test(s))).toHaveLength(1)
    expect(sql.filter((s) => /^\s*SAVEPOINT\b/i.test(s))).toEqual([])
  })

  it('`atomically` checks whether it is already in a transaction with `db.inTransaction`', () => {
    let inner: boolean | null = null
    store.transaction(() => {
      store.atomically(() => {
        inner = db.inTransaction
      })
    })
    expect(inner).toBe(true)
  })
})

/** The smallest IndexService needed for an index build. It puts N files in place and runs it. */
function buildService(
  files: number,
  idle?: IndexIdlePolicy
): { index: IndexService; statuses: IndexStatus[] } {
  // macOS's tmpdir() hits the exclusion of 4.4.2, so create it under home.
  root = makeTestDir('loop-files')
  mkdirSync(join(root, 'n'), { recursive: true })
  const parent = store.ensureDirectory(join(root, 'n'), 1)
  for (let i = 0; i < files; i += 1) {
    const name = `f${i}.md`
    writeFileSync(join(root, 'n', name), `# Heading ${i}\n\nA search test body. index ${i}\n`)
    store.upsertFsEntry({
      parentId: parent,
      name,
      isDirectory: false,
      ext: 'md',
      size: 40,
      mtimeMs: i + 1,
      seenAt: 1
    })
  }
  const statuses: IndexStatus[] = []
  const index = new IndexService({
    db,
    store,
    // Since reading the canonical copy became a reverse RPC to main in P1, this entry is async.
    conversation: { readEventText: async () => null, threadTitle: async () => null },
    transcripts: null,
    ...(idle === undefined ? {} : { idle }),
    onStatus: (status) => statuses.push(status)
  })
  return { index, statuses }
}

describe('P2: N documents = 1 transaction', () => {
  it('one batch of documents is written inside a single BEGIN / COMMIT', async () => {
    const { index } = buildService(12)
    sql = []
    await index.build()
    await index.stop()

    const begins = sql.filter((s) => /^\s*BEGIN\b/i.test(s)).length
    const inserts = sql.filter((s) => /INSERT INTO chunk_fts\s*\(rowid/i.test(s)).length
    expect(inserts).toBeGreaterThanOrEqual(12)
    // 12 documents fit in one batch (BATCH_SIZE = 40), so the write happens once.
    // Even if a few transactions are added by the final tally and the like, it is far fewer than the number of documents.
    expect(begins).toBeLessThanOrEqual(3)
    expect(sql.filter((s) => /^\s*SAVEPOINT\b/i.test(s))).toEqual([])
    expect(index.getStatus().pending).toBe(0)
    expect(index.getStatus().indexed).toBe(12)
  }, 60_000)
})

describe('P3: chunking the merge', () => {
  it('`crisismerge` is set to 256', () => {
    const row = db.prepare(`SELECT v FROM chunk_fts_config WHERE k = 'crisismerge'`).get() as
      | { v: number }
      | undefined
    expect(row?.v).toBe(256)
  })

  it('`automerge` stays at the default (setting it to 0 gives SQLITE_FULL at 2,000 segments)', () => {
    const row = db.prepare(`SELECT v FROM chunk_fts_config WHERE k = 'automerge'`).get() as
      | { v: number }
      | undefined
    // By default nothing is written (there is no row). Even if it is specified, it is not 0.
    expect(row?.v ?? 4).not.toBe(0)
  })

  it('`mergeStep` returns the amount of merge work and reaches 0 when repeated', async () => {
    const { index } = buildService(30)
    await index.build()
    await index.stop()
    let steps = 0
    for (; steps < 50; steps += 1) {
      if (store.mergeStep(64) === 0) break
    }
    expect(steps).toBeLessThan(50)
    expect(store.mergeStep(64)).toBe(0)
    // Even when stopped at the limit, the segments remain (merging them into one is the job of optimize).
    expect(store.ftsSegments()).toBeGreaterThanOrEqual(0)
  }, 60_000)
})

describe('P4 to TODO 434: speed levels (full speed / slow / waiting)', () => {
  /**
   * The timer is advanced by hand (it does not wait for real time). The same shape as the test of `ScanScheduler`.
   */
  function manualTimer(): {
    schedule: (fn: () => void, ms: number) => () => void
    fire: () => void
    pending: () => number
    cancels: () => number
  } {
    let fns: (() => void)[] = []
    let cancels = 0
    return {
      schedule: (fn) => {
        fns.push(fn)
        return () => {
          cancels += 1
          fns = fns.filter((f) => f !== fn)
        }
      },
      fire: () => {
        for (const fn of [...fns]) fn()
      },
      pending: () => fns.length,
      cancels: () => cancels
    }
  }

  /**
   * Fake CPU time and sleep. CPU time advances by 2 ms each time it is read (it does not wait for real time).
   * `onSleep` is called for each slice of sleep: the test wakes here what happened while it was resting.
   */
  function fakePacer(onSleep: (ms: number) => void = () => {}): {
    pacer: SlowPacer
    sleeps: number[]
  } {
    let cpu = 0
    const sleeps: number[] = []
    const pacer = new SlowPacer({
      cpuMicros: () => (cpu += 2_000),
      sleep: async (ms) => {
        sleeps.push(ms)
        onSleep(ms)
      }
    })
    return { pacer, sleeps }
  }

  async function settle(index: IndexService): Promise<void> {
    // Wait until what was run from the timer without waiting for `build` has finished.
    for (let i = 0; i < 300 && index.getStatus().state === 'building'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await index.idle()
  }

  it('while the user is active (even on battery) it proceeds slowly without waiting and indexes to the end', async () => {
    const timer = manualTimer()
    const firstSteps: number[] = []
    const { pacer, sleeps } = fakePacer(() => {
      if (firstSteps.length === 0) firstSteps.push(store.counters().indexed)
    })
    const { index, statuses } = buildService(25, {
      idleSeconds: () => 1,
      schedule: timer.schedule,
      pacer
    })
    await index.build()
    expect(index.getStatus().state).toBe('done')
    expect(store.counters().pending).toBe(0)
    // The status bar was showing "slow".
    expect(statuses.some((s) => s.state === 'building' && s.message === 'slow')).toBe(true)
    expect(statuses.some((s) => s.state === 'waiting')).toBe(false)
    // **A step is small** (up to 10 items, not the 40 of full speed).
    expect(firstSteps[0]).toBeGreaterThan(0)
    expect(firstSteps[0]).toBeLessThanOrEqual(10)
    // It rests after each step (25 items / 10 items → 3 or more steps).
    expect(sleeps.length).toBeGreaterThanOrEqual(3)
    expect(sleeps.every((ms) => ms > 0)).toBe(true)
    await index.stop()
  }, 60_000)

  it('the rest length is (100/N - 1) times the CPU time of one step, sliced every 500 ms so it can wake early', async () => {
    let cpu = 0
    const sleeps: number[] = []
    let wake = false
    const pacer = new SlowPacer({
      cpuMicros: () => cpu,
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    })
    expect(pacer.dutyPercent).toBe(SLOW_DUTY_PERCENT)
    const clock = pacer.clock()
    cpu += 30_000 // 30 ms of CPU time
    const rest = clock.restMs()
    expect(rest).toBeCloseTo(30 * (100 / SLOW_DUTY_PERCENT - 1))
    // With N = 10, it is 270 ms → one slice.
    await pacer.rest(1_200, () => wake)
    expect(sleeps).toEqual([500, 500, 200])
    // If one item that cannot be split takes 2 seconds, rest that much longer (it is not postponed).
    cpu += 2_000_000
    expect(clock.restMs()).toBeCloseTo(2_000 * (100 / SLOW_DUTY_PERCENT - 1))
    // If the condition to wake is set, discard the rest and wake.
    sleeps.length = 0
    let slices = 0
    await pacer.rest(10_000, () => (slices += 1) > 2)
    expect(sleeps).toEqual([500, 500])
    wake = true
    sleeps.length = 0
    await pacer.rest(10_000, () => wake)
    expect(sleeps).toEqual([])
    // Edges of the pure function
    expect(restMsFor(0)).toBe(0)
    expect(restMsFor(1_000, 20)).toBeCloseTo(4)
    expect(restMsFor(1_000, 100)).toBe(0)
  })

  it('level decision (decidePace): idle is full speed, active is slow, thermal / Low Power is waiting; power source is not considered', () => {
    const base = { idleSeconds: 1, idleThresholdSeconds: 300, thermalState: 'nominal', lowPower: false } as const
    expect(decidePace(base)).toBe('slow')
    expect(decidePace({ ...base, idleSeconds: 300 })).toBe('full')
    expect(decidePace({ ...base, thermalState: 'fair' })).toBe('slow')
    expect(decidePace({ ...base, thermalState: 'serious' })).toBe('hold')
    expect(decidePace({ ...base, idleSeconds: 10_000, thermalState: 'critical' })).toBe('hold')
    expect(decidePace({ ...base, idleSeconds: 10_000, lowPower: true })).toBe('hold')
    expect(decidePace({ ...base, thermalState: 'unknown' })).toBe('slow')
  })

  it('if thermal state is serious or above it does not run and becomes `waiting` (thermal)', async () => {
    const timer = manualTimer()
    const { index } = buildService(4, {
      idleSeconds: () => 10_000,
      thermalState: () => 'serious',
      schedule: timer.schedule
    })
    await index.build()
    expect(index.getStatus().state).toBe('waiting')
    expect(index.getStatus().message).toBe('thermal')
    expect(index.getStatus().pending).toBeGreaterThan(0)
    await index.stop()
  }, 60_000)

  it('in Low Power Mode it does not run and becomes `waiting` (low-power)', async () => {
    const timer = manualTimer()
    const { index } = buildService(4, {
      idleSeconds: () => 1,
      lowPower: () => true,
      schedule: timer.schedule
    })
    await index.build()
    expect(index.getStatus().state).toBe('waiting')
    expect(index.getStatus().message).toBe('low-power')
    await index.stop()
  }, 60_000)

  it('if it becomes idle while running slowly, it returns to full speed from the next step (the rest also wakes midway)', async () => {
    const timer = manualTimer()
    let idle = 1
    const { pacer, sleeps } = fakePacer(() => {
      idle = 10_000
    })
    const { index, statuses } = buildService(60, {
      idleSeconds: () => idle,
      schedule: timer.schedule,
      pacer
    })
    await index.build()
    expect(index.getStatus().state).toBe('done')
    // It rested only after the first step (it became idle during that rest).
    expect(sleeps).toHaveLength(1)
    const messages = statuses.filter((s) => s.state === 'building').map((s) => s.message)
    expect(messages).toContain('slow')
    // After "slow", a building status at full speed (message: null) appears.
    expect(messages.lastIndexOf(null)).toBeGreaterThan(messages.indexOf('slow'))
    await index.stop()
  }, 60_000)

  it('if heat rises while running, it stops at the next step boundary and becomes `waiting`, and continues by itself when the heat subsides', async () => {
    const timer = manualTimer()
    let thermal: 'nominal' | 'serious' = 'nominal'
    let heated = false
    // It heats up only once, during the first rest.
    const { pacer } = fakePacer(() => {
      if (heated) return
      heated = true
      thermal = 'serious'
    })
    const { index } = buildService(30, {
      idleSeconds: () => 1,
      thermalState: () => thermal,
      schedule: timer.schedule,
      pacer
    })
    await index.build()
    const status = index.getStatus()
    expect(status.state).toBe('waiting')
    expect(status.message).toBe('thermal')
    // **A step has advanced**. It does not stop in the middle of a document (it is checked at step boundaries).
    const counters = store.counters()
    expect(counters.indexed).toBeGreaterThan(0)
    expect(counters.indexed).toBeLessThanOrEqual(10)
    expect(counters.pending).toBe(30 - counters.indexed)
    // The timer is set while waiting. Nothing happens while the heat remains.
    expect(timer.pending()).toBe(1)
    timer.fire()
    expect(index.getStatus().state).toBe('waiting')
    // If the heat drops, it continues by itself (it stays in operation, so it is slow).
    thermal = 'nominal'
    timer.fire()
    await settle(index)
    expect(store.counters().pending).toBe(0)
    await index.stop()
  }, 60_000)

  it('a "Resume" (manual) pressed by the user goes through the same decision as 434: it waits for thermal / Low Power Mode (TODO 448)', async () => {
    const timer = manualTimer()
    const { index } = buildService(12, {
      // Heat is critical and Low Power. Previously only manual did not pass the judgment and ran to the end at full speed, but at 448 it was aligned with the full scan at startup: it enters waiting, and advances not even one item.
      idleSeconds: () => 0,
      thermalState: () => 'critical',
      lowPower: () => true,
      schedule: timer.schedule
    })
    await index.build({ manual: true })
    expect(index.getStatus().state).toBe('waiting')
    expect(store.counters().pending).toBeGreaterThan(0)
    await index.stop()
  }, 60_000)

  it('a "Resume" (manual) pressed by the user proceeds slowly while active and goes to the end (TODO 448)', async () => {
    const timer = manualTimer()
    const { pacer, sleeps } = fakePacer()
    const { index } = buildService(12, {
      idleSeconds: () => 1,
      thermalState: () => 'nominal',
      schedule: timer.schedule,
      pacer
    })
    await index.build({ manual: true })
    expect(index.getStatus().state).toBe('done')
    expect(store.counters().pending).toBe(0)
    // It walked slowly because it was in operation (rests were inserted), not at full speed (no rests).
    expect(sleeps.length).toBeGreaterThan(0)
    await index.stop()
  }, 60_000)

  it('"Stop" is not released automatically (watcher diffs and timers do not resume it); it is released only by "Resume"', async () => {
    const timer = manualTimer()
    let index: IndexService | null = null
    let idle = 1
    const { pacer } = fakePacer(() => index?.pause())
    const built = buildService(30, { idleSeconds: () => idle, schedule: timer.schedule, pacer })
    index = built.index
    await index.build()
    expect(index.getStatus().state).toBe('paused')
    const left = store.counters().pending
    expect(left).toBeGreaterThan(0)
    // Automatic resume from the end of the scan, or from a watch diff (`onIndexable` → `resume()`).
    index.resume()
    await index.idle()
    timer.fire()
    await index.idle()
    expect(index.getStatus().state).toBe('paused')
    expect(store.counters().pending).toBe(left)
    // It is resolved by the "resume" the user presses. Switch while left alone and then press it: since 448 "resume" also passes the judgment, so on entering a rest (slow while in operation) the injected `pacer` calls `pause()` again, which would spoil the point of this case (a stop is resolved only by resume).
    idle = 10_000
    await index.build({ manual: true })
    expect(store.counters().pending).toBe(0)
    await index.stop()
  }, 60_000)

  it('while "Stop", subtree builds do not run either (TODO 1136 part 2)', async () => {
    const timer = manualTimer()
    let index: IndexService | null = null
    // Press "stop" just once at the first rest (so that it is not pressed again during a rest of the subtree run and the result is not clouded).
    let pressed = false
    const { pacer } = fakePacer(() => {
      if (pressed) return
      pressed = true
      index?.pause()
    })
    const built = buildService(30, { idleSeconds: () => 1, schedule: timer.schedule, pacer })
    index = built.index
    await index.build()
    expect(index.getStatus().state).toBe('paused')
    const left = store.counters().pending
    expect(left).toBeGreaterThan(0)
    const dir = store.findByPath(join(root, 'n'))
    expect(dir).not.toBeNull()
    const result = await index.buildSubtree(dir as number, join(root, 'n'))
    expect(result.built).toBe(0)
    expect(store.counters().pending).toBe(left)
    expect(index.getStatus().state).toBe('paused')
    await index.stop()
  }, 60_000)

  it('if no decision is injected it runs unconditionally at full speed as before', async () => {
    const { index, statuses } = buildService(4)
    await index.build()
    expect(index.getStatus().state).toBe('done')
    expect(statuses.some((s) => s.message === 'slow')).toBe(false)
    await index.stop()
  }, 60_000)

  it('`stop()` stops the waiting timer (12.9: nothing is written after closing)', async () => {
    const timer = manualTimer()
    const { index } = buildService(4, {
      idleSeconds: () => 0,
      thermalState: () => 'serious',
      schedule: timer.schedule
    })
    await index.build()
    expect(timer.pending()).toBe(1)
    await index.stop()
    expect(timer.cancels()).toBeGreaterThanOrEqual(1)
    expect(timer.pending()).toBe(0)
  }, 60_000)

  it('logs one `index.pace` line on level changes and every 60 seconds (only CPU time / elapsed time and counts)', () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => {})
    try {
      let now = 0
      let cpu = 0
      const pacer = new SlowPacer({ now: () => now, cpuMicros: () => cpu, sleep: async () => {} })
      pacer.note('build', 'slow', 10)
      expect(pacer.paceOf('build')).toBe('slow')
      expect(info).toHaveBeenCalledWith('index.pace.change', expect.objectContaining({ worker: 'build', to: 'slow' }))
      // 3 seconds of CPU time in 30 seconds = 10%. 60 seconds have not passed yet, so it is not shown.
      now += 30_000
      cpu += 3_000_000
      pacer.note('build', 'slow', 10)
      expect(info.mock.calls.filter(([event]) => event === 'index.pace')).toHaveLength(0)
      now += 30_000
      cpu += 3_000_000
      pacer.note('scan', 'slow', 250)
      const lines = info.mock.calls.filter(([event]) => event === 'index.pace')
      // One line at the switch of the scan stage (the window so far), then one line at the 60-second boundary.
      expect(lines.length).toBeGreaterThanOrEqual(1)
      expect(lines[0]?.[1]).toMatchObject({ cpuMs: 6_000, elapsedMs: 60_000, cpuPercent: 10, built: 20 })
      for (const [, fields] of lines) {
        expect(Object.keys(fields as object).sort()).toEqual(
          ['build', 'built', 'cpuMs', 'cpuPercent', 'dutyPercent', 'elapsedMs', 'reason', 'restMs', 'scan', 'scanned', 'steps'].sort()
        )
      }
      pacer.idle('build')
      pacer.idle('scan')
      expect(pacer.paceOf('build')).toBeNull()
      expect(pacer.paceOf('scan')).toBeNull()
    } finally {
      info.mockRestore()
    }
  })
})

describe('TODO 1461: SQL that fails before the build loop does not become an unhandled rejection', () => {
  /** A service whose timer is driven by hand. */
  function failing(): { index: IndexService; tick: () => void; statuses: IndexStatus[]; counters: ReturnType<typeof vi.spyOn> } {
    let tick: () => void = () => undefined
    const statuses: IndexStatus[] = []
    const index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      onStatus: (status) => statuses.push(status),
      idle: {
        idleSeconds: () => 1_000,
        schedule: (fn) => {
          tick = fn
          return () => {
            tick = () => undefined
          }
        }
      }
    })
    const counters = vi.spyOn(store, 'counters').mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    return { index, tick: () => tick(), statuses, counters }
  }
  const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 20))

  it('"stop" works while the failed build waits for its next try', async () => {
    const failed = vi.spyOn(log, 'error').mockImplementation(() => undefined)
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { index, tick, counters } = failing()
    try {
      index.resume()
      await settle()
      expect(index.getStatus().state).toBe('error')
      // The counts still cannot be read: the stop is reported without them.
      index.pause()
      expect(index.getStatus().state).toBe('paused')
      now += 60 * 60_000
      tick()
      index.resume()
      await settle()
      expect(failed).toHaveBeenCalledTimes(1)
      expect(index.getStatus().state).toBe('paused')
      counters.mockRestore()
      index.resume({ manual: true })
      await settle()
      expect(index.getStatus().state).toBe('done')
    } finally {
      vi.restoreAllMocks()
      await index.stop()
    }
  })

  it('resume() reports the error state instead of rejecting, and the ticks retry it with growing waits and nothing else', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => void rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    const failed = vi.spyOn(log, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(log, 'warn').mockImplementation(() => undefined)
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { index, tick, statuses, counters } = failing()
    const merge = vi.spyOn(store, 'mergeStep').mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    // Written after the counts were last read, so the status does not know about it (pending: 0).
    const dir = store.ensureDirectory('/tmp/aios-1461', 1)
    store.upsertFsEntry({ parentId: dir, name: 'a.txt', isDirectory: false, ext: 'txt', size: 1, mtimeMs: 1, seenAt: 1 })
    try {
      index.resume()
      await settle()
      expect(rejections).toEqual([])
      expect(index.getStatus()).toMatchObject({ state: 'error', message: 'database disk image is malformed', pending: 0 })
      expect(statuses.at(-1)).toMatchObject({ state: 'error' })

      const builds = (): number => failed.mock.calls.filter(([event]) => event === 'index.build.failed').length
      expect(builds()).toBe(1)
      // Within the wait neither the ticks nor the scan's `onIndexable` start another build, and the merge is left alone too.
      for (let i = 0; i < 10; i += 1) {
        tick()
        await settle()
      }
      index.resume()
      await settle()
      expect(builds()).toBe(1)
      expect(merge).not.toHaveBeenCalled()
      expect(warned.mock.calls.filter(([event]) => event === 'index.merge.failed')).toEqual([])

      // Still broken after the first wait (2 s): one more try, and the next wait is longer.
      now += 2_000
      tick()
      await settle()
      expect(builds()).toBe(2)
      now += 2_000
      tick()
      await settle()
      expect(builds()).toBe(2)

      // Repaired: the tick alone gets it going again and clears the error.
      counters.mockRestore()
      merge.mockRestore()
      now += 60_000
      tick()
      await settle()
      expect(index.getStatus()).toMatchObject({ state: 'done', pending: 0 })
      expect(store.counters().pending).toBe(0)
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
      vi.restoreAllMocks()
      await index.stop()
    }
  })

  it('a subtree request made while the DB fails still gets its answer', async () => {
    vi.spyOn(log, 'error').mockImplementation(() => undefined)
    const dir = store.ensureDirectory('/tmp/aios-1461', 1)
    store.upsertFsEntry({ parentId: dir, name: 'a.txt', isDirectory: false, ext: 'txt', size: 1, mtimeMs: 1, seenAt: 1 })
    const { index } = failing()
    vi.spyOn(store, 'pendingAmong').mockImplementation(() => {
      throw new Error('database disk image is malformed')
    })
    try {
      await expect(index.buildSubtree(dir, '/tmp/aios-1461')).resolves.toMatchObject({ built: 0, left: 1 })
    } finally {
      vi.restoreAllMocks()
      await index.stop()
    }
  })
})
