/**
 * TODO 1499 item 23: the load gate of `check` / `smoke:full`. The load, the clock and the sleep are injected, so nothing really waits.
 */
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- load-gate.mjs is .mjs and has no types (the same setup as check.mjs)
import { LOAD_POLL_MS, waitForLowLoad } from '../scripts/load-gate.mjs'

/** `loads` are answered one per question; the last one repeats. */
function fake(loads: number[], env: Record<string, string> = {}) {
  let clock = 0
  let asked = 0
  const slept: number[] = []
  const lines: string[] = []
  const run = (): Promise<boolean> =>
    waitForLowLoad({
      label: 'check',
      env,
      loadavg: () => [loads[Math.min(asked++, loads.length - 1)]!, 0, 0],
      now: () => clock,
      sleep: async (ms: number) => {
        slept.push(ms)
        clock += ms
      },
      log: (line: string) => lines.push(line)
    })
  return { run, slept, lines, asked: () => asked }
}

describe('TODO 1499 (23): waitForLowLoad', () => {
  it('goes ahead at once and silently under the limit (and on Windows, where the load is 0)', async () => {
    for (const load of [0, 29.9]) {
      const f = fake([load])
      expect(await f.run()).toBe(true)
      expect(f.slept).toEqual([])
      expect(f.lines).toEqual([])
    }
  })

  it('waits while the load is at or over the limit, saying the value, then goes ahead', async () => {
    const f = fake([42.25, 30, 12])
    expect(await f.run()).toBe(true)
    expect(f.slept).toEqual([LOAD_POLL_MS, LOAD_POLL_MS])
    expect(f.lines[0]).toContain('42.3')
    expect(f.lines[0]).toContain('limit 30')
  })

  it('gives up after the longest wait instead of starting', async () => {
    const f = fake([99], { AIOS_LOAD_WAIT_MINUTES: '1' })
    expect(await f.run()).toBe(false)
    expect(f.slept.reduce((a, b) => a + b, 0)).toBe(60_000)
    expect(f.lines.at(-1)).toContain('not started')
  })

  it('AIOS_LOAD_LIMIT changes the limit and 0 turns the gate off', async () => {
    expect(await fake([10], { AIOS_LOAD_LIMIT: '5', AIOS_LOAD_WAIT_MINUTES: '0' }).run()).toBe(false)
    const off = fake([999], { AIOS_LOAD_LIMIT: '0' })
    expect(await off.run()).toBe(true)
    expect(off.asked()).toBe(0)
  })

  it('an empty or unreadable setting falls back to the default, it does not turn the gate off', async () => {
    for (const bad of ['', ' ', 'no', '-1']) {
      expect(await fake([31], { AIOS_LOAD_LIMIT: bad, AIOS_LOAD_WAIT_MINUTES: '0' }).run()).toBe(false)
    }
  })
})
