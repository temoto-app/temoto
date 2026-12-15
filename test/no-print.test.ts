import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { installNoPrintPreload, noPrintPreloadPath } from '../src/main/web/no-print.js'

describe('no-print preload (TODO 1427 item 8)', () => {
  it('registers one frame preload from out/preload under the app path', () => {
    const calls: unknown[] = []
    const ok = installNoPrintPreload({ registerPreloadScript: (s) => (calls.push(s), 'id') }, '/app', () => true)
    expect(ok).toBe(true)
    expect(calls).toEqual([{ type: 'frame', filePath: noPrintPreloadPath('/app') }])
    expect(noPrintPreloadPath('/app')).toBe('/app/out/preload/no-print.cjs')
  })

  it('does not throw when the session refuses (the view stays usable)', () => {
    const ok = installNoPrintPreload(
      {
        registerPreloadScript: () => {
          throw new Error('no')
        }
      },
      '/app',
      () => true
    )
    expect(ok).toBe(false)
  })

  it('reports false (and registers nothing) when the built preload file is missing', () => {
    const calls: unknown[] = []
    const ok = installNoPrintPreload({ registerPreloadScript: (s) => (calls.push(s), 'id') }, '/app', () => false)
    expect(ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('all three page sessions register the preload, and all three views let it run in subframes', () => {
    const src = readFileSync(new URL('../src/main/web/register.ts', import.meta.url), 'utf8')
    // One call in each of: the AI session, the person's session, the local HTML session.
    for (const fn of ['function agentWebSession', 'function webSession', 'const localHtmlSession']) {
      const at = src.indexOf(fn)
      expect(at, fn).toBeGreaterThan(-1)
      const body = src.slice(at, at + 2500)
      expect(body, fn).toMatch(/noPrint\(ses\)/)
    }
    expect(src.match(/noPrint\(ses\)/g)?.length).toBe(3)
    // Measured: without this the preload does not run in an iframe, whose own `print` then stays native.
    expect(src.match(/nodeIntegrationInSubFrames: true/g)?.length).toBe(3)
  })

  it('the build config emits the preload as out/preload/no-print.cjs', () => {
    const cfg = readFileSync(new URL('../electron.vite.config.ts', import.meta.url), 'utf8')
    expect(cfg).toContain("'no-print': resolve(root, 'src/preload/no-print.ts')")
    expect(cfg).toContain("entryFileNames: '[name].cjs'")
  })

  it('the preload puts a locked no-op print into the main world and exposes nothing else', async () => {
    const executeInMainWorld = vi.fn()
    const exposeInMainWorld = vi.fn()
    vi.resetModules()
    vi.doMock('electron', () => ({ contextBridge: { executeInMainWorld, exposeInMainWorld } }))
    await import('../src/preload/no-print.js')
    expect(exposeInMainWorld).not.toHaveBeenCalled()
    expect(executeInMainWorld).toHaveBeenCalledTimes(1)
    const func = (executeInMainWorld.mock.calls[0]![0] as { func: () => void }).func
    const win: Record<string, unknown> = { print: () => 'native' }
    new Function('globalThis', `return (${func.toString()})()`)(win)
    expect((win['print'] as () => unknown)()).toBeUndefined()
    expect(() => {
      'use strict'
      win['print'] = () => 'back'
    }).toThrow()
    vi.doUnmock('electron')
  })

  it('an iframe window reached through contentWindow / contentDocument gets the locked no-op too (the initial about:blank has no preload)', async () => {
    const executeInMainWorld = vi.fn()
    vi.resetModules()
    vi.doMock('electron', () => ({ contextBridge: { executeInMainWorld } }))
    await import('../src/preload/no-print.js')
    const func = (executeInMainWorld.mock.calls[0]![0] as { func: () => void }).func
    const child: Record<string, unknown> = { print: () => 'native' }
    const proto = {}
    Object.defineProperty(proto, 'contentWindow', { get: () => child, configurable: true, enumerable: true })
    Object.defineProperty(proto, 'contentDocument', { get: () => ({ defaultView: child }), configurable: true, enumerable: true })
    const win: Record<string, unknown> = { print: () => 'native', HTMLIFrameElement: { prototype: proto } }
    new Function('globalThis', `return (${func.toString()})()`)(win)
    expect((child['print'] as () => unknown)()).toBe('native')
    expect((proto as { contentWindow: Record<string, () => unknown> }).contentWindow['print']!()).toBeUndefined()
    expect(() => {
      'use strict'
      child['print'] = () => 'back'
    }).toThrow()
    vi.doUnmock('electron')
  })
})
