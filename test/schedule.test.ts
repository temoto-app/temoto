/**
 * Scheduled runs (TODO 323 stage 1, ARCHITECTURE.md 6.2.4).
 *
 * The first half is the pure functions for writing times (the simple form / cron expression) and for the next time. The second half applies migration 18 to the real (in-memory) DB
 * and calls `JobScheduler.tick()` with a fake clock: runs as planned; even if several runs are missed while stopped, it catches up only once; if the previous run is still going, it skips; at the limit it waits; run now; shutdown.
 * Does not call the model (the entry point that wakes a thread is a fake).
 *
 * Times are built as local time (`new Date(y, m, d, h, mi)`). So that the result is the same in every time zone, a day with no daylight-saving transition (2026-10-05, Monday) is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { log } from '../src/common/logger.js'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import {
  checkOnceNotPast,
  checkScheduleSpec,
  nextCronTime,
  nextScheduleTime,
  ONCE_CATCH_UP_LIMIT_MS,
  parseCron,
  parseTimeOfDay,
  runsPerDay,
  validateScheduledJobInput,
  type ScheduledJobInput
} from '../src/shared/schedule.js'
import { ScheduledJobStore, type StoredJob } from '../src/main/schedule/store.js'
import { decideJob, JobScheduler, LATER_AUTO_RETRIES, LATER_PAST_DELAY_MS, RESUME_PAST_DELAY_MS, type JobRunner } from '../src/main/schedule/scheduler.js'
import { RunNotStartedError } from '../src/main/schedule/not-started.js'
import { reasonError } from '../src/shared/reason.js'
import { asId, checkJobInput } from '../src/main/schedule/input.js'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Local time of 2026-10-05 (Mon). */
function mon(hour: number, minute = 0): number {
  return new Date(2026, 9, 5, hour, minute, 0, 0).getTime()
}

describe('time notation (pure functions)', () => {
  it('reads HH:MM', () => {
    expect(parseTimeOfDay('08:00')).toEqual({ hour: 8, minute: 0 })
    expect(parseTimeOfDay('8:05')).toEqual({ hour: 8, minute: 5 })
    expect(parseTimeOfDay('23:59')).toEqual({ hour: 23, minute: 59 })
    expect(parseTimeOfDay('24:00')).toBeNull()
    expect(parseTimeOfDay('8:5')).toBeNull()
    expect(parseTimeOfDay('')).toBeNull()
  })

  it('reads a cron expression: ranges, steps, names, and 7 = Sunday', () => {
    const cron = parseCron('*/15 9-17 * * mon-fri')
    expect(cron).not.toBeNull()
    expect([...(cron?.minutes ?? [])]).toEqual([0, 15, 30, 45])
    expect([...(cron?.hours ?? [])]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect([...(cron?.weekdays ?? [])]).toEqual([1, 2, 3, 4, 5])
    expect([...(parseCron('0 0 * * 7')?.weekdays ?? [])]).toEqual([0])
    expect([...(parseCron('5/20 * * * *')?.minutes ?? [])]).toEqual([5, 25, 45])
    expect([...(parseCron('0 0 1 jan,jul *')?.months ?? [])]).toEqual([1, 7])
  })

  it('a broken cron expression is null', () => {
    for (const bad of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '5-1 * * * *', '*/0 * * * *', 'a * * * *', '1,,2 * * * *']) {
      expect(parseCron(bad), bad).toBeNull()
    }
  })

  it('the next match is the start of the first minute "after"', () => {
    const cron = parseCron('0 8 * * *')!
    expect(nextCronTime(cron, mon(7, 59))).toBe(mon(8, 0))
    // From exactly that time, the next is the following day.
    expect(nextCronTime(cron, mon(8, 0))).toBe(mon(8, 0) + DAY)
    expect(nextCronTime(cron, mon(8, 0) + 30_000)).toBe(mon(8, 0) + DAY)
  })

  it('if both day and weekday are specified, either matches (Vixie cron)', () => {
    // The 10th of every month, or Monday at 0:00. After 10/5 (Mon) comes 10/10 (Sat), then 10/12 (Mon).
    const cron = parseCron('0 0 10 * 1')!
    expect(nextCronTime(cron, mon(1))).toBe(new Date(2026, 9, 10).getTime())
    expect(nextCronTime(cron, new Date(2026, 9, 10, 1).getTime())).toBe(new Date(2026, 9, 12).getTime())
  })

  it('an expression that never matches (February 30) stops with null', () => {
    expect(nextCronTime(parseCron('0 0 30 2 *')!, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'cron', expression: '0 0 30 2 *' }, mon(0))).toBe('schedule-cron-invalid')
  })

  it('simple forms: daily / weekdays / every n minutes', () => {
    expect(nextScheduleTime({ kind: 'daily', times: ['08:00'] }, mon(9))).toBe(mon(8) + DAY)
    // The next weekday 8:00 after Friday 9:00 is Monday.
    const fri = new Date(2026, 9, 9, 9).getTime()
    expect(nextScheduleTime({ kind: 'weekdays', time: '08:00' }, fri)).toBe(new Date(2026, 9, 12, 8).getTime())
    expect(nextScheduleTime({ kind: 'interval', minutes: 30 }, mon(9))).toBe(mon(9, 30))
    expect(nextScheduleTime({ kind: 'daily', times: ['x'] }, mon(9))).toBeNull()
  })

  it('the interval minimum is 5 minutes (both every n minutes and a cron expression, TODO 1220)', () => {
    expect(checkScheduleSpec({ kind: 'interval', minutes: 15 }, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'interval', minutes: 5 }, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'interval', minutes: 4 }, mon(0))).toBe('schedule-too-frequent')
    // TODO 725: raised the upper limit from 1440 minutes to 10080 minutes (7 days). 1441 minutes passes now.
    expect(checkScheduleSpec({ kind: 'interval', minutes: 1441 }, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'interval', minutes: 10_080 }, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'interval', minutes: 10_081 }, mon(0))).toBe('schedule-interval-invalid')
    expect(checkScheduleSpec({ kind: 'interval', minutes: 20.5 }, mon(0))).toBe('schedule-interval-invalid')
    expect(checkScheduleSpec({ kind: 'cron', expression: '*/15 * * * *' }, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'cron', expression: '*/5 * * * *' }, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'cron', expression: '*/4 * * * *' }, mon(0))).toBe('schedule-too-frequent')
    // Even two runs in one day are refused if the gap is 4 minutes.
    expect(checkScheduleSpec({ kind: 'cron', expression: '0,4 9 * * *' }, mon(0))).toBe('schedule-too-frequent')
    // A too-close pair that fires on one day of the week only (Saturday, 3 minutes apart) is also caught: the check looks ahead across the week.
    expect(checkScheduleSpec({ kind: 'cron', expression: '0,3 9 * * 6' }, mon(0))).toBe('schedule-too-frequent')
    expect(checkScheduleSpec({ kind: 'daily', times: ['25:00'] }, mon(0))).toBe('schedule-time-invalid')
    expect(checkScheduleSpec({ kind: 'cron', expression: 'nope' }, mon(0))).toBe('schedule-cron-invalid')
  })

  it('runs per day (the busiest day out of 7)', () => {
    expect(runsPerDay({ kind: 'daily', times: ['08:00'] }, mon(12))).toBe(1)
    expect(runsPerDay({ kind: 'weekdays', time: '08:00' }, mon(12))).toBe(1)
    expect(runsPerDay({ kind: 'interval', minutes: 15 }, mon(12))).toBe(96)
    expect(runsPerDay({ kind: 'interval', minutes: 1440 }, mon(12))).toBe(1)
    expect(runsPerDay({ kind: 'cron', expression: '0 9,18 * * *' }, mon(12))).toBe(2)
    expect(runsPerDay({ kind: 'cron', expression: '0 0 * * *' }, mon(12))).toBe(1)
    expect(runsPerDay({ kind: 'cron', expression: '*/30 9-10 * * 1-5' }, mon(12))).toBe(4)
    expect(runsPerDay({ kind: 'cron', expression: 'bad' }, mon(12))).toBe(0)
  })

  it('input validation: name, prompt, and shape', () => {
    const ok = {
      name: ' morning check ',
      enabled: true,
      spec: { kind: 'daily', times: [' 8:00 '] },
      action: { kind: 'prompt', prompt: 'check mail', cwdUri: null, modelId: null, thinking: null, approvalStrict: false }
    }
    const result = validateScheduledJobInput(ok, mon(0))
    expect(typeof result).toBe('object')
    expect((result as ScheduledJobInput).name).toBe('morning check')
    expect((result as ScheduledJobInput).spec).toEqual({ kind: 'daily', times: ['08:00'] })
    expect(validateScheduledJobInput({ ...ok, name: '  ' }, mon(0))).toBe('schedule-name-empty')
    expect(validateScheduledJobInput({ ...ok, action: { ...ok.action, prompt: ' ' } }, mon(0))).toBe('schedule-prompt-empty')
    expect(validateScheduledJobInput({ ...ok, action: { ...ok.action, thinking: 'ultra' } }, mon(0))).toBe('invalid-value')
    expect(validateScheduledJobInput({ ...ok, action: { ...ok.action, kind: 'plugin' } }, mon(0))).toBe('invalid-value')
    expect(validateScheduledJobInput({ ...ok, spec: { kind: 'interval', minutes: 4 } }, mon(0))).toBe('schedule-too-frequent')
    expect(validateScheduledJobInput(null, mon(0))).toBe('invalid-value')
  })

  it('TODO 629: "Once" returns only one time after the baseline; an unreadable date-time is null', () => {
    const spec = { kind: 'once', at: '2026-10-05T09:30' } as const
    expect(nextScheduleTime(spec, mon(8))).toBe(new Date(2026, 9, 5, 9, 30).getTime())
    // If the base is already past that time, there is no next run (only once).
    expect(nextScheduleTime(spec, new Date(2026, 9, 5, 9, 30).getTime())).toBeNull()
    expect(nextScheduleTime({ kind: 'once', at: 'not-a-date' }, mon(0))).toBeNull()
    expect(checkScheduleSpec(spec, mon(0))).toBeNull()
    expect(checkScheduleSpec({ kind: 'once', at: 'nope' }, mon(0))).toBe('schedule-once-invalid')
    expect(runsPerDay(spec, mon(0))).toBe(1)
    // More than a week ahead, or already past, gives 0.
    expect(runsPerDay(spec, new Date(2026, 9, 20).getTime())).toBe(0)
    expect(runsPerDay(spec, new Date(2026, 9, 5, 10).getTime())).toBe(0)
  })

  it('code-review (629): a past date-time of an enabled "Once" is refused by input validation; a disabled row is not checked', () => {
    const past = { kind: 'once', at: '2026-10-05T06:00' } as const
    const future = { kind: 'once', at: '2026-10-05T09:00' } as const
    expect(checkOnceNotPast(past, true, mon(7))).toBe('schedule-once-past')
    expect(checkOnceNotPast({ kind: 'once', at: '2026-10-05T07:00' }, true, mon(7))).toBe('schedule-once-past')
    expect(checkOnceNotPast(future, true, mon(7))).toBeNull()
    expect(checkOnceNotPast(past, false, mon(7))).toBeNull()
    expect(checkOnceNotPast({ kind: 'daily', times: ['06:00'] }, true, mon(7))).toBeNull()
    const input = {
      name: 'once',
      enabled: true,
      spec: past,
      action: { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false }
    }
    expect(validateScheduledJobInput(input, mon(7))).toBe('schedule-once-past')
    expect(typeof validateScheduledJobInput({ ...input, enabled: false }, mon(7))).toBe('object')
    expect(typeof validateScheduledJobInput({ ...input, spec: future }, mon(7))).toBe('object')
    expect(() => checkJobInput(input, () => undefined, mon(7))).toThrow('aios-reason:schedule-once-past')
  })
})

describe('decideJob (pure function)', () => {
  const job = { enabled: true, spec: { kind: 'daily', times: ['08:00'] } as const, anchorAt: mon(7) }
  it('not-due if the schedule has not come, run if it has', () => {
    expect(decideJob({ job, now: mon(7, 59), running: false, room: true })).toBe('not-due')
    expect(decideJob({ job, now: mon(8), running: false, room: true })).toBe('run')
  })
  it('disabled / running / limit', () => {
    expect(decideJob({ job: { ...job, enabled: false }, now: mon(9), running: false, room: true })).toBe('disabled')
    expect(decideJob({ job, now: mon(9), running: true, room: true })).toBe('skip-running')
    expect(decideJob({ job, now: mon(9), running: false, room: false })).toBe('wait-room')
  })
  it('even if running, it does not skip when before the schedule (does not advance the baseline)', () => {
    expect(decideJob({ job, now: mon(7, 30), running: true, room: true })).toBe('not-due')
  })

  it('TODO 629: a "Once" more than 24 hours past is skip-too-late (other kinds catch up)', () => {
    const onceJob = { enabled: true, spec: { kind: 'once', at: '2026-10-05T08:00' } as const, anchorAt: mon(0) }
    expect(decideJob({ job: onceJob, now: mon(8) + ONCE_CATCH_UP_LIMIT_MS, running: false, room: true })).toBe('run')
    expect(
      decideJob({ job: onceJob, now: mon(8) + ONCE_CATCH_UP_LIMIT_MS + MIN, running: false, room: true })
    ).toBe('skip-too-late')
    // Other kinds (daily) catch up however many days have passed (kept as anacron).
    expect(decideJob({ job, now: mon(8) + 10 * DAY, running: false, room: true })).toBe('run')
  })
})

describe('JobScheduler (fake clock + in-memory DB)', () => {
  let db: Db
  let store: ScheduledJobStore
  let clock: number
  let runs: StoredJob[]
  let resumes: { threadId: string; prompt: string }[]
  let laters: { threadId: string; text: string; attachments: number; settings: unknown }[]
  let busy: Set<string>
  /** A thread resumed by hand, or whose interruption has been lifted (`isThreadInterrupted` is false). */
  let resumed: Set<string>
  let room: boolean
  let fail: Error | null
  let pending: (() => void) | null
  let threadSeq: number

  const input = (patch: Partial<ScheduledJobInput> = {}): ScheduledJobInput => ({
    name: 'job',
    enabled: true,
    spec: { kind: 'daily', times: ['08:00'] },
    action: { kind: 'prompt', prompt: 'hello', cwdUri: 'file:///tmp/work', modelId: null, thinking: null, approvalStrict: false },
    ...patch
  })

  const runner = (): JobRunner => ({
    run: async (job) => {
      runs.push(job)
      if (pending !== null) await new Promise<void>((resolve) => { pending = resolve })
      if (fail !== null) throw fail
      threadSeq += 1
      return `thread-${threadSeq}`
    },
    resume: async (threadId, prompt) => {
      resumes.push({ threadId, prompt })
      if (pending !== null) await new Promise<void>((resolve) => { pending = resolve })
      if (fail !== null) throw fail
    },
    sendLater: async (threadId, text, attachments, settings) => {
      laters.push({ threadId, text, attachments: attachments.length, settings })
      if (fail !== null) throw fail
    },
    isThreadInterrupted: (threadId) => !resumed.has(threadId),
    isThreadBusy: (threadId) => busy.has(threadId),
    hasRoom: () => room
  })

  const make = (autoRun = true): JobScheduler =>
    new JobScheduler(store, runner(), { autoRun, now: () => clock, schedule: () => () => undefined })

  /** Flushes the clean-up of the woken run (the Promise chain). */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
  }

  beforeEach(() => {
    db = new Database(':memory:')
    runMigrations(db)
    store = new ScheduledJobStore(db)
    clock = mon(7)
    runs = []
    resumes = []
    laters = []
    busy = new Set()
    resumed = new Set()
    room = true
    fail = null
    pending = null
    threadSeq = 0
  })
  afterEach(() => db.close())

  it('migration 18: the table and the thread mark column exist', () => {
    expect(db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(18)
    const columns = (db.prepare(`PRAGMA table_info(threads)`).all() as { name: string }[]).map((c) => c.name)
    expect(columns).toContain('schedule_job_id')
  })

  it('runs once at the scheduled time and leaves a record', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    clock = mon(7, 59)
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    clock = mon(8, 0) + 10_000
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    expect(runs).toHaveLength(1)
    const after = store.get(job.id)!
    expect(after.lastRunAt).toBe(clock)
    expect(after.lastOutcome).toBe('started')
    expect(after.lastThreadId).toBe('thread-1')
    // Ticking again in the same minute does not run it.
    clock += 20_000
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    expect(runs).toHaveLength(1)
    // The next run in the list is 8:00 the following day.
    expect(scheduler.overview().jobs[0]?.nextRunAt).toBe(mon(8) + DAY)
  })

  it('however many runs were missed while stopped, it catches up only once at startup (anacron)', async () => {
    store.create(input({ spec: { kind: 'interval', minutes: 15 } }), clock)
    // It had been stopped for 3 days.
    clock = mon(7) + 3 * DAY
    const scheduler = make()
    scheduler.start()
    await settle()
    expect(runs).toHaveLength(1)
    scheduler.tick()
    await settle()
    expect(runs).toHaveLength(1)
    // The next one is 15 minutes after the time it ran.
    clock += 15 * MIN
    scheduler.tick()
    await settle()
    expect(runs).toHaveLength(2)
  })

  it('the same judgement after waking from sleep (once even if ticks jump)', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    // Asleep for 2 days; the first tick after waking.
    clock = mon(7) + 2 * DAY + 30 * MIN
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    expect(runs).toHaveLength(1)
  })

  it('does not run for a schedule before the creation time', () => {
    clock = mon(8, 30)
    const job = store.create(input(), clock)
    expect(make().tick().get(job.id)).toBe('not-due')
  })

  it('if the previous one is still running, this one is skipped and waits until the next schedule', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    clock = mon(8)
    scheduler.tick()
    await settle()
    busy.add('thread-1')
    clock = mon(8) + DAY
    expect(scheduler.tick().get(job.id)).toBe('skip-running')
    expect(store.get(job.id)?.lastOutcome).toBe('skipped')
    // TODO 351: "last run" (lastRunAt, mon(8)) and "skipped run" (lastSkipAt, mon(8) + DAY) are separate values.
    expect(store.get(job.id)?.lastRunAt).toBe(mon(8))
    expect(store.get(job.id)?.lastSkipAt).toBe(mon(8) + DAY)
    // Even when the previous run finishes, a skipped run is not run later.
    busy.clear()
    clock += 10 * MIN
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    expect(runs).toHaveLength(1)
  })

  it('if the session count limit is hit, it waits without skipping', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    room = false
    clock = mon(8)
    expect(scheduler.tick().get(job.id)).toBe('wait-room')
    expect(runs).toHaveLength(0)
    room = true
    clock += 30_000
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    expect(runs).toHaveLength(1)
  })

  it('while waking it counts as "running": not woken twice', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 } }), clock)
    pending = () => undefined
    clock += 15 * MIN
    scheduler.tick()
    expect(scheduler.overview().jobs[0]?.running).toBe(true)
    expect(() => scheduler.runNow(job.id)).toThrow(/schedule-job-running/)
    clock += 15 * MIN
    expect(scheduler.tick().get(job.id)).toBe('skip-running')
    const release = pending as unknown as () => void
    release()
    await settle()
    expect(runs).toHaveLength(1)
  })

  it('a failure leaves the reason and does not repeat until the next schedule', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    fail = new Error('aios-reason:agent-not-logged-in')
    clock = mon(8)
    scheduler.tick()
    await settle()
    expect(store.get(job.id)?.lastOutcome).toBe('failed')
    expect(store.get(job.id)?.lastError).toContain('agent-not-logged-in')
    clock += 30_000
    expect(scheduler.tick().get(job.id)).toBe('not-due')
  })

  it('run now does not move the schedule baseline', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    clock = mon(7, 50)
    scheduler.runNow(job.id)
    await settle()
    expect(runs).toHaveLength(1)
    expect(store.get(job.id)?.lastRunAt).toBe(mon(7, 50))
    clock = mon(8)
    expect(scheduler.tick().get(job.id)).toBe('run')
    expect(() => scheduler.runNow('nope')).toThrow(/schedule-job-not-found/)
  })

  it('changing the time or enabling sets the baseline to now (does not run for a past schedule); only a name change leaves it', () => {
    const scheduler = make()
    const job = store.create(input({ enabled: false }), clock)
    clock = mon(9)
    expect(scheduler.tick().get(job.id)).toBe('disabled')
    scheduler.update(job.id, input({ enabled: true }))
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    expect(store.get(job.id)?.anchorAt).toBe(mon(9))
    clock = mon(10)
    scheduler.update(job.id, input({ name: 'renamed' }))
    expect(store.get(job.id)?.anchorAt).toBe(mon(9))
    scheduler.update(job.id, input({ name: 'renamed', spec: { kind: 'daily', times: ['09:30'] } }))
    expect(store.get(job.id)?.anchorAt).toBe(mon(10))
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    expect(() => scheduler.update('nope', input())).toThrow(/schedule-job-not-found/)
  })

  it('list: returned as URIs, and next is null when disabled; deletion', () => {
    const scheduler = make(false)
    const job = store.create(input(), clock)
    store.create(input({ name: 'off', enabled: false }), clock)
    const overview = scheduler.overview()
    expect(overview.autoRun).toBe(false)
    expect(overview.jobs.map((j) => j.name)).toEqual(['job', 'off'])
    const action = overview.jobs[0]?.action
    expect(action?.kind === 'prompt' ? action.cwdUri : null).toBe('file:///tmp/work')
    expect(overview.jobs[0]?.nextRunAt).toBe(mon(8))
    expect(overview.jobs[1]?.nextRunAt).toBeNull()
    expect(scheduler.remove(job.id).jobs.map((j) => j.name)).toEqual(['off'])
  })

  it('TODO 983 stage 2: deleting a job calls onJobRemoved (the hook that removes permission rows); not called for a job that does not exist', () => {
    const removed: string[] = []
    const scheduler = new JobScheduler(store, runner(), {
      autoRun: false,
      now: () => clock,
      schedule: () => () => undefined,
      onJobRemoved: (id) => removed.push(id)
    })
    const job = store.create(input(), clock)
    scheduler.remove('nope')
    expect(removed).toEqual([])
    scheduler.remove(job.id)
    expect(removed).toEqual([job.id])
  })

  it('when autoRun is false (a duplicated instance), start does not tick', async () => {
    store.create(input(), clock)
    clock = mon(9)
    let armed = false
    const scheduler = new JobScheduler(store, runner(), {
      autoRun: false,
      now: () => clock,
      schedule: () => {
        armed = true
        return () => undefined
      }
    })
    scheduler.start()
    await settle()
    expect(armed).toBe(false)
    expect(runs).toHaveLength(0)
  })

  it('TODO 1120: wake() after sleep does not judge when autoRun is false (it catches up when true)', async () => {
    const job = store.create(input(), clock)
    clock = mon(9)
    const copy = make(false)
    copy.wake()
    await settle()
    expect(runs).toHaveLength(0)
    // The "run once" exhaustion and the failure record are not written either.
    expect(store.get(job.id)?.lastRunAt ?? null).toBeNull()
    const real = make(true)
    real.wake()
    await settle()
    expect(runs).toHaveLength(1)
  })

  it('shutdown: stop() waits for the run that is waking and does not tick afterwards (does not write after the DB is closed)', async () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    pending = () => undefined
    clock = mon(8)
    scheduler.tick()
    let stopped = false
    const stopping = scheduler.stop().then(() => {
      stopped = true
    })
    await settle()
    expect(stopped).toBe(false)
    const release = pending as unknown as () => void
    release()
    await stopping
    expect(store.get(job.id)?.lastOutcome).toBe('started')
    db.close()
    // Ticks and run-now after close do not touch the DB (touching it would throw).
    clock = mon(8) + DAY
    expect(scheduler.tick().size).toBe(0)
    expect(() => scheduler.runNow(job.id)).not.toThrow()
    db = new Database(':memory:')
  })

  describe('TODO 1491: a run cut off by the shutdown before it made a conversation', () => {
    /** Starts the due run, lets `during` happen while it waits, and quits. Returns the row left for the next launch. */
    const quitDuringRun = async (job: StoredJob, during: (scheduler: JobScheduler) => void = () => undefined): Promise<StoredJob> => {
      const scheduler = make()
      pending = () => undefined
      expect(scheduler.tick().get(job.id)).toBe('run')
      during(scheduler)
      const stopping = scheduler.stop()
      fail = new RunNotStartedError()
      ;(pending as unknown as () => void)()
      await stopping
      fail = null
      pending = null
      runs = []
      clock += 5 * MIN
      return store.get(job.id)!
    }

    it.each([
      ['daily', { kind: 'daily', times: ['08:00'] }, null],
      ['once', { kind: 'once', at: '2026-10-05T08:00' }, null],
      ['the last of its run count', { kind: 'daily', times: ['08:00'] }, 1]
    ] as const)('%s: the row is as before, and the next launch runs it once', async (_name, spec, maxRuns) => {
      const job = store.create(input({ spec, maxRuns } as Partial<ScheduledJobInput>), clock)
      clock = mon(8, 1)
      const left = await quitDuringRun(job)
      expect({ ...left, updatedAt: 0 }).toEqual({ ...job, updatedAt: 0 })
      const next = make()
      expect(next.tick().get(job.id)).toBe('run')
      await settle()
      expect(runs).toHaveLength(1)
      expect(store.get(job.id)).toMatchObject({ lastOutcome: 'started', runCount: 1, enabled: maxRuns === null && spec.kind !== 'once' })
      clock += MIN
      expect(next.tick().get(job.id)).not.toBe('run')
      expect(runs).toHaveLength(1)
    })

    it('the result of the run before it is shown again', async () => {
      const job = store.create(input(), clock)
      clock = mon(8)
      make().tick()
      await settle()
      clock = mon(8) + DAY
      const left = await quitDuringRun(job)
      expect(left).toMatchObject({ lastRunAt: mon(8), lastOutcome: 'started', lastThreadId: 'thread-1', lastError: null, runCount: 1 })
    })

    it('what the user changed while it waited is kept: a job that was turned off stays off', async () => {
      const job = store.create(input(), clock)
      clock = mon(8)
      const left = await quitDuringRun(job, (scheduler) => {
        clock += 1_000
        scheduler.update(job.id, input({ enabled: false }))
      })
      expect(left.enabled).toBe(false)
      expect(make().tick().get(job.id)).not.toBe('run')
    })

    it('any other failure during the shutdown stays a failure (a conversation may have been made)', async () => {
      const scheduler = make()
      const job = store.create(input(), clock)
      clock = mon(8)
      fail = new Error('aios is shutting down')
      scheduler.tick()
      await scheduler.stop()
      expect(store.get(job.id)).toMatchObject({ lastOutcome: 'failed', anchorAt: mon(8) })
    })
  })

  describe('TODO 1553: runs that come due together and exceed the concurrency limit', () => {
    /** Like SessionManager: `hasRoom` is asked synchronously, but the slot is only taken (or refused) after the launch awaits. */
    let occupied: number
    let attempts: string[]
    /** The one-shot ticks asked for (the next launch after one has started). */
    let deferred: Array<() => void>
    const limited = (max: number): JobScheduler =>
      new JobScheduler(
        store,
        {
          ...runner(),
          run: async (job) => {
            attempts.push(job.name)
            await Promise.resolve()
            if (occupied >= max) throw reasonError('concurrency-limit', { max, cap: 8 })
            occupied += 1
            return `thread-${job.name}`
          },
          hasRoom: () => occupied < max
        },
        {
          autoRun: true,
          now: () => clock,
          schedule: () => () => undefined,
          defer: (fn) => {
            deferred.push(fn)
            return () => undefined
          }
        }
      )

    beforeEach(() => {
      occupied = 0
      attempts = []
      deferred = []
    })

    it.each([
      ['daily', { kind: 'daily', times: ['08:00'] }, null],
      ['once', { kind: 'once', at: '2026-10-05T08:00' }, null],
      ['the last of its run count', { kind: 'daily', times: ['08:00'] }, 1]
    ] as const)('%s: the refused run waits without a failure record and starts at a later tick', async (_name, spec, maxRuns) => {
      store.create(input({ name: 'a', spec: { kind: 'daily', times: ['08:00'] } }), clock)
      const second = store.create(input({ name: 'b', spec, maxRuns } as Partial<ScheduledJobInput>), clock)
      const scheduler = limited(1)
      clock = mon(8)
      expect(scheduler.tick().get(second.id)).toBe('wait-room')
      await settle()
      expect(attempts).toEqual(['a'])
      const waiting = store.get(second.id)!
      expect({ ...waiting, updatedAt: 0 }).toEqual({ ...second, updatedAt: 0 })

      // The slot stays taken: nothing is launched, recorded or logged as a failure, however many ticks pass.
      const warn = vi.spyOn(log, 'warn')
      for (let i = 0; i < 20; i += 1) {
        clock += 30_000
        expect(scheduler.tick().get(second.id)).toBe('wait-room')
        await settle()
      }
      expect(attempts).toEqual(['a'])
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()

      occupied = 0
      clock += 30_000
      expect(scheduler.tick().get(second.id)).toBe('run')
      await settle()
      expect(attempts).toEqual(['a', 'b'])
      expect(store.get(second.id)).toMatchObject({
        lastOutcome: 'started',
        lastThreadId: 'thread-b',
        lastError: null,
        runCount: 1,
        enabled: maxRuns === null && spec.kind !== 'once'
      })
      occupied = 0
      clock += 30_000
      expect(scheduler.tick().get(second.id)).not.toBe('run')
      expect(attempts).toHaveLength(2)
    })

    it('with room for all, the next starts as soon as the one before it has, without waiting for a tick', async () => {
      for (const name of ['a', 'b', 'c']) store.create(input({ name, spec: { kind: 'daily', times: ['08:00'] } }), clock)
      const scheduler = limited(5)
      scheduler.start()
      clock = mon(8)
      scheduler.tick()
      for (let i = 0; i < 2; i += 1) {
        await settle()
        deferred.shift()!()
      }
      await settle()
      expect(attempts).toEqual(['a', 'b', 'c'])
      expect(deferred).toHaveLength(0)
      await scheduler.stop()
    })

    it('a slot taken by something else after the judgment: the run is taken back and tried at a later tick', async () => {
      const job = store.create(input({ name: 'a', spec: { kind: 'once', at: '2026-10-05T08:00' } }), clock)
      const scheduler = limited(1)
      clock = mon(8)
      expect(scheduler.tick().get(job.id)).toBe('run')
      occupied = 1
      await settle()
      expect({ ...store.get(job.id)!, updatedAt: 0 }).toEqual({ ...job, updatedAt: 0 })
      expect(deferred).toHaveLength(0)
      occupied = 0
      clock += 30_000
      expect(scheduler.tick().get(job.id)).toBe('run')
      await settle()
      expect(store.get(job.id)).toMatchObject({ enabled: false, lastOutcome: 'started' })
    })

    it('"run now" at the limit stays a failure', async () => {
      const job = store.create(input({ name: 'a' }), clock)
      occupied = 1
      limited(1).runNow(job.id)
      await settle()
      expect(store.get(job.id)).toMatchObject({ lastOutcome: 'failed', lastError: expect.stringContaining('concurrency-limit') })
    })

    it('a refusal that arrives while stopping is written before stop() returns, and nothing is written after', async () => {
      const job = store.create(input({ name: 'a' }), clock)
      const scheduler = limited(1)
      clock = mon(8)
      scheduler.tick()
      occupied = 1
      await scheduler.stop()
      expect(store.get(job.id)).toMatchObject({ lastOutcome: null, lastRunAt: null, runCount: 0 })
      db.close()
      await settle()
      expect(scheduler.tick().size).toBe(0)
      db = new Database(':memory:')
    })
  })

  it('TODO 629: a "Once" becomes disabled once it runs (not deleted; the last run in the list stays)', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'once', at: '2026-10-05T08:00' } }), clock)
    clock = mon(7, 59)
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    clock = mon(8, 0) + 10_000
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    expect(runs).toHaveLength(1)
    const after = store.get(job.id)!
    expect(after.enabled).toBe(false)
    expect(after.lastOutcome).toBe('started')
    // Since it is disabled, ticks after that do nothing (it does not even reach not-due — disabled).
    clock += DAY
    expect(scheduler.tick().get(job.id)).toBe('disabled')
    expect(runs).toHaveLength(1)
  })

  it('wave 34 proxy check (655): even trying to run a used-up "Once" a second time with run now is refused', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'once', at: '2026-10-05T08:00' } }), clock)
    clock = mon(8, 0) + 10_000
    scheduler.runNow(job.id)
    await settle()
    expect(runs).toHaveLength(1)
    expect(store.get(job.id)?.enabled).toBe(false)
    // Even if "run now" is pressed again, the second run does not happen (the UI button only looks at busy, so without refusing here the same thread would be sent to every time).
    expect(() => scheduler.runNow(job.id)).toThrow(/schedule-once-used/)
    expect(runs).toHaveLength(1)
  })

  it('TODO 629: a "Once" more than 24 hours past is not run; it is skipped, notified, and disabled', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'once', at: '2026-10-05T08:00' } }), clock)
    // Stopped for 2 days.
    clock = mon(8) + 2 * DAY
    expect(scheduler.tick().get(job.id)).toBe('skip-too-late')
    await settle()
    expect(runs).toHaveLength(0)
    const after = store.get(job.id)!
    expect(after.enabled).toBe(false)
    expect(after.lastOutcome).toBe('skipped')
    expect(after.lastSkipAt).toBe(mon(8))
  })

  it('TODO 725: disables when the count limit is reached (the last run and history in the list stay); "skipped" runs are not counted', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 2 }), clock)
    expect(store.get(job.id)?.maxRuns).toBe(2)
    expect(store.get(job.id)?.runCount).toBe(0)
    clock += 15 * MIN
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    expect(store.get(job.id)?.runCount).toBe(1)
    expect(store.get(job.id)?.enabled).toBe(true)
    // A run that comes due while the previous run is still going is skipped — not counted.
    busy.add(`thread-${threadSeq}`)
    clock += 15 * MIN
    expect(scheduler.tick().get(job.id)).toBe('skip-running')
    expect(store.get(job.id)?.runCount).toBe(1)
    busy.clear()
    clock += 15 * MIN
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    const after = store.get(job.id)!
    expect(after.runCount).toBe(2)
    // The second use exhausts it, so it becomes disabled (not deleted — the previous run and history remain).
    expect(after.enabled).toBe(false)
    expect(after.lastOutcome).toBe('started')
    clock += 15 * MIN
    expect(scheduler.tick().get(job.id)).toBe('disabled')
    expect(runs).toHaveLength(2)
  })

  it('TODO 725: run now is also counted, and it disables when used up', async () => {
    const scheduler = make()
    const job = store.create(input({ maxRuns: 1 }), clock)
    scheduler.runNow(job.id)
    await settle()
    const after = store.get(job.id)!
    expect(after.runCount).toBe(1)
    expect(after.enabled).toBe(false)
  })

  it('TODO 725: switching from disabled back to enabled counts runs from 0 again; changing only the name while enabled keeps the accumulated count', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1 }), clock)
    scheduler.runNow(job.id)
    await settle()
    expect(store.get(job.id)?.runCount).toBe(1)
    expect(store.get(job.id)?.enabled).toBe(false)
    // Enabled again — counted again.
    scheduler.update(job.id, input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1, enabled: true }))
    expect(store.get(job.id)?.runCount).toBe(0)
    expect(store.get(job.id)?.enabled).toBe(true)
    // Raises the limit to 2 and runs once (not yet exhausted).
    scheduler.update(job.id, input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 2, enabled: true }))
    scheduler.runNow(job.id)
    await settle()
    expect(store.get(job.id)?.runCount).toBe(1)
    expect(store.get(job.id)?.enabled).toBe(true)
    // Only the name changes, while enabled — the count so far (1) remains.
    scheduler.update(job.id, input({ name: 'renamed', spec: { kind: 'interval', minutes: 15 }, maxRuns: 2, enabled: true }))
    expect(store.get(job.id)?.runCount).toBe(1)
  })

  it('code-review (725): a row that used up its count limit refuses run now (so "Completed (N/N)" does not run)', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1 }), clock)
    scheduler.runNow(job.id)
    await settle()
    expect(store.get(job.id)?.runCount).toBe(1)
    expect(store.get(job.id)?.enabled).toBe(false)
    expect(() => scheduler.runNow(job.id)).toThrow(/schedule-max-runs-used/)
    expect(runs).toHaveLength(1)
  })

  it('code-review (725): lowering maxRuns of an enabled job to runCount or below and saving disables it', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 5 }), clock)
    scheduler.runNow(job.id)
    await settle()
    expect(store.get(job.id)?.runCount).toBe(1)
    expect(store.get(job.id)?.enabled).toBe(true)
    // Lowering maxRuns to 1 (the same as runCount) while enabled makes it disabled, aligned with how "completed" is treated.
    scheduler.update(job.id, input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1, enabled: true }))
    const after = store.get(job.id)!
    expect(after.enabled).toBe(false)
    expect(after.runCount).toBe(1)
    expect(after.maxRuns).toBe(1)
  })

  it('TODO 739: when a run ends and the count limit is used up, it logs one completion line (no body, only the id and count)', async () => {
    const infoSpy = vi.spyOn(log, 'info')
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1 }), clock)
    scheduler.runNow(job.id)
    await settle()
    expect(infoSpy).toHaveBeenCalledWith('schedule.completed', { jobId: job.id, runCount: 1, maxRuns: 1 })
  })

  it('TODO 739: when saving (lowering maxRuns to runCount or below) completes it, the same log is emitted', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 5 }), clock)
    scheduler.runNow(job.id)
    await settle()
    const infoSpy = vi.spyOn(log, 'info')
    scheduler.update(job.id, input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1, enabled: true }))
    expect(infoSpy).toHaveBeenCalledWith('schedule.completed', { jobId: job.id, runCount: 1, maxRuns: 1 })
  })

  it('TODO 739: when the limit has not been reached, no completion log is emitted', async () => {
    const infoSpy = vi.spyOn(log, 'info')
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 2 }), clock)
    scheduler.runNow(job.id)
    await settle()
    expect(infoSpy).not.toHaveBeenCalledWith('schedule.completed', expect.anything())
  })

  it('TODO 761 (fix of 739): saving again (with only the name changed) a job that is already complete does not emit the log again', async () => {
    const scheduler = make()
    const job = store.create(input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1 }), clock)
    scheduler.runNow(job.id)
    await settle()
    expect(store.get(job.id)?.enabled).toBe(false) // Already completed
    const infoSpy = vi.spyOn(log, 'info')
    // Saves a completed job again with only the name changed, keeping enabled (already disabled) and maxRuns as they are.
    store.updateJob(
      job.id,
      input({ spec: { kind: 'interval', minutes: 15 }, maxRuns: 1, enabled: false, name: 'renamed' }),
      clock
    )
    expect(infoSpy).not.toHaveBeenCalledWith('schedule.completed', expect.anything())
  })

  it('TODO 725: the count limit is not applied to "Once" (always null)', () => {
    const past = validateScheduledJobInput(
      {
        name: 'once',
        enabled: true,
        spec: { kind: 'once', at: '2026-10-05T09:00' },
        maxRuns: 5,
        action: { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false }
      },
      mon(7)
    )
    expect(typeof past).toBe('object')
    expect((past as ScheduledJobInput).maxRuns).toBeNull()
  })

  it('TODO 725: validation of the count limit (an integer of 1 or more, up to the limit)', () => {
    const ok = {
      name: 'job',
      enabled: true,
      spec: { kind: 'daily', times: ['08:00'] },
      action: { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false }
    }
    expect(validateScheduledJobInput({ ...ok, maxRuns: 3 }, mon(0))).toMatchObject({ maxRuns: 3 })
    expect(validateScheduledJobInput({ ...ok, maxRuns: null }, mon(0))).toMatchObject({ maxRuns: null })
    expect(validateScheduledJobInput(ok, mon(0))).toMatchObject({ maxRuns: null })
    expect(validateScheduledJobInput({ ...ok, maxRuns: 0 }, mon(0))).toBe('schedule-max-runs-invalid')
    expect(validateScheduledJobInput({ ...ok, maxRuns: -1 }, mon(0))).toBe('schedule-max-runs-invalid')
    expect(validateScheduledJobInput({ ...ok, maxRuns: 1.5 }, mon(0))).toBe('schedule-max-runs-invalid')
    expect(validateScheduledJobInput({ ...ok, maxRuns: 'x' }, mon(0))).toBe('schedule-max-runs-invalid')
  })

  it('TODO 628: a resume reservation is sent to an existing thread, does not appear in the list, and becomes disabled once it runs', async () => {
    const scheduler = make()
    const at = mon(9)
    const reservation = scheduler.reserveResume('thread-existing', 'continue', at)
    expect(reservation.threadId).toBe('thread-existing')
    expect(reservation.at).toBe(at)
    // It does not appear in the list (overview().jobs) — it appears in resumeReservations.
    expect(scheduler.overview().jobs).toHaveLength(0)
    expect(scheduler.overview().resumeReservations).toEqual([{ id: reservation.id, threadId: 'thread-existing', at }])
    clock = at + 10_000
    scheduler.tick()
    await settle()
    expect(resumes).toEqual([{ threadId: 'thread-existing', prompt: 'continue' }])
    // After it runs, it becomes disabled and is also removed from resumeReservations (no new thread was woken).
    expect(scheduler.overview().resumeReservations).toEqual([])
    expect(runs).toHaveLength(0)
  })

  it('code-review (628): a resume reservation with a past time is moved to now + 5 minutes and runs at that time', async () => {
    const scheduler = make()
    const reservation = scheduler.reserveResume('thread-late', 'continue', clock - HOUR)
    expect(reservation.at).toBe(clock + RESUME_PAST_DELAY_MS)
    expect(scheduler.overview().resumeReservations).toEqual([
      { id: reservation.id, threadId: 'thread-late', at: clock + RESUME_PAST_DELAY_MS }
    ])
    // Exactly now is treated the same as the past.
    expect(scheduler.reserveResume('thread-now', 'continue', clock).at).toBe(clock + RESUME_PAST_DELAY_MS)
    clock += RESUME_PAST_DELAY_MS + 10_000
    scheduler.tick()
    await settle()
    expect(resumes.map((r) => r.threadId).sort()).toEqual(['thread-late', 'thread-now'])
  })

  it('TODO 989: "Send later" holds the body and attachments, does not appear in the list, and when the time comes it becomes a normal send and the row disappears', async () => {
    const scheduler = make()
    const at = mon(9)
    const attachments = [{ uri: 'file:///tmp/a.txt', name: 'a.txt', kind: 'reference' as const, mediaType: null, bytes: 3 }]
    const first = scheduler.reserveLater('t1', { text: 'please\ncontinue', attachments, at })
    // Any number of them can be placed in the same thread (unlike the replacement in 628).
    const second = scheduler.reserveLater('t1', { text: 'second message', attachments: [], at: mon(8) })
    expect(scheduler.overview().jobs).toHaveLength(0)
    expect(scheduler.overview().resumeReservations).toEqual([])
    expect(scheduler.overview().laterSends).toEqual([
      { id: second.id, threadId: 't1', at: mon(8), preview: 'second message', attachments: 0, failed: false, error: null },
      { id: first.id, threadId: 't1', at, preview: 'please continue', attachments: 1, failed: false, error: null }
    ])
    clock = mon(8) + 10_000
    scheduler.tick()
    await settle()
    expect(laters).toEqual([{ threadId: 't1', text: 'second message', attachments: 0, settings: {} }])
    clock = at + 10_000
    scheduler.tick()
    await settle()
    expect(laters.map((l) => l.text)).toEqual(['second message', 'please\ncontinue'])
    expect(laters[1]?.attachments).toBe(1)
    expect(scheduler.overview().laterSends).toEqual([])
    expect(store.list()).toHaveLength(0)
    expect(runs).toHaveLength(0)
    expect(resumes).toHaveLength(0)
  })

  it('TODO 989: a past time is moved to now + 1 minute; even after being stopped a long time, it catches up once at startup and sends', async () => {
    const scheduler = make()
    expect(scheduler.reserveLater('t1', { text: 'x', attachments: [], at: clock - HOUR }).at).toBe(clock + LATER_PAST_DELAY_MS)
    // Launch 3 days after the reservation time (the 24-hour rule of 629 does not apply).
    scheduler.reserveLater('t2', { text: 'y', attachments: [], at: clock + HOUR })
    clock += 72 * HOUR
    scheduler.tick()
    await settle()
    expect(laters.map((l) => l.threadId).sort()).toEqual(['t1', 't2'])
    expect(store.list()).toHaveLength(0)
  })

  it('TODO 989: cancel with remove; the per-message model / thinking is passed at send time', async () => {
    const scheduler = make()
    const cancelled = scheduler.reserveLater('t1', { text: 'cancel it', attachments: [], at: mon(9) })
    scheduler.remove(cancelled.id)
    expect(scheduler.overview().laterSends).toEqual([])
    scheduler.reserveLater('t2', {
      text: 'with settings',
      attachments: [],
      at: mon(9),
      modelId: 'm1',
      thinking: 'high',
      settingsScope: 'thread'
    })
    clock = mon(9) + 1000
    scheduler.tick()
    await settle()
    expect(laters).toEqual([
      { threadId: 't2', text: 'with settings', attachments: 0, settings: { modelId: 'm1', thinking: 'high', settingsScope: 'thread' } }
    ])
    expect(store.list()).toHaveLength(0)
  })

  it('TODO 989 (review): if the send fails, the row stays; it retries automatically on the next tick, and when exhausted it appears in the list as a failure', async () => {
    const scheduler = make()
    scheduler.reserveLater('t2', { text: 'fails', attachments: [], at: mon(9) })
    fail = new Error('no thread')
    clock = mon(9) + 1000
    for (let i = 0; i <= LATER_AUTO_RETRIES; i += 1) {
      scheduler.tick()
      await settle()
      clock += 30_000
    }
    expect(laters).toHaveLength(LATER_AUTO_RETRIES + 1)
    expect(store.list()).toHaveLength(1)
    const [view] = scheduler.overview().laterSends
    expect(view).toMatchObject({ threadId: 't2', failed: true, error: 'no thread' })
    // After it runs out, it is not sent automatically.
    scheduler.tick()
    await settle()
    expect(laters).toHaveLength(LATER_AUTO_RETRIES + 1)
    // Send again: if it is fixed, it is sent and the row disappears.
    fail = null
    scheduler.retryLater(view!.id)
    await settle()
    expect(laters).toHaveLength(LATER_AUTO_RETRIES + 2)
    expect(store.list()).toHaveLength(0)
  })

  it('TODO 989 (review): a failed reservation can have its content taken out with takeLater, and the row disappears', async () => {
    const scheduler = make()
    scheduler.reserveLater('t2', { text: 'restore', attachments: [], at: mon(9), thinking: null })
    fail = new Error('x')
    clock = mon(9) + 1000
    for (let i = 0; i <= LATER_AUTO_RETRIES; i += 1) {
      scheduler.tick()
      await settle()
      clock += 30_000
    }
    const id = scheduler.overview().laterSends[0]!.id
    expect(scheduler.takeLater(id)).toEqual({ text: 'restore', attachments: [], thinking: null })
    expect(store.list()).toHaveLength(0)
    expect(scheduler.takeLater(id)).toBeNull()
  })

  it('TODO 989 (review): a row that crashed after starting to send (disabled with an empty result) is left as a failure at startup', () => {
    const job = store.createLater('t3', 'failed', [], mon(9), clock)
    store.disable(job.id, clock)
    const scheduler = make()
    scheduler.start()
    expect(scheduler.overview().laterSends).toMatchObject([{ id: job.id, failed: true, error: 'interrupted' }])
  })

  it('code-review (628): if the pause was lifted just before firing, it is deleted without sending', async () => {
    const scheduler = make()
    const reservation = scheduler.reserveResume('thread-done', 'continue', mon(9))
    resumed.add('thread-done')
    clock = mon(9) + 10_000
    scheduler.tick()
    await settle()
    expect(resumes).toEqual([])
    expect(store.get(reservation.id)).toBeNull()
    expect(scheduler.overview().resumeReservations).toEqual([])
  })

  it("code-review (628): cancelResumeFor deletes only that thread's reservation and notifies the change in the list", () => {
    let changes = 0
    const scheduler = new JobScheduler(store, runner(), {
      autoRun: true,
      now: () => clock,
      schedule: () => () => undefined,
      onChanged: () => {
        changes += 1
      }
    })
    const a = scheduler.reserveResume('thread-a', 'continue', mon(9))
    const b = scheduler.reserveResume('thread-b', 'continue', mon(9))
    changes = 0
    scheduler.cancelResumeFor('thread-a')
    expect(store.get(a.id)).toBeNull()
    expect(scheduler.overview().resumeReservations).toEqual([{ id: b.id, threadId: 'thread-b', at: mon(9) }])
    expect(changes).toBe(1)
    // If there is nothing, do not notify.
    scheduler.cancelResumeFor('thread-a')
    expect(changes).toBe(1)
  })

  it("code-review (628): even if the reservation's own send calls threadResumed synchronously, the reservation being fired is not deleted", async () => {
    let scheduler: JobScheduler | null = null
    const base = runner()
    const reentrant: JobRunner = {
      ...base,
      resume: async (threadId, prompt) => {
        // The same as the synchronous first half of SessionManager.send calling `threadResumed`.
        scheduler?.cancelResumeFor(threadId)
        return base.resume(threadId, prompt)
      }
    }
    scheduler = new JobScheduler(store, reentrant, { autoRun: true, now: () => clock, schedule: () => () => undefined })
    const reservation = scheduler.reserveResume('thread-x', 'continue', mon(9))
    clock = mon(9) + 10_000
    scheduler.tick()
    await settle()
    expect(resumes).toEqual([{ threadId: 'thread-x', prompt: 'continue' }])
    // It remains as disabled without being deleted, and the result can also be written.
    const after = store.get(reservation.id)
    expect(after?.enabled).toBe(false)
    expect(after?.lastOutcome).toBe('started')
  })

  it('TODO 628: reserving twice for the same thread replaces the previous reservation', () => {
    const scheduler = make()
    const first = scheduler.reserveResume('thread-a', 'first', mon(9))
    const second = scheduler.reserveResume('thread-a', 'second', mon(10))
    expect(scheduler.overview().resumeReservations).toEqual([{ id: second.id, threadId: 'thread-a', at: mon(10) }])
    expect(first.id).not.toBe(second.id)
  })

  it('TODO 1251: hasJob looks only at whether the row exists (a job whose row cannot be parsed also "exists"; an unknown id does not)', () => {
    const scheduler = make()
    const job = store.create(input(), clock)
    expect(scheduler.hasJob(job.id)).toBe(true)
    expect(scheduler.hasJob('no-such')).toBe(false)
    // After a downgrade etc., a row of an unknown kind or with a broken spec makes `get` return null, but since the row exists, the permission is not deleted.
    db.prepare(`UPDATE scheduled_jobs SET kind = 'from-the-future', spec = 'not-json' WHERE id = ?`).run(job.id)
    expect(store.get(job.id)).toBeNull()
    expect(scheduler.hasJob(job.id)).toBe(true)
  })
})

describe('checkJobInput (re-validating IPC values)', () => {
  const ok = {
    name: 'job',
    enabled: true,
    spec: { kind: 'interval', minutes: 30 },
    action: { kind: 'prompt', prompt: 'p', cwdUri: 'file:///Users/me/work', modelId: null, thinking: null, approvalStrict: false }
  }
  it('the working folder goes through the gate; puts params on the reason-code exception', () => {
    const seen: string[] = []
    expect(checkJobInput(ok, (uri) => seen.push(uri), mon(0)).name).toBe('job')
    expect(seen).toEqual(['file:///Users/me/work'])
    expect(() =>
      checkJobInput(
        ok,
        () => {
          throw new Error('aios-reason:path-excluded')
        },
        mon(0)
      )
    ).toThrow(/path-excluded/)
    expect(() => checkJobInput({ ...ok, spec: { kind: 'interval', minutes: 1 } }, () => undefined, mon(0))).toThrow(
      'aios-reason:schedule-too-frequent {"minutes":5}'
    )
    expect(() => checkJobInput({ ...ok, name: '' }, () => undefined, mon(0))).toThrow('aios-reason:schedule-name-empty')
    expect(() => checkJobInput(42, () => undefined, mon(0))).toThrow(/invalid-value/)
    // Without an owner it does not pass through the choke point (there is no path).
    seen.length = 0
    checkJobInput({ ...ok, action: { ...ok.action, cwdUri: null } }, (uri) => seen.push(uri), mon(0))
    expect(seen).toEqual([])
  })

  it('id', () => {
    expect(asId('abc')).toBe('abc')
    expect(() => asId('')).toThrow(/invalid-value/)
    expect(() => asId(3)).toThrow(/invalid-value/)
  })
})
