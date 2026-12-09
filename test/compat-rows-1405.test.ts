/**
 * TODO 1405: the provisional rows for 2.1.339 / 2.1.340 must change nothing but what they are meant to change. Against the values a
 * version missing from the table gets (`unknownVersionDefaults`), only live-settings and os-sandbox differ. Neither is read while
 * building a launch's arguments or by the connector wait, so the contract test failure of 2026-12-09 (the wait of TODO 869 not holding
 * on 2.1.340) cannot come from the rows.
 */
import { describe, expect, it } from 'vitest'
import { featuresForVersion, loadCompatTable } from '../src/main/session/adapter/compat.js'

describe('compat rows added by TODO 1405', () => {
  const table = loadCompatTable()
  const unknown = featuresForVersion(table, '2.1.0-not-in-the-table').features as Record<string, boolean>

  it.each(['2.1.339', '2.1.340'])('%s differs from an unlisted version only in live-settings and os-sandbox', (version) => {
    const known = featuresForVersion(table, version)
    expect(known.source).toBe('known-version')
    const features = known.features as Record<string, boolean>
    const differing = Object.keys(unknown).filter((key) => unknown[key] !== features[key])
    expect(differing.sort()).toEqual(['live-settings', 'os-sandbox'])
    expect(features['os-sandbox']).toBe(true)
  })
})
