/**
 * TODO 1405 (3, migration 54): an unattended run that wanted the OS sandbox but started without it is remembered on the conversation
 * (`threads.sandbox_missing`) and reported on the job's list row (the trigger row is covered in `trigger-view.test.ts`).
 */
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { afterEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../src/common/migrations.js'
import { JobScheduler, type JobRunner } from '../src/main/schedule/scheduler.js'
import { ScheduledJobStore } from '../src/main/schedule/store.js'

const opened: Db[] = []
afterEach(() => {
  for (const db of opened.splice(0)) db.close()
})

describe('migration 54 (TODO 1405)', () => {
  it('adds threads.sandbox_missing with a default of 0 and can be applied over a database that already has it', () => {
    const db = new Database(':memory:')
    opened.push(db)
    runMigrations(db)
    const columns = db.prepare(`PRAGMA table_info(threads)`).all() as { name: string; dflt_value: string | null }[]
    expect(columns.find((c) => c.name === 'sandbox_missing')?.dflt_value).toBe('0')
    expect(() => runMigrations(db)).not.toThrow()
  })
})

describe('the scheduled-job list row (TODO 1405 (3))', () => {
  const build = (missing: boolean | undefined): { scheduler: JobScheduler; flush: () => Promise<void> } => {
    const db = new Database(':memory:')
    opened.push(db)
    runMigrations(db)
    const runner: JobRunner = {
      run: async () => 'thread-1',
      resume: async () => undefined,
      sendLater: async () => undefined,
      isThreadInterrupted: () => false,
      isThreadBusy: () => false,
      ...(missing === undefined ? {} : { isSandboxMissing: (id: string) => id === 'thread-1' && missing }),
      hasRoom: () => true
    }
    const scheduler = new JobScheduler(new ScheduledJobStore(db), runner, {
      autoRun: true,
      now: () => Date.now(),
      schedule: () => () => undefined
    })
    return { scheduler, flush: () => new Promise((resolve) => setImmediate(resolve)) }
  }
  const create = (scheduler: JobScheduler): string => {
    const overview = scheduler.create({
      name: 'daily',
      enabled: true,
      spec: { kind: 'interval', minutes: 60 },
      action: { kind: 'prompt', prompt: 'p', cwdUri: null, modelId: null, thinking: null, approvalStrict: false }
    })
    return overview.jobs[0]?.id ?? ''
  }

  it.each([
    [true, true],
    [false, false],
    [undefined, false]
  ])('the last conversation missing=%s gives a mark=%s', async (missing, mark) => {
    const { scheduler, flush } = build(missing)
    const id = create(scheduler)
    scheduler.runNow(id)
    await flush()
    const job = scheduler.overview().jobs.find((j) => j.id === id)
    expect(job?.lastThreadId).toBe('thread-1')
    expect(job?.lastSandboxMissing === true).toBe(mark)
    if (!mark) expect(job).not.toHaveProperty('lastSandboxMissing')
  })
})
