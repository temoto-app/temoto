/**
 * TODO 1410 (17 / 18): the AI's tab (`WebTab.opener`, main's own mark) is not the person's history and its favicon is never fetched with the
 * person's session. Driven through the outermost ports: `registerWebViewHandlers`' IPC handlers make the tabs (an AI tab only with a main-issued
 * ticket), and the notifications the window's `WebViewHost` is given (`onNavigated` / `onTitle` / `onFavicon`) are called as the view would.
 * Does not touch the network or the model: `net.request` and `dns.lookup` are fakes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  deps: null as null | Record<string, (...args: never[]) => unknown>,
  requested: [] as string[]
}))
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()

vi.mock('../src/main/web/host.js', () => ({
  WebViewHost: class {
    constructor(deps: Record<string, (...args: never[]) => unknown>) {
      state.deps = deps
    }
    setViewerShown(): void {}
    setShortcuts(): void {}
    hide(): void {}
    dropTab(): void {}
    load(): boolean {
      return true
    }
    dispose(): void {}
    close(): void {}
  }
}))

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>()
  return {
    ...actual,
    lookup: (_host: string, _opts: unknown, cb: (err: null, addresses: { address: string; family: number }[]) => void) =>
      cb(null, [{ address: '93.184.215.14', family: 4 }])
  }
})

function fakeNetRequest(options: { url: string }): unknown {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  return {
    on(event: string, fn: (...args: unknown[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return this
    },
    abort: () => undefined,
    end() {
      state.requested.push(options.url)
      for (const fn of listeners.get('error') ?? []) fn(new Error('fake: no network'))
    }
  }
}

const fakeWindow = {
  id: 7,
  isDestroyed: () => false,
  once: () => undefined,
  on: () => undefined,
  webContents: { id: 70, send: () => undefined, on: () => undefined, once: () => undefined },
  contentView: {}
}
const sessionStub = {
  setPermissionRequestHandler: () => undefined,
  setPermissionCheckHandler: () => undefined,
  setDevicePermissionHandler: () => undefined,
  on: () => undefined,
  setUserAgent: () => undefined,
  getUserAgent: () => ''
}

vi.mock('electron', () => ({
  app: { isPackaged: false, getFileIcon: async () => ({ isEmpty: () => true, toDataURL: () => '' }) },
  BrowserWindow: { fromWebContents: () => fakeWindow, getAllWindows: () => [] },
  WebContentsView: class {},
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn),
    on: () => undefined
  },
  session: { fromPartition: () => sessionStub },
  shell: { openExternal: async () => undefined },
  net: { request: (options: { url: string }) => fakeNetRequest(options) }
}))

const { registerWebViewHandlers } = await import('../src/main/web/register.js')
const { IpcChannel } = await import('../src/shared/ipc.js')

const event = { sender: { id: 70 } }
const PAGE = 'https://example.com/page'

function makeData() {
  return {
    recordVisit: vi.fn(() => true),
    updateTitle: vi.fn(() => true),
    setFaviconForHost: vi.fn(() => true),
    hostsWithoutFavicon: vi.fn(() => []),
    markFaviconFailed: vi.fn(),
    prune: vi.fn(() => 0)
  }
}

async function setup() {
  handlers.clear()
  state.deps = null
  state.requested = []
  const data = makeData()
  const handle = registerWebViewHandlers('aios', { data: data as never, settings: null, defaultUserData: false })
  // The window's host is made on the first call that needs it.
  await handlers.get(IpcChannel.webSetShortcuts)!(event, {})
  await handlers.get(IpcChannel.webSetThread)!(event, 'thread-1')
  const agentTab = async (): Promise<string> => {
    const ticket = (handle as unknown as { agentTicket: (t: string, u: string, v: number[]) => string | null }).agentTicket('thread-1', PAGE, [70])
    expect(ticket).not.toBeNull()
    const next = (await handlers.get(IpcChannel.webNewTab)!(event, PAGE, ticket)) as { activeId: string }
    return next.activeId
  }
  const personalTab = async (): Promise<string> => {
    const next = (await handlers.get(IpcChannel.webNewTab)!(event, PAGE, undefined)) as { activeId: string }
    return next.activeId
  }
  const call = (name: string, ...args: unknown[]): unknown => (state.deps![name] as (...a: unknown[]) => unknown)(...args)
  return { data, agentTab, personalTab, call }
}

describe('TODO 1410 (18): the AI tab is not the person history', () => {
  beforeEach(() => undefined)

  it('a visit and a title of the person tab are recorded (no regression)', async () => {
    const t = await setup()
    const id = await t.personalTab()
    t.call('onNavigated', PAGE, true, id)
    t.call('onTitle', 'Hello', id)
    expect(t.data.recordVisit).toHaveBeenCalledTimes(1)
    expect(t.data.updateTitle).toHaveBeenCalledTimes(1)
  })

  it('a visit and a title of the AI tab are not recorded', async () => {
    const t = await setup()
    const id = await t.agentTab()
    t.call('onNavigated', PAGE, true, id)
    t.call('onTitle', 'Planted', id)
    expect(t.data.recordVisit).not.toHaveBeenCalled()
    expect(t.data.updateTitle).not.toHaveBeenCalled()
  })

  it('a tab whose row is gone (the mark cannot be read) is not recorded either', async () => {
    const t = await setup()
    t.call('onNavigated', PAGE, true, 'no-such-tab')
    t.call('onTitle', 'x', 'no-such-tab')
    expect(t.data.recordVisit).not.toHaveBeenCalled()
    expect(t.data.updateTitle).not.toHaveBeenCalled()
  })

  it('the person tab always has a row while its view reports (the unreadable case does not happen for it)', async () => {
    const t = await setup()
    const id = await t.personalTab()
    // Even an in-page change and a repeated navigation keep the row and the mark.
    t.call('onNavigated', PAGE, true, id)
    t.call('onNavigated', `${PAGE}#a`, false, id)
    t.call('onNavigated', `${PAGE}2`, true, id)
    expect(t.data.recordVisit).toHaveBeenCalledTimes(2)
  })
})

describe('TODO 1410 (17): the AI tab favicon is not fetched with the person session', () => {
  it('the person tab fetches its favicon', async () => {
    const t = await setup()
    const id = await t.personalTab()
    t.call('onFavicon', ['https://example.com/icon.png'], id)
    await vi.waitFor(() => expect(state.requested.length).toBeGreaterThan(0))
  })

  it('the AI tab fetches nothing and writes no favicon to the person data', async () => {
    const t = await setup()
    const id = await t.agentTab()
    t.call('onFavicon', ['https://example.com/icon.png', 'https://attacker.example/x.png'], id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(state.requested).toEqual([])
    expect(t.data.setFaviconForHost).not.toHaveBeenCalled()
  })

  it('a tab with no row fetches nothing', async () => {
    const t = await setup()
    t.call('onFavicon', ['https://example.com/icon.png'], 'no-such-tab')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(state.requested).toEqual([])
  })
})

describe('TODO 1410: taking the AI tab over', () => {
  it('a stopped (released) AI tab is still not fetched or recorded until the person loads it, and is the person tab after', async () => {
    const t = await setup()
    const id = await t.agentTab()
    await handlers.get(IpcChannel.webReleaseAgentTab)!(event, id)
    t.call('onNavigated', PAGE, true, id)
    t.call('onFavicon', ['https://example.com/icon.png'], id)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(t.data.recordVisit).not.toHaveBeenCalled()
    expect(state.requested).toEqual([])
    // The person's own load clears the mark: from here on it is the person's tab.
    await handlers.get(IpcChannel.webLoad)!(event, PAGE, true)
    t.call('onNavigated', PAGE, true, id)
    expect(t.data.recordVisit).toHaveBeenCalledTimes(1)
  })
})
