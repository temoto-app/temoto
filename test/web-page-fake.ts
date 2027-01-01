/**
 * A fake Web page (the part of electron's `WebContents` that `WebViewHost` uses) whose events come in the order measured on the real
 * Electron 44 (`docs/notes/wave153.md`, bundle C), and the seeded random numbers of the tests that play it in any order.
 */
import { EventEmitter } from 'node:events'

/** A fake page. A load stays in flight until the test ends it (`commit`, `fail`, `empty`, `refuse`). */
export class Page extends EventEmitter {
  url = ''
  loading = false
  destroyed = false
  /** Every address given to `loadURL`, and `reload` for a reload. */
  readonly asked: string[] = []
  /** The address of the load in flight. */
  flight: string | null = null
  /** The debugger of the chrome shim. Its `Page.*` events come in the order measured in `docs/notes/wave154.md` (bundle B). */
  readonly debugger = Object.assign(new EventEmitter(), {
    attach: () => undefined,
    isAttached: () => true,
    sendCommand: () => Promise.resolve({})
  })
  cdp(method: string, params: object): void {
    this.debugger.emit('message', {}, `Page.${method}`, params)
  }

  private start(url: string): void {
    this.flight = url
    if (this.loading) return
    this.loading = true
    this.emit('did-start-loading')
  }
  private stopLoading(): void {
    this.flight = null
    this.loading = false
    this.emit('did-stop-loading')
  }
  loadURL(url: string): Promise<void> {
    this.asked.push(url)
    this.start(url)
    return Promise.resolve()
  }
  reload(): void {
    // With nothing shown yet, the address asked for last is loaded again (measured).
    const url = this.url === '' ? (this.asked.findLast((asked) => asked !== 'reload') ?? '') : this.url
    this.asked.push('reload')
    this.start(url)
  }
  /** A link in the page. */
  link(url: string): void {
    this.start(url)
    this.emit('will-navigate', { url, isMainFrame: true, preventDefault: () => undefined })
  }
  /**
   * The page starts a move (`location = …`, a link, a form) and its own `beforeunload` holds it back: electron says `will-prevent-unload`
   * and nothing else, and only the debugger has the address.
   */
  heldMove(url: string, reason = 'scriptInitiated', frameId = 'main'): void {
    this.cdp('frameRequestedNavigation', { frameId, url, reason, disposition: 'currentTab' })
    this.cdp('javascriptDialogOpening', { frameId, type: 'beforeunload', message: '' })
    this.emit('will-prevent-unload', { preventDefault: () => undefined })
    this.cdp('javascriptDialogClosed', { frameId, result: false })
    this.cdp('frameClearedScheduledNavigation', { frameId })
  }
  commit(url = this.flight ?? ''): void {
    this.url = url
    this.cdp('frameNavigated', { frame: { id: 'main' } })
    this.emit('did-navigate', {}, url)
    this.stopLoading()
  }
  /** The error page takes the place of the page; there is no `did-navigate`. */
  fail(): void {
    const url = this.flight ?? ''
    this.url = url
    this.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', url, true)
    this.stopLoading()
  }
  /** 204, a download, `stop()`, a redirect that was stopped: the page stays and only the loading ends. */
  empty(): void {
    this.stopLoading()
  }
  /** The page's `beforeunload` holds the load back; the host stays or leaves synchronously. True if it left. */
  refuse(): boolean {
    let left = false
    this.emit('will-prevent-unload', {
      preventDefault: () => {
        left = true
      }
    })
    if (left) return true
    this.emit('did-fail-load', {}, -3, 'ERR_ABORTED', this.flight ?? '', true)
    this.stopLoading()
    return false
  }
  crash(): void {
    if (this.loading) this.stopLoading()
    this.emit('render-process-gone', {}, {})
  }
  inPage(url: string): void {
    this.url = url
    this.emit('did-navigate-in-page', {}, url, true)
  }
  isLoading(): boolean {
    return this.loading
  }
  getURL(): string {
    return this.url
  }
  stop(): void {
    if (this.loading) this.stopLoading()
  }
  focus(): void {}
  isDestroyed(): boolean {
    return this.destroyed
  }
  close(): void {
    this.destroyed = true
  }
  stopFindInPage(): void {}
  setWindowOpenHandler(): void {}
}

/** mulberry32: a failing seed can be run again. */
export function randomOf(seed: number): (n: number) => number {
  let state = seed
  return (n) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}
