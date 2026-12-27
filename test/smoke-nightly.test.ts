/** `npm run smoke:nightly` and the release guard that reads its result (the pure part; nothing is launched here). */
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { IGNORE_NIGHTLY_ENV, idsToRerun, inNightWindow, launchAgentPlist, nightlyVerdict } from '../scripts/smoke/nightly-lib.mjs'

const now = Date.UTC(2026, 11, 28, 7, 0, 0)
const result = (ok: boolean, hoursAgo: number): object => ({ ok, commit: 'a'.repeat(40), at: new Date(now - hoursAgo * 3_600_000).toISOString(), failed: ok ? [] : ['some-check'] })

describe('nightlyVerdict', () => {
  it('stops a release after a failure, however old, and names the check', () => {
    for (const hours of [3, 100]) {
      const v = nightlyVerdict({ result: result(false, hours), nowMs: now })
      expect(v.block).toBe(true)
      expect(v.message).toContain('some-check')
      expect(v.message).toContain(IGNORE_NIGHTLY_ENV)
    }
  })

  it('goes on when told to, and says so', () => {
    const v = nightlyVerdict({ result: result(false, 3), nowMs: now, override: true })
    expect(v.block).toBe(false)
    expect(v.message).toContain('going on')
  })

  it('goes on quietly after a pass, and with a warning when the result is missing or old', () => {
    expect(nightlyVerdict({ result: result(true, 3), nowMs: now })).toEqual({ block: false, message: '' })
    for (const r of [null, result(true, 49)]) {
      const v = nightlyVerdict({ result: r, nowMs: now })
      expect(v.block).toBe(false)
      expect(v.message).not.toBe('')
    }
  })
})

describe('idsToRerun', () => {
  it('reruns failed checks, but not a run that stopped halfway or a bad quit', () => {
    expect(idsToRerun([{ id: 'a', ok: false }, { id: 'b', ok: true }], ['a', 'b'])).toEqual(['a'])
    expect(idsToRerun([{ id: 'a', ok: false }, { id: 'quit', ok: false }], ['a', 'b'])).toBeNull()
    expect(idsToRerun([{ id: 'a', ok: true }], ['a'])).toBeNull()
  })
})

describe('the schedule', () => {
  it('runs only at night (launchd catches up a missed job after a wake)', () => {
    expect([3, 4, 5, 6, 9, 23].filter(inNightWindow)).toEqual([4, 5])
  })

  it('escapes the paths in the plist', () => {
    const plist = launchAgentPlist({ node: '/n', script: '/a & b/s.mjs', root: '/a & b', path: '/bin', log: '/l' })
    expect(plist).toContain('<string>/a &amp; b/s.mjs</string>')
    expect(plist).not.toContain('a & b')
  })
})
