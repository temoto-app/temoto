/**
 * TODO 1378 (review, item 1): every launch entry gets the MCP gateway relay, and a launch without it says so.
 * The relay is not an electron-vite output, so `npm run dev` / `npm start` / `dev:instance --no-build` / smoke used to run without it
 * and every conversation silently lost approvals, search and the viewer tools.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayRelayProblem, relayProblemReporter } from '../src/main/os/helpers.js'

const root = process.cwd()
const work = mkdtempSync(join(tmpdir(), 'aios-relay-check-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))

function hasCc(): boolean {
  try {
    execFileSync('sh', ['-c', 'command -v cc'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

describe('gatewayRelayProblem', () => {
  it('tells a missing file, a file without the execute bit and a directory from a runnable file', () => {
    const file = join(work, 'relay')
    expect(gatewayRelayProblem(file)).toBe('missing')
    writeFileSync(file, '#!/bin/sh\n')
    chmodSync(file, 0o644)
    expect(gatewayRelayProblem(file)).toBe('not-executable')
    chmodSync(file, 0o755)
    expect(gatewayRelayProblem(file)).toBeNull()
    const dir = join(work, 'dir')
    mkdirSync(dir)
    expect(gatewayRelayProblem(dir)).toBe('not-executable')
  })

  it('the reporter checks on every call but warns once each time the state turns into a problem', () => {
    const file = join(work, 'later')
    const warn = vi.fn()
    const check = relayProblemReporter(file, warn)
    expect(check()).toBe('missing')
    expect(check()).toBe('missing')
    expect(warn).toHaveBeenCalledTimes(1)
    writeFileSync(file, '#!/bin/sh\n')
    chmodSync(file, 0o755)
    expect(check()).toBeNull()
    rmSync(file)
    expect(check()).toBe('missing')
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('every launch entry builds the relay first', () => {
  it('npm run dev and npm start build it when stale; the build always does', () => {
    const scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
    expect(scripts['dev']).toMatch(/^sh tools\/mcp-gateway\/build\.sh --if-stale && electron-vite dev$/)
    expect(scripts['start']).toMatch(/^sh tools\/mcp-gateway\/build\.sh --if-stale && electron-vite preview$/)
    expect(scripts['build:app']).toContain('npm run build:gateway')
    expect(scripts['build:gateway']).toBe('sh tools/mcp-gateway/build.sh')
  })

  it('dev:instance (also with --no-build) and the smoke preflight run the stale check before launching', () => {
    const instance = readFileSync(join(root, 'scripts/dev-instance.sh'), 'utf8')
    const check = instance.indexOf('sh tools/mcp-gateway/build.sh --if-stale')
    expect(check).toBeGreaterThan(instance.indexOf('if [ "$build" = 1 ]; then npm run build; fi'))
    expect(check).toBeLessThan(instance.indexOf('exec env -u ELECTRON_RUN_AS_NODE'))
    const harness = readFileSync(join(root, 'scripts/smoke/harness.mjs'), 'utf8')
    const preflight = harness.slice(harness.indexOf('export function preflight()'))
    expect(preflight.indexOf("'--if-stale'")).toBeGreaterThan(0)
    expect(preflight.indexOf("'--if-stale'")).toBeLessThan(preflight.indexOf('missingBuildFiles('))
  })

  it.skipIf(!hasCc())('build.sh --if-stale builds a missing relay, skips a fresh one and rebuilds after the source changes', () => {
    const tools = join(work, 'repo', 'tools', 'mcp-gateway')
    mkdirSync(tools, { recursive: true })
    for (const name of ['build.sh', 'aios-mcp-gateway.c']) copyFileSync(join(root, 'tools/mcp-gateway', name), join(tools, name))
    const run = (): string => execFileSync('sh', [join(tools, 'build.sh'), '--if-stale'], { encoding: 'utf8', stdio: 'pipe' })
    const bin = join(work, 'repo', 'out', 'mcp-gateway', 'aios-mcp-gateway')
    expect(run()).toContain('build:gateway:')
    expect(gatewayRelayProblem(bin)).toBeNull()
    expect(run()).toBe('')
    const later = new Date(Date.now() + 5000)
    utimesSync(join(tools, 'aios-mcp-gateway.c'), later, later)
    expect(run()).toContain('build:gateway:')
  })
})
