/**
 * TODO 1569 (14 / 15): a download the person asked for in the address field goes to the OS browser, one the page starts by itself does not;
 * and "Leave" on a page that held back its own move goes where the page was going. Driven through the outermost ports: the IPC handlers
 * (`web.load`, the band's answer), the Web session's `will-download` and the page's events in the order measured on the real Electron 44
 * (`docs/notes/wave154.md`, bundle B). Neither electron nor the model is used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebViewEvent } from '../src/shared/web-view.js'
import { Page } from './web-page-fake.js'

/** The page of a view with what only `register.ts` uses: its id, and the chrome shim's `about:blank` as the first load. */
class ViewPage extends Page {
  readonly id = state.nextId++
  /** Every move the host asked the page to make itself (`location.href = …`). */
  readonly moves: string[] = []
  executeJavaScriptInIsolatedWorld(_world: number, scripts: { code: string }[]): Promise<unknown> {
    for (const { code } of scripts) {
      const move = /^location\.href = (".*")$/.exec(code)
      if (move !== null) this.moves.push(JSON.parse(move[1]!) as string)
    }
    return Promise.resolve(undefined)
  }
  override loadURL(url: string): Promise<void> {
    if (url !== 'about:blank') return super.loadURL(url)
    this.emit('did-start-loading')
    return Promise.resolve().then(() => {
      this.emit('did-navigate', {}, url)
      this.emit('did-stop-loading')
    })
  }
}

const state = vi.hoisted(() => ({
  nextId: 100,
  pages: [] as unknown[],
  external: [] as string[],
  events: [] as unknown[],
  willDownload: [] as ((event: unknown, item: unknown, contents: unknown) => void)[]
}))
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()

const fakeWindow = {
  id: 7,
  isDestroyed: () => false,
  isFullScreen: () => false,
  once: () => undefined,
  on: () => undefined,
  getContentBounds: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
  getContentSize: () => [1000, 800],
  webContents: {
    id: 70,
    send: (_channel: string, payload: unknown) => state.events.push(payload),
    on: () => undefined,
    once: () => undefined,
    focus: () => undefined,
    getZoomFactor: () => 1,
    isDestroyed: () => false
  },
  contentView: { addChildView: () => undefined, removeChildView: () => undefined }
}

vi.mock('electron', () => ({
  app: { isPackaged: false, getFileIcon: async () => ({ isEmpty: () => true, toDataURL: () => '' }) },
  BrowserWindow: { fromWebContents: () => fakeWindow, getAllWindows: () => [] },
  WebContentsView: class {
    readonly webContents = new ViewPage()
    constructor() {
      state.pages.push(this.webContents)
    }
    setBounds(): void {}
    setVisible(): void {}
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, fn),
    on: () => undefined
  },
  session: {
    fromPartition: (partition: string) => ({
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      registerPreloadScript: () => undefined,
      on: (name: string, fn: (event: unknown, item: unknown, contents: unknown) => void) => {
        if (name === 'will-download' && partition === 'persist:aios-web') state.willDownload.push(fn)
      },
      setUserAgent: () => undefined,
      getUserAgent: () => ''
    })
  },
  shell: { openExternal: async (url: string) => void state.external.push(url) },
  net: { request: () => undefined }
}))

const { registerWebViewHandlers } = await import('../src/main/web/register.js')
const { IpcChannel } = await import('../src/shared/ipc.js')

const A = 'https://a.example/'
const ZIP = 'https://files.example/x.zip'
const CDN = 'https://cdn.example/x.zip?signed'
const event = { sender: { id: 70 } }

registerWebViewHandlers('aios', { data: null, settings: null, defaultUserData: false } as never)
const call = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)!(event, ...args)
/** `person`: the address field, a link in an answer; otherwise the AI, a restored tab. */
const load = async (url: string, person: boolean): Promise<void> => {
  call(IpcChannel.webLoad, url, person)
  await new Promise((resolve) => setTimeout(resolve, 0))
}
/** The Web session tells of a download in `page`. */
const download = (page: ViewPage, ...chain: string[]): void => {
  const item = { getURL: () => chain.at(-1)!, getURLChain: () => chain }
  state.willDownload.at(-1)!({ preventDefault: () => undefined }, item, page)
}
const redirect = (page: ViewPage, url: string): void => void page.emit('will-redirect', { url, isMainFrame: true, preventDefault: () => undefined })
/** A frame of the page goes somewhere (`redirected`: by way of another address). */
const frameGoes = (page: ViewPage, url: string, redirected = false): void => {
  page.emit('did-start-loading')
  page.emit('did-start-navigation', { url: redirected ? 'https://ads.example/go' : url, isMainFrame: false, isSameDocument: false })
  if (redirected) page.emit('did-redirect-navigation', { url, isMainFrame: false, isSameDocument: false })
}
const bands = (): unknown[] => (state.events as WebViewEvent[]).filter((e) => e.kind === 'external-blocked').map((e) => (e as { url: string }).url)

let thread = 0
/** A conversation with no tab yet, the Web pane on screen. */
async function emptyRow(): Promise<void> {
  call(IpcChannel.webSetShortcuts, [])
  call(IpcChannel.webSetThread, `thread-${++thread}`)
  await call(IpcChannel.webSetVisible, true, false)
}
/** A tab of its own that shows `A`. */
async function onA(): Promise<ViewPage> {
  await emptyRow()
  call(IpcChannel.webNewTab, A)
  await load(A, false)
  const page = state.pages.at(-1) as ViewPage
  page.commit()
  return page
}

beforeEach(() => {
  state.external = []
  state.events = []
})

describe('a download the person asked for (TODO 1569-14)', () => {
  it('goes to the OS browser although Electron says it only after the load is over', async () => {
    const page = await onA()
    await load(ZIP, true)
    page.empty()
    expect(state.external).toEqual([])
    download(page, ZIP)
    expect(state.external).toEqual([ZIP])
    expect(bands()).toEqual([])
    // Once.
    download(page, ZIP)
    expect(state.external).toEqual([ZIP])
  })

  it('also when a frame of the page that stayed loads again between the end of the load and the download', async () => {
    const page = await onA()
    await load(ZIP, true)
    page.empty()
    frameGoes(page, 'https://ads.example/banner')
    page.emit('did-stop-loading')
    frameGoes(page, 'https://ads.example/banner')
    // A move inside the page is no other navigation either.
    page.emit('did-start-navigation', { url: `${A}#x`, isMainFrame: true, isSameDocument: true })
    download(page, ZIP)
    expect(state.external).toEqual([ZIP])
    expect(bands()).toEqual([])
  })

  it('also as the first load of a new tab, behind a redirect, and with an address Chromium writes differently', async () => {
    await emptyRow()
    await load(ZIP, true)
    const fresh = state.pages.at(-1) as ViewPage
    expect(fresh.asked).toEqual([ZIP])
    redirect(fresh, CDN)
    fresh.empty()
    download(fresh, ZIP, CDN)
    expect(state.external).toEqual([CDN])

    const page = await onA()
    await load('https://files.example/a b.zip', true)
    page.empty()
    download(page, 'https://files.example/a%20b.zip')
    expect(state.external).toEqual([CDN, 'https://files.example/a%20b.zip'])
  })

  it('the same address loaded by the AI or a restored tab gets the band', async () => {
    const page = await onA()
    await load(ZIP, false)
    page.empty()
    download(page, ZIP)
    expect(state.external).toEqual([])
    expect(bands()).toEqual([ZIP])
  })

  it('nothing else passes after the load ended: another file, the end of its redirects alone, a late redirect, a frame, a reload, the next load', async () => {
    const after: [string, (page: ViewPage) => unknown][] = [
      ['another file', (page) => download(page, 'https://a.example/other.zip')],
      ['the address it came to, asked for directly', (page) => download(page, CDN)],
      ['a redirect to an app', (page) => redirect(page, 'mailto:a@example.com')],
      ['a frame of the page that goes to the same address', (page) => {
        frameGoes(page, ZIP)
        page.emit('did-stop-loading')
        download(page, ZIP, CDN)
      }],
      ['a frame that is redirected to it', (page) => {
        frameGoes(page, ZIP, true)
        page.emit('did-stop-loading')
        download(page, 'https://ads.example/go', ZIP, CDN)
      }],
      ['a reload of the page that stayed', (page) => {
        page.emit('did-start-loading')
        page.emit('did-start-navigation', { url: A, isMainFrame: true, isSameDocument: false })
        page.emit('did-stop-loading')
        download(page, ZIP, CDN)
      }],
      ['a move of the page itself', (page) => {
        page.link(ZIP)
        page.empty()
        download(page, ZIP, CDN)
      }],
      ['a load nobody asked for', async (page) => {
        await load(ZIP, false)
        redirect(page, CDN)
        page.empty()
        download(page, ZIP, CDN)
      }]
    ]
    for (const [name, act] of after) {
      state.external = []
      const page = await onA()
      await load(ZIP, true)
      redirect(page, CDN)
      page.empty()
      await act(page)
      expect(state.external, name).toEqual([])
    }
  })

  it('a page that came up, or a load that was stopped, leaves nothing for the page to spend', async () => {
    const page = await onA()
    await load(ZIP, true)
    page.commit()
    download(page, ZIP)
    await load(CDN, true)
    call(IpcChannel.webStop)
    download(page, CDN)
    expect(state.external).toEqual([])
  })
})

describe('"Leave" on a page that held back its own move (TODO 1569-15)', () => {
  const B = 'https://b.example/next#part'
  const question = (): string => {
    const last = (state.events as WebViewEvent[]).filter((e) => e.kind === 'dialog').at(-1)
    if (last?.kind !== 'dialog' || last.dialog === null) throw new Error('no band')
    return last.dialog.id
  }
  const answer = async (leave: boolean): Promise<void> => {
    expect(call(IpcChannel.webDialogAnswer, question(), leave)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it('goes where the page was going, as a move the page makes again itself (a new step, another site too), and asks only once', async () => {
    for (const reason of ['scriptInitiated', 'anchorClick', 'metaTagRefresh', 'formSubmissionGet']) {
      const page = await onA()
      page.heldMove(B, reason)
      expect(page.asked).toEqual([A])
      await answer(true)
      // The page makes the move again (its own request, not a load of the host), and its `beforeunload` is let through this once.
      expect(page.asked, reason).toEqual([A])
      expect(page.moves, reason).toEqual([B])
      page.link(B)
      expect(page.refuse()).toBe(true)
      page.commit()
      expect(state.events).toContainEqual({ kind: 'navigated', url: B, replace: false })
    }
  })

  it('"Stay" loads nothing, and a later question is not about the address given up', async () => {
    const page = await onA()
    page.heldMove(B)
    await answer(false)
    expect(page.asked).toEqual([A])
    page.reload()
    page.refuse()
    await answer(true)
    expect(page.asked).toEqual([A, 'reload', A])
  })

  it('a load the person asked for comes first, before and after the page tries to move', async () => {
    const C = 'https://c.example/'
    for (const order of ['load, move', 'move, load']) {
      const page = await onA()
      if (order === 'move, load') page.heldMove(B)
      await load(C, true)
      if (order === 'load, move') page.heldMove(B)
      page.refuse()
      await answer(true)
      expect(page.asked, order).toEqual([A, C, C])
    }
  })

  it('"Stay" does not take back a load that is still on its way', async () => {
    const page = await onA()
    await load('https://c.example/', true)
    page.heldMove(B)
    await answer(false)
    page.commit()
    expect((state.events as WebViewEvent[]).some((e) => e.kind === 'reverted')).toBe(false)
  })

  it('the address is judged like any move of the page: mail goes through the gate, anything else nowhere, and the page stays', async () => {
    const page = await onA()
    page.heldMove('mailto:a@example.com')
    await answer(true)
    expect(bands()).toEqual(['mailto:a@example.com'])
    page.emit('input-event', {}, { type: 'mouseDown' })
    page.heldMove('mailto:b@example.com', 'anchorClick')
    await answer(true)
    expect(state.external).toEqual(['mailto:b@example.com'])
    page.heldMove('data:text/html,x')
    await answer(true)
    expect(page.asked).toEqual([A])
  })

  it('a frame, a form sent with POST and a reload are not addresses to go to', async () => {
    for (const [reason, frameId] of [['scriptInitiated', 'child'], ['formSubmissionPost', 'main'], ['reload', 'main']] as const) {
      const page = await onA()
      page.heldMove(B, reason, frameId)
      await answer(true)
      expect(page.asked, `${reason} ${frameId}`).toEqual([A, A])
    }
  })

  it('a download behind it: the one the person typed is theirs, the one the page chose gets the band', async () => {
    const page = await onA()
    await load(ZIP, true)
    page.refuse()
    await answer(true)
    page.refuse()
    page.empty()
    download(page, ZIP)
    expect(state.external).toEqual([ZIP])

    page.heldMove(ZIP)
    await answer(true)
    page.refuse()
    page.empty()
    download(page, ZIP)
    expect(state.external).toEqual([ZIP])
    expect(bands()).toEqual([ZIP])
  })
})
