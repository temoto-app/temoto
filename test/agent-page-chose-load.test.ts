/**
 * TODO 1413 (4) (owner decision 2026-12-13): a load the AI's page chose - its own `window.open` / `target=_blank`, which `WebViewHost`
 * loads in the same view with `loadURL` and so carries no initiator - is told to the request gate as the page's, so a consent to an
 * inner address is not used by it (it would otherwise look like the AI's own move). The person's tab tells nothing. No Electron.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { WebViewHost, type NavigationHistoryLike, type WebViewLike } from '../src/main/web/host.js'

class FakeContents extends EventEmitter {
  readonly id = 42
  url = ''
  loaded: string[] = []
  destroyed = false
  loading = false
  reloads = 0
  openHandler: ((details: { url: string; disposition: string; referrer?: { url: string } }) => { action: 'deny' }) | null = null
  history: string[] = []
  index = -1
  readonly navigationHistory: NavigationHistoryLike = {
    canGoBack: () => this.index > 0,
    canGoForward: () => this.index < this.history.length - 1,
    getActiveIndex: () => this.index,
    getEntryAtIndex: (i) => (this.history[i] === undefined ? null : { url: this.history[i] }),
    goBack: () => {
      this.index -= 1
      this.url = this.history[this.index] ?? ''
      this.loaded.push(`back:${this.url}`)
    },
    goForward: () => {
      this.index += 1
      this.url = this.history[this.index] ?? ''
      this.loaded.push(`forward:${this.url}`)
    }
  }
  loadURL(url: string): Promise<void> {
    this.loaded.push(url)
    this.url = url
    this.history = [...this.history.slice(0, this.index + 1), url]
    this.index = this.history.length - 1
    return Promise.resolve()
  }
  getURL(): string {
    return this.url
  }
  isLoading(): boolean {
    return this.loading
  }
  reload(): void {
    this.reloads += 1
  }
  stop(): void {}
  focus(): void {}
  isDestroyed(): boolean {
    return this.destroyed
  }
  close(): void {
    this.destroyed = true
  }
  findInPage(): number {
    return 1
  }
  stopFindInPage(): void {}
  capturePage(): Promise<{ isEmpty(): boolean; toJPEG(q: number): Uint8Array }> {
    return Promise.resolve({ isEmpty: () => true, toJPEG: () => new Uint8Array() })
  }
  setWindowOpenHandler(handler: (details: { url: string; disposition: string; referrer?: { url: string } }) => { action: 'deny' }): void {
    this.openHandler = handler
  }
}

class FakeView {
  readonly webContents = new FakeContents()
  setBounds(): void {}
  setVisible(): void {}
}

function hostWith(
  agentTabs: readonly string[],
  chose: [number, string, string][],
  browserLoads: [number, string][] = []
): { host: WebViewHost; made: FakeView[] } {
  const made: FakeView[] = []
  const host = new WebViewHost({
    now: () => 1_000_000,
    sleep: () => Promise.resolve(),
    createView: () => {
      const view = new FakeView()
      made.push(view)
      return view as unknown as WebViewLike
    },
    isAgentTab: (tabId) => agentTabs.includes(tabId),
    onAgentPageChoseLoad: (contentsId, openerUrl, url) => void chose.push([contentsId, openerUrl, url]),
    onAgentBrowserLoad: (contentsId, url) => void browserLoads.push([contentsId, url]),
    removeView: () => undefined,
    openExternal: () => undefined,
    send: () => undefined,
    zoom: () => 1,
    contentSize: () => ({ width: 800, height: 600 })
  })
  return { host, made }
}

describe("TODO 1413 (4): the AI page's own window.open is the page's load, not the AI's move", () => {
  it('the AI tab tells the gate which page chose the load before loading it in the same view', async () => {
    const chose: [number, string, string][] = []
    const { host, made } = hostWith(['ai'], chose)
    host.load('https://public.example/page', 'ai')
    await Promise.resolve()
    const contents = made[0]!.webContents
    contents.openHandler?.({ url: 'http://nas.example:5000/delete', disposition: 'foreground-tab', referrer: { url: 'https://public.example/page' } })
    expect(chose).toEqual([[42, 'https://public.example/page', 'http://nas.example:5000/delete']])
    expect(contents.loaded.at(-1)).toBe('http://nas.example:5000/delete')
  })

  it("the person's tab tells nothing (its session has no such gate)", async () => {
    const chose: [number, string, string][] = []
    const { host, made } = hostWith(['ai'], chose)
    host.load('https://public.example/page', 'person')
    await Promise.resolve()
    made[0]!.webContents.openHandler?.({ url: 'https://other.example/', disposition: 'foreground-tab' })
    expect(chose).toEqual([])
  })

  it('security review 3: the opener is the frame that opened it (its referrer), not the main frame; no referrer is opaque', async () => {
    const chose: [number, string, string][] = []
    const { host, made } = hostWith(['ai'], chose)
    // The AI's tab shows the consented inner page; an outside ad frame inside it opens a window.
    host.load('http://nas.example:5000/ui', 'ai')
    await Promise.resolve()
    const contents = made[0]!.webContents
    contents.openHandler?.({ url: 'http://nas.example:5000/delete', disposition: 'foreground-tab', referrer: { url: 'https://ads.example/frame' } })
    contents.openHandler?.({ url: 'http://nas.example:5000/delete', disposition: 'foreground-tab', referrer: { url: '' } })
    contents.openHandler?.({ url: 'http://nas.example:5000/delete', disposition: 'foreground-tab' })
    expect(chose.map((entry) => entry[1])).toEqual(['https://ads.example/frame', '', ''])
  })

  it('review 2 (b): after the page closes its own view, "reload" opens the address that committed, never the load the page chose last', async () => {
    const chose: [number, string, string][] = []
    const { host, made } = hostWith(['ai'], chose)
    host.load('https://public.example/page', 'ai')
    await Promise.resolve()
    const contents = made[0]!.webContents
    contents.emit('did-navigate', {}, 'https://public.example/page')
    // The page opens a window (loaded in the same view, refused by the gate: it never commits), then closes itself.
    contents.openHandler?.({ url: 'http://nas.example:5000/delete', disposition: 'foreground-tab', referrer: { url: 'https://public.example/page' } })
    contents.destroyed = true
    contents.emit('destroyed')
    host.reload()
    await Promise.resolve()
    expect(made).toHaveLength(2)
    expect(made[1]!.webContents.loaded).toEqual(['https://public.example/page'])
  })

  it('review 2: main tells the gate of the AI\'s or the person\'s own load in the AI tab (not of the page\'s window.open, nor in the person\'s tab)', async () => {
    const chose: [number, string, string][] = []
    const browserLoads: [number, string][] = []
    const { host, made } = hostWith(['ai'], chose, browserLoads)
    host.load('https://public.example/page', 'ai')
    await Promise.resolve()
    made[0]!.webContents.openHandler?.({ url: 'http://nas.example:5000/x', disposition: 'foreground-tab', referrer: { url: 'https://public.example/page' } })
    host.load('http://nas.example:5000/', 'ai')
    host.load('https://other.example/', 'person')
    expect(browserLoads).toEqual([
      [42, 'https://public.example/page'],
      [42, 'http://nas.example:5000/']
    ])
  })
})
