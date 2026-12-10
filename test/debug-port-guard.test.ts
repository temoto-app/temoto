/**
 * TODO 1407 item 13: a distributed build drops the Chromium remote-debugging switches; dev and the dogfood shell keep them.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DEBUG_SWITCHES, debugSwitchesIn, dropDebugSwitches, isDistributedBuild, type DistributionFacts } from '../src/main/debug-port-guard.js'

const packaged: DistributionFacts = { isPackaged: true, appPathIsSymlink: false, forced: false }

/** A stand-in for `app.commandLine`: it holds the switches it was started with. */
function commandLineWith(...names: string[]): { hasSwitch(n: string): boolean; removeSwitch(n: string): void; names: Set<string> } {
  const set = new Set(names)
  return { names: set, hasSwitch: (n) => set.has(n), removeSwitch: (n) => void set.delete(n) }
}

describe('isDistributedBuild', () => {
  it('is true only for a packaged app that is not under the dev server and not a symlinked shell', () => {
    expect(isDistributedBuild(packaged)).toBe(true)
    expect(isDistributedBuild({ ...packaged, isPackaged: false })).toBe(false)
    expect(isDistributedBuild({ ...packaged, appPathIsSymlink: true })).toBe(false)
  })

  it('treats an unreadable app path as distributed and lets the test flag tighten a dev run', () => {
    expect(isDistributedBuild({ ...packaged, appPathIsSymlink: null })).toBe(true)
    expect(isDistributedBuild({ ...packaged, isPackaged: false, forced: true })).toBe(true)
  })
})

describe('debugSwitchesIn', () => {
  it('finds the switch in every spelling Chromium accepts, and not after a bare --', () => {
    expect(debugSwitchesIn(['--remote-debugging-port=9222'])).toEqual(['remote-debugging-port'])
    expect(debugSwitchesIn(['--remote-debugging-port=0'])).toEqual(['remote-debugging-port'])
    expect(debugSwitchesIn(['--remote-debugging-port', '9222'])).toEqual(['remote-debugging-port'])
    expect(debugSwitchesIn(['-remote-debugging-port=9222'])).toEqual(['remote-debugging-port'])
    expect(debugSwitchesIn(['--Remote-Debugging-Port=1'])).toEqual(['remote-debugging-port'])
    expect(debugSwitchesIn(['--remote-debugging-pipe', '--remote-allow-origins=*'])).toEqual(['remote-debugging-pipe', 'remote-allow-origins'])
    expect(debugSwitchesIn(['--', '--remote-debugging-port=1'])).toEqual([])
    expect(debugSwitchesIn(['--remote-debugging-portal=1', '--user-data-dir=/x'])).toEqual([])
  })
})

describe('dropDebugSwitches', () => {
  it('removes every present switch in a distributed build and reports names only', () => {
    const cl = commandLineWith('remote-debugging-port', 'remote-allow-origins', 'user-data-dir')
    const r = dropDebugSwitches(packaged, ['--remote-debugging-port=9222', '--remote-allow-origins=*'], cl)
    expect(r.removed).toEqual(['remote-debugging-port', 'remote-allow-origins'])
    expect([...cl.names]).toEqual(['user-data-dir'])
    expect(JSON.stringify(r)).not.toContain('9222')
  })

  it('removes a switch only argv shows (case variants do not reach app.commandLine)', () => {
    const cl = commandLineWith()
    expect(dropDebugSwitches(packaged, ['--Remote-Debugging-Port=1'], cl).removed).toEqual(['remote-debugging-port'])
  })

  it('leaves dev, the dogfood shell and smoke alone', () => {
    for (const facts of [{ ...packaged, isPackaged: false }, { ...packaged, appPathIsSymlink: true }]) {
      const cl = commandLineWith('remote-debugging-port')
      expect(dropDebugSwitches(facts, ['--remote-debugging-port=9222'], cl).removed).toEqual([])
      expect(cl.hasSwitch('remote-debugging-port')).toBe(true)
    }
  })

  it('does nothing when no switch is present', () => {
    expect(dropDebugSwitches(packaged, ['--user-data-dir=/x'], commandLineWith()).removed).toEqual([])
  })

  it('covers the four switches the owner named', () => {
    for (const n of ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins']) expect(DEBUG_SWITCHES).toContain(n)
  })
})

describe('the entry', () => {
  it('does not let ELECTRON_RENDERER_URL decide the guard, and ignores it for the window of a distributed build', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/main/index.ts', import.meta.url)), 'utf8')
    const facts = src.slice(src.indexOf('const DISTRIBUTION_FACTS'), src.indexOf('const IS_DISTRIBUTED_BUILD'))
    expect(facts).not.toContain('ELECTRON_RENDERER_URL')
    expect(src).toContain('const devServer = IS_DISTRIBUTED_BUILD ? undefined : requestedDevServer')
  })


  it('calls the guard before the single-instance lock and the identity', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/main/index.ts', import.meta.url)), 'utf8')
    const guard = src.indexOf('dropDebugSwitches(DISTRIBUTION_FACTS')
    expect(guard).toBeGreaterThan(0)
    expect(guard).toBeLessThan(src.indexOf('const APP_IDENTITY ='))
    expect(guard).toBeLessThan(src.indexOf('app.requestSingleInstanceLock()'))
  })
})
