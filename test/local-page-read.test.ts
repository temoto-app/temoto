/**
 * TODO 1580 (review): the AI's read of a tab (`readTab`, TODO 1052) never starts an isolated local HTML page. Driven through the outermost ports
 * (the IPC handlers and the handle of `registerWebViewHandlers`) with the real `WebViewHost`; electron is a fake that records every view.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToUri, uriToPath } from '../src/common/uri.js'
import { sha256Of } from '../src/main/session/written-html.js'
import { makeTestDir } from './helpers/tmp.js'
import { Page } from './web-page-fake.js'

const state = vi.hoisted(() => ({
  nextId: 100,
  pages: [] as unknown[],
  rendererReload: [] as (() => void)[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))

class ViewPage extends Page {
  readonly id = state.nextId++
  setWebRTCIPHandlingPolicy(): void {}
  /** The chrome shim's first page ends by itself. */
  override loadURL(url: string): Promise<void> {
    const done = super.loadURL(url)
    if (url === 'about:blank') this.commit()
    return done
  }
  executeJavaScriptInIsolatedWorld(_world: number, [script]: { code: string }[]): Promise<unknown> {
    return Promise.resolve(script!.code.includes('title') ? { title: 'page', text: 'the text', clipped: false } : 8)
  }
}

vi.mock('../src/main/os/system-proxy.js', () => ({ readSystemProxyEndpoints: async () => ({ complete: true, endpoints: [] }) }))
vi.mock('electron', () => {
  const window = {
    id: 7,
    isDestroyed: () => false,
    isFullScreen: () => false,
    once: () => undefined,
    on: () => undefined,
    getContentBounds: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    getContentSize: () => [1000, 800],
    webContents: {
      id: 70,
      send: () => undefined,
      on: (name: string, fn: () => void) => void (name === 'did-navigate' ? state.rendererReload.push(fn) : undefined),
      once: () => undefined,
      focus: () => undefined,
      getZoomFactor: () => 1,
      isDestroyed: () => false
    },
    contentView: { addChildView: () => undefined, removeChildView: () => undefined }
  }
  const ses = {
    setPermissionRequestHandler: () => undefined,
    setPermissionCheckHandler: () => undefined,
    setDevicePermissionHandler: () => undefined,
    registerPreloadScript: () => undefined,
    on: () => undefined,
    setUserAgent: () => undefined,
    getUserAgent: () => '',
    setProxy: async () => undefined,
    closeAllConnections: async () => undefined,
    webRequest: { onBeforeRequest: () => undefined, onHeadersReceived: () => undefined, onResponseStarted: () => undefined },
    protocol: { handle: () => undefined }
  }
  return {
    app: { isPackaged: false, on: () => undefined, getAppPath: () => '/app', resolveProxy: async () => 'DIRECT' },
    BrowserWindow: { fromWebContents: () => window, getAllWindows: () => [window] },
    WebContentsView: class {
      readonly webContents = new ViewPage()
      constructor() {
        state.pages.push(this.webContents)
      }
      setBounds(): void {}
      setVisible(): void {}
    },
    ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void state.handlers.set(channel, fn), on: () => undefined },
    session: { fromPartition: () => ses },
    shell: { openExternal: async () => undefined },
    net: { request: () => undefined }
  }
})

const { registerWebViewHandlers } = await import('../src/main/web/register.js')
const { IpcChannel } = await import('../src/shared/ipc.js')

const written = new Map<string, string>()
const handle = registerWebViewHandlers('aios', {
  data: null,
  settings: null,
  defaultUserData: false,
  localHtml: {
    assertAllowed: (uri) => uriToPath(uri),
    isBundledPlugin: () => true,
    agentPages: { blocked: () => null, written: (_threadId, path) => written.get(path) ?? null }
  }
})
const call = (channel: string, ...args: unknown[]): unknown => state.handlers.get(channel)!({ sender: { id: 70 } }, ...args)
const PAGE = '<script>first()</script>'
let file: string

beforeEach(() => {
  const dir = join(realpathSync.native(makeTestDir('aios-local-read-')), 'proj')
  mkdirSync(dir)
  file = join(dir, 'page.html')
  writeFileSync(file, PAGE)
  written.set(file, sha256Of(Buffer.from(PAGE)))
})

/** Shows `url` in a new tab of a conversation of its own. Returns the conversation and the tab. */
async function shown(url: string, threadId: string): Promise<string> {
  call(IpcChannel.webSetThread, threadId)
  const { activeId } = call(IpcChannel.webNewTab, url) as { activeId: string }
  expect(await call(IpcChannel.webLoad, url, true)).toBe(true)
  const page = state.pages.at(-1) as ViewPage
  await vi.waitFor(() => expect(page.asked).toContain(url))
  page.commit()
  return activeId
}
/** Every view of the window goes (as after 10 minutes off the screen, or a reload of the window). */
const dropViews = (): void => state.rendererReload.forEach((reload) => reload())

it.each(['person', 'ai'] as const)('the page of the %s is read from its live view, and not at all without one', async (who) => {
  const opened =
    who === 'person'
      ? (call(IpcChannel.webOpenLocal, pathToUri(file), 'aios.html') as { ok: boolean; url: string })
      : ((await handle.openAgentLocalHtml({ uri: pathToUri(file), threadId: who, cwd: join(file, '..'), positioned: false })) as { ok: boolean; url: string })
  expect(opened.ok).toBe(true)
  const tab = await shown(opened.url, who)
  expect(await handle.readTab(70, tab, who)).toMatchObject({ ok: true, url: pathToUri(file), text: 'the text' })

  dropViews()
  writeFileSync(file, '<script>rewritten()</script>')
  const views = state.pages.length
  expect(await handle.readTab(70, tab, who)).toEqual({ ok: false, reason: 'unreadable' })
  // No view was made, so no script of the page ran.
  expect(state.pages).toHaveLength(views)
})

it('a Web page whose view is gone is still loaded in the background and read', async () => {
  const url = 'https://a.example/'
  const tab = await shown(url, 'web')
  dropViews()
  const views = state.pages.length
  const reading = handle.readTab(70, tab, 'web')
  await vi.waitFor(() => expect(state.pages).toHaveLength(views + 1))
  const page = state.pages.at(-1) as ViewPage
  await vi.waitFor(() => expect(page.asked).toContain(url))
  page.commit()
  expect(await reading).toMatchObject({ ok: true, text: 'the text' })
})
