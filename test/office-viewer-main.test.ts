/**
 * @vitest-environment jsdom
 *
 * Review of TODO 1396: the `aios.office` viewer's entry (`main.ts`) loaded as is, with only the bridge and `fetch` replaced (the same shape as
 * `text-sheet-viewer.test.ts`). The system clipboard is never touched: copy / paste are synthetic events with their own `DataTransfer`-like data.
 *
 * - Typing into a cell and then pressing a heading, Shift+clicking or dragging a heading edge commits the typing (none of them blurs the input).
 *   A text the gate refuses is not written, the reason is shown and the selection does not move.
 * - A resend of the theme keeps what is being typed.
 * - A draft that does not parse is not overwritten (no `reportDraft`), and the notice says so.
 * - A big range is reported as its address and its first cells, and a redraw that changed nothing reports nothing again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeXlsx } from './helpers/xlsx.js'
import { MAX_REPORTED_CHARS } from '../plugins/_shared/sheet-range.js'

type Handler = (event: never) => void
const handlers: Record<string, Handler> = {}
const calls: Array<{ name: string; args: unknown[] }> = []

vi.mock('../plugins/_shared/bridge.js', () => ({
  connect: () =>
    new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (name.startsWith('on')) return (h: Handler) => void (handlers[name] = h)
          return (...args: unknown[]) => {
            calls.push({ name, args })
            return undefined
          }
        }
      }
    )
}))

const URI = 'file:///tmp/book.xlsx'
let bytes: Uint8Array = new Uint8Array()
let revision = 0
let root: HTMLElement
const added: Array<[string, EventListenerOrEventListenerObject]> = []

function bookBytes(rows: number, cols: number): Uint8Array {
  const body: string[] = ['<sheetData>']
  for (let r = 1; r <= rows; r++) {
    body.push(`<row r="${r}">`)
    for (let c = 0; c < cols; c++) body.push(`<c r="${String.fromCharCode(65 + c)}${r}"><v>${r * 100 + c}</v></c>`)
    body.push('</row>')
  }
  body.push('</sheetData>')
  return makeXlsx({ sheets: [{ name: 'Data', body: body.join('') }] })
}

function resourceEvent(draft: string | null, theme = 'light'): never {
  return {
    uri: URI,
    label: 'book.xlsx',
    editable: true,
    theme,
    highlightQuery: null,
    draft,
    revision,
    editorKeys: null,
    resource: { kind: 'binary', resourceUrl: 'aios-res://book', size: bytes.length }
  } as never
}

async function open(rows: number, cols: number, draft: string | null = null): Promise<void> {
  bytes = bookBytes(rows, cols)
  revision++
  handlers.onResource?.(resourceEvent(draft))
  await vi.waitFor(() => expect(root.querySelector('table.office-sheet.editable')).not.toBeNull())
}

const td = (row: number, col: number): HTMLElement =>
  root.querySelector<HTMLElement>(`td[data-row="${row}"][data-col="${col}"]`) as HTMLElement
const cellInput = (): HTMLInputElement | null => root.querySelector<HTMLInputElement>('input.office-cell-input')
const notice = (): string | null => root.querySelector('.office-notice:not(.stale)')?.textContent ?? null
const ref = (): string | null => root.querySelector('.office-cell-ref')?.textContent ?? null
const drafts = (): string[] => calls.filter((c) => c.name === 'reportDraft').map((c) => c.args[1] as string)
const selections = (): unknown[] => calls.filter((c) => c.name === 'reportSelection').map((c) => c.args[1])

function mouse(el: Element, type: string, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === 'mouseup' ? 0 : 1, ...init })
  el.dispatchEvent(event)
  return event
}

function pointer(el: EventTarget, type: string, clientX: number): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  el.dispatchEvent(event)
}

/** Select B2 and start typing `text` into it (the input then holds `text`). */
function typeInto(row: number, col: number, text: string): HTMLInputElement {
  mouse(td(row, col), 'mousedown')
  mouse(td(row, col), 'mouseup')
  document.dispatchEvent(new KeyboardEvent('keydown', { key: text[0], bubbles: true, cancelable: true }))
  const input = cellInput()
  if (input === null) throw new Error('no cell input')
  input.value = text
  return input
}

beforeEach(async () => {
  vi.resetModules()
  calls.length = 0
  for (const key of Object.keys(handlers)) delete handlers[key]
  const original = document.addEventListener.bind(document)
  vi.spyOn(document, 'addEventListener').mockImplementation((type: string, listener: unknown, options?: unknown) => {
    added.push([type, listener as EventListenerOrEventListenerObject])
    original(type, listener as EventListener, options as boolean)
  })
  vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer }))
  // jsdom has no layout: scrolling a cell into view is a no-op here.
  Element.prototype.scrollIntoView = () => undefined
  document.body.innerHTML = '<div id="root"></div>'
  root = document.getElementById('root')!
  await import('../plugins/aios.office/viewer/main.js')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const [type, listener] of added.splice(0)) document.removeEventListener(type, listener)
})

describe('typing is committed by the entries that do not blur the input', () => {
  it('a press on a column heading commits the typing, then selects the column', async () => {
    await open(3, 3)
    typeInto(1, 1, '42')
    mouse(root.querySelector('thead th[data-col="2"]')!, 'mousedown')
    expect(cellInput()).toBeNull()
    expect(td(1, 1).textContent).toBe('42')
    expect(drafts().at(-1)).toContain('"ref":"B2","value":{"t":"n","v":42}')
    expect(ref()).toMatch(/^C1:C\d+$/)
  })

  it('a press on a row number and on the corner commit the typing too', async () => {
    await open(3, 3)
    typeInto(0, 0, 'abc')
    mouse(root.querySelector('tbody th[data-row="2"]')!, 'mousedown')
    expect(td(0, 0).textContent).toBe('abc')
    typeInto(0, 1, 'xyz')
    mouse(root.querySelector('th.office-corner')!, 'mousedown')
    expect(td(0, 1).textContent).toBe('xyz')
  })

  it('Shift+click commits the typing and then extends the range', async () => {
    await open(3, 3)
    typeInto(0, 0, '7')
    mouse(td(2, 2), 'mousedown', { shiftKey: true })
    mouse(td(2, 2), 'mouseup', { shiftKey: true })
    expect(cellInput()).toBeNull()
    expect(td(0, 0).textContent).toBe('7')
    expect(ref()).toBe('A1:C3')
  })

  it('a drag on a heading edge commits the typing and still resizes', async () => {
    await open(3, 3)
    typeInto(1, 0, 'w')
    const handle = root.querySelector('thead th[data-col="0"] [data-resize]')!
    pointer(handle, 'pointerdown', 100)
    pointer(document, 'pointermove', 140)
    pointer(document, 'pointerup', 140)
    expect(cellInput()).toBeNull()
    expect(td(1, 0).textContent).toBe('w')
    const last = JSON.parse(drafts().at(-1) ?? '{}') as { edits?: unknown[]; sizes?: unknown[] }
    expect(last.edits).toHaveLength(1)
    expect(last.sizes).toHaveLength(1)
  })

  it('a drag on a heading edge without moving still drops the committed input', async () => {
    await open(3, 3)
    typeInto(1, 0, 'still')
    const handle = root.querySelector('thead th[data-col="0"] [data-resize]')!
    pointer(handle, 'pointerdown', 100)
    pointer(document, 'pointerup', 100)
    expect(cellInput()).toBeNull()
    expect(td(1, 0).textContent).toBe('still')
  })

  it('a text the gate refuses is not written: the reason is shown and the selection does not move', async () => {
    await open(3, 3)
    typeInto(1, 1, '=WEBSERVICE("https://x.example")')
    const before = drafts().length
    mouse(root.querySelector('thead th[data-col="2"]')!, 'mousedown')
    expect(drafts()).toHaveLength(before)
    expect(notice()).not.toBeNull()
    expect(ref()).toBe('B2')
    mouse(td(2, 2), 'mousedown', { shiftKey: true })
    // The refused typing ended (as with Enter), so a Shift+click now extends normally.
    expect(ref()).toBe('B2:C3')
  })

  it('a drag on a heading edge with a refused text does not start (nothing resized)', async () => {
    await open(3, 3)
    typeInto(1, 1, '=WEBSERVICE("https://x.example")')
    const before = drafts().length
    pointer(root.querySelector('thead th[data-col="0"] [data-resize]')!, 'pointerdown', 100)
    pointer(document, 'pointermove', 160)
    pointer(document, 'pointerup', 160)
    expect(drafts()).toHaveLength(before)
    expect(notice()).not.toBeNull()
  })

  it('a resend of the theme keeps what is being typed (and the focus)', async () => {
    await open(3, 3)
    typeInto(0, 2, 'half typed')
    handlers.onResource?.(resourceEvent(null, 'dark'))
    expect(cellInput()?.value).toBe('half typed')
    expect(document.activeElement).toBe(cellInput())
  })
})

/** A paste event with its own data (the system clipboard is not involved). */
function paste(text: string): void {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } })
  ;(document.activeElement ?? document.body).dispatchEvent(event)
}

describe('a paste over the edit limit', () => {
  it('is refused before anything is merged: no draft, the notice names the limit', async () => {
    await open(3, 3)
    mouse(td(0, 0), 'mousedown')
    mouse(td(0, 0), 'mouseup')
    const line = Array.from({ length: 100 }, (_, c) => String(c + 1)).join('\t')
    paste(Array.from({ length: 101 }, () => line).join('\n'))
    expect(drafts()).toEqual([])
    expect(notice()).toContain('10000')
    paste('1\t2\n3\t4')
    expect(drafts()).toHaveLength(1)
    expect(ref()).toBe('A1:B2')
  })
})

describe('a restored draft', () => {
  it('a draft that does not parse is not overwritten, and the notice says so', async () => {
    const future = JSON.stringify({ format: 'aios.xlsx-cells/9', edits: [] })
    await open(3, 3, future)
    expect(drafts()).toEqual([])
    expect(notice()).not.toBeNull()
  })

  it('a draft with widths keeps its cell edits and widths', async () => {
    const draft = JSON.stringify({
      format: 'aios.xlsx-cells/1',
      edits: [{ sheet: 'xl/worksheets/sheet1.xml', ref: 'A1', value: { t: 'n', v: 5 } }],
      sizes: [{ sheet: 'xl/worksheets/sheet1.xml', axis: 'col', index: 1, size: 20 }]
    })
    await open(3, 3, draft)
    expect(td(0, 0).textContent).toBe('5')
    expect(drafts()).toEqual([])
  })
})

describe('the range reported as the selection', () => {
  it('a big range is its address and its first cells; a redraw that changed nothing does not report again', async () => {
    await open(60, 26)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true }))
    const last = selections().at(-1) as { text: string; truncated: boolean }
    expect(last.text.startsWith(`${ref()}\n`)).toBe(true)
    expect(last.text.length).toBeLessThanOrEqual(ref()!.length + 1 + MAX_REPORTED_CHARS)
    expect(last.truncated).toBe(true)
    const count = selections().length
    handlers.onResource?.(resourceEvent(null, 'dark'))
    expect(selections()).toHaveLength(count)
  })

  it('a small range is its TSV, sent again after an edit inside it', async () => {
    await open(3, 3)
    mouse(td(0, 0), 'mousedown')
    mouse(td(1, 1), 'mousemove')
    mouse(td(1, 1), 'mouseup')
    expect(selections().at(-1)).toMatchObject({ text: '100\t101\n200\t201', truncated: false })
    const count = selections().length
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
    expect(selections().length).toBe(count + 1)
    expect(selections().at(-1)).toBeNull()
  })
})
