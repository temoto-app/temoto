/**
 * TODO 1395 (wave 116 bundle B): several times a day for scheduled runs (`{ kind: 'daily' | 'days', times }`).
 *
 * - Normalization (trim, HH:MM, de-duplicate, ascending), the old `time`-only shape read as `times: [time]`
 * - Next time / runs per day with several times (also a set a single cron expression cannot say, like 09:00 and 12:30)
 * - Checks: empty, unreadable, and the 5-minute gap (across midnight too)
 * - The stored JSON also carries `time`, so the previous version (which only knows `time`) still runs the job once a day
 * - Catch-up after being stopped / asleep: once, however many of the times were missed (the anchor moves to now)
 * - The editor's helpers (`describeSpec`, `switchSpecKind`)
 *
 * Does not call the model.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import {
  MIN_SCHEDULE_INTERVAL_MINUTES,
  checkScheduleSpec,
  formatTimeOfDay,
  nextScheduleTime,
  normalizeScheduleSpec,
  normalizeTimes,
  readScheduleSpec,
  runsPerDay,
  scheduleSpecJson,
  specToCron,
  validateScheduledJobInput,
  type ScheduleSpec,
  type ScheduledJobInput
} from '../src/shared/schedule.js'
import { ScheduledJobStore, type StoredJob } from '../src/main/schedule/store.js'
import { JobScheduler, type JobRunner } from '../src/main/schedule/scheduler.js'
import { checkJobInput } from '../src/main/schedule/input.js'
import { describeSpec, switchSpecKind } from '../src/renderer/src/schedule-format.js'
import { translate } from '../src/renderer/src/i18n/index.js'

const MIN = 60_000
const DAY = 24 * 60 * MIN
/** Local time of 2026-10-05 (Mon). */
const mon = (hour: number, minute = 0): number => new Date(2026, 9, 5, hour, minute, 0, 0).getTime()
const four = ['09:00', '12:00', '15:00', '18:00']
const prompt = { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false } as const

describe('normalizing a list of times', () => {
  it('trims, pads to HH:MM, drops duplicates and sorts ascending; unreadable entries are kept after the readable ones', () => {
    expect(normalizeTimes([' 18:00', '9:00', '09:00', '12:5'])).toEqual(['09:00', '18:00', '12:5'])
    expect(normalizeTimes([])).toEqual([])
  })

  it('readScheduleSpec: `times` wins, a row with only `time` is read as [time] (no migration), and a non-string entry is unreadable', () => {
    expect(readScheduleSpec({ kind: 'daily', times: ['18:00', '09:00'] })).toEqual({ kind: 'daily', times: ['09:00', '18:00'] })
    expect(readScheduleSpec({ kind: 'daily', time: ' 8:00 ' })).toEqual({ kind: 'daily', times: ['08:00'] })
    expect(readScheduleSpec({ kind: 'daily', times: ['07:00'], time: '09:00' })).toEqual({ kind: 'daily', times: ['07:00'] })
    expect(readScheduleSpec({ kind: 'days', days: [3, 1], time: '10:00' })).toEqual({ kind: 'days', days: [1, 3], times: ['10:00'] })
    expect(readScheduleSpec({ kind: 'daily', times: [900] })).toBeNull()
    expect(readScheduleSpec({ kind: 'daily', times: 'x' })).toBeNull()
    expect(readScheduleSpec({ kind: 'daily' })).toBeNull()
    expect(readScheduleSpec({ kind: 'daily', times: new Array(1441).fill('09:00') })).toBeNull()
    expect(readScheduleSpec({ kind: 'daily', times: [] })).toEqual({ kind: 'daily', times: [] })
  })
})

describe('next time and runs per day', () => {
  it('daily with four times: the next one after the anchor, then the next day', () => {
    const spec: ScheduleSpec = { kind: 'daily', times: four }
    expect(nextScheduleTime(spec, mon(8))).toBe(mon(9))
    expect(nextScheduleTime(spec, mon(9))).toBe(mon(12))
    expect(nextScheduleTime(spec, mon(16))).toBe(mon(18))
    expect(nextScheduleTime(spec, mon(18))).toBe(mon(9) + DAY)
    expect(runsPerDay(spec, mon(0))).toBe(4)
  })

  it('times that share no minute or hour (09:00 and 12:30) work, which one cron expression cannot say', () => {
    const spec: ScheduleSpec = { kind: 'daily', times: ['12:30', '09:00'] }
    expect(nextScheduleTime(spec, mon(8))).toBe(mon(9))
    expect(nextScheduleTime(spec, mon(9))).toBe(mon(12, 30))
    expect(nextScheduleTime(spec, mon(13))).toBe(mon(9) + DAY)
    expect(runsPerDay(spec, mon(0))).toBe(2)
  })

  it('days: the same times on every chosen weekday (owner decision: no per-weekday times)', () => {
    // 2026-10-05 is a Monday; Mon / Wed.
    const spec: ScheduleSpec = { kind: 'days', days: [1, 3], times: ['09:00', '18:00'] }
    expect(nextScheduleTime(spec, mon(10))).toBe(mon(18))
    expect(nextScheduleTime(spec, mon(18))).toBe(mon(9) + 2 * DAY)
    expect(nextScheduleTime(spec, mon(9) + 2 * DAY)).toBe(mon(18) + 2 * DAY)
    expect(runsPerDay(spec, mon(0))).toBe(2)
  })

  it('the same time twice counts once', () => {
    expect(runsPerDay({ kind: 'daily', times: ['09:00', '9:00'] }, mon(0))).toBe(1)
  })

  it('specToCron: one expression only when the minute or the hour is shared, otherwise the first time', () => {
    expect(specToCron({ kind: 'daily', times: four })).toBe('0 9,12,15,18 * * *')
    expect(specToCron({ kind: 'days', days: [5, 1], times: ['09:00', '09:30'] })).toBe('0,30 9 * * 1,5')
    expect(specToCron({ kind: 'daily', times: ['09:00', '12:30'] })).toBe('0 9 * * *')
  })
})

describe('checks', () => {
  const from = mon(0)

  it('empty list is schedule-times-empty, unreadable is schedule-time-invalid', () => {
    expect(checkScheduleSpec({ kind: 'daily', times: [] }, from)).toBe('schedule-times-empty')
    expect(checkScheduleSpec({ kind: 'days', days: [1], times: [] }, from)).toBe('schedule-times-empty')
    expect(checkScheduleSpec({ kind: 'days', days: [], times: [] }, from)).toBe('schedule-days-empty')
    expect(checkScheduleSpec({ kind: 'daily', times: ['09:00', '25:00'] }, from)).toBe('schedule-time-invalid')
    expect(checkScheduleSpec({ kind: 'daily', times: [''] }, from)).toBe('schedule-time-invalid')
    expect(nextScheduleTime({ kind: 'daily', times: [] }, from)).toBeNull()
  })

  it('no upper limit on the count; only the gap (at least the minimum) matters', () => {
    expect(MIN_SCHEDULE_INTERVAL_MINUTES).toBe(5)
    const every5 = Array.from({ length: 20 }, (_, i) => formatTimeOfDay(10 + Math.floor((i * 5) / 60), (i * 5) % 60))
    expect(checkScheduleSpec({ kind: 'daily', times: every5 }, from)).toBeNull()
    expect(checkScheduleSpec({ kind: 'daily', times: ['09:00', '09:05'] }, from)).toBeNull()
    expect(checkScheduleSpec({ kind: 'daily', times: ['09:00', '09:04'] }, from)).toBe('schedule-too-frequent')
    expect(checkScheduleSpec({ kind: 'days', days: [1, 2], times: ['09:00', '09:04'] }, from)).toBe('schedule-too-frequent')
  })

  it('the gap across midnight counts: 23:58 and 00:01 are refused every day', () => {
    expect(checkScheduleSpec({ kind: 'daily', times: ['23:58', '00:01'] }, from)).toBe('schedule-too-frequent')
    expect(checkScheduleSpec({ kind: 'daily', times: ['23:55', '00:00'] }, from)).toBeNull()
    // On chosen weekdays the real runs are what matter: Mon 23:58 then Tue 00:01 is 3 minutes, Mon alone has none.
    expect(checkScheduleSpec({ kind: 'days', days: [1, 2], times: ['23:58', '00:01'] }, from)).toBe('schedule-too-frequent')
    expect(checkScheduleSpec({ kind: 'days', days: [1], times: ['23:58', '00:01'] }, from)).toBeNull()
  })

  it('a short gap at the very end of the week is still found with hundreds of times a day', () => {
    // 00:01 and then every 5 minutes up to 23:51, plus 23:58: the only short gap is the last chosen day 23:58 -> the next chosen day 00:01
    // when those days are adjacent (Sun -> Mon). It comes after more than a thousand runs, which the old limit of 1000 never reached.
    const dense = Array.from({ length: 287 }, (_, i) => formatTimeOfDay(Math.floor((1 + i * 5) / 60), (1 + i * 5) % 60))
    expect(dense[0]).toBe('00:01')
    expect(dense[dense.length - 1]).toBe('23:51')
    const times = [...dense, '23:58']
    const monday = new Date(2026, 11, 7, 0, 0, 30).getTime()
    expect(checkScheduleSpec({ kind: 'days', days: [1, 3, 5, 0], times }, monday)).toBe('schedule-too-frequent')
    // Without the adjacent pair (Mon / Wed / Fri) the same set is fine.
    expect(checkScheduleSpec({ kind: 'days', days: [1, 3, 5], times }, monday)).toBeNull()
  })

  it('the same checks run on the IPC path (validateScheduledJobInput / checkJobInput), and the old `time` shape still passes', () => {
    const base = { name: 'job', enabled: true, action: prompt }
    const ok = validateScheduledJobInput({ ...base, spec: { kind: 'daily', times: ['18:00', '9:00', '09:00'] } }, from)
    expect((ok as ScheduledJobInput).spec).toEqual({ kind: 'daily', times: ['09:00', '18:00'] })
    expect((validateScheduledJobInput({ ...base, spec: { kind: 'daily', time: '08:00' } }, from) as ScheduledJobInput).spec).toEqual({
      kind: 'daily',
      times: ['08:00']
    })
    expect(validateScheduledJobInput({ ...base, spec: { kind: 'daily', times: [] } }, from)).toBe('schedule-times-empty')
    expect(validateScheduledJobInput({ ...base, spec: { kind: 'daily', times: ['23:58', '00:01'] } }, from)).toBe('schedule-too-frequent')
    expect(() => checkJobInput({ ...base, spec: { kind: 'daily', times: [] } }, () => undefined, from)).toThrow(
      'aios-reason:schedule-times-empty'
    )
    expect(() => checkJobInput({ ...base, spec: { kind: 'daily', times: ['09:00', '09:01'] } }, () => undefined, from)).toThrow(
      'aios-reason:schedule-too-frequent'
    )
  })
})

describe('stored shape and the previous version', () => {
  let db: Db
  let store: ScheduledJobStore
  beforeEach(() => {
    db = new Database(':memory:')
    runMigrations(db)
    store = new ScheduledJobStore(db)
  })
  afterEach(() => db.close())
  const rawSpec = (id: string): Record<string, unknown> =>
    JSON.parse((db.prepare('SELECT spec FROM scheduled_jobs WHERE id = ?').get(id) as { spec: string }).spec)

  /** What 0.115.x does with a stored spec: it reads `time` only (see its `readScheduleSpec`) and keeps the row. */
  const previousVersionReads = (json: string): ScheduleSpec | null => {
    const value = JSON.parse(json) as Record<string, unknown>
    if (value['kind'] === 'daily' && typeof value['time'] === 'string') return { kind: 'daily', times: [value['time'].trim()] }
    if (value['kind'] === 'days' && typeof value['time'] === 'string' && Array.isArray(value['days'])) {
      return { kind: 'days', days: value['days'] as never, times: [value['time'].trim()] }
    }
    return null
  }

  it('writes `time` (the earliest) beside `times`, so the previous version still runs it once a day', () => {
    const job = store.create({ name: 'j', enabled: true, spec: { kind: 'daily', times: ['18:00', '09:00'] }, action: prompt }, mon(0))
    expect(rawSpec(job.id)).toEqual({ kind: 'daily', times: ['09:00', '18:00'], time: '09:00' })
    const days = store.create({ name: 'd', enabled: true, spec: { kind: 'days', days: [3, 1], times: ['12:00', '08:00'] }, action: prompt }, mon(0))
    expect(rawSpec(days.id)).toEqual({ kind: 'days', days: [1, 3], times: ['08:00', '12:00'], time: '08:00' })
    // The previous version neither drops nor floods the row: it is a valid once-a-day job at the first time.
    const old = previousVersionReads(scheduleSpecJson({ kind: 'daily', times: ['18:00', '09:00'] }))
    expect(old).toEqual({ kind: 'daily', times: ['09:00'] })
    expect(checkScheduleSpec(old as ScheduleSpec, mon(0))).toBeNull()
    expect(nextScheduleTime(old as ScheduleSpec, mon(8))).toBe(mon(9))
  })

  it('reading it back gives the same spec, and saving the same value is not a change (the anchor stays)', () => {
    const spec: ScheduleSpec = { kind: 'daily', times: ['09:00', '18:00'] }
    const job = store.create({ name: 'j', enabled: true, spec, action: prompt }, mon(0))
    expect(store.get(job.id)?.spec).toEqual(spec)
    const updated = store.updateJob(job.id, { name: 'renamed', enabled: true, spec: { kind: 'daily', times: ['18:00', '9:00'] }, action: prompt }, mon(5))
    expect(updated?.anchorAt).toBe(mon(0))
  })

  it('a row written before this change (only `time`) is read as one time and saved with both', () => {
    db.prepare(
      `INSERT INTO scheduled_jobs (id, name, enabled, kind, spec, action, anchor_at, created_at, updated_at)
       VALUES ('old', 'old', 1, 'prompt', ?, ?, ?, ?, ?)`
    ).run(JSON.stringify({ kind: 'daily', time: '08:00' }), JSON.stringify({ kind: 'prompt', prompt: 'p', cwd: null }), mon(0), mon(0), mon(0))
    expect(store.get('old')?.spec).toEqual({ kind: 'daily', times: ['08:00'] })
    store.updateJob('old', { name: 'old', enabled: true, spec: { kind: 'daily', times: ['08:00', '20:00'] }, action: prompt }, mon(1))
    expect(rawSpec('old')).toEqual({ kind: 'daily', times: ['08:00', '20:00'], time: '08:00' })
  })

  it('normalizeScheduleSpec: daily / days are put in the one form', () => {
    expect(normalizeScheduleSpec({ kind: 'daily', times: ['18:00', '9:00', '09:00'] })).toEqual({ kind: 'daily', times: ['09:00', '18:00'] })
  })
})

describe('catch-up after being stopped (JobScheduler, fake clock)', () => {
  let db: Db
  let store: ScheduledJobStore
  let clock: number
  let runs: StoredJob[]
  const runner = (): JobRunner => ({
    run: async (job) => {
      runs.push(job)
      return `thread-${runs.length}`
    },
    resume: async () => undefined,
    sendLater: async () => undefined,
    isThreadInterrupted: () => true,
    isThreadBusy: () => false,
    hasRoom: () => true
  })
  const make = (): JobScheduler => new JobScheduler(store, runner(), { autoRun: true, now: () => clock, schedule: () => () => undefined })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
  }
  beforeEach(() => {
    db = new Database(':memory:')
    runMigrations(db)
    store = new ScheduledJobStore(db)
    clock = mon(7)
    runs = []
  })
  afterEach(() => db.close())

  it('several times passed while the app was stopped: one run at startup, then the next time after now (the rule of a single time is kept)', async () => {
    const job = store.create({ name: 'j', enabled: true, spec: { kind: 'daily', times: four }, action: { ...prompt, cwdUri: 'file:///tmp/w' } }, clock)
    // 09:00, 12:00 and 15:00 were missed (and 18:00 of the day before has nothing to do with it); launched at 16:00.
    clock = mon(16)
    const scheduler = make()
    scheduler.start()
    await settle()
    expect(runs).toHaveLength(1)
    scheduler.tick()
    await settle()
    expect(runs).toHaveLength(1)
    expect(store.get(job.id)?.anchorAt).toBe(clock)
    expect(scheduler.overview().jobs[0]?.nextRunAt).toBe(mon(18))
    clock = mon(18) + 10_000
    scheduler.tick()
    await settle()
    expect(runs).toHaveLength(2)
  })

  it('asleep for days across all the times: the first tick after waking runs once', async () => {
    const job = store.create({ name: 'j', enabled: true, spec: { kind: 'days', days: [1, 2, 3, 4, 5], times: four }, action: { ...prompt, cwdUri: 'file:///tmp/w' } }, clock)
    clock = mon(7) + 3 * DAY + 30 * MIN
    const scheduler = make()
    expect(scheduler.tick().get(job.id)).toBe('run')
    await settle()
    expect(scheduler.tick().get(job.id)).toBe('not-due')
    expect(runs).toHaveLength(1)
  })
})

describe('display and the editor helpers', () => {
  const en = (key: string, params?: Readonly<Record<string, string | number>>): string => translate('en', key, params)
  const ja = (key: string, params?: Readonly<Record<string, string | number>>): string => translate('ja', key, params)

  it('describeSpec lists the times in ascending order', () => {
    expect(describeSpec(en, { kind: 'daily', times: ['18:00', '9:00'] })).toBe('Every day at 09:00, 18:00')
    expect(describeSpec(en, { kind: 'days', days: [1, 2, 3, 4, 5], times: four })).toBe('Weekdays at 09:00, 12:00, 15:00, 18:00')
    expect(describeSpec(ja, { kind: 'days', days: [1, 3], times: ['09:00', '12:30'] })).toBe('月・水 09:00, 12:30')
    expect(describeSpec(en, { kind: 'weekdays', time: '8:00' })).toBe('Weekdays at 08:00')
  })

  it('switching the kind keeps the times; to cron it keeps them where one expression can say them', () => {
    expect(switchSpecKind({ kind: 'daily', times: four }, 'days')).toEqual({ kind: 'days', days: [1, 2, 3, 4, 5], times: four })
    expect(switchSpecKind({ kind: 'days', days: [6], times: ['09:00', '18:00'] }, 'daily')).toEqual({ kind: 'daily', times: ['09:00', '18:00'] })
    expect(switchSpecKind({ kind: 'daily', times: four }, 'cron')).toEqual({ kind: 'cron', expression: '0 9,12,15,18 * * *' })
    expect(switchSpecKind({ kind: 'interval', minutes: 60 }, 'daily')).toEqual({ kind: 'daily', times: ['08:00'] })
  })
})
