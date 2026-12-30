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

async function open(rows: number, cols: number, draft: string | null = null, book: Uint8Array | null = null): Promise<void> {
  bytes = book ?? bookBytes(rows, cols)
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

const press = (key: string, init: KeyboardEventInit = {}): void =>
  void document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))

describe('moving over merges and hidden rows / columns (TODO 1502)', () => {
  /** A..E x 1..5 with B2:C3 merged, column D and row 4 hidden. */
  const book = (): Uint8Array => {
    const rows = Array.from({ length: 5 }, (_, r) => `<row r="${r + 1}"${r === 3 ? ' hidden="1"' : ''}>${['A', 'B', 'C', 'D', 'E'].map((c) => `<c r="${c}${r + 1}"><v>${r + 1}</v></c>`).join('')}</row>`)
    return makeXlsx({
      sheets: [
        {
          name: 'S',
          body: `<cols><col min="4" max="4" width="9" hidden="1"/></cols><sheetData>${rows.join('')}</sheetData><mergeCells><mergeCell ref="B2:C3"/></mergeCells>`
        }
      ]
    })
  }

  it('an arrow enters a merge at its top-left, leaves past its far side, and skips what is hidden', async () => {
    await open(0, 0, null, book())
    mouse(td(2, 0), 'mousedown')
    mouse(td(2, 0), 'mouseup')
    press('ArrowRight')
    expect(ref()).toBe('B2')
    press('ArrowRight')
    expect(ref()).toBe('E2')
    press('ArrowLeft')
    press('ArrowDown')
    expect(ref()).toBe('B5')
    press('ArrowUp')
    expect(ref()).toBe('B2')
  })

  it('a range takes in the whole merge, and one selected merge is one cell', async () => {
    await open(0, 0, null, book())
    mouse(td(0, 0), 'mousedown')
    mouse(td(1, 1), 'mousemove')
    mouse(td(1, 1), 'mouseup')
    expect(ref()).toBe('A1:C3')
    mouse(td(1, 1), 'mousedown')
    mouse(td(1, 1), 'mouseup')
    expect(ref()).toBe('B2')
    expect(selections().at(-1)).toBeNull()
  })

  it('a move of the selection keeps the table that is drawn; an edit draws it again', async () => {
    await open(3, 3)
    const table = root.querySelector('table')
    mouse(td(0, 0), 'mousedown')
    mouse(td(0, 0), 'mouseup')
    press('ArrowDown')
    press('ArrowRight', { shiftKey: true })
    expect(root.querySelector('table')).toBe(table)
    expect(root.querySelectorAll('td.office-selected')).toHaveLength(1)
    expect(td(1, 0).classList.contains('office-selected')).toBe(true)
    expect(ref()).toBe('A2:B2')
    press('Delete')
    expect(root.querySelector('table')).not.toBe(table)
    expect(td(1, 1).textContent).toBe('')
  })
})

describe('the formats are for the screen only (TODO 1502)', () => {
  it('the formula bar, the copy and the draft have the raw value; the cell shows it formatted', async () => {
    const styles = '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf/><xf numFmtId="3"/></cellXfs></styleSheet>'
    await open(0, 0, null, makeXlsx({ sheets: [{ name: 'S', body: '<sheetData><row r="1"><c r="A1" s="1"><v>1234567</v></c></row></sheetData>' }], parts: { 'xl/styles.xml': styles } }))
    expect(td(0, 0).textContent).toBe('1,234,567')
    mouse(td(0, 0), 'mousedown')
    mouse(td(0, 0), 'mouseup')
    expect(root.querySelector<HTMLInputElement>('.office-formula-input')?.value).toBe('1234567')
    const copied: string[] = []
    const event = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { setData: (_type: string, text: string) => copied.push(text) } })
    document.body.dispatchEvent(event)
    expect(copied).toEqual(['1234567'])
    typeInto(0, 0, '7654321')
    cellInput()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(td(0, 0).textContent).toBe('7,654,321')
    expect(drafts().at(-1)).toContain('"value":{"t":"n","v":7654321}')
  })
})

/** Review before the merge of TODO 1502. */
const click = (el: Element, init: MouseEventInit = {}): void => {
  mouse(el, 'mousedown', init)
  mouse(el, 'mouseup', init)
}
const oneSheet = (body: string, extra: Partial<Parameters<typeof makeXlsx>[0]> = {}, rels?: string): Uint8Array =>
  makeXlsx({ ...extra, sheets: [{ name: 'S', body, ...(rels === undefined ? {} : { rels }) }] })
const num = (ref: string, v: number): string => `<c r="${ref}"><v>${v}</v></c>`
const line = (r: number, cells: string, attrs = ''): string => `<row r="${r}" ${attrs}>${cells}</row>`
const lastEdits = (): { ref: string }[] => (JSON.parse(drafts().at(-1) || '{"edits":[]}') as { edits: { ref: string }[] }).edits
const bar = (): HTMLInputElement => root.querySelector<HTMLInputElement>('.office-formula-input') as HTMLInputElement
function copyText(): string | undefined {
  let copied: string | undefined
  const event = new Event('copy', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { setData: (_t: string, text: string) => (copied = text) } })
  document.body.dispatchEvent(event)
  return copied
}

describe('nothing is written into a cell that is not shown', () => {
  /** A1:C3 = 11..33 with column A and row 1 hidden (`by`: how the file hides them). */
  const hiddenFirst = (by: 'hidden' | 'zero'): Uint8Array =>
    oneSheet(
      `<cols><col min="1" max="1" ${by === 'hidden' ? 'width="9" hidden="1"' : 'width="0" customWidth="1"'}/></cols><sheetData>${[1, 2, 3]
        .map((r) => line(r, ['A', 'B', 'C'].map((c, i) => num(`${c}${r}`, r * 10 + i + 1)).join(''), r === 1 ? (by === 'hidden' ? 'hidden="1"' : 'ht="0" customHeight="1"') : ''))
        .join('')}</sheetData>`
    )

  for (const by of ['hidden', 'zero'] as const) {
    it(`a heading, the corner, an arrow from nothing and a paste start at a visible cell (${by})`, async () => {
      await open(0, 0, null, hiddenFirst(by))
      expect(root.querySelector('thead th[data-col="0"]')).toBeNull()
      click(root.querySelector('tbody th[data-row="1"]')!)
      expect(td(1, 1).classList.contains('office-selected')).toBe(true)
      expect(bar().value).toBe('22')
      press('9')
      expect(cellInput()).not.toBeNull()
      cellInput()!.value = '9'
      click(root.querySelector('thead th[data-col="2"]')!)
      expect(lastEdits().map((e) => e.ref)).toEqual(['B2'])
      expect(td(1, 2).classList.contains('office-selected')).toBe(true)
      press('a', { metaKey: true })
      expect(td(1, 1).classList.contains('office-selected')).toBe(true)
      paste('5')
      expect(lastEdits().map((e) => e.ref)).toEqual(['B2'])
    })
  }

  it('an arrow from nothing, then Delete', async () => {
    await open(0, 0, null, hiddenFirst('hidden'))
    press('ArrowDown')
    expect(ref()).toBe('B3')
    press('Delete')
    expect(lastEdits().map((e) => e.ref)).toEqual(['B3'])
  })

  it('a row heading still takes in the whole row, and says so when hidden cells were cleared', async () => {
    await open(0, 0, null, hiddenFirst('hidden'))
    click(root.querySelector('tbody th[data-row="1"]')!)
    expect(ref()).toMatch(/^A2:D2$/)
    press('Delete')
    expect(lastEdits().map((e) => e.ref)).toEqual(['A2', 'B2', 'C2'])
    expect(notice()).toContain('1')
  })

  it('a merge that begins in a hidden row is one visible cell: its neighbors are reached from where it is seen', async () => {
    await open(0, 0, null, oneSheet(`<sheetData>${line(1, num('A1', 1) + num('B1', 2), 'hidden="1"')}${line(2, num('B2', 3))}${line(3, num('A3', 4) + num('B3', 5))}</sheetData><mergeCells><mergeCell ref="A1:A2"/></mergeCells>`))
    click(td(0, 0))
    press('ArrowRight')
    expect(ref()).toBe('B2')
    press('ArrowLeft')
    expect(ref()).toBe('A1')
    press('7')
    expect(cellInput()).not.toBeNull()
  })

  it('a sheet with everything hidden has no selected cell to write', async () => {
    await open(0, 0, null, oneSheet(`<sheetFormatPr zeroHeight="1"/><sheetData>${line(1, num('A1', 1), 'hidden="1"')}</sheetData>`))
    for (const key of ['ArrowDown', 'Delete', '5', 'Enter']) press(key)
    press('a', { metaKey: true })
    press('Delete')
    press('6')
    paste('8')
    expect(drafts()).toEqual([])
  })
})

describe('the cell being typed into', () => {
  it('drops the looks of an overlong value while it is edited, and has them back after', async () => {
    const styles = '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs><xf/><xf numFmtId="22"/></cellXfs></styleSheet>'
    await open(0, 0, null, oneSheet('<cols><col min="1" max="1" width="5"/></cols><sheetData><row r="1"><c r="A1" s="1"><v>46252.5</v></c></row></sheetData>', { parts: { 'xl/styles.xml': styles } }))
    expect(td(0, 0).classList.contains('office-hash')).toBe(true)
    click(td(0, 0))
    press('F2')
    expect(td(0, 0).className).not.toMatch(/office-(hash|cut|wrap)/)
    expect(td(0, 0).title).toBe('')
    cellInput()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    expect(td(0, 0).classList.contains('office-hash')).toBe(true)
  })
})

describe('rows hidden by a filter', () => {
  const rows = `<sheetData>${line(1, num('A1', 1))}${line(2, num('A2', 2), 'hidden="1"')}${line(3, num('A3', 3))}${line(4, num('A4', 4))}</sheetData>`
  const TABLE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/table'
  const books: Record<string, () => Uint8Array> = {
    sheet: () => oneSheet(`${rows}<autoFilter ref="A1:A4"/>`),
    table: () =>
      oneSheet(
        rows,
        { parts: { 'xl/tables/table1.xml': '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ref="A1:A4" headerRowCount="0"><autoFilter ref="A1:A4"/></table>' } },
        `<Relationship Id="rId1" Type="${TABLE}" Target="../tables/table1.xml"/>`
      )
  }
  for (const [where, book] of Object.entries(books)) {
    it(`are left out of Delete, the copy and the reported range, and refuse a paste over them (${where})`, async () => {
      await open(0, 0, null, book())
      click(td(0, 0))
      click(td(2, 0), { shiftKey: true })
      expect(copyText()).toBe('1\n3')
      expect((selections().at(-1) as { text: string }).text).toBe('1\n3')
      paste('7\n8\n9')
      expect(drafts()).toEqual([])
      expect(notice()).not.toBeNull()
      press('Delete')
      expect(lastEdits().map((e) => e.ref)).toEqual(['A1', 'A3'])
      click(td(2, 0))
      paste('7\n8')
      expect(lastEdits().map((e) => e.ref).sort()).toEqual(['A1', 'A3', 'A4'])
    })
  }

  it('rows hidden by hand are still part of the range, as in Excel, and the notice says so', async () => {
    await open(0, 0, null, oneSheet(rows))
    click(td(0, 0))
    click(td(2, 0), { shiftKey: true })
    expect(copyText()).toBe('1\n2\n3')
    press('Delete')
    expect(lastEdits().map((e) => e.ref)).toEqual(['A1', 'A2', 'A3'])
    expect(notice()).not.toBeNull()
  })
})

describe('what is typed into the formula bar and not committed', () => {
  const name = (c: number): string => (c < 26 ? '' : String.fromCharCode(64 + Math.floor(c / 26))) + String.fromCharCode(65 + (c % 26))
  const wide = (): Uint8Array => oneSheet(`<sheetData>${line(1, Array.from({ length: 120 }, (_, c) => num(`${name(c)}1`, c)).join(''))}</sheetData>`)
  const headings = (): number => root.querySelectorAll('thead th[data-col]').length

  it('scrolling to the right end does not add columns under it', async () => {
    await open(0, 0, null, wide())
    click(td(0, 0))
    bar().focus()
    bar().value = '=SUM(B1'
    const scroll = root.querySelector<HTMLElement>('.office-sheet-scroll')!
    Object.defineProperty(scroll, 'scrollWidth', { value: 1000 })
    Object.defineProperty(scroll, 'clientWidth', { value: 300 })
    scroll.scrollLeft = 700
    scroll.dispatchEvent(new Event('scroll'))
    expect(headings()).toBe(50)
    expect(bar().value).toBe('=SUM(B1')
    bar().blur()
    scroll.dispatchEvent(new Event('scroll'))
    expect(headings()).toBe(100)
    expect(bar().value).toBe('=SUM(B1')
  })

  it('survives "more columns", a new theme and a reread of the same file, and is still committed by Enter', async () => {
    await open(0, 0, null, wide())
    click(td(0, 0))
    bar().focus()
    bar().value = '77'
    root.querySelector<HTMLElement>('.office-sheet-more-columns')!.click()
    expect(bar().value).toBe('77')
    bar().focus()
    handlers.onResource?.(resourceEvent(null, 'dark'))
    expect(bar().value).toBe('77')
    expect(document.activeElement).toBe(bar())
    const before = root.querySelector('table')
    revision++
    handlers.onResource?.(resourceEvent(null))
    await vi.waitFor(() => expect(root.querySelector('table')).not.toBe(before))
    expect(bar().value).toBe('77')
    bar().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(lastEdits().map((e) => e.ref)).toEqual(['A1'])
    expect(bar().value).not.toBe('77')
  })

  const one = (value: number, cols = ''): Uint8Array => oneSheet(`${cols}<sheetData>${line(1, num('A1', value) + num('B1', 2) + num('C1', 3))}</sheetData>`)

  it('an untouched bar follows a change made outside, so Enter does not write the old value back', async () => {
    await open(0, 0, null, one(5))
    click(td(0, 0))
    bar().focus()
    const before = root.querySelector('table')
    bytes = one(8)
    revision++
    handlers.onResource?.(resourceEvent(null))
    await vi.waitFor(() => expect(root.querySelector('table')).not.toBe(before))
    expect(bar().value).toBe('8')
    expect(document.activeElement).toBe(bar())
    const sent = drafts().length
    bar().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(drafts().slice(sent).join('')).not.toContain('A1')
  })

  it('text left in the bar goes away when the cell is cleared from the grid', async () => {
    await open(0, 0, null, one(5))
    click(td(0, 0))
    bar().focus()
    bar().value = '99'
    bar().blur()
    press('Delete')
    expect(td(0, 0).textContent).toBe('')
    expect(bar().value).toBe('')
  })

  it('a paste over a column hidden by hand says so', async () => {
    await open(0, 0, null, one(5, '<cols><col min="2" max="2" width="9" hidden="1"/></cols>'))
    click(td(0, 0))
    paste('x\ty')
    expect(lastEdits().map((e) => e.ref)).toEqual(['A1', 'B1'])
    expect(notice()).not.toBeNull()
    paste('z')
    expect(notice()).toBeNull()
  })
})

describe('the table gets smaller', () => {
  it('undo brings the selection back inside, and the arrows work', async () => {
    await open(3, 1)
    for (const [row, text] of [[3, '1'], [4, '2'], [5, '3']] as const) {
      typeInto(row, 0, text).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    }
    expect(ref()).toBe('A7')
    for (let i = 0; i < 3; i++) press('z', { metaKey: true })
    expect(ref()).toBe('A4')
    expect(td(3, 0).classList.contains('office-selected')).toBe(true)
    press('ArrowUp')
    expect(ref()).toBe('A3')
    press('7')
    expect(cellInput()).not.toBeNull()
  })

  it('a range is cut to the table too', async () => {
    await open(3, 1)
    for (const row of [3, 4, 5]) typeInto(row, 0, '1').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    click(td(1, 0))
    click(td(5, 0), { shiftKey: true })
    expect(ref()).toBe('A2:A6')
    for (let i = 0; i < 3; i++) press('z', { metaKey: true })
    expect(ref()).toBe('A2:A4')
  })
})

describe('the file is read again after a save and the table can still be used (TODO 1559)', () => {
  const press = (key: string, init: KeyboardEventInit = {}): void => {
    ;(document.activeElement ?? document).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  }
  const select = (row: number, col: number): void => {
    mouse(td(row, col), 'mousedown')
    mouse(td(row, col), 'mouseup')
  }
  /** The book of `bookBytes(3, 3)` with some cells replaced (a saved draft). */
  const savedBytes = (changed: Record<string, number | null>): Uint8Array => {
    const rows = [1, 2, 3].map((r) => {
      const cells = [0, 1, 2].map((c) => {
        const ref = `${String.fromCharCode(65 + c)}${r}`
        const value = ref in changed ? changed[ref] : r * 100 + c
        return value === null ? '' : `<c r="${ref}"><v>${value}</v></c>`
      })
      return `<row r="${r}">${cells.join('')}</row>`
    })
    return makeXlsx({ sheets: [{ name: 'Data', body: `<sheetData>${rows.join('')}</sheetData>` }] })
  }
  /** Each fetch waits until the test lets it through (with the bytes it was started for). */
  let gates: Array<() => void>
  const holdFetches = (): void => {
    gates = []
    vi.stubGlobal('fetch', (): Promise<unknown> => {
      const mine = bytes.slice()
      return new Promise((resolve) => gates.push(() => resolve({ ok: true, status: 200, arrayBuffer: async () => mine.buffer })))
    })
  }
  const reread = (next: Uint8Array): void => {
    bytes = next
    revision++
    handlers.onResource?.(resourceEvent(null))
  }
  const through = async (index: number): Promise<void> => {
    const before = root.querySelector('table')
    gates[index]!()
    await vi.waitFor(() => expect(root.querySelector('table')).not.toBe(before))
  }
  const values = (): Record<string, unknown> =>
    Object.fromEntries(
      ((JSON.parse(drafts().at(-1) || '{"edits":[]}') as { edits: Array<{ ref: string; value: { t: string; v?: unknown } }> }).edits).map((e) => [
        e.ref,
        e.value.t === 'empty' ? null : e.value.v
      ])
    )
  /** Writes 7 into A1 and returns once the host has "saved" it and the reread is on its way. */
  const saveAndReread = async (): Promise<void> => {
    await open(3, 3)
    typeInto(0, 0, '7')
    press('Enter')
    holdFetches()
    reread(savedBytes({ A1: 7 }))
  }

  it('typing that starts while the file is read keeps every character', async () => {
    await saveAndReread()
    select(1, 1)
    press('1')
    cellInput()!.value = '12'
    await through(0)
    expect(cellInput()!.value).toBe('12')
    cellInput()!.value = '1234'
    press('Enter')
    expect(values()).toEqual({ B2: 1234 })
    expect(td(0, 0).textContent).toBe('7')
  })

  it('a Delete and a second edit made while the file is read are still there afterwards', async () => {
    await saveAndReread()
    select(1, 1)
    press('Delete')
    select(2, 2)
    press('9')
    press('Enter')
    expect(values()).toEqual({ B2: null, C3: 9 })
    await through(0)
    expect(td(1, 1).textContent).toBe('')
    expect(td(2, 2).textContent).toBe('9')
    expect(values()).toEqual({ B2: null, C3: 9 })
    // The selection made meanwhile stays, and the next edit goes on top of them.
    select(0, 1)
    press('Delete')
    expect(values()).toEqual({ B2: null, C3: 9, B1: null })
  })

  it('an undo of a saved edit made while the file is read writes the old value back', async () => {
    await saveAndReread()
    press('z', { metaKey: true })
    await through(0)
    expect(td(0, 0).textContent).toBe('100')
    expect(values()).toEqual({ A1: 100 })
  })

  it('a second save and reread while the first is still on its way: the late first answer is dropped, the edits stay', async () => {
    await saveAndReread()
    select(1, 1)
    press('5')
    press('Enter')
    // The host saves that too and pushes another version; then one more edit.
    reread(savedBytes({ A1: 7, B2: 5 }))
    select(2, 2)
    press('6')
    press('Enter')
    await through(1)
    const drawn = root.querySelector('table')
    gates[0]!()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(root.querySelector('table')).toBe(drawn)
    expect([td(0, 0).textContent, td(1, 1).textContent, td(2, 2).textContent]).toEqual(['7', '5', '6'])
    expect(values()).toEqual({ C3: 6 })
  })

  it('a column width changed while the file is read is kept', async () => {
    await saveAndReread()
    const handle = root.querySelector('thead th[data-col="1"] [data-resize]')!
    pointer(handle, 'pointerdown', 100)
    pointer(document, 'pointermove', 160)
    pointer(document, 'pointerup', 160)
    await through(0)
    // The next edit is reported on top of the width: it is still part of the list.
    select(0, 1)
    press('Delete')
    press('z', { metaKey: true })
    const last = JSON.parse(drafts().at(-1) ?? '{}') as { edits?: unknown[]; sizes?: Array<{ index: number }> }
    expect(last.edits).toEqual([])
    expect(last.sizes?.map((s) => s.index)).toEqual([1])
  })

  it('a reread during which nothing was done sends no draft (a change made outside is not written over)', async () => {
    await saveAndReread()
    const sent = drafts().length
    await through(0)
    expect(drafts()).toHaveLength(sent)
    expect(td(0, 0).textContent).toBe('7')
  })

  it('edits made during a reread that failed are still there when the next one succeeds', async () => {
    await saveAndReread()
    select(1, 1)
    press('5')
    press('Enter')
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }))
    reread(savedBytes({ A1: 7 }))
    await vi.waitFor(() => expect(root.textContent).toContain('500'))
    holdFetches()
    reread(savedBytes({ A1: 7 }))
    gates[0]!()
    await vi.waitFor(() => expect(td(1, 1)?.textContent).toBe('5'))
    expect(values()).toEqual({ B2: 5 })
  })
})

describe('the same file is pushed again while an edit is unsaved (TODO 1559, review)', () => {
  const unsaved = '{"format":"aios.xlsx-cells/1","edits":[{"sheet":"xl/worksheets/sheet1.xml","ref":"A1","value":{"t":"n","v":7}}]}'
  let gates: Array<(ok: boolean) => void>
  const holdFetches = (): void => {
    gates = []
    vi.stubGlobal('fetch', (): Promise<unknown> => {
      const mine = bytes.slice()
      return new Promise((resolve) =>
        gates.push((ok) => resolve({ ok, status: ok ? 200 : 500, arrayBuffer: async () => mine.buffer }))
      )
    })
  }
  const refs = (): string[] => lastEdits().map((e) => e.ref).sort()
  const editB2 = (): void => {
    mouse(td(1, 1), 'mousedown')
    mouse(td(1, 1), 'mouseup')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
  }

  it('an edit made while it is read is reported together with the unsaved one, also when the read fails', async () => {
    await open(3, 3, unsaved)
    holdFetches()
    revision++
    handlers.onResource?.(resourceEvent(unsaved))
    editB2()
    expect(refs()).toEqual(['A1', 'B2'])
    gates[0]!(false)
    await vi.waitFor(() => expect(root.textContent).toContain('500'))
    expect(refs()).toEqual(['A1', 'B2'])
  })

  it('both are on the new table and in the draft when the read succeeds', async () => {
    await open(3, 3, unsaved)
    holdFetches()
    revision++
    handlers.onResource?.(resourceEvent(unsaved))
    editB2()
    const before = root.querySelector('table')
    gates[0]!(true)
    await vi.waitFor(() => expect(root.querySelector('table')).not.toBe(before))
    expect([td(0, 0).textContent, td(1, 1).textContent]).toEqual(['7', ''])
    expect(refs()).toEqual(['A1', 'B2'])
  })
})
