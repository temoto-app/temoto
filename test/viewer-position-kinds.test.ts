/**
 * TODO 1427 item 10 (ARCHITECTURE 5.3.2): the display position of the image, diff, office, zip, video and Web page views.
 * No model, no electron, no DOM: the position each viewer reports goes through the host's history (the renderer's `setPosition`, main's
 * `sanitizeViewerHistory` and the read-back) and comes back with back / forward, then the viewer reads it with its own decoder.
 * The Web page's half is `WebViewHost` with a fake WebContents (read after the person's input, restored only on the same URL).
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { ViewerScrollPosition } from '../src/shared/plugin.js'
import { acceptViewerPosition, samePosition } from '../src/shared/viewer-position.js'
import {
  EMPTY_HISTORY,
  fromSnapshot,
  recordVisit,
  setPosition,
  stepHistory,
  toSnapshot,
  type ViewerHistory
} from '../src/renderer/src/viewer-history.js'
import { sanitizeViewerHistory } from '../src/main/session/viewer-history.js'
import {
  imagePositionOf,
  imageViewOf,
  mediaTimeOf,
  scrollPointOf,
  scrollPositionOf,
  sheetPositionOf,
  sheetViewOf,
  shouldReportPlayback,
  timePositionOf,
  MEDIA_REPORT_STEP_S,
  createRestoreSlot
} from '../plugins/_shared/view-position.js'
import {
  PAGE_POSITION_SCRIPT,
  WEB_POSITION_REPORT_MS,
  WEB_RESTORE_RETRY_MS,
  mayScrollPage,
  pageScrollScript,
  parsePagePosition
} from '../src/main/web/page-position.js'
import { WebViewHost, type WebViewLike } from '../src/main/web/host.js'
import type { WebViewEvent } from '../src/shared/web-view.js'

const fs = { isReferenceable: (): boolean => true, isViewable: (): boolean => true }
const OTHER = 'file:///Users/tester/work/other.txt'

/**
 * The host's round trip: `uri` was viewed and left at `reported`, then OTHER was opened; the history goes to main and back (a restart),
 * and Back returns to `uri` with the position the viewer then receives.
 */
function roundTrip(uri: string, reported: ViewerScrollPosition): ViewerScrollPosition | null {
  let history: ViewerHistory = recordVisit(EMPTY_HISTORY, { uri, highlight: null, now: 0, byKeys: false })
  history = setPosition(history, uri, reported)
  history = recordVisit(history, { uri: OTHER, highlight: null, now: 10_000, byKeys: false })
  const stored = sanitizeViewerHistory(JSON.parse(JSON.stringify(toSnapshot(history))), fs)
  expect(stored).not.toBeNull()
  const step = stepHistory(fromSnapshot(stored!), OTHER, 'back')
  expect(step?.entry.uri).toBe(uri)
  return step?.position ?? null
}

describe('position shape (shared/viewer-position)', () => {
  it('accepts time and the optional parts, and drops an unreadable part on its own', () => {
    expect(acceptViewerPosition({ kind: 'time', value: 12.34 })).toEqual({ kind: 'time', value: 12.3 })
    expect(acceptViewerPosition({ kind: 'time', value: -1 })).toBeNull()
    expect(acceptViewerPosition({ kind: 'time', value: Number.POSITIVE_INFINITY })).toBeNull()
    expect(acceptViewerPosition({ kind: 'offset', value: 10, x: 4.6, zoom: 2, part: 3 })).toEqual({
      kind: 'offset',
      value: 10,
      x: 5,
      zoom: 2,
      part: 3
    })
    expect(acceptViewerPosition({ kind: 'offset', value: 10, x: -3, zoom: 0, part: 0.5 })).toEqual({ kind: 'offset', value: 10 })
    expect(acceptViewerPosition({ kind: 'offset', value: 10, zoom: 1e9, part: 1e9 })).toEqual({ kind: 'offset', value: 10 })
  })

  it('two positions are the same only when every part is', () => {
    expect(samePosition({ kind: 'offset', value: 1, zoom: 2 }, { kind: 'offset', value: 1, zoom: 2 })).toBe(true)
    expect(samePosition({ kind: 'offset', value: 1, zoom: 2 }, { kind: 'offset', value: 1, zoom: 3 })).toBe(false)
    expect(samePosition({ kind: 'offset', value: 1, part: 1 }, { kind: 'offset', value: 1 })).toBe(false)
  })
})

describe('report -> host history -> restore, per kind', () => {
  it('image: the scale and both scrolls come back', () => {
    const uri = 'file:///Users/tester/pics/a.png'
    const back = roundTrip(uri, imagePositionOf({ scale: 2.5, top: 340, left: 120 }))
    expect(imageViewOf(back)).toEqual({ scale: 2.5, top: 340, left: 120 })
  })

  it('video / audio: the playback time comes back, clamped to the duration (the end goes back to the start)', () => {
    const uri = 'file:///Users/tester/movies/a.mp4'
    const back = roundTrip(uri, timePositionOf(83.27)!)
    expect(mediaTimeOf(back, 600)).toBe(83.3)
    expect(mediaTimeOf(back, 83)).toBe(0)
    expect(mediaTimeOf(back, Number.NaN)).toBe(83.3)
  })

  it('video: while playing, the time is reported only every few seconds', () => {
    expect(shouldReportPlayback(null, 0.2)).toBe(true)
    expect(shouldReportPlayback(10, 10 + MEDIA_REPORT_STEP_S - 0.1)).toBe(false)
    expect(shouldReportPlayback(10, 10 + MEDIA_REPORT_STEP_S)).toBe(true)
    // A seek backwards is a move too.
    expect(shouldReportPlayback(60, 1)).toBe(true)
  })

  it('office xlsx: the sheet and its scroll come back; a sheet that is gone opens the first sheet at the top', () => {
    const uri = 'file:///Users/tester/docs/book.xlsx'
    const back = roundTrip(uri, sheetPositionOf({ sheet: 2, top: 900, left: 40 }))
    expect(sheetViewOf(back, 5)).toEqual({ sheet: 2, top: 900, left: 40 })
    expect(sheetViewOf(back, 2)).toEqual({ sheet: 0, top: 0, left: 0 })
  })

  it('office docx, zip and a .diff file: the vertical scroll comes back', () => {
    for (const uri of [
      'file:///Users/tester/docs/a.docx',
      'file:///Users/tester/archives/a.zip',
      'file:///Users/tester/work/change.diff'
    ]) {
      const back = roundTrip(uri, scrollPositionOf({ top: 1234.4, left: 0 }))
      expect(scrollPointOf(back), uri).toEqual({ top: 1234, left: 0 })
    }
  })

  it('Web page: the scroll read from the page comes back as the scroll to apply', () => {
    const url = 'https://example.com/docs/page'
    const read = parsePagePosition([url, 0, 2400])
    expect(read).toEqual({ url, position: { kind: 'offset', value: 2400 } })
    const back = roundTrip(url, read!.position)
    expect(pageScrollScript(back!)).toBe('void scrollTo(0, 2400)')
  })

  it('a position of another unit is ignored (the viewer opens at its start)', () => {
    const line: ViewerScrollPosition = { kind: 'line', value: 40 }
    expect(imageViewOf(line)).toBeNull()
    expect(imageViewOf({ kind: 'offset', value: 40 })).toBeNull()
    expect(mediaTimeOf(line, 100)).toBeNull()
    expect(sheetViewOf({ kind: 'offset', value: 40 }, 3)).toBeNull()
    expect(scrollPointOf({ kind: 'page', value: 2 })).toBeNull()
    expect(pageScrollScript({ kind: 'time', value: 3 })).toBeNull()
  })

  it('a held restore is handed over once, and only for the same file', () => {
    const slot = createRestoreSlot()
    slot.set('file:///a', { kind: 'offset', value: 5 })
    expect(slot.take('file:///b')).toBeNull()
    slot.set('file:///a', { kind: 'offset', value: 5 })
    expect(slot.take('file:///a')).toEqual({ kind: 'offset', value: 5 })
    expect(slot.take('file:///a')).toBeNull()
  })
})

describe('Web page position (page-position.ts)', () => {
  it('reads only well-formed results, and moves nothing but integers into the scroll script', () => {
    expect(parsePagePosition(['https://a.example/', 10, 20])).toEqual({
      url: 'https://a.example/',
      position: { kind: 'offset', value: 20, x: 10 }
    })
    for (const bad of [null, 'x', [], ['https://a.example/', 'x', 1], ['', 0, 0], ['https://a.example/', 0, Number.NaN]]) {
      expect(parsePagePosition(bad), JSON.stringify(bad)).toBeNull()
    }
    expect(pageScrollScript({ kind: 'offset', value: 20.7, x: 3 })).toBe('void scrollTo(3, 21)')
    // Review R4: an elastic scroll past the top (negative) is the top, not a dropped position.
    expect(parsePagePosition(['https://a.example/', -4, -30])).toEqual({ url: 'https://a.example/', position: { kind: 'offset', value: 0 } })
    expect(pageScrollScript({ kind: 'offset', value: Number.NaN })).toBeNull()
  })

  it('pointer motion is not a scroll; wheels, keys and presses may be', () => {
    expect(mayScrollPage({ type: 'mouseMove' })).toBe(false)
    expect(mayScrollPage({ type: 'mouseWheel' })).toBe(true)
    expect(mayScrollPage({ type: 'keyDown', key: 'PageDown' })).toBe(true)
    expect(mayScrollPage(null)).toBe(false)
  })
})

/** A fake WebContents with the isolated world: the script's answer is `answer`, and every script run is kept. */
class FakeContents extends EventEmitter {
  url = ''
  loading = false
  destroyed = false
  scripts: string[] = []
  answer: unknown = null
  loadURL(url: string): Promise<void> {
    this.url = url
    return Promise.resolve()
  }
  getURL(): string {
    return this.url
  }
  isLoading(): boolean {
    return this.loading
  }
  reload(): void {}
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
  setWindowOpenHandler(): void {}
  executeJavaScriptInIsolatedWorld(_world: number, scripts: { code: string }[]): Promise<unknown> {
    const code = scripts[0]?.code ?? ''
    this.scripts.push(code)
    return Promise.resolve(code === PAGE_POSITION_SCRIPT ? this.answer : undefined)
  }
}

class FakeView {
  readonly webContents = new FakeContents()
  setBounds(): void {}
  setVisible(): void {}
}

function setup(): {
  host: WebViewHost
  views: FakeView[]
  events: WebViewEvent[]
  timers: { fn: () => void; ms: number }[]
  clock: { now: number }
} {
  const views: FakeView[] = []
  const events: WebViewEvent[] = []
  const timers: { fn: () => void; ms: number }[] = []
  const clock = { now: 1_000 }
  const host = new WebViewHost({
    createView: () => {
      const view = new FakeView()
      views.push(view)
      return view as unknown as WebViewLike
    },
    removeView: () => undefined,
    openExternal: () => undefined,
    send: (event) => events.push(event),
    zoom: () => 1,
    contentSize: () => ({ width: 1200, height: 800 }),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length - 1
    },
    clearTimer: (handle) => {
      const timer = timers[handle as number]
      if (timer !== undefined) timer.fn = () => undefined
    },
    now: () => clock.now
  })
  return { host, views, events, timers, clock }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** Loads `url` in the host and lets the fake commit and finish it. */
function commit(view: FakeView, url: string): void {
  view.webContents.url = url
  view.webContents.emit('did-navigate', {}, url, 200, 'OK')
  view.webContents.emit('did-stop-loading')
}

const scrolls = (view: FakeView): string[] => view.webContents.scripts.filter((code) => code.startsWith('void scrollTo'))

describe('WebViewHost: the display position of a Web page', () => {
  it("reads the scroll after the person's input settles and sends it for the committed URL", async () => {
    const { host, views, events, timers } = setup()
    const url = 'https://example.com/a'
    host.load(url)
    const view = views[0]!
    commit(view, url)
    view.webContents.answer = [url, 0, 1500]
    view.webContents.emit('input-event', {}, { type: 'mouseWheel' })
    const read = timers.find((timer) => timer.ms === WEB_POSITION_REPORT_MS)
    expect(read).toBeDefined()
    read!.fn()
    await flush()
    expect(events.filter((event) => event.kind === 'position')).toEqual([
      { kind: 'position', url, position: { kind: 'offset', value: 1500 } }
    ])
  })

  it('a read whose page moved meanwhile is dropped (a position never goes to another page)', async () => {
    const { host, views, events, timers } = setup()
    host.load('https://example.com/a')
    const view = views[0]!
    commit(view, 'https://example.com/a')
    view.webContents.answer = ['https://example.com/b', 0, 900]
    view.webContents.emit('input-event', {}, { type: 'mouseWheel' })
    timers.find((timer) => timer.ms === WEB_POSITION_REPORT_MS)!.fn()
    await flush()
    expect(events.some((event) => event.kind === 'position')).toBe(false)
  })

  it('a pending read is taken at once when the pane is hidden', async () => {
    const { host, views, events } = setup()
    const url = 'https://example.com/a'
    host.load(url)
    const view = views[0]!
    commit(view, url)
    view.webContents.answer = [url, 0, 700]
    view.webContents.emit('input-event', {}, { type: 'keyDown', key: 'PageDown' })
    host.hide()
    await flush()
    expect(events.filter((event) => event.kind === 'position')).toHaveLength(1)
  })

  it('restores on the same URL after the page has loaded, and once more unless the person touched it', () => {
    const { host, views, timers } = setup()
    const url = 'https://example.com/a'
    host.load(url)
    const view = views[0]!
    view.webContents.loading = true
    expect(host.restorePosition(url, { kind: 'offset', value: 2400 })).toBe(true)
    // Not committed / still loading: nothing yet.
    expect(scrolls(view)).toEqual([])
    view.webContents.loading = false
    commit(view, url)
    expect(scrolls(view)).toEqual(['void scrollTo(0, 2400)'])
    timers.find((timer) => timer.ms === WEB_RESTORE_RETRY_MS)!.fn()
    expect(scrolls(view)).toHaveLength(2)
  })

  it('the second application yields to the person', () => {
    const { host, views, timers, clock } = setup()
    const url = 'https://example.com/a'
    host.load(url)
    const view = views[0]!
    commit(view, url)
    host.restorePosition(url, { kind: 'offset', value: 2400 })
    expect(scrolls(view)).toHaveLength(1)
    clock.now += 100
    view.webContents.emit('input-event', {}, { type: 'mouseWheel' })
    timers.find((timer) => timer.ms === WEB_RESTORE_RETRY_MS)!.fn()
    expect(scrolls(view)).toHaveLength(1)
  })

  it('a different URL is never scrolled (owner decision 2026-12-18: it opens at its top)', () => {
    const { host, views } = setup()
    host.load('https://example.com/b')
    const view = views[0]!
    host.restorePosition('https://example.com/a', { kind: 'offset', value: 2400 })
    commit(view, 'https://example.com/b')
    expect(scrolls(view)).toEqual([])
  })

  it('review R2: a restore asked for one tab is not applied to another tab on the same URL', () => {
    const { host, views } = setup()
    const url = 'https://example.com/a'
    host.load(url, 'tab-1')
    const first = views[0]!
    first.webContents.loading = true
    host.restorePosition(url, { kind: 'offset', value: 2400 })
    // The person switches to another tab that shows the same URL before the first one finished.
    host.load(url, 'tab-2')
    const second = views[1]!
    commit(second, url)
    first.webContents.loading = false
    commit(first, url)
    expect(scrolls(second)).toEqual([])
    expect(scrolls(first)).toEqual([])
  })

  it("review R2: the AI's tab is never scrolled by a restore", () => {
    const views: FakeView[] = []
    const host = new WebViewHost({
      createView: () => {
        const view = new FakeView()
        views.push(view)
        return view as unknown as WebViewLike
      },
      isAgentTab: (id) => id === 'ai',
      removeView: () => undefined,
      openExternal: () => undefined,
      send: () => undefined,
      zoom: () => 1,
      contentSize: () => ({ width: 1200, height: 800 }),
      setTimer: () => 0,
      clearTimer: () => undefined
    })
    const url = 'https://example.com/a'
    host.load(url, 'ai')
    commit(views[0]!, url)
    host.restorePosition(url, { kind: 'offset', value: 2400 })
    expect(scrolls(views[0]!)).toEqual([])
  })

  it('refuses what the renderer must not send', () => {
    const { host } = setup()
    expect(host.restorePosition('file:///etc/passwd', { kind: 'offset', value: 1 })).toBe(false)
    expect(host.restorePosition('https://example.com/', { kind: 'line', value: 1 })).toBe(false)
    expect(host.restorePosition('https://example.com/', 'scrollTo(0,0)')).toBe(false)
  })
})
