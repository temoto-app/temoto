/**
 * TODO 1382 stage 1: the shutdown as a registry (`src/main/shutdown-registry.ts`) and the app's order (`src/main/shutdown-plan.ts`).
 * No model is called; the services are fakes that only record when they are stopped.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { log } from '../src/common/logger.js'
import { SHUTDOWN_TIMEOUT_MS } from '../src/main/shutdown.js'
import { ShutdownRegistry, validateShutdownPlan, type ShutdownDbStepOf, type ShutdownPlan } from '../src/main/shutdown-registry.js'
import { SHUTDOWN_PLAN } from '../src/main/shutdown-plan.js'

const PLAN = [
  { phase: 'early', db: 'open', steps: ['a', 'b'] },
  { phase: 'late', db: 'open', steps: ['c'] },
  { phase: 'db', db: 'closes', steps: ['db.close'] },
  { phase: 'after', db: 'closed', steps: ['d', 'e'] }
] as const satisfies ShutdownPlan

const noop = { quit: () => undefined, onTimeout: () => undefined }

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('ShutdownRegistry: order', () => {
  it('runs the steps in the order of the plan, whatever the order they were registered in, then quit', async () => {
    const calls: string[] = []
    const registry = new ShutdownRegistry(PLAN)
    registry.add('e', 'no-db', () => calls.push('e'))
    registry.add('db.close', 'db', () => calls.push('db.close'))
    registry.add('c', 'db', () => calls.push('c'))
    registry.add('a', 'db', () => calls.push('a'))
    registry.add('d', 'no-db', () => calls.push('d'))
    await registry.run({ ...noop, quit: () => calls.push('quit') })
    // `b` was never registered: nothing runs for it (what `service?.stop()` on a null service did).
    expect(calls).toEqual(['a', 'c', 'db.close', 'd', 'e', 'quit'])
    expect(registry.state).toBe('done')
  })

  it('waits for each step before the next one starts', async () => {
    const calls: string[] = []
    const registry = new ShutdownRegistry(PLAN)
    let release: () => void = () => undefined
    registry.add('a', 'db', async () => {
      calls.push('a.start')
      await new Promise<void>((resolve) => (release = resolve))
      calls.push('a.end')
    })
    registry.add('b', 'db', () => calls.push('b'))
    const done = registry.run(noop)
    await Promise.resolve()
    expect(calls).toEqual(['a.start'])
    release()
    await done
    expect(calls).toEqual(['a.start', 'a.end', 'b'])
  })

  it('a step that throws or rejects is logged under its name and the next one still runs', async () => {
    const errors = vi.spyOn(log, 'error').mockImplementation(() => undefined)
    const calls: string[] = []
    const quit = vi.fn()
    const registry = new ShutdownRegistry(PLAN)
    registry.add('a', 'db', () => {
      throw new Error('sync boom')
    })
    registry.add('b', 'db', async () => {
      throw new Error('async boom')
    })
    registry.add('c', 'db', () => calls.push('c'))
    registry.add('db.close', 'db', () => calls.push('db.close'))
    await registry.run({ ...noop, quit })
    expect(calls).toEqual(['c', 'db.close'])
    expect(quit).toHaveBeenCalledTimes(1)
    const failed = errors.mock.calls.filter(([event]) => event === 'app.quit.step-failed').map(([, fields]) => (fields as { step: string }).step)
    expect(failed).toEqual(['a', 'b'])
  })

  it('past the limit it falls back to onTimeout and does not call quit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(log, 'error').mockImplementation(() => undefined)
    const quit = vi.fn()
    const onTimeout = vi.fn()
    let release: () => void = () => undefined
    const registry = new ShutdownRegistry(PLAN)
    registry.add('c', 'db', () => new Promise<void>((resolve) => (release = resolve)))
    const done = registry.run({ quit, onTimeout, timeoutMs: SHUTDOWN_TIMEOUT_MS })
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1)
    expect(onTimeout).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    release()
    await done
    expect(quit).not.toHaveBeenCalled()
  })

  it('run twice runs once (the second call gets the same promise)', async () => {
    const calls: string[] = []
    const registry = new ShutdownRegistry(PLAN)
    registry.add('a', 'db', () => calls.push('a'))
    const quit = vi.fn()
    expect(registry.state).toBe('idle')
    const first = registry.run({ ...noop, quit })
    expect(registry.state).toBe('running')
    const second = registry.run({ ...noop, quit })
    expect(second).toBe(first)
    await first
    await registry.run({ ...noop, quit })
    expect(calls).toEqual(['a'])
    expect(quit).toHaveBeenCalledTimes(1)
  })
})

describe('ShutdownRegistry: registration during the shutdown', () => {
  it('a step not reached yet still runs; a step already passed is refused and never runs', async () => {
    const calls: string[] = []
    const results: Record<string, boolean> = {}
    const registry = new ShutdownRegistry(PLAN)
    registry.add('b', 'db', () => {
      calls.push('b')
      // What a `bootstrap` still finishing does: it creates services while the shutdown is already going.
      results.passed = registry.add('a', 'db', () => calls.push('a (late)'))
      results.ahead = registry.add('c', 'db', () => calls.push('c (late)'))
    })
    registry.add('db.close', 'db', () => {
      calls.push('db.close')
      results.close = registry.add('d', 'no-db', () => calls.push('d (late)'))
    })
    await registry.run(noop)
    expect(results).toEqual({ passed: false, ahead: true, close: true })
    expect(calls).toEqual(['b', 'c (late)', 'db.close', 'd (late)'])
  })

  it('after the shutdown is over, nothing is accepted', async () => {
    const registry = new ShutdownRegistry(PLAN)
    await registry.run(noop)
    expect(registry.state).toBe('done')
    const run = vi.fn()
    expect(registry.add('e', 'no-db', run)).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('ShutdownRegistry: what it refuses', () => {
  it('a registration that touches the DB for a step after db.close does not compile, and throws if forced', () => {
    const registry = new ShutdownRegistry(PLAN)
    // @ts-expect-error `d` runs after the DB is closed, so it cannot be a 'db' step.
    expect(() => registry.add('d', 'db', () => undefined)).toThrow(/touches the DB but runs after it is closed/)
    // The same step without the DB is fine, and so is 'db' for the step that closes it.
    expect(registry.add('d', 'no-db', () => undefined)).toBe(true)
    expect(registry.add('db.close', 'db', () => undefined)).toBe(true)
  })

  it('an unknown step does not compile and throws; a step registered twice throws', () => {
    const registry = new ShutdownRegistry(PLAN)
    // @ts-expect-error not a step of the plan.
    expect(() => registry.add('nope', 'no-db', () => undefined)).toThrow(/unknown step nope/)
    registry.add('a', 'db', () => undefined)
    expect(() => registry.add('a', 'db', () => undefined)).toThrow(/registered twice/)
  })

  it('refuses a plan whose phases go back to an open DB, list a step twice, or close the DB twice', () => {
    expect(() =>
      validateShutdownPlan([
        { phase: 'db', db: 'closes', steps: ['db.close'] },
        { phase: 'writer', db: 'open', steps: ['write'] }
      ])
    ).toThrow(/after the DB was closed/)
    expect(() =>
      validateShutdownPlan([
        { phase: 'after', db: 'closed', steps: ['x'] },
        { phase: 'db', db: 'closes', steps: ['db.close'] }
      ])
    ).toThrow(/after the DB was closed/)
    expect(() =>
      validateShutdownPlan([
        { phase: 'one', db: 'open', steps: ['a'] },
        { phase: 'two', db: 'open', steps: ['a'] }
      ])
    ).toThrow(/listed twice/)
    expect(() =>
      validateShutdownPlan([
        { phase: 'db', db: 'closes', steps: ['x'] },
        { phase: 'db2', db: 'closes', steps: ['y'] }
      ])
    ).toThrow(/more than one phase/)
    expect(() => validateShutdownPlan(PLAN)).not.toThrow()
  })
})

/**
 * The order of the shutdown, written out by hand. It started as a copy of the hand-written list `runShutdown` had before TODO 1382 (wave 115);
 * the step names are what `app.quit.step-failed` logs, so the log of a shutdown keeps its events and their order as long as this list does.
 * A change of `SHUTDOWN_PLAN` has to be made here too, on purpose.
 */
const EXPECTED_ORDER = [
  'persistSession',
  'pluginSurfaces.dispose',
  'webViews.shutdown',
  'webExtras.shutdown',
  'closingDown',
  'timers',
  'gitStatus.dispose',
  'recentFiles.dispose',
  'voice.dispose',
  // TODO 1523: a hidden window drawing a PDF is a child process like the ones above.
  'htmlPdf.stop',
  'sessions.beginStop',
  'backups.stop',
  'credentials.stop',
  'dataTransfer.stop',
  'jobScheduler.stop',
  'triggers.stop',
  'proposals.stop',
  'agentUpdates.stop',
  'sessions.stop',
  'plugins.stop',
  'indexClient.stop',
  'gateway.stop',
  'audit.dispose',
  'carriedDrafts.stop',
  'carriedViewerDrafts.stop',
  'carriedReservations.stop',
  'db.close',
  'relaunch.commit',
  'update.applyAtQuit',
  'log',
  'closeLogFile'
]

describe("the app's shutdown plan (src/main/shutdown-plan.ts)", () => {
  it('keeps the order written out here (first the list it replaced), step for step', () => {
    expect(SHUTDOWN_PLAN.flatMap((phase) => [...phase.steps])).toEqual(EXPECTED_ORDER)
  })

  it('with a fake service on every step, the stops and their failure lines come in the old order, and db.close is followed only by steps that do not touch the DB', async () => {
    const errors = vi.spyOn(log, 'error').mockImplementation(() => undefined)
    const calls: string[] = []
    const registry = new ShutdownRegistry(SHUTDOWN_PLAN)
    for (const phase of SHUTDOWN_PLAN) {
      for (const step of phase.steps) {
        const run = (): void => {
          calls.push(step)
          throw new Error('fake')
        }
        if (phase.db === 'closed') registry.add(step, 'no-db', run)
        else registry.add(step as ShutdownDbStepOf<typeof SHUTDOWN_PLAN>, 'db', run)
      }
    }
    expect(registry.unregistered()).toEqual([])
    await registry.run(noop)
    expect(calls).toEqual(EXPECTED_ORDER)
    const failed = errors.mock.calls.filter(([event]) => event === 'app.quit.step-failed').map(([, fields]) => (fields as { step: string }).step)
    expect(failed).toEqual(EXPECTED_ORDER)
    expect(SHUTDOWN_PLAN.slice(SHUTDOWN_PLAN.findIndex((phase) => phase.db === 'closes') + 1).flatMap((phase) => [...phase.steps])).toEqual([
      'relaunch.commit',
      'update.applyAtQuit',
      'log',
      'closeLogFile'
    ])
  })

  it('every step of the plan is registered exactly once in src/main/index.ts, and nothing else runs the shutdown', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'main', 'index.ts'), 'utf8')
    for (const step of EXPECTED_ORDER) {
      const count = source.split(`shutdownSteps.add('${step}',`).length - 1
      expect(count, step).toBe(1)
    }
    expect(source.split('shutdownSteps.add(').length - 1).toBe(EXPECTED_ORDER.length)
    // The old direct call is gone: the only way into the shutdown is the registry.
    expect(source).not.toContain('shutdownWithin(')
    expect(source.split('shutdownSteps.run(').length - 1).toBe(1)
  })
})
