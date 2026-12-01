/**
 * @vitest-environment jsdom
 *
 * `aios.markdown` Preview's in-document search (TODO 1110): ⌘F opens a bar that counts the matches; switching to Source closes it.
 * It uses the same `<mark>` as the host's search-term highlight (TODO 445), so while the bar is open the host's highlight is removed, and it is restored when the bar closes.
 * It reads the viewer's entry point (`main.ts`) as it is, replacing only the bridge and the editor.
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
          if (name === 'runCommand') return () => Promise.resolve([])
          if (name.startsWith('on'))
            return (h: Handler) => void (handlers[name] = h)
          return () => undefined
        },
      },
    ),
}))
vi.mock('../plugins/_shared/editor.js', () => ({
  createEditor: () => ({
    destroy: () => undefined,
    setHighlight: () => undefined,
    revealLine: () => undefined,
  })
}))

function fire(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  document.dispatchEvent(event)
  return event
}

function resource(highlightQuery: string | null): void {
  handlers.onResource?.({
    uri: 'file:///a.md',
    editable: true,
    theme: 'light',
    highlightQuery,
    draft: null,
    resource: {
      kind: 'text',
      text: '# Title\n\nAlpha beta\n\ngamma alpha\n',
      revision: 'r1',
    },
  } as never)
}

let root: HTMLElement
// Each time resetModules rebuilds it, main.ts adds a keydown to document, so the ones from the previous test are removed.
const added: Array<[string, EventListenerOrEventListenerObject]> = []

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  const original = document.addEventListener.bind(document)
  vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: unknown, options?: unknown) => {
    added.push([type, listener as EventListenerOrEventListenerObject])
    original(type, listener as EventListener, options as boolean)
  })
  document.body.innerHTML = '<div id="root"></div>'
  root = document.getElementById('root')!
  await import('../plugins/aios.markdown/viewer/main.js')
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const [type, listener] of added.splice(0)) document.removeEventListener(type, listener)
})

function typeQuery(value: string): void {
  const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
  input.value = value
  input.dispatchEvent(new Event('input'))
  vi.advanceTimersByTime(300)
}

function escape(): void {
  root
    .querySelector('.doc-find-input')!
    .dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    )
}

describe('aios.markdown Preview in-document find', () => {
  it('opens the box with ⌘F, counts matches and clears the highlight with Esc', () => {
    resource(null)
    expect(root.querySelector('.doc-find')).toBeNull()
    expect(fire({ key: 'f', metaKey: true }).defaultPrevented).toBe(true)
    expect(root.querySelector('.doc-find')).not.toBeNull()
    typeQuery('alpha')
    expect(root.querySelectorAll('mark.cm-searchHit').length).toBe(2)
    expect(root.querySelector('.doc-find-count')?.textContent).toBe('1 / 2')
    escape()
    expect(root.querySelector('.doc-find')).toBeNull()
    expect(root.querySelector('mark')).toBeNull()
  })

  it("does not break when shown together with the host's search-term highlight (detached while open, restored on close)", () => {
    resource('beta')
    expect(root.querySelectorAll('mark.cm-searchHit').length).toBe(1)
    fire({ key: 'f', metaKey: true })
    expect(root.querySelector('mark')).toBeNull()
    typeQuery('alpha')
    expect(root.querySelectorAll('mark.cm-searchHit').length).toBe(2)
    escape()
    expect(root.querySelectorAll('mark.cm-searchHit').length).toBe(1)
    expect(root.querySelector('mark')?.textContent?.toLowerCase()).toBe('beta')
  })

  it('closes the box when switching to Source and does not take ⌘F in Source', () => {
    resource(null)
    fire({ key: 'f', metaKey: true })
    typeQuery('alpha')
    handlers.onSetViewMode?.('source' as never)
    expect(root.querySelector('.doc-find')).toBeNull()
    expect(fire({ key: 'f', metaKey: true }).defaultPrevented).toBe(false)
    expect(root.querySelector('.doc-find')).toBeNull()
  })

  it('keeps the current match number instead of jumping to the center when closing and restoring the host highlight (1110 review 1, 10)', () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled as never
    resource('alpha')
    const buttons = root.querySelectorAll<HTMLButtonElement>('.hit-nav-btn')
    buttons[buttons.length - 1]!.click() // Next: 2 / 2
    expect(root.querySelector('.hit-nav-pos')?.textContent).toContain('2')
    fire({ key: 'f', metaKey: true })
    typeQuery('beta')
    scrolled.mockClear()
    escape()
    expect(scrolled).not.toHaveBeenCalled()
    const marks = [...root.querySelectorAll('mark.cm-searchHit')]
    expect(marks.length).toBe(2)
    expect(marks[1]!.classList.contains('cm-searchHit-current')).toBe(true)
    expect(marks[0]!.classList.contains('cm-searchHit-current')).toBe(false)
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  // TODO 1365 item 13: the same as aios.html (an unreadable revision closes the box instead of leaving it open without a bar).
  it('closes the box when an unreadable revision arrives, and a later readable one does not bring the bar back', () => {
    resource(null)
    fire({ key: 'f', metaKey: true })
    typeQuery('alpha')
    expect(root.querySelector('.doc-find')).not.toBeNull()
    handlers.onResource?.({
      uri: 'file:///a.md',
      editable: true,
      theme: 'light',
      highlightQuery: null,
      draft: null,
      resource: { kind: 'error', message: 'EACCES' },
    } as never)
    expect(root.querySelector('.doc-find')).toBeNull()
    resource(null)
    expect(root.querySelector('.doc-find')).toBeNull()
    expect(root.querySelector('mark')).toBeNull()
    // Once a readable revision is back, a fresh Cmd+F opens a new box (the closed one is not stuck "open").
    expect(fire({ key: 'f', metaKey: true }).defaultPrevented).toBe(true)
    expect(root.querySelectorAll('.doc-find').length).toBe(1)
  })

  // Review of TODO 1365 item 13: with nothing drawn (the "cannot open" message), Cmd+F must not open a box over the message.
  it('does not open the box on Cmd+F while the unreadable message is shown, and opens it again once a readable revision arrives', () => {
    resource('alpha')
    handlers.onResource?.({
      uri: 'file:///a.md',
      editable: true,
      theme: 'light',
      highlightQuery: null,
      draft: null,
      resource: { kind: 'error', message: 'EACCES' },
    } as never)
    expect(root.querySelector('.message')).not.toBeNull()
    expect(fire({ key: 'f', metaKey: true }).defaultPrevented).toBe(false)
    expect(root.querySelector('.doc-find')).toBeNull()
    // The host's search-term highlight of the removed body is gone too (nothing points at the removed DOM).
    handlers.onRecenter?.(undefined as never)
    expect(root.querySelector('mark')).toBeNull()
    resource(null)
    expect(fire({ key: 'f', metaKey: true }).defaultPrevented).toBe(true)
    expect(root.querySelectorAll('.doc-find').length).toBe(1)
  })
})
