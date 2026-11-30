/**
 * @vitest-environment jsdom
 *
 * `aios.office` document search (TODO 819): the window (`dom-find.ts`) highlights matches in a DOM that looks like docx / xlsx, cycles with Enter / Shift+Enter,
 * clears the highlights with Esc, and after a redraw (`refresh`) matches the same word again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDomFind, isFindKey } from '../plugins/_shared/dom-find.js'

function key(init: KeyboardEventInit & { key: string }): KeyboardEvent {
  return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
}

let root: HTMLElement

afterEach(() => vi.useRealTimers())

beforeEach(() => {
  vi.useFakeTimers()
  document.body.innerHTML = '<div id="root"></div>'
  root = document.getElementById('root')!
})

function renderDoc(): void {
  root.textContent = ''
  const body = document.createElement('div')
  body.className = 'office-doc'
  body.innerHTML = '<p>Alpha beta</p><p>gamma alpha</p><table><tr><td>ALPHA</td><td>delta</td></tr></table>'
  root.append(body)
}

function typeQuery(value: string): void {
  const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
  input.value = value
  input.dispatchEvent(new Event('input'))
  vi.advanceTimersByTime(300)
}

describe('isFindKey', () => {
  it('accepts Cmd+F and Ctrl+F only', () => {
    expect(isFindKey(key({ key: 'f', metaKey: true }))).toBe(true)
    expect(isFindKey(key({ key: 'F', ctrlKey: true }))).toBe(true)
    expect(isFindKey(key({ key: 'f' }))).toBe(false)
    expect(isFindKey(key({ key: 'f', metaKey: true, shiftKey: true }))).toBe(false)
    expect(isFindKey(key({ key: 'f', metaKey: true, altKey: true }))).toBe(false)
    expect(isFindKey(key({ key: 'g', metaKey: true }))).toBe(false)
  })
})

describe('createDomFind', () => {
  const make = () =>
    createDomFind({ host: root, target: () => root.querySelector<HTMLElement>('.office-doc, .office-sheet-scroll') })

  it('opens on Cmd+F and highlights case-insensitively across blocks and table cells', () => {
    renderDoc()
    const find = make()
    expect(find.handleKey(key({ key: 'f', metaKey: true }))).toBe(true)
    expect(find.isOpen()).toBe(true)
    expect(root.firstElementChild?.classList.contains('doc-find')).toBe(true)
    typeQuery('alpha')
    expect(root.querySelectorAll('mark.cm-searchHit').length).toBe(3)
    expect(find.position()).toEqual({ index: 1, count: 3 })
    expect(root.querySelector('.doc-find-count')?.textContent).toBe('1 / 3')
  })

  it('treats the whole input as one literal phrase', () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('Alpha beta')
    expect(find.position().count).toBe(1)
    typeQuery('beta alpha')
    expect(find.position().count).toBe(0)
    expect(root.querySelector('.doc-find-count')?.textContent).not.toBe('')
  })

  it('Enter steps forward and wraps, Shift+Enter goes back and wraps', () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('alpha')
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    input.dispatchEvent(key({ key: 'Enter' }))
    expect(find.position().index).toBe(2)
    input.dispatchEvent(key({ key: 'Enter' }))
    input.dispatchEvent(key({ key: 'Enter' }))
    expect(find.position().index).toBe(1)
    input.dispatchEvent(key({ key: 'Enter', shiftKey: true }))
    expect(find.position().index).toBe(3)
  })

  it('Escape closes, removes the marks and restores the text', () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('alpha')
    root.querySelector('.doc-find-input')!.dispatchEvent(key({ key: 'Escape' }))
    expect(find.isOpen()).toBe(false)
    expect(root.querySelector('.doc-find')).toBeNull()
    expect(root.querySelector('mark')).toBeNull()
    expect(root.querySelector('.office-doc')?.textContent).toBe('Alpha betagamma alphaALPHAdelta')
  })

  it('refresh after a re-render puts the bar back and re-applies the same query', () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('delta')
    renderDoc() // host cleared the root
    expect(root.querySelector('.doc-find')).toBeNull()
    find.refresh()
    expect(root.firstElementChild?.classList.contains('doc-find')).toBe(true)
    expect(find.position()).toEqual({ index: 1, count: 1 })
    expect(root.querySelectorAll('mark.cm-searchHit').length).toBe(1)
  })

  it('refresh is a no-op while closed', () => {
    renderDoc()
    const find = make()
    find.refresh()
    expect(root.querySelector('.doc-find')).toBeNull()
  })

  it('works on an xlsx-like scroll container', () => {
    root.innerHTML =
      '<div class="office-sheet-scroll"><table><tbody><tr><td>apple</td><td>pear</td></tr><tr><td>Apple pie</td><td>1</td></tr></tbody></table></div>'
    const find = make()
    find.open()
    typeQuery('apple')
    expect(find.position().count).toBe(2)
  })

  it('has a single navigation UI (no floating hit-nav box) and the count stays in sync', () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('alpha')
    expect(root.querySelector('.hit-nav')).toBeNull()
    root.querySelector<HTMLInputElement>('.doc-find-input')!.dispatchEvent(key({ key: 'Enter' }))
    expect(root.querySelector('.doc-find-count')?.textContent).toBe('2 / 3')
  })

  it('refresh keeps the current hit, does not scroll and does not steal focus', () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('alpha')
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    input.dispatchEvent(key({ key: 'Enter' }))
    expect(find.position().index).toBe(2)
    const bar = root.querySelector('.doc-find')!
    renderDoc()
    root.prepend(bar)
    const scrolled = vi.fn()
    for (const el of Array.from(root.querySelectorAll('mark, p, td'))) (el as HTMLElement).scrollIntoView = scrolled
    input.focus()
    find.refresh()
    for (const el of Array.from(root.querySelectorAll('mark'))) (el as HTMLElement).scrollIntoView = scrolled
    expect(find.position()).toEqual({ index: 2, count: 3 })
    expect(root.querySelector('.doc-find-count')?.textContent).toBe('2 / 3')
    expect(scrolled).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(input)
  })

  // TODO 1356 item 1. Chromium fires blur / focusout on a focused element that is being removed, while it is still connected (measured
  // in Electron 44 on the aios.html Preview: `blur` on `.doc-find-input` with `isConnected: true` when the file changed on disk). jsdom
  // fires nothing on removal, so the redraw here does what Chromium does.
  function renderLikeChromium(): void {
    const active = document.activeElement
    if (active instanceof HTMLElement && root.contains(active)) {
      active.dispatchEvent(new FocusEvent('blur'))
      active.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    }
    renderDoc()
  }

  it('keeps the focus in the input across a redraw that removed it, so Esc still closes the box (TODO 1356)', async () => {
    renderDoc()
    const find = make()
    find.open()
    typeQuery('alpha')
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    expect(document.activeElement).toBe(input)
    renderLikeChromium()
    find.refresh()
    await Promise.resolve()
    expect(document.activeElement).toBe(input)
    input.dispatchEvent(key({ key: 'Escape' }))
    expect(find.isOpen()).toBe(false)
    expect(root.querySelector('.doc-find')).toBeNull()
  })

  it('also keeps it when the redraw calls refresh later (the blur is seen before the box is back)', async () => {
    renderDoc()
    const find = make()
    find.open()
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    renderLikeChromium()
    await Promise.resolve()
    find.refresh()
    expect(document.activeElement).toBe(input)
  })

  it('does not take the focus back after the person moved it elsewhere', async () => {
    renderDoc()
    const find = make()
    find.open()
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    await Promise.resolve()
    renderLikeChromium()
    find.refresh()
    await Promise.resolve()
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  // Review of TODO 1356 item 1: a redraw can detach the box in one task and call `refresh` in a later one (aios.markdown empties the root
  // for an unreadable revision and redraws when a readable one arrives). Whatever the person focused in between must stay focused.
  it('does not take the focus back from what the person focused between the detach and a later refresh', async () => {
    renderDoc()
    const find = make()
    find.open()
    renderLikeChromium()
    await Promise.resolve()
    const other = document.createElement('button')
    document.body.append(other)
    other.focus()
    find.refresh()
    await Promise.resolve()
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('forgets the focus on close, so a later redraw does not pull the focus into the box', async () => {
    renderDoc()
    const find = make()
    find.open()
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    // Esc the way Chromium does it: the box is removed while the input has the focus.
    input.dispatchEvent(new FocusEvent('blur'))
    find.close()
    await Promise.resolve()
    // Reopened while the focus cannot move into the input (the frame has no system focus): nothing says the person is in the box.
    const focus = vi.spyOn(input, 'focus').mockImplementation(() => undefined)
    find.open()
    focus.mockClear()
    renderDoc()
    find.refresh()
    expect(focus).not.toHaveBeenCalled()
  })

  it('debounces typing: one scan per pause', () => {
    renderDoc()
    const find = make()
    find.open()
    const input = root.querySelector<HTMLInputElement>('.doc-find-input')!
    for (const v of ['a', 'al', 'alp', 'alph', 'alpha']) {
      input.value = v
      input.dispatchEvent(new Event('input'))
    }
    expect(root.querySelector('mark')).toBeNull()
    vi.advanceTimersByTime(300)
    expect(find.position().count).toBe(3)
  })
})
