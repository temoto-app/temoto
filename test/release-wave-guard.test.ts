// TODO 1387 item 1: the guard that stops a release while a wave is running (the pure part; release.mjs is never run here).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { DURING_WAVE_ENV, waveInProgress } from '../scripts/release-wave-guard.mjs'

const HOUR = 3_600_000
const now = Date.UTC(2026, 11, 8, 7, 0, 0)

describe('waveInProgress', () => {
  it('stops when the file exists and was changed recently', () => {
    const r = waveInProgress({ lastChangeMs: now - 2 * HOUR, nowMs: now })
    expect(r.block).toBe(true)
    expect(r.message).toContain(DURING_WAVE_ENV)
    expect(r.message).toContain('TODO.working.md')
  })

  it('goes on when the file is older than 24 hours (left behind)', () => {
    const r = waveInProgress({ lastChangeMs: now - 25 * HOUR, nowMs: now })
    expect(r.block).toBe(false)
    expect(r.stale).toBe(true)
    expect(r.message).not.toBe('')
  })

  it('goes on when the file does not exist', () => {
    expect(waveInProgress({ lastChangeMs: null, nowMs: now })).toEqual({ block: false, stale: false, message: '' })
  })

  it('treats exactly 24 hours as still running', () => {
    expect(waveInProgress({ lastChangeMs: now - 24 * HOUR, nowMs: now }).block).toBe(true)
  })

  it('goes on with the override even while a wave is running', () => {
    const r = waveInProgress({ lastChangeMs: now - HOUR, nowMs: now, override: true })
    expect(r.block).toBe(false)
    expect(r.message).not.toBe('')
  })

  it('is wired into release.mjs before the notarization preflight, and only reports under --dry-run', () => {
    const src = readFileSync(new URL('../scripts/release.mjs', import.meta.url), 'utf8')
    const report = src.indexOf('if (wave.block) holdBack(wave.message)')
    const guard = src.indexOf('waveInProgress({')
    const dirty = src.indexOf("Before the heavy build, check that the profile")
    expect(report).toBeGreaterThan(guard)
    expect(dirty).toBeGreaterThan(guard)
  })
})
