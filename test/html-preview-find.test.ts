/**
 * @vitest-environment jsdom
 *
 * In-document search of the `aios.html` Preview (TODO 1354, ARCHITECTURE 7.4.3).
 *
 *  - `buildFindDocument`: the matches are wrapped in `<mark data-aios-find>` on the sanitized DOM (scripts stay out), match n has the id
 *    `aios-find-n`, the document cannot borrow those ids, elements that cannot hold a `<mark>` are not searched, and with no match an anchor
 *    is left at the given text position. Colors that are not a plain color fall back to system colors.
 *  - `createPreviewFindEngine` driven by the real find box (`createDomFind`): opening does not reload the frame, typing redraws it with marks
 *    and shows the first match after `load`, Enter / Shift+Enter move by fragment only (no redraw), no match / Esc redraw with the anchor.
 *  - The bridge passes `find` only for the displayed file.
 *
 * Nothing is drawn by Chromium here; that the fragment navigation of a nested sandboxed srcdoc frame scrolls and lights `:target` was checked in
 * Electron (bundle A of docs/notes/wave111.md). Neither a model nor Electron is started.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ViewerHostMessage } from '../src/shared/plugin.js'
import {
  FALLBACK_FIND_COLORS,
  FIND_ANCHOR_ID,
  buildFindDocument,
  buildPreviewDocument,
  findStyle,
  sanitizeFindColor,
  type FindColors
} from '../plugins/aios.html/viewer/preview.js'
import { createPreviewFindEngine } from '../plugins/aios.html/viewer/preview-find.js'
import { createDomFind } from '../plugins/_shared/dom-find.js'
import { connect } from '../plugins/_shared/bridge.js'

const COLORS: FindColors = { hitBackground: 'rgb(255, 255, 0)', hitColor: 'rgb(0, 0, 0)', currentBackground: '#ff9632' }

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

describe('buildFindDocument', () => {
  const SOURCE =
    '<html><head><title>Alpha</title></head><body><p>alpha one <b>Al</b>pha two</p><script>alpha()</script>' +
    '<select><option>alpha</option></select><p id="aios-find-1">ALPHA three</p><mark data-aios-find>x</mark></body></html>'

  it('wraps each match, gives match n the id aios-find-n and keeps the sanitizing', () => {
    const built = buildFindDocument(SOURCE, { query: ' alpha ', colors: COLORS })
    expect(built.count).toBe(3)
    expect(built.starts).toHaveLength(3)
    const doc = parse(built.html)
    expect(doc.querySelector('script')).toBeNull()
    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull()
    const marks = Array.from(doc.querySelectorAll('mark[data-aios-find]'))
    // "Al" + "pha" across <b> is one match in two marks; the document's own data-aios-find marker is dropped.
    expect(marks.map((m) => m.textContent)).toEqual(['alpha', 'Al', 'pha', 'ALPHA'])
    expect(marks.map((m) => m.id)).toEqual(['aios-find-1', 'aios-find-2', '', 'aios-find-3'])
    // The document's own element cannot hold our id.
    expect(doc.querySelectorAll('#aios-find-1')).toHaveLength(1)
    expect(doc.querySelector('#aios-find-1')?.tagName).toBe('MARK')
    // <option> / <title> are not searched (a <mark> there would not survive the parser).
    expect(doc.querySelector('option mark, title mark')).toBeNull()
    expect(doc.querySelector('head style:last-of-type')?.textContent).toBe(findStyle(COLORS))
  })

  it('leaves the document as the plain Preview when the query is empty or does not match and no anchor is given', () => {
    expect(buildFindDocument(SOURCE, { query: '', colors: COLORS }).html).toBe(buildPreviewDocument(SOURCE).replace(' id="aios-find-1"', '').replace(' data-aios-find=""', ''))
    const none = buildFindDocument(SOURCE, { query: 'zzz', colors: COLORS })
    expect(none.count).toBe(0)
    expect(none.anchored).toBe(false)
    expect(parse(none.html).querySelector('mark[data-aios-find], style + style')).toBeNull()
  })

  it('puts the anchor at the text position when nothing matches', () => {
    const first = buildFindDocument(SOURCE, { query: 'three', colors: COLORS })
    const built = buildFindDocument(SOURCE, { query: null, anchor: first.starts[0]!, colors: COLORS })
    expect(built.anchored).toBe(true)
    const anchor = parse(built.html).getElementById(FIND_ANCHOR_ID)
    expect(anchor?.tagName).toBe('SPAN')
    expect(anchor?.nextSibling?.textContent).toBe('three')
  })

  it('accepts only plain colors into the nested style', () => {
    expect(sanitizeFindColor('rgb(255, 255, 0)', 'Mark')).toBe('rgb(255, 255, 0)')
    expect(sanitizeFindColor('#ff9632', 'Mark')).toBe('#ff9632')
    expect(sanitizeFindColor('red;}body{display:none', 'Mark')).toBe('Mark')
    expect(sanitizeFindColor('url(x)', 'Mark')).toBe('Mark')
    expect(findStyle({ hitBackground: '', hitColor: 'x}', currentBackground: 'var(--a)' })).toContain(
      `background-color:${FALLBACK_FIND_COLORS.hitBackground}!important;color:${FALLBACK_FIND_COLORS.hitColor}!important`
    )
  })
})

describe('createPreviewFindEngine with the find box', () => {
  let root: HTMLElement
  let frame: HTMLIFrameElement
  let navigate: ReturnType<typeof vi.fn<(frame: HTMLIFrameElement, fragment: string) => void>>
  const SOURCE = '<p>apple one</p><p>banana</p><p>apple two</p><p>apple three</p>'

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div id="root"></div>'
    root = document.getElementById('root')!
    frame = document.createElement('iframe')
    frame.className = 'html-preview'
    frame.setAttribute('sandbox', '')
    frame.srcdoc = buildPreviewDocument(SOURCE)
    root.append(frame)
    navigate = vi.fn()
  })
  afterEach(() => vi.useRealTimers())

  const live = (): HTMLIFrameElement | null => root.querySelector<HTMLIFrameElement>('iframe.html-preview')
  const makeFind = () =>
    createDomFind({
      host: root,
      target: () => (live() === null ? null : root),
      engine: () => createPreviewFindEngine({ frame: live, docKey: () => 'file:///w/a.html', source: () => SOURCE, colors: () => COLORS, navigate })
    })
  const input = () => root.querySelector<HTMLInputElement>('.doc-find-input')!
  const count = () => root.querySelector('.doc-find-count')!.textContent
  const type = (value: string): void => {
    input().value = value
    input().dispatchEvent(new Event('input'))
    vi.advanceTimersByTime(300)
  }
  const press = (key: string, shiftKey = false): void => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  }
  const loaded = (): void => {
    live()!.dispatchEvent(new Event('load'))
  }

  it('does not reload the frame on open, marks on typing and shows the first match after load', () => {
    const find = makeFind()
    const plain = live()!.srcdoc
    find.open()
    expect(live()!.srcdoc).toBe(plain)
    type('APPLE')
    // A fresh element replaces the frame (re-assigning srcdoc would push a history entry); its attributes are kept.
    expect(live()).not.toBe(frame)
    expect(live()!.getAttribute('sandbox')).toBe('')
    expect(root.querySelectorAll('iframe')).toHaveLength(1)
    expect(parse(live()!.srcdoc).querySelectorAll('mark[data-aios-find]')).toHaveLength(3)
    expect(count()).toBe('1 / 3')
    expect(navigate).not.toHaveBeenCalled()
    loaded()
    expect(navigate).toHaveBeenLastCalledWith(live(), 'aios-find-1')
  })

  it('moves with Enter / Shift+Enter by fragment only and wraps at the ends', () => {
    const find = makeFind()
    find.open()
    type('apple')
    loaded()
    const marked = live()!.srcdoc
    const element = live()
    press('Enter')
    expect(navigate).toHaveBeenLastCalledWith(live(), 'aios-find-2')
    press('Enter')
    press('Enter')
    expect(navigate).toHaveBeenLastCalledWith(live(), 'aios-find-1')
    expect(count()).toBe('1 / 3')
    press('Enter', true)
    expect(navigate).toHaveBeenLastCalledWith(live(), 'aios-find-3')
    expect(live()!.srcdoc).toBe(marked)
    expect(live()).toBe(element)
  })

  it('keeps the place with the anchor when the query stops matching and on Esc', () => {
    const find = makeFind()
    find.open()
    type('apple')
    loaded()
    press('Enter') // the second apple
    type('applez')
    expect(find.position()).toEqual({ index: 0, count: 0 })
    expect(parse(live()!.srcdoc).querySelector('mark[data-aios-find]')).toBeNull()
    loaded()
    expect(navigate).toHaveBeenLastCalledWith(live(), FIND_ANCHOR_ID)
    const anchor = parse(live()!.srcdoc).getElementById(FIND_ANCHOR_ID)
    expect(anchor?.nextSibling?.textContent).toBe('apple two')
    type('apple')
    loaded()
    press('Escape')
    expect(find.isOpen()).toBe(false)
    expect(root.querySelector('.doc-find')).toBeNull()
    expect(parse(live()!.srcdoc).querySelector('mark[data-aios-find]')).toBeNull()
    loaded()
    expect(navigate).toHaveBeenLastCalledWith(live(), FIND_ANCHOR_ID)
  })

  it('does not reload a plain frame for a query that matches nothing', () => {
    const find = makeFind()
    const plain = live()!.srcdoc
    find.open()
    type('cherry')
    expect(live()!.srcdoc).toBe(plain)
    expect(navigate).not.toHaveBeenCalled()
    press('Escape')
    expect(live()!.srcdoc).toBe(plain)
  })

  it('marks a redrawn plain frame with the same query, keeps the match number and does not jump (refresh, scroll: false)', () => {
    const find = makeFind()
    find.open()
    type('apple')
    loaded()
    press('Enter')
    // The viewer redraws (another revision): a new frame with the plain document.
    root.textContent = ''
    frame = document.createElement('iframe')
    frame.className = 'html-preview'
    frame.srcdoc = buildPreviewDocument(SOURCE)
    root.append(frame)
    const before = navigate.mock.calls.length
    find.refresh()
    expect(count()).toBe('2 / 3')
    const doc = parse(live()!.srcdoc)
    expect(doc.querySelectorAll('mark[data-aios-find]')).toHaveLength(3)
    // The current match is drawn into the document instead of being jumped to.
    expect(doc.querySelector('mark[data-aios-find-current]')?.id).toBe('aios-find-2')
    loaded()
    expect(navigate.mock.calls.length).toBe(before)
    // The next Enter moves by fragment as usual.
    press('Enter')
    expect(navigate).toHaveBeenLastCalledWith(live(), 'aios-find-3')
  })
})

describe('bridge: find (TODO 1354)', () => {
  interface FakePort {
    onmessage: ((event: MessageEvent) => void) | null
    postMessage: ReturnType<typeof vi.fn>
    start: () => void
  }
  let port: FakePort
  let opened = 0
  const host = (message: ViewerHostMessage): void => port.onmessage?.({ data: message } as MessageEvent)

  beforeAll(() => {
    const bridge = connect('aios.html')
    bridge.onFind(() => {
      opened += 1
    })
    port = { onmessage: null, postMessage: vi.fn(), start: () => undefined }
    const event = new MessageEvent('message')
    Object.defineProperty(event, 'ports', { value: [port] })
    Object.defineProperty(event, 'source', { value: window.parent })
    window.dispatchEvent(event)
    host({
      type: 'resource',
      uri: 'file:///w/a.html',
      label: 'a.html',
      resource: { kind: 'text', text: '', truncated: false, size: 0 },
      editable: true,
      theme: 'light',
      locale: 'en'
    })
  })

  it('passes find only for the displayed file', () => {
    host({ type: 'find', uri: 'file:///w/b.html' })
    expect(opened).toBe(0)
    host({ type: 'find', uri: 'file:///w/a.html' })
    expect(opened).toBe(1)
  })
})
