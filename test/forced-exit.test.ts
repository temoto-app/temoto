/**
 * TODO 1428: the forced end of a quit that a native sheet (a print dialog) keeps open. Driven by a fake clock; the order with the shutdown steps is
 * the point (the forced exit is armed only after the steps, so the DB is closed before anything is ended by force).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { armForcedExit, FORCED_EXIT_DELAY_MS, FORCED_KILL_GRACE_MS, shutdownWithin } from '../src/main/shutdown.js'

describe('armForcedExit', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('does nothing before the delay, exits at the delay, and kills after the grace', () => {
    const exit = vi.fn()
    const kill = vi.fn()
    armForcedExit({ exit, kill })
    vi.advanceTimersByTime(FORCED_EXIT_DELAY_MS - 1)
    expect(exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(kill).not.toHaveBeenCalled()
    vi.advanceTimersByTime(FORCED_KILL_GRACE_MS)
    expect(kill).toHaveBeenCalledTimes(1)
  })

  it('still kills when exit throws', () => {
    const kill = vi.fn()
    armForcedExit({
      exit: () => {
        throw new Error('boom')
      },
      kill
    })
    vi.advanceTimersByTime(FORCED_EXIT_DELAY_MS + FORCED_KILL_GRACE_MS)
    expect(kill).toHaveBeenCalledTimes(1)
  })

  it('is armed only after every shutdown step has finished (never during the steps)', async () => {
    const events: string[] = []
    const exit = vi.fn(() => events.push('exit'))
    let slowDone: () => void = () => undefined
    const slow = new Promise<void>((resolve) => {
      slowDone = resolve
    })
    const run = shutdownWithin(
      [
        { name: 'slow', run: () => slow.then(() => events.push('slow-done')) },
        { name: 'db.close', run: () => events.push('db.close') }
      ],
      {
        quit: () => {
          events.push('quit')
          armForcedExit({ exit, kill: () => undefined })
        },
        onTimeout: () => events.push('timeout')
      }
    )
    // Longer than the forced-exit delay, shorter than the 30 s limit: the steps are still running and nothing is forced.
    await vi.advanceTimersByTimeAsync(FORCED_EXIT_DELAY_MS * 3)
    expect(exit).not.toHaveBeenCalled()
    slowDone()
    await run
    expect(events).toEqual(['slow-done', 'db.close', 'quit'])
    await vi.advanceTimersByTimeAsync(FORCED_EXIT_DELAY_MS)
    expect(events).toEqual(['slow-done', 'db.close', 'quit', 'exit'])
  })

  it('a quit that ends by itself (the process is gone) never reaches the callbacks', () => {
    const exit = vi.fn()
    const kill = vi.fn()
    armForcedExit({ exit, kill })
    // The process ends: fake timers are dropped with it.
    vi.clearAllTimers()
    vi.advanceTimersByTime(FORCED_EXIT_DELAY_MS * 2)
    expect(exit).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })
})

describe('index.ts wiring', () => {
  it('arms the forced exit inside the shutdown quit callback, before the gate finishes', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync('src/main/index.ts', 'utf8')
    const arm = source.indexOf('armForcedExit({')
    const finish = source.indexOf('quitGate.finish()', arm)
    expect(arm).toBeGreaterThan(0)
    expect(finish).toBeGreaterThan(arm)
    expect(source.split('armForcedExit(').length - 1).toBe(1)
  })
})
