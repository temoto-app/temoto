/**
 * @vitest-environment jsdom
 *
 * The `aios.html` viewer entry (`main.ts`) with its Preview find box (TODO 1354 review Y), reading the entry as it is with the bridge and the
 * editor replaced:
 *
 *  - Cmd+F and the host's `find` do nothing while no Preview frame is drawn (an error / binary / not-text message).
 *  - With the box open, another file starts from its first match (the previous file's match number is not carried over).
 *  - With the box open, a redraw (another revision) draws the marked document once: no second frame, the current match marked in the document
 *    itself (no fragment navigation is needed to light it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: never) => void
const handlers: Record<string, Handler> = {}

vi.mock('../plugins/_shared/bridge.js', () => ({
  connect: () =>
    new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (name.startsWith('on')) return (h: Handler) => void (handlers[name] = h)
          return () => undefined
        }
      }
    )
}))
vi.mock('../plugins/_shared/editor.js', () => ({
  createEditor: () => ({ destroy: () => undefined, setHighlight: () => undefined, revealLine: () => undefined })
}))

function fire(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  document.dispatchEvent(event)
  return event
}

function text(uri: string, body: string, revision = 1): void {
  handlers.onResource?.({
    uri,
    label: uri.split('/').pop(),
    editable: true,
    theme: 'light',
    highlightQuery: null,
    draft: null,
    revision,
    resource: { kind: 'text', text: body, truncated: false, size: body.length }
  } as never)
}

function failure(uri: string): void {
  handlers.onResource?.({
    uri,
    label: 'x.html',
    editable: false,
    theme: 'light',
    highlightQuery: null,
    draft: null,
    revision: 1,
    resource: { kind: 'error', message: 'EACCES' }
  } as never)
}

let root: HTMLElement
const added: Array<[string, EventListenerOrEventListenerObject]> = []

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  for (const key of Object.keys(handlers)) delete handlers[key]
  const original = document.addEventListener.bind(document)
  vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: unknown, options?: unknown) => {
    added.push([type, listener as EventListenerOrEventListenerObject])
    original(type, listener as EventListener, options as boolean)
  })
  document.body.innerHTML = '<div id="root"></div>'
  root = document.getElementById('root')!
  await import('../plugins/aios.html/viewer/main.js')
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const [type, listener] of added.splice(0)) document.removeEventListener(type, listener)
})

const frame = (): HTMLIFrameElement | null => root.querySelector<HTMLIFrameElement>('iframe.html-preview')
const count = (): string | null | undefined => root.querySelector('.doc-find-count')?.textContent
function typeQuery(value: string): void {
  const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
  input.value = value
  input.dispatchEvent(new Event('input'))
  vi.advanceTimersByTime(300)
}
function enter(): void {
  root.querySelector('.doc-find-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
}
function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

describe('aios.html Preview find box in the viewer entry (TODO 1354 review Y)', () => {
  it('does not open over a message when there is no Preview frame (review Y 2)', () => {
    failure('file:///w/x.html')
    expect(frame()).toBeNull()
    expect(fire({ key: 'f', metaKey: true }).defaultPrevented).toBe(false)
    handlers.onFind?.(undefined as never)
    expect(root.querySelector('.doc-find')).toBeNull()
  })

  it('starts another file from its first match instead of the previous match number (review Y 3)', () => {
    text('file:///w/a.html', '<p>apple 1</p><p>apple 2</p><p>apple 3</p>')
    fire({ key: 'f', metaKey: true })
    typeQuery('apple')
    frame()!.dispatchEvent(new Event('load'))
    enter()
    enter()
    expect(count()).toBe('3 / 3')
    text('file:///w/b.html', '<p>apple x</p><p>apple y</p><p>apple z</p><p>apple w</p>')
    expect(count()).toBe('1 / 4')
  })

  it('draws the marked document once on a redraw and marks the current match in it (review Y 4)', async () => {
    text('file:///w/a.html', '<p>apple 1</p><p>apple 2</p>')
    fire({ key: 'f', metaKey: true })
    typeQuery('apple')
    frame()!.dispatchEvent(new Event('load'))
    enter()
    expect(count()).toBe('2 / 2')
    const inserted: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const r of records) for (const n of Array.from(r.addedNodes)) if (n.nodeName === 'IFRAME') inserted.push(n)
    })
    observer.observe(root, { childList: true, subtree: true })
    text('file:///w/a.html', '<p>apple 1</p><p>apple 2</p><p>pear</p>', 2)
    await Promise.resolve()
    observer.disconnect()
    expect(inserted).toHaveLength(1)
    expect(count()).toBe('2 / 2')
    const doc = parse(frame()!.srcdoc)
    expect(doc.querySelectorAll('mark[data-aios-find]')).toHaveLength(2)
    expect(doc.querySelector('mark[data-aios-find-current]')?.textContent).toBe('apple')
    expect(doc.querySelector('mark[data-aios-find-current]')?.id).toBe('aios-find-2')
  })

  it('keeps the focus in the find input when the file changes on disk with the box open, so Esc closes it (TODO 1356 item 1)', async () => {
    // Chromium fires blur on the focused input while `render()` empties the root and the input is still connected (measured in Electron 44);
    // jsdom fires nothing on removal, so the root's `textContent` setter does what Chromium does.
    const setter = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!
    Object.defineProperty(root, 'textContent', {
      configurable: true,
      get: () => setter.get!.call(root),
      set: (value: string) => {
        const active = document.activeElement
        if (active instanceof HTMLElement && root.contains(active)) {
          active.dispatchEvent(new FocusEvent('blur'))
          active.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
        }
        setter.set!.call(root, value)
      }
    })
    text('file:///w/a.html', '<p>apple 1</p><p>apple 2</p>')
    fire({ key: 'f', metaKey: true })
    typeQuery('apple')
    frame()!.dispatchEvent(new Event('load'))
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    expect(document.activeElement).toBe(input)
    text('file:///w/a.html', '<p>apple 1</p><p>apple 2</p><p>apple 3</p>', 2)
    await Promise.resolve()
    expect(root.querySelector('.doc-find-input')).toBe(input)
    expect(document.activeElement).toBe(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(root.querySelector('.doc-find')).toBeNull()
  })
})
