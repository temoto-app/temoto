/**
 * TODO 1410 (14) stages 1 and 2 and the WebRTC decision (owner decision 2026-12-13, ARCHITECTURE 7.6.10 13.4): how `register.ts` wires main's
 * proxy into the AI's own session, through the outermost port (`registerWebViewHandlers` and the view the window's host asks for). The
 * electron objects are fakes that record what was set; the proxy itself is the real one on a loopback port. No network, no model.
 */
import { describe, expect, it, vi } from 'vitest'
import { connect } from 'node:net'

interface Recorded {
  deps: null | Record<string, (...args: never[]) => unknown>
  logins: ((...args: unknown[]) => void)[]
  proxySet: unknown[]
  rtc: string[]
  beforeRequest: null | ((details: Record<string, unknown>, callback: (result: { cancel?: boolean }) => void) => void)
  responseStarted: null | ((details: Record<string, unknown>) => void)
  systemProxy: string
  handlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>
  events: string[]
  resolved: string[]
  setProxyFails: boolean
  cacheCleared: boolean
  storagesCleared: string[]
}

const state = vi.hoisted(
  (): Recorded => ({ deps: null, logins: [], proxySet: [], rtc: [], beforeRequest: null, responseStarted: null, systemProxy: 'DIRECT', handlers: new Map(), events: [], resolved: [], setProxyFails: false, cacheCleared: false, storagesCleared: [] })
)

vi.mock('../src/main/web/host.js', () => ({
  WebViewHost: class {
    constructor(deps: Record<string, (...args: never[]) => unknown>) {
      state.deps = deps
    }
    setViewerShown(): void {}
    setShortcuts(): void {}
    hide(): void {}
    dispose(): void {}
    close(): void {}
  }
}))
vi.mock('../src/main/web/chrome-shim.js', () => ({ installChromeShim: async () => undefined }))
// The system's list of upstreams (security review 1) is not read from this Mac in a test.
vi.mock('../src/main/os/system-proxy.js', () => ({ readSystemProxyEndpoints: async () => ({ complete: true, endpoints: [] }) }))

function sessionStub(agent: boolean) {
  return {
    setPermissionRequestHandler: () => undefined,
    setPermissionCheckHandler: () => undefined,
    setDevicePermissionHandler: () => undefined,
    on: () => undefined,
    setUserAgent: () => undefined,
    getUserAgent: () => '',
    resolveProxy: async () => state.systemProxy,
    setProxy: async (config: unknown) => {
      if (agent && state.setProxyFails) throw new Error('setProxy failed')
      if (agent) state.proxySet.push(config)
    },
    closeAllConnections: async () => undefined,
    clearCache: async () => void (agent ? (state.cacheCleared = true) : undefined),
    clearStorageData: async (options: { storages?: string[] }) => void (agent ? state.storagesCleared.push(...(options.storages ?? ['all'])) : state.storagesCleared.push('person!')),
    webRequest: {
      onBeforeRequest: (fn: Recorded['beforeRequest']) => void (agent ? (state.beforeRequest = fn) : undefined),
      onHeadersReceived: () => undefined,
      onResponseStarted: (fn: Recorded['responseStarted']) => void (agent ? (state.responseStarted = fn) : undefined)
    }
  }
}
const sessions = new Map<string, ReturnType<typeof sessionStub>>()

const fakeWindow = {
  id: 7,
  isDestroyed: () => false,
  once: () => undefined,
  on: () => undefined,
  webContents: { id: 70, send: () => undefined, on: () => undefined, once: () => undefined },
  contentView: { addChildView: () => undefined }
}

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    // Stage 2: the system's rule is read from the system network context, never from the AI's session (it is set to main's proxy).
    resolveProxy: async (url: string) => (state.resolved.push(url), state.systemProxy),
    on: (name: string, fn: (...args: unknown[]) => void) => void (name === 'login' ? state.logins.push(fn) : undefined)
  },
  BrowserWindow: { fromWebContents: () => fakeWindow, getAllWindows: () => [] },
  WebContentsView: class {
    readonly webContents = {
      id: 501,
      once: () => undefined,
      on: (name: string) => void state.events.push(name),
      setWebRTCIPHandlingPolicy: (policy: string) => void state.rtc.push(policy)
    }
    setVisible(): void {}
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void state.handlers.set(channel, fn),
    on: () => undefined
  },
  session: {
    fromPartition: (name: string) => {
      const existing = sessions.get(name)
      if (existing !== undefined) return existing
      const made = sessionStub(name === 'persist:aios-agent-web')
      sessions.set(name, made)
      return made
    }
  },
  shell: { openExternal: async () => undefined },
  net: { request: () => ({ on: () => undefined, end: () => undefined, abort: () => undefined }) }
}))

type Login = (event: { preventDefault(): void }, contents: unknown, details: unknown, authInfo: unknown, callback: (user?: string, pass?: string) => void) => void

/** A fresh `register.ts` (its module state is per launch) with the window's host made (on the first IPC call that needs it). */
async function launchWithHost(systemProxy = 'DIRECT', agentHosts: readonly unknown[] = [], setProxyFails = false) {
  vi.resetModules()
  sessions.clear()
  Object.assign(state, { deps: null, logins: [], proxySet: [], rtc: [], beforeRequest: null, systemProxy, handlers: new Map(), events: [], resolved: [], setProxyFails, cacheCleared: false, storagesCleared: [] })
  const { registerWebViewHandlers } = await import('../src/main/web/register.js')
  const { IpcChannel } = await import('../src/shared/ipc.js')
  // Only the AI's consent list is stored; every other key reads as its default.
  const settings = {
    readTyped: (def: { key: string; parse(raw: string | null): unknown }) => def.parse(def.key === 'web.agentHosts' ? JSON.stringify(agentHosts) : null),
    writeTyped: () => undefined
  }
  const handle = registerWebViewHandlers('aios', { data: null, settings: settings as never, defaultUserData: false })
  await state.handlers.get(IpcChannel.webSetShortcuts)!({ sender: { id: 70 } }, {})
  return { handle }
}

/** The AI's view, as the window's host asks for it (`createView(undefined, true)`). */
function aiView(): { ready: Promise<void> | undefined } {
  expect(state.deps).not.toBeNull()
  return state.deps!['createView']!(undefined as never, true as never) as { ready: Promise<void> | undefined }
}

describe("main's proxy wired into the AI's session (TODO 1410 (14))", () => {
  it("WebRTC's UDP that does not go through the proxy is turned off in the AI's view before anything loads", async () => {
    await launchWithHost()
    const view = aiView()
    expect(state.rtc).toEqual(['disable_non_proxied_udp'])
    // TODO 1413 (5): the committed moves of the main frame reach the gate's name count.
    expect(state.events).toContain('did-navigate')
    // Review 7: a move that never commits (204, a download, a refused redirect) is dropped when loading stops or fails.
    expect(state.events).toContain('did-stop-loading')
    expect(state.events).toContain('did-fail-load')
    await view.ready
  })

  it('no system proxy: the first load waits for the proxy, which is set with <-loopback>; login answers only the proxy\'s own port for this session', async () => {
    const { handle } = await launchWithHost()
    const view = aiView()
    await view.ready
    expect(state.proxySet).toHaveLength(1)
    // The look-back sweep: a response cached in an earlier launch has no record of the address it came from - the cache starts empty.
    expect(state.cacheCleared).toBe(true)
    // Review A-2: a service worker's Cache Storage answers without the network too - emptied with the workers, in the AI's session only.
    expect(new Set(state.storagesCleared)).toEqual(new Set(['cachestorage', 'serviceworkers']))
    const config = state.proxySet[0] as { mode: string; proxyRules: string; proxyBypassRules: string }
    expect(config.mode).toBe('fixed_servers')
    expect(config.proxyBypassRules).toBe('<-loopback>')
    const port = Number(/^http:\/\/127\.0\.0\.1:(\d+)$/.exec(config.proxyRules)?.[1])
    expect(port).toBeGreaterThan(0)
    const login = state.logins[0] as unknown as Login
    const agentSession = sessions.get('persist:aios-agent-web')
    const ask = (authInfo: Record<string, unknown>, contents: unknown): { prevented: boolean; answer: unknown[] } => {
      let prevented = false
      let answer: unknown[] = []
      login({ preventDefault: () => void (prevented = true) }, contents, {}, authInfo, (...args) => void (answer = args))
      return { prevented, answer }
    }
    const ours = { isProxy: true, host: '127.0.0.1', port }
    const answered = ask(ours, { session: agentSession })
    expect(answered.prevented).toBe(true)
    expect(answered.answer[0]).toBe('aios')
    expect(typeof answered.answer[1]).toBe('string')
    // A service worker's request has no page: only the AI's session is set to this port.
    expect(ask(ours, null).prevented).toBe(true)
    // Another session, another port, a site's own login, another host: left to electron (cancelled).
    expect(ask(ours, { session: sessions.get('persist:aios-web') ?? {} }).prevented).toBe(false)
    expect(ask({ ...ours, port: port + 1 }, null).prevented).toBe(false)
    expect(ask({ ...ours, isProxy: false }, null).prevented).toBe(false)
    expect(ask({ ...ours, host: '10.0.0.1' }, null).prevented).toBe(false)
    // Quitting (12.9): the proxy's port is closed before the database.
    await handle.shutdown()
    await expect(
      new Promise((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port })
        socket.once('connect', () => resolve(socket.destroy()))
        socket.once('error', reject)
      })
    ).rejects.toThrow()
  })

  it('stage 2: a system proxy is set (the ClashX shape) - the AI session still goes through main\'s proxy, which reads the rule from the system network context', async () => {
    const { handle } = await launchWithHost('PROXY 127.0.0.1:7890')
    const view = aiView()
    await view.ready
    expect(state.proxySet).toHaveLength(1)
    expect((state.proxySet[0] as { proxyRules: string }).proxyRules).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(state.rtc).toEqual(['disable_non_proxied_udp'])
    // The start-up probes were read from `app.resolveProxy` (their upstreams are never-destinations from the first page on).
    expect(state.resolved).toEqual(expect.arrayContaining(['https://example.com/', 'http://example.com/']))
    // The gate in proxy mode still refuses an inner literal without a consent before the request leaves.
    const refused = await new Promise<boolean>((resolve) =>
      state.beforeRequest!({ id: 1, url: 'http://127.0.0.1:6379/', resourceType: 'xhr', webContentsId: 501 }, (result) => resolve(result.cancel === true))
    )
    expect(refused).toBe(true)
    await handle.shutdown()
  })

  it("TODO 1413 (4): electron's request details reach the gate - a consent is used by the page at that address and the AI's own move only", async () => {
    await launchWithHost('DIRECT', [{ domain: '10.0.0.9:8080', grantedAt: 1, asked: true }])
    const view = aiView()
    await view.ready
    expect(typeof state.deps!['onAgentPageChoseLoad']).toBe('function')
    const refused = (details: Record<string, unknown>): Promise<boolean> =>
      new Promise((resolve) => state.beforeRequest!({ webContentsId: 501, ...details }, (result) => resolve(result.cancel === true)))
    const url = 'http://10.0.0.9:8080/reboot'
    expect(await refused({ id: 1, url, resourceType: 'xhr', initiatorOrigin: 'https://public.example' })).toBe(true)
    expect(await refused({ id: 2, url, resourceType: 'subFrame', initiatorOrigin: 'https://public.example' })).toBe(true)
    expect(await refused({ id: 3, url, resourceType: 'xhr', initiatorOrigin: 'http://10.0.0.9:8080' })).toBe(false)
    expect(await refused({ id: 4, url, resourceType: 'mainFrame' })).toBe(false)
    // The page's own window.open, loaded by main in the same view: the page's request.
    ;(state.deps!['onAgentPageChoseLoad'] as unknown as (id: number, opener: string, url: string) => void)(501, 'https://public.example/p', url)
    expect(await refused({ id: 5, url, resourceType: 'mainFrame' })).toBe(true)
    // Review 2: its reload stays the page's; the AI's own load of the address (main's `load`) is the AI's move.
    expect(await refused({ id: 6, url, resourceType: 'mainFrame' })).toBe(true)
    ;(state.deps!['onAgentBrowserLoad'] as unknown as (id: number, url: string) => void)(501, url)
    expect(await refused({ id: 7, url, resourceType: 'mainFrame' })).toBe(false)
  })

  it('TODO 1427 (1): when the proxy cannot be set up, the AI tab does not open and every request of the session is refused (never the earlier gate)', async () => {
    const { handle } = await launchWithHost('DIRECT', [{ domain: '10.0.0.9:8080', grantedAt: 1, asked: true }], true)
    const view = aiView()
    await expect(view.ready).rejects.toThrow()
    expect(state.proxySet).toEqual([])
    const refused = (details: Record<string, unknown>): Promise<boolean> =>
      new Promise((resolve) => state.beforeRequest!({ webContentsId: 501, ...details }, (result) => resolve(result.cancel === true)))
    // A public page, the AI's own move to a consented inner address, a service worker's request: all refused.
    expect(await refused({ id: 1, url: 'https://public.example/', resourceType: 'mainFrame' })).toBe(true)
    expect(await refused({ id: 2, url: 'http://10.0.0.9:8080/', resourceType: 'mainFrame' })).toBe(true)
    expect(await new Promise((resolve) => state.beforeRequest!({ id: 3, url: 'https://public.example/sw' }, (result) => resolve(result.cancel === true)))).toBe(true)
    // What reaches no host (data:, the browser's own schemes) is not a request to refuse.
    expect(await refused({ id: 4, url: 'data:text/plain,x', resourceType: 'subFrame' })).toBe(false)
    await handle.shutdown()
  })

  it('review A-6: a response the proxy cannot name an address for (past the limit, or a name connected inside and outside) marks its page unknown', async () => {
    const { handle } = await launchWithHost()
    await aiView().ready
    // The same module instances as the freshly imported `register.ts`.
    const { AgentProxy } = await import('../src/main/web/agent-proxy.js')
    const { AgentAddressBook } = await import('../src/main/web/agent-address.js')
    const marked: unknown[] = []
    const mark = vi.spyOn(AgentAddressBook.prototype, 'markUnknown').mockImplementation((id) => void marked.push(id))
    const uncertain = vi.spyOn(AgentProxy.prototype, 'addressUncertain')
    try {
      uncertain.mockReturnValue(false)
      state.responseStarted!({ webContentsId: 501, url: 'https://news.example/', resourceType: 'mainFrame' })
      expect(marked).toEqual([])
      uncertain.mockReturnValue(true)
      state.responseStarted!({ webContentsId: 501, url: 'https://nas.example/', resourceType: 'xhr' })
      expect(marked).toEqual([501])
      expect(uncertain).toHaveBeenLastCalledWith('nas.example', 443)
    } finally {
      mark.mockRestore()
      uncertain.mockRestore()
      await handle.shutdown()
    }
  })
})
