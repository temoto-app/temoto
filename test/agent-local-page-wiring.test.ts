/**
 * TODO 1575 (ARCHITECTURE 5.2.1 "local HTML"): the page the AI opens by itself, through `registerWebViewHandlers` - the decision with the real
 * file system and the real broad-folder rule, the page's own session (its request hooks and its protocol handler), and the person's button next
 * to it. Electron is a fake that records the hooks; what main knows about the conversation is a fake the tests change while the page is open.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToUri, uriToPath } from '../src/common/uri.js'
import type { AgentPageBlock } from '../src/main/web/agent-local-html.js'
import type { WebViewHandle } from '../src/main/web/register.js'
import { makeTestDir } from './helpers/tmp.js'

type Callback = (result: { cancel?: boolean }) => void
interface SessionHooks {
  beforeRequest: ((details: Record<string, unknown>, callback: Callback) => void) | null
  serve: ((request: { url: string }) => Promise<Response>) | null
}

const state = vi.hoisted(() => ({
  hostDeps: null as null | Record<string, (...args: unknown[]) => unknown>,
  reloads: [] as [string, string][],
  loads: [] as [string, string][],
  live: new Set<string>(),
  rendererReloads: [] as (() => void)[],
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  sessions: new Map<string, unknown>(),
  views: 500,
  rtc: [] as number[],
  proxies: [] as { mode: string; proxyRules: string; proxyBypassRules: string }[],
  proxyFails: false,
  logins: [] as ((...args: unknown[]) => void)[],
  addresses: new Map<string, string>()
}))

vi.mock('../src/main/web/host.js', () => ({
  WebViewHost: class {
    constructor(deps: Record<string, (...args: unknown[]) => unknown>) {
      state.hostDeps = deps
    }
    setShortcuts(): void {}
    setViewerShown(): void {}
    load(url: string, tabId: string): boolean {
      state.loads.push([tabId, url])
      return true
    }
    loadInstead(from: string, url: string, tabId: string): boolean {
      state.loads.push([tabId, `${from} -> ${url}`])
      return true
    }
    keeps(url: string): boolean {
      return state.live.has(url)
    }
    hide(): void {}
    dropTab(): void {}
    close(): void {}
    reloadLocalPage(tabId: string, url: string): boolean {
      state.reloads.push([tabId, url])
      return true
    }
  }
}))
vi.mock('../src/main/os/system-proxy.js', () => ({ readSystemProxyEndpoints: async () => ({ complete: true, endpoints: [] }) }))
vi.mock('../src/main/web/chrome-shim.js', () => ({ installChromeShim: async () => undefined }))
vi.mock('../src/main/web/favicon-hop.js', () => ({
  faviconHop: () => async () => null,
  faviconResolve: async (name: string) => {
    const address = state.addresses.get(name)
    if (address === undefined) throw new Error('ENOTFOUND')
    return [{ address, family: 4 }]
  }
}))
vi.mock('electron', () => {
  const window = {
    id: 7,
    isDestroyed: () => false,
    once: () => undefined,
    on: () => undefined,
    webContents: { id: 70, send: () => undefined, on: (name: string, fn: () => void) => void (name === 'did-navigate' ? state.rendererReloads.push(fn) : undefined), once: () => undefined },
    contentView: { addChildView: () => undefined }
  }
  const makeSession = (): unknown => {
    const hooks: SessionHooks = { beforeRequest: null, serve: null }
    return {
      hooks,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      on: () => undefined,
      setUserAgent: () => undefined,
      getUserAgent: () => '',
      setProxy: async (config: (typeof state.proxies)[number]) => {
        if (state.proxyFails) throw new Error('setProxy failed')
        state.proxies.push(config)
      },
      closeAllConnections: async () => undefined,
      webRequest: {
        onBeforeRequest: (fn: SessionHooks['beforeRequest']) => void (hooks.beforeRequest = fn),
        onHeadersReceived: () => undefined,
        onResponseStarted: () => undefined
      },
      protocol: { handle: (_scheme: string, fn: SessionHooks['serve']) => void (hooks.serve = fn) }
    }
  }
  return {
    app: { isPackaged: false, on: (name: string, fn: (...args: unknown[]) => void) => void (name === 'login' ? state.logins.push(fn) : undefined), getAppPath: () => '/app', resolveProxy: async () => 'DIRECT' },
    BrowserWindow: { fromWebContents: () => window, getAllWindows: () => [] },
    WebContentsView: class {
      readonly webContents
      constructor(options: { webPreferences: { session: unknown } }) {
        const id = (state.views += 1)
        this.webContents = {
          id,
          session: options.webPreferences.session,
          once: () => undefined,
          on: () => undefined,
          setWebRTCIPHandlingPolicy: () => void state.rtc.push(id)
        }
      }
      setVisible(): void {}
    },
    ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void state.handlers.set(channel, fn), on: () => undefined },
    session: {
      fromPartition: (name: string) => {
        const made = state.sessions.get(name) ?? makeSession()
        state.sessions.set(name, made)
        return made
      }
    },
    shell: { openExternal: async () => undefined },
    net: { request: () => ({ on: () => undefined, end: () => undefined, abort: () => undefined }) }
  }
})

const PAGE = '<!doctype html><script src="data.js"></script>'
const AI_SESSION = 'aios-agent-local-html'
const EVENT = { sender: { id: 70 } }

let root: string
let cwd: string
let handle: WebViewHandle
let block: AgentPageBlock | null
let written: Map<string, string>
let sha256Of: (bytes: Uint8Array) => string
let channels: Record<string, string>

/** What the AI wrote, as the tracker would record it. */
function aiWrites(path: string, content: string): void {
  writeFileSync(path, content)
  written.set(`t1 ${realpathSync.native(path)}`, sha256Of(Buffer.from(content)))
}
const ipc = (channel: string, ...args: unknown[]): unknown => state.handlers.get(channels[channel] ?? '')!(EVENT, ...args)
const open = (path: string, from: string = cwd, threadId = 't1') => handle.openAgentLocalHtml({ uri: pathToUri(path), threadId, cwd: from, positioned: false })
async function opened(path: string, threadId = 't1'): Promise<string> {
  const outcome = await open(path, cwd, threadId)
  if (!outcome.ok) throw new Error(outcome.reason)
  return outcome.url
}

/** A view showing `url`, made as the window's host makes it, and what its session answers. */
function view(url: string): {
  id: number
  session: string
  request(target: string, change?: Record<string, unknown>): Promise<boolean>
  get(target?: string): Promise<{ status: number; body: string }>
  ready: Promise<void> | undefined
} {
  const made = state.hostDeps!['createView']!({ url }) as { ready?: Promise<void>; webContents: { id: number; session: { hooks: SessionHooks } } }
  const { id, session } = made.webContents
  const { hooks } = session
  const origin = new URL(url)
  return {
    id,
    ready: made.ready,
    session: [...state.sessions].find(([, value]) => value === session)?.[0] ?? '',
    request: (target, change = {}) =>
      new Promise((resolve) =>
        hooks.beforeRequest!(
          { id: 1, url: target, resourceType: 'xhr', webContentsId: id, frame: { origin: `${origin.protocol}//${origin.host}` }, ...change },
          (result) => resolve(result.cancel !== true)
        )
      ),
    get: async (target = url) => {
      const response = await hooks.serve!({ url: target })
      return { status: response.status, body: await response.text() }
    }
  }
}

beforeEach(async () => {
  vi.resetModules()
  Object.assign(state, { hostDeps: null, reloads: [], loads: [], live: new Set(), rendererReloads: [], handlers: new Map(), sessions: new Map(), rtc: [], proxies: [], proxyFails: false, logins: []})
  state.addresses = new Map([['cdn.example', '93.184.216.34'], ['nas.example', '192.168.1.20']])
  root = realpathSync.native(makeTestDir('aios-agent-page-'))
  cwd = join(root, 'proj')
  mkdirSync(cwd)
  block = null
  written = new Map()
  ;({ sha256Of } = await import('../src/main/session/written-html.js'))
  ;({ IpcChannel: channels } = (await import('../src/shared/ipc.js')) as unknown as { IpcChannel: Record<string, string> })
  const { registerWebViewHandlers } = await import('../src/main/web/register.js')
  handle = registerWebViewHandlers('aios', {
    data: null,
    settings: null,
    defaultUserData: false,
    localHtml: {
      assertAllowed: (uri) => uriToPath(uri),
      isBundledPlugin: () => true,
      agentPages: { blocked: () => block, written: (threadId, path) => written.get(`${threadId} ${path}`) ?? null }
    }
  })
  await ipc('webSetShortcuts', {})
  aiWrites(join(cwd, 'page.html'), PAGE)
  writeFileSync(join(cwd, 'data.js'), 'window.data = 1')
})

afterEach(async () => {
  await handle.shutdown()
  rmSync(root, { recursive: true, force: true })
})

const page = (): string => join(cwd, 'page.html')

describe('opening', () => {
  it('issues a page for the AI\'s own file, refuses another conversation\'s, and uses the real rule of broad folders', async () => {
    expect(await opened(page())).toMatch(/^aios-local:\/\/[0-9a-f]{32}\/page\.html$/)
    expect(await open(page(), cwd, 't2')).toEqual({ ok: false, reason: 'not-written' })
    for (const broad of [homedir(), realpathSync.native(homedir()), tmpdir(), '/']) {
      expect(await open(page(), broad), broad).toEqual({ ok: false, reason: 'broad-folder' })
    }
  })

  it('without the authority over conversations the AI opens nothing', async () => {
    const { registerWebViewHandlers } = await import('../src/main/web/register.js')
    const bare = registerWebViewHandlers('aios', {
      data: null,
      settings: null,
      defaultUserData: false,
      localHtml: { assertAllowed: (uri) => uriToPath(uri), isBundledPlugin: () => true }
    })
    expect(await bare.openAgentLocalHtml({ uri: pathToUri(page()), threadId: 't1', cwd, positioned: false })).toEqual({ ok: false, reason: 'gone' })
    await bare.shutdown()
  })

  it('opening again reads the page again only in the tabs of that conversation that show it, and localPageUrl finds only those', async () => {
    const url = await opened(page())
    expect(state.reloads).toEqual([])
    expect(handle.localPageUrl('t1', pathToUri(page()))).toBeNull()
    ipc('webSetThread', 't1')
    ipc('webNewTab', url)
    const { tabs } = ipc('webTabs') as { tabs: { id: string; url: string }[] }
    expect(tabs.map((tab) => tab.url)).toEqual([url])
    state.reloads = []
    expect(await opened(page())).toBe(url)
    expect(state.reloads).toEqual([[tabs[0]!.id, url]])
    expect(handle.localPageUrl('t1', pathToUri(page()))).toBe(url)
    expect(handle.localPageUrl('t2', pathToUri(page()))).toBeNull()
    expect(handle.localPageUrl('t1', pathToUri(join(cwd, 'data.js')))).toBeNull()
    // Another conversation that wrote the same file has its own page; the first one's tab is left alone.
    written.set(`t2 ${page()}`, written.get(`t1 ${page()}`)!)
    state.reloads = []
    expect(await opened(page(), 't2')).not.toBe(url)
    expect(state.reloads).toEqual([])
  })

  it('a file opened through a symlink and then by its own name is one page, served and found by either name', async () => {
    const link = join(cwd, 'link.html')
    symlinkSync(page(), link)
    const url = await opened(link)
    ipc('webSetThread', 't1')
    ipc('webNewTab', url)
    expect(handle.localPageUrl('t1', pathToUri(page()))).toBe(url)
    expect(handle.localPageUrl('t1', pathToUri(link))).toBe(url)
    expect(await opened(page())).toBe(url)
    rmSync(link)
    expect(await view(url).get()).toEqual({ status: 200, body: PAGE })
  })
})

describe('while the page is open (every request asks again)', () => {
  it('runs in its own session, reads its folder and reaches a public host', async () => {
    const shown = view(await opened(page()))
    await shown.ready
    expect(shown.session).toBe(AI_SESSION)
    expect(state.rtc).toEqual([shown.id])
    expect(await shown.get()).toEqual({ status: 200, body: PAGE })
    const url = await opened(page())
    expect(await shown.get(new URL('data.js', url).href)).toEqual({ status: 200, body: 'window.data = 1' })
    expect(await shown.request('https://cdn.example/three.js')).toBe(true)
    expect(await shown.request('wss://cdn.example/feed')).toBe(true)
  })

  it.each(['secret-read', 'strict', 'os-sandbox', 'unattended', 'gone'] as const)(
    'the conversation becomes "%s" after the page opened: its files and the outside are refused, also on a reload',
    async (reason) => {
      const url = await opened(page())
      const shown = view(url)
      await shown.ready
      const data = new URL('data.js', url).href
      expect((await shown.get(data)).status).toBe(200)
      block = reason
      // The AI writes the secret where the page polls.
      writeFileSync(join(cwd, 'data.js'), 'window.data = "SECRET"')
      expect(await shown.get(data)).toEqual({ status: 403, body: '' })
      expect((await shown.get()).status).toBe(403)
      expect(await shown.request(data)).toBe(false)
      expect(await shown.request(url, { resourceType: 'mainFrame' })).toBe(false)
      for (const out of ['https://cdn.example/x', 'wss://cdn.example/x', 'http://cdn.example/x']) expect(await shown.request(out), out).toBe(false)
      expect(await open(page())).toEqual({ ok: false, reason })
    }
  )

  it('a secret read while the request is being judged refuses that request too', async () => {
    const shown = view(await opened(page()))
    await shown.ready
    const passed = shown.request('https://cdn.example/x')
    block = 'secret-read'
    expect(await passed).toBe(false)
  })

  it('a request no view can be named for is refused', async () => {
    const shown = view(await opened(page()))
    await shown.ready
    expect(await shown.request('https://cdn.example/x', { webContentsId: undefined })).toBe(false)
  })

  it('a file changed by anything but the AI stays in Preview and is not served; after an edit by the AI it is again', async () => {
    const url = await opened(page())
    const shown = view(url)
    writeFileSync(page(), `${PAGE}<script>other()</script>`)
    expect(await shown.get()).toEqual({ status: 403, body: '' })
    expect(await open(page())).toEqual({ ok: false, reason: 'not-written' })
    aiWrites(page(), `${PAGE}<script>light()</script>`)
    expect(await opened(page())).toBe(url)
    expect(await shown.get()).toEqual({ status: 200, body: `${PAGE}<script>light()</script>` })
  })

  it('an address inside the network is refused by its name, and the session goes through its own proxy, loopback too', async () => {
    const shown = view(await opened(page()))
    await shown.ready
    expect(state.proxies).toHaveLength(1)
    expect(state.proxies[0]).toMatchObject({ mode: 'fixed_servers', proxyBypassRules: '<-loopback>' })
    for (const inner of ['http://127.0.0.1:3000/', 'http://localhost:8080/', 'ws://localhost:9229/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/', 'http://[::1]/', 'http://router/']) {
      expect(await shown.request(inner), inner).toBe(false)
      expect(await shown.request(inner, { resourceType: 'subFrame' }), inner).toBe(false)
    }
    // A redirect hop is a request of its own with the same id.
    expect(await shown.request('https://cdn.example/go', { id: 9 })).toBe(true)
    expect(await shown.request('http://127.0.0.1/', { id: 9 })).toBe(false)
    // The proxy's login is answered for its own port and session only.
    const port = Number(/:(\d+)$/.exec(state.proxies[0]!.proxyRules)?.[1])
    const session = state.sessions.get(AI_SESSION)
    const login = (authInfo: Record<string, unknown>, from: unknown): unknown[] | null => {
      let answer: unknown[] | null = null
      for (const fn of state.logins) fn({ preventDefault: () => undefined }, from === null ? null : { session: from }, {}, authInfo, (...args: unknown[]) => (answer = args))
      return answer
    }
    const ours = { isProxy: true, host: '127.0.0.1', port }
    expect(login(ours, session)).toEqual(['aios', expect.any(String)])
    expect(login(ours, {})).toBeNull()
    expect(login({ ...ours, port: port + 1 }, session)).toBeNull()
    expect(login({ ...ours, isProxy: false }, session)).toBeNull()
  })

  it('until the proxy is set, and when it cannot be, the page is not loaded and nothing goes out', async () => {
    const early = view(await opened(page()))
    expect(await early.request('https://cdn.example/x')).toBe(false)
    await early.ready
    expect(await early.request('https://cdn.example/x')).toBe(true)
  })

  it('a proxy that cannot be set: the page is never ready and every request to a host is refused', async () => {
    state.proxyFails = true
    const shown = view(await opened(page()))
    await expect(shown.ready).rejects.toThrow('no proxy')
    for (const url of ['https://cdn.example/x', 'wss://cdn.example/x']) expect(await shown.request(url), url).toBe(false)
  })

  it('the host is told whether a page may ask for the OS browser: by its conversation now, and never for another view', async () => {
    const shown = view(await opened(page()))
    const may = (id: number): unknown => state.hostDeps!['agentPageMayHandOff']!(id)
    expect(may(shown.id)).toBe(true)
    block = 'secret-read'
    expect(may(shown.id)).toBe(false)
    const button = ipc('webOpenLocal', pathToUri(page()), 'aios.html') as { url: string }
    expect(may(view(button.url).id)).toBeNull()
    expect(may(9_999)).toBeNull()
  })
})

describe("the person's button is as before", () => {
  it('has its own page and session next to the AI\'s: a changed file, a read secret and an inner address all pass there', async () => {
    const ai = await opened(page())
    const result = ipc('webOpenLocal', pathToUri(page()), 'aios.html') as { ok: true; url: string }
    expect(result.ok).toBe(true)
    expect(result.url).not.toBe(ai)
    const shown = view(result.url)
    expect(shown.session).toBe('aios-local-html')
    expect(shown.ready).toBeUndefined()
    expect(state.proxies).toEqual([])
    expect(state.rtc).toEqual([])
    block = 'secret-read'
    writeFileSync(page(), '<script>changed()</script>')
    expect(await shown.get()).toEqual({ status: 200, body: '<script>changed()</script>' })
    expect(await shown.get(new URL('data.js', result.url).href)).toEqual({ status: 200, body: 'window.data = 1' })
    for (const url of ['https://cdn.example/x', 'http://127.0.0.1:3000/', 'http://nas.example/']) expect(await shown.request(url), url).toBe(true)
    // Neither session serves the other side's page.
    expect((await shown.get(ai)).status).toBe(404)
    expect((await view(ai).get(result.url)).status).toBe(404)
  })

  it('opened by another name: the same page under the new name', async () => {
    const link = join(cwd, 'link.html')
    symlinkSync(page(), link)
    const first = ipc('webOpenLocal', pathToUri(link), 'aios.html') as { url: string }
    const again = ipc('webOpenLocal', pathToUri(page()), 'aios.html') as { url: string }
    expect(again.url).toBe(first.url)
    expect(ipc('webLocalFile', first.url)).toBe(pathToUri(page()))
    rmSync(link)
    expect((await view(first.url).get()).status).toBe(200)
  })
})

describe('coming back to a conversation (TODO 1580)', () => {
  const rowOf = (threadId: string): { id: string; url: string }[] => (ipc('webSetThread', threadId) as { tabs: { id: string; url: string }[] }).tabs
  /** The page is shown in `threadId`, then the window goes to another conversation and comes back. Returns its tab. */
  const shownAndLeft = async (url: string, threadId = 't1'): Promise<string> => {
    ipc('webSetThread', threadId)
    ipc('webNewTab', url)
    expect(await ipc('webLoad', url, false)).toBe(true)
    const tab = rowOf(threadId).find((item) => item.url === url)!.id
    ipc('webSetThread', 'elsewhere')
    ipc('webSetThread', threadId)
    state.loads = []
    return tab
  }

  it('a live page is brought forward at once, even one the conversation now stops: nothing is read', async () => {
    const url = await opened(page())
    const tab = await shownAndLeft(url)
    state.live.add(url)
    block = 'secret-read'
    expect(ipc('webLoad', url, false)).toBe(true)
    expect(state.loads).toEqual([[tab, url]])
  })

  it('a page whose view is gone is read again only while it would be served', async () => {
    const url = await opened(page())
    const tab = await shownAndLeft(url)
    expect(await ipc('webLoad', url, false)).toBe(true)
    expect(state.loads).toEqual([[tab, url]])
    for (const spoil of [
      () => void (block = 'secret-read'),
      () => writeFileSync(page(), '<script>other()</script>'),
      () => rmSync(page())
    ]) {
      block = null
      aiWrites(page(), PAGE)
      await shownAndLeft(url)
      spoil()
      expect(await ipc('webLoad', url, false)).toBe(false)
      expect(state.loads).toEqual([])
    }
  })

  it("the person's page comes back only while its view is alive: coming back never reads it again, changed or not, and the button and its tab do", async () => {
    const { url } = ipc('webOpenLocal', pathToUri(page()), 'aios.html') as { url: string }
    const tab = await shownAndLeft(url)
    state.live.add(url)
    block = 'strict'
    expect(ipc('webLoad', url, false)).toBe(true)
    expect(state.loads).toEqual([[tab, url]])
    await shownAndLeft(url)
    state.live.clear()
    for (const spoil of [() => undefined, () => writeFileSync(join(cwd, 'data.js'), 'changed()'), () => writeFileSync(page(), '<script>changed()</script>')]) {
      spoil()
      for (const user of [false, true]) expect(await ipc('webLoad', url, user)).toBe(false)
    }
    expect(state.loads).toEqual([])
    // The person presses the tab in the list, or the button again (`web.newTab` brings the same tab to the front).
    ipc('webActivateTab', tab)
    expect(await ipc('webLoad', url, false)).toBe(true)
    await shownAndLeft(url)
    ipc('webNewTab', url)
    expect(await ipc('webLoad', url, false)).toBe(true)
    expect(state.loads).toEqual([[tab, url]])
  })

  it("a reloaded window restores the page like coming back: the person's is not read again", async () => {
    const { url } = ipc('webOpenLocal', pathToUri(page()), 'aios.html') as { url: string }
    ipc('webSetThread', 't1')
    ipc('webNewTab', url)
    expect(await ipc('webLoad', url, false)).toBe(true)
    state.loads = []
    for (const reloaded of state.rendererReloads) reloaded()
    expect((ipc('webSetThread', 't1') as { activeId: string | null }).activeId).toBeNull()
    expect(await ipc('webLoad', url, false)).toBe(false)
    expect(state.loads).toEqual([])
  })

  it('a load makes no tab for a page that is not open in the conversation, and never shows the page of another one', async () => {
    const ai = await opened(page())
    const { url: button } = ipc('webOpenLocal', pathToUri(page()), 'aios.html') as { url: string }
    for (const url of [ai, button]) await shownAndLeft(url)
    state.live = new Set([ai, button])
    ipc('webSetThread', 't2')
    for (const url of [ai, button]) expect(await ipc('webLoad', url, true), url).toBe(false)
    expect(rowOf('t2')).toEqual([])
    // Not even when a tab was made for it there.
    ipc('webNewTab', ai)
    expect(await ipc('webLoad', ai, true)).toBe(false)
    expect(state.loads).toEqual([])
    // Closed in its own conversation: gone there too.
    for (const tab of rowOf('t1')) ipc('webCloseTab', tab.id)
    expect(await ipc('webLoad', ai, false)).toBe(false)
    expect(rowOf('t1')).toEqual([])
    expect(await ipc('webLoad', `aios-local://${'0'.repeat(32)}/page.html`, false)).toBe(false)
  })

  it('a page that moved within itself comes back at the address of its tab', async () => {
    const url = await opened(page())
    const tab = await shownAndLeft(url)
    state.hostDeps!['onNavigated']!(`${url}#part`, false, tab)
    state.live.add(`${url}#part`)
    expect(ipc('webLoad', url, false)).toBe(true)
    expect(state.loads).toEqual([[tab, `${url} -> ${url}#part`]])
  })

  it('a page still being checked is not shown once the window moved on, and the renderer is not told to take anything back', async () => {
    const url = await opened(page())
    for (const moveOn of [
      () => ipc('webSetThread', 't2'),
      () => ipc('webClose'),
      () => ipc('webLoad', 'https://example.com/', true),
      () => ipc('webCloseTab', rowOf('t1')[0]!.id)
    ]) {
      await shownAndLeft(url)
      const answer = ipc('webLoad', url, false)
      moveOn()
      expect(await answer).toBe(true)
      expect(state.loads.filter(([, loaded]) => loaded === url)).toEqual([])
    }
  })

  it('localPageOf names the file, and says whether the page is open in that conversation', async () => {
    const ai = await opened(page())
    const fileUri = pathToUri(page())
    expect(handle.localPageOf('t1', ai)).toEqual({ fileUri, own: false })
    await shownAndLeft(ai)
    expect(handle.localPageOf('t1', `${ai}#x`)).toEqual({ fileUri, own: true })
    ipc('webSetThread', 't2')
    ipc('webNewTab', ai)
    expect(handle.localPageOf('t2', ai)).toEqual({ fileUri, own: false })
    expect(handle.localPageOf('t1', `aios-local://${'0'.repeat(32)}/page.html`)).toBeNull()
  })
})
