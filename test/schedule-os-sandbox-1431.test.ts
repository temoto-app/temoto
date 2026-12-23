/**
 * TODO 1431 / 1496: a scheduled job's own OS sandbox checkbox. The default (the key omitted) is OFF since 1496 - including every row saved
 * before it; only an explicit boolean `true` is kept, stored and passed to the runner.
 */
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { afterEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../src/common/migrations.js'
import { JobScheduler, type JobRunner } from '../src/main/schedule/scheduler.js'
import { ScheduledJobStore, type StoredJob } from '../src/main/schedule/store.js'
import { validateScheduledJobInput } from '../src/shared/schedule.js'

const opened: Db[] = []
afterEach(() => {
  for (const db of opened.splice(0)) db.close()
})

const input = (extra: Record<string, unknown>): unknown => ({
  name: 'release',
  enabled: true,
  spec: { kind: 'interval', minutes: 60 },
  action: { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false, ...extra }
})

describe('validateScheduledJobInput (TODO 1431 / 1496)', () => {
  it('keeps an explicit osSandbox: true', () => {
    const result = validateScheduledJobInput(input({ osSandbox: true }))
    expect(typeof result).toBe('object')
    if (typeof result !== 'object') return
    expect(result.action).toMatchObject({ kind: 'prompt', osSandbox: true })
  })

  it.each([[undefined], [false], ['true'], [1], [null]])('drops osSandbox=%j, which leaves the default (OFF)', (value) => {
    const result = validateScheduledJobInput(input(value === undefined ? {} : { osSandbox: value }))
    expect(typeof result).toBe('object')
    if (typeof result !== 'object') return
    expect(result.action).not.toHaveProperty('osSandbox')
  })
})

describe('the job row and the runner (TODO 1431 / 1496)', () => {
  const build = (): { scheduler: JobScheduler; ran: StoredJob[]; flush: () => Promise<void>; db: Db } => {
    const db = new Database(':memory:')
    opened.push(db)
    runMigrations(db)
    const ran: StoredJob[] = []
    const runner: JobRunner = {
      run: async (job) => {
        ran.push(job as StoredJob)
        return 'thread-1'
      },
      resume: async () => undefined,
      sendLater: async () => undefined,
      isThreadInterrupted: () => false,
      isThreadBusy: () => false,
      hasRoom: () => true
    }
    const scheduler = new JobScheduler(new ScheduledJobStore(db), runner, {
      autoRun: true,
      now: () => Date.now(),
      schedule: () => () => undefined
    })
    return { scheduler, ran, db, flush: () => new Promise((resolve) => setImmediate(resolve)) }
  }
  const action = { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false } as const
  const spec = { kind: 'interval', minutes: 60 } as const

  it('stores the explicit ON, shows it in the list, passes it to the runner, and drops it when the job is saved with it OFF again', async () => {
    const { scheduler, ran, flush } = build()
    const id = scheduler.create({ name: 'release', enabled: true, spec, action: { ...action, osSandbox: true } }).jobs[0]?.id ?? ''
    expect(scheduler.overview().jobs[0]?.action).toMatchObject({ osSandbox: true })
    scheduler.runNow(id)
    await flush()
    expect(ran[0]?.action).toMatchObject({ kind: 'prompt', osSandbox: true })

    scheduler.update(id, { name: 'release', enabled: true, spec, action })
    expect(scheduler.overview().jobs[0]?.action).not.toHaveProperty('osSandbox')
    scheduler.runNow(id)
    await flush()
    expect(ran[1]?.action).not.toHaveProperty('osSandbox')
  })

  it.each([
    ['no key (ON before 1496)', {}],
    ['an explicit false (1431)', { osSandbox: false }]
  ])('a row saved by an earlier version with %s is OFF', async (_label, extra) => {
    const { scheduler, ran, flush, db } = build()
    const id = scheduler.create({ name: 'daily', enabled: true, spec, action }).jobs[0]?.id ?? ''
    const stored = { kind: 'prompt', prompt: 'p', cwd: null, modelId: null, thinking: null, approvalStrict: false, ...extra }
    db.prepare('UPDATE scheduled_jobs SET action = ? WHERE id = ?').run(JSON.stringify(stored), id)
    expect(scheduler.overview().jobs[0]?.action).not.toHaveProperty('osSandbox')
    scheduler.runNow(id)
    await flush()
    expect(ran[0]?.action).not.toHaveProperty('osSandbox')
  })
})
