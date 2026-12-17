import { describe, expect, it } from 'vitest'
import { startLoopWatch } from '../src/common/loop-watch.js'
import type { LogFields } from '../src/common/logger.js'

function harness(opts: { reportMs?: number } = {}) {
  let t = 0
  let wall = 1_000_000
  let cpu = 0
  let tick: (() => void) | null = null
  let cancelled = 0
  const lines: Array<{ event: string; fields: LogFields }> = []
  const watch = startLoopWatch({
    now: () => t,
    wallNow: () => wall,
    cpuNow: () => cpu,
    schedule: (fn) => {
      tick = fn
      return () => {
        cancelled += 1
        tick = null
      }
    },
    emit: (event, fields) => lines.push({ event, fields }),
    intervalMs: 50,
    thresholdMs: 200,
    reportMs: opts.reportMs ?? 1000,
    suspendGapMs: 2000
  })
  /** Advances the clock by `ms` and fires one tick (the timer fired `ms` after the previous one). */
  const fire = (ms: number, asleepMs = 0, cpuMs = 0): void => {
    t += ms
    wall += ms + asleepMs // asleep time moves only the wall clock
    cpu += cpuMs
    tick?.()
  }
  return { watch, fire, lines, cancelled: () => cancelled }
}

describe('loop watch', () => {
  it('writes nothing when every tick is on time or below the threshold', () => {
    const h = harness()
    for (let i = 0; i < 40; i++) h.fire(i % 2 === 0 ? 50 : 200)
    expect(h.lines).toEqual([])
  })

  it('sums stalls at or above the threshold into one line per window', () => {
    const h = harness()
    h.fire(50)
    h.fire(250) // late by 200 -> counts
    h.fire(50)
    h.fire(650) // late by 600
    for (let i = 0; i < 20; i++) h.fire(50)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]?.event).toBe('main.loop.stall')
    expect(h.lines[0]?.fields).toMatchObject({ count: 2, maxMs: 600, totalMs: 800, top: '600,200', thresholdMs: 200 })
  })

  it('TODO 1415: puts the process CPU time of the late intervals on the stall line (busy vs. not scheduled)', () => {
    const h = harness({ reportMs: 60_000 })
    h.fire(50, 0, 40) // on time: its CPU is not counted
    h.fire(3050, 0, 2990) // held by work: CPU close to the stall
    h.fire(4050, 0, 15) // the process was hardly running (App Nap / paging): CPU far below the stall
    for (let i = 0; i < 20; i++) h.fire(50, 0, 1)
    h.watch.stop()
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]?.fields).toMatchObject({ count: 2, maxMs: 4000, totalMs: 7000, cpuMs: 3005 })
  })

  it('does not carry a reported window into the next one', () => {
    const h = harness()
    h.fire(450)
    for (let i = 0; i < 40; i++) h.fire(50)
    expect(h.lines).toHaveLength(1)
  })

  it('counts a 39-second synchronous block as a stall, not as sleep', () => {
    const h = harness()
    h.fire(39_050)
    for (let i = 0; i < 25; i++) h.fire(50)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]?.fields).toMatchObject({ count: 1, maxMs: 39_000 })
    expect(h.lines[0]?.fields['suspended']).toBeUndefined()
  })

  it('counts a 10-second sleep (only the wall clock moved) as suspended, not as a stall', () => {
    const h = harness()
    h.fire(50, 10_000)
    for (let i = 0; i < 25; i++) h.fire(50)
    expect(h.lines).toHaveLength(1)
    // TODO 1415: a window that only slept is its own event, with no stall fields.
    expect(h.lines[0]?.event).toBe('main.loop.suspended')
    expect(h.lines[0]?.fields).toMatchObject({ suspended: 1, suspendedMs: 10_000 })
    expect(h.lines[0]?.fields['count']).toBeUndefined()
  })

  it('separates a stall right after waking from the sleep itself', () => {
    const h = harness()
    h.fire(350, 10_000)
    for (let i = 0; i < 25; i++) h.fire(50)
    expect(h.lines[0]?.event).toBe('main.loop.stall')
    expect(h.lines[0]?.fields).toMatchObject({ count: 1, maxMs: 300, suspended: 1, suspendedMs: 10_000 })
  })

  it('trusts noteSuspend / noteResume when the monotonic clock kept running in sleep', () => {
    const h = harness()
    h.watch.noteSuspend()
    h.watch.noteResume()
    h.fire(60_050) // both clocks moved, but the OS said it slept
    h.fire(450) // a real stall afterwards still counts
    for (let i = 0; i < 25; i++) h.fire(50)
    expect(h.lines[0]?.event).toBe('main.loop.suspended')
    expect(h.lines[0]?.fields).toMatchObject({ suspended: 1, suspendedMs: 60_000 })
    h.watch.stop()
    expect(h.lines.at(-1)?.event).toBe('main.loop.stall')
    expect(h.lines.at(-1)?.fields).toMatchObject({ count: 1, maxMs: 400 })
  })

  it('swallows a failing emit so stop never throws', () => {
    let t = 0
    const watch = startLoopWatch({
      now: () => t,
      wallNow: () => t,
      schedule: () => () => undefined,
      emit: () => {
        throw new Error('log failed')
      }
    })
    t = 500
    expect(() => watch.stop()).not.toThrow()
  })

  it('stop cancels the timer, flushes the pending window and is idempotent', () => {
    const h = harness({ reportMs: 60_000 })
    h.fire(500)
    h.watch.stop()
    h.watch.stop()
    expect(h.cancelled()).toBe(1)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]?.fields).toMatchObject({ count: 1, maxMs: 450 })
  })

  it('lists only the longest few stalls individually', () => {
    const h = harness({ reportMs: 60_000 })
    for (const ms of [250, 300, 350, 400, 450, 500, 550]) h.fire(ms + 50)
    h.watch.stop()
    expect(h.lines[0]?.fields).toMatchObject({ count: 7, top: '550,500,450,400,350' })
  })
})
