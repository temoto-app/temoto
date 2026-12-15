/**
 * TODO 1411: the elapsed marker and the pace judgment of the usage display (pure functions, `now` passed in).
 */
import { describe, expect, it } from 'vitest'
import {
  FIVE_HOUR_SECONDS,
  SEVEN_DAY_SECONDS,
  formatElapsedNow,
  usageElapsed,
  usagePace,
  usagePaceLine,
  isFableStale,
  usagePaceSummary
} from '../src/renderer/src/usage-format.js'
import type { Translate } from '../src/renderer/src/i18n/index.js'

const NOW = 1_800_000_000_000
const nowSec = NOW / 1000
const t = ((key: string, params?: Record<string, string | number>) =>
  `${key}${params === undefined ? '' : JSON.stringify(params)}`) as unknown as Translate

/** A 5-hour window with `elapsedHours` hours gone. */
const five = (elapsedHours: number, utilization: number) => ({
  utilization,
  resetsAt: nowSec + FIVE_HOUR_SECONDS - elapsedHours * 3600
})
const seven = (elapsedDays: number, utilization: number) => ({
  utilization,
  resetsAt: nowSec + SEVEN_DAY_SECONDS - elapsedDays * 86_400
})

describe('usageElapsed', () => {
  it('computes the fraction and seconds from resetsAt', () => {
    const e = usageElapsed(five(2, 0.1), FIVE_HOUR_SECONDS, NOW)
    expect(e?.fraction).toBeCloseTo(0.4)
    expect(e?.elapsedSeconds).toBe(7200)
  })
  it('has no marker without resetsAt or after the reset', () => {
    expect(usageElapsed({ utilization: 0.1, resetsAt: null }, FIVE_HOUR_SECONDS, NOW)).toBeNull()
    expect(usageElapsed({ utilization: 0.1, resetsAt: nowSec - 1 }, FIVE_HOUR_SECONDS, NOW)).toBeNull()
  })
  it('clamps a skewed clock (reset further away than the window length) to 0', () => {
    const e = usageElapsed({ utilization: 0.1, resetsAt: nowSec + FIVE_HOUR_SECONDS * 2 }, FIVE_HOUR_SECONDS, NOW)
    expect(e).toEqual({ fraction: 0, elapsedSeconds: 0 })
  })
})

describe('usagePace', () => {
  it('judges nothing under 5% elapsed', () => {
    expect(usagePace(five(0.2, 0.9), usageElapsed(five(0.2, 0.9), FIVE_HOUR_SECONDS, NOW))).toBeNull()
    expect(usagePace(five(0, 0.9), usageElapsed(five(0, 0.9), FIVE_HOUR_SECONDS, NOW))).toBeNull()
  })
  it('exactly 5% elapsed is judged', () => {
    const w = five(0.25, 0.01)
    expect(usagePace(w, usageElapsed(w, FIVE_HOUR_SECONDS, NOW))).toBe('onTrack')
  })
  it('on track below 1, over at 1 or more (utilization / elapsed fraction)', () => {
    const under = seven(3.5, 0.49)
    const equal = seven(3.5, 0.5)
    expect(usagePace(under, usageElapsed(under, SEVEN_DAY_SECONDS, NOW))).toBe('onTrack')
    expect(usagePace(equal, usageElapsed(equal, SEVEN_DAY_SECONDS, NOW))).toBe('over')
  })
  it('null without an elapsed value', () => {
    expect(usagePace({ utilization: 1, resetsAt: null }, null)).toBeNull()
  })
})

describe('formatElapsedNow', () => {
  it('formats hours and minutes of the 5-hour window, rounded down', () => {
    const e = usageElapsed(five(2 + 2 / 60 + 0.4 / 60, 0.1), FIVE_HOUR_SECONDS, NOW)!
    expect(formatElapsedNow('fiveHour', e, t)).toBe('usage.now.fiveHour{"hours":2,"minutes":2}')
  })
  it('formats the day (1-based) of the 7-day window', () => {
    const e = usageElapsed(seven(2.5, 0.1), SEVEN_DAY_SECONDS, NOW)!
    expect(formatElapsedNow('sevenDay', e, t)).toBe('usage.now.sevenDay{"day":3}')
    const first = usageElapsed(seven(0, 0.1), SEVEN_DAY_SECONDS, NOW)!
    expect(formatElapsedNow('sevenDay', first, t)).toBe('usage.now.sevenDay{"day":1}')
  })
})

describe('usagePaceSummary', () => {
  it('is on track when every judged window is within pace', () => {
    expect(usagePaceSummary({ fiveHour: five(2, 0.2), sevenDay: seven(3, 0.1) }, NOW)).toEqual({ kind: 'onTrack' })
  })
  it('reports the first window over the pace', () => {
    expect(usagePaceSummary({ fiveHour: five(2, 0.2), sevenDay: seven(3, 0.9) }, NOW)).toEqual({
      kind: 'over',
      window: 'sevenDay'
    })
    expect(usagePaceSummary({ fiveHour: five(2, 0.9), sevenDay: seven(3, 0.9) }, NOW)?.window).toBe('fiveHour')
  })
  it('is null when nothing can be judged', () => {
    expect(usagePaceSummary({ fiveHour: five(0.1, 0.9) }, NOW)).toBeNull()
    expect(usagePaceSummary({ fiveHour: { utilization: 0.5, resetsAt: null } }, NOW)).toBeNull()
    expect(usagePaceSummary({}, NOW)).toBeNull()
  })
})

describe('usagePaceLine', () => {
  const base = { receivedAt: NOW }
  it('drops the on-track line next to a status note but keeps the over line', () => {
    expect(usagePaceLine({ ...base, fiveHour: five(2, 0.2) }, NOW, false)).toEqual({ kind: 'onTrack' })
    expect(usagePaceLine({ ...base, fiveHour: five(2, 0.2) }, NOW, true)).toBeNull()
    expect(usagePaceLine({ ...base, fiveHour: five(2, 0.9) }, NOW, true)).toEqual({ kind: 'over', window: 'fiveHour' })
  })
  it('leaves a stale Fable window out of the judgment', () => {
    const snap = { ...base, sevenDayFable: seven(3, 0.9), sevenDayFableReceivedAt: NOW - 61_000 }
    expect(isFableStale(snap)).toBe(true)
    expect(usagePaceLine(snap, NOW, false)).toBeNull()
    const fresh = { ...snap, sevenDayFableReceivedAt: NOW - 60_000 }
    expect(isFableStale(fresh)).toBe(false)
    expect(usagePaceLine(fresh, NOW, false)).toEqual({ kind: 'over', window: 'sevenDayFable' })
  })
})
