// TODO 1552: what a smoke run hands to the OS (a URL, "Open in default app", a screen capture) is recorded and never leaves the app.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcChannel } from '../src/shared/ipc.js'

const os = vi.hoisted(() => ({
  openExternal: vi.fn(async () => undefined),
  openPath: vi.fn(async () => ''),
  execFile: vi.fn(),
  hide: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => {
  const window = { isDestroyed: () => false, isVisible: () => true, hide: os.hide, show: vi.fn(), focus: vi.fn() }
  return {
    shell: { openExternal: os.openExternal, openPath: os.openPath },
    ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => os.handlers.set(channel, fn) },
    BrowserWindow: { fromWebContents: () => window, getAllWindows: () => [window] },
    clipboard: {},
    dialog: {}
  }
})
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), execFile: os.execFile }))
vi.mock('../src/main/os/electron.js', () => ({ screenAccessStatus: () => 'granted' }))
vi.mock('../src/common/os/platform.js', async (original) => ({
  ...(await original<typeof import('../src/common/os/platform.js')>()),
  hostPlatform: () => 'darwin'
}))

let userData: string
beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'smoke-shell-'))
  vi.resetModules()
  vi.clearAllMocks()
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
})

const recorded = (): unknown[] =>
  readFileSync(join(userData, 'smoke-external.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown)

describe('handing to the OS (TODO 1552)', () => {
  it('goes to the shell of electron in a normal launch', async () => {
    const { openUrlWithOs, openPathWithOs } = await import('../src/main/os/shell-open.js')
    await openUrlWithOs('https://example.com/')
    await openPathWithOs('/work/a.avi')
    expect(os.openExternal).toHaveBeenCalledWith('https://example.com/')
    expect(os.openPath).toHaveBeenCalledWith('/work/a.avi')
  })

  it('is only recorded with the smoke seams, and is not logged as opened', async () => {
    const { installSmokeSeams } = await import('../src/main/smoke-seams.js')
    const { openUrlWithOs, openPathWithOs } = await import('../src/main/os/shell-open.js')
    const { openInDefaultBrowser } = await import('../src/main/plugin/accounts-ipc.js')
    const { openSystemSettings } = await import('../src/main/os/system-settings.js')
    const { openExternalChecked } = await import('../src/main/open-external.js')
    const { log } = await import('../src/common/logger.js')
    const info = vi.spyOn(log, 'info')
    installSmokeSeams(userData)
    await expect(openExternalChecked('https://example.com/a', openUrlWithOs, 'ipc')).resolves.toBe(true)
    await expect(openPathWithOs('/work/a.avi')).resolves.toBe('')
    await openInDefaultBrowser('https://accounts.example.com/consent')
    await expect(openSystemSettings('camera', openUrlWithOs, 'darwin')).resolves.toBe(true)
    expect(os.openExternal).not.toHaveBeenCalled()
    expect(os.openPath).not.toHaveBeenCalled()
    expect(recorded()).toEqual([
      { via: 'url', url: 'https://example.com/a' },
      { via: 'openPath', path: '/work/a.avi' },
      { via: 'url', url: 'https://accounts.example.com/consent' },
      { via: 'url', url: expect.stringContaining('Privacy_Camera') }
    ])
    expect(info.mock.calls.map((call) => call[0]).filter((event) => event.startsWith('open-external.'))).toEqual(['open-external.recorded'])
  })

  it('records a screen capture without starting screencapture or hiding a window', async () => {
    const { installSmokeSeams } = await import('../src/main/smoke-seams.js')
    const { registerPasteImageHandler } = await import('../src/main/paste/register.js')
    installSmokeSeams(userData)
    registerPasteImageHandler()
    const capture = os.handlers.get(IpcChannel.pasteCapture)
    await expect(capture?.({ sender: {} }, false)).resolves.toEqual({ ok: false, reason: 'capture-cancelled' })
    expect(os.execFile).not.toHaveBeenCalled()
    expect(os.hide).not.toHaveBeenCalled()
    expect(recorded()).toEqual([{ via: 'capture', file: expect.stringMatching(/capture\.png$/) }])
  })

  it('has one place that calls shell.openExternal / shell.openPath, so no call can pass the seams by', () => {
    const root = join(__dirname, '..', 'src')
    const callers: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (/\.tsx?$/.test(name)) {
          // Comments mention the names; only code counts.
          const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<![:/])\/\/.*$/gm, '')
          if (/\bshell\??\.(openExternal|openPath)\b/.test(code)) callers.push(relative(root, path))
        }
      }
    }
    walk(root)
    expect(callers).toEqual([join('main', 'os', 'shell-open.ts')])
  })
})
