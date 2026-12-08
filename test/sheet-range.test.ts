// @vitest-environment jsdom
/**
 * TODO 1396: range selection, copy and paste of the `.xlsx` table. The TSV that goes through the clipboard (`plugins/_shared/sheet-range.ts`) and the
 * paste / range-clear gate of `aios.office` (`planBlock` + `applyEdits` of `cell-edit.ts`): every pasted cell passes the same gate as typing (locks and the
 * formula allow-list), one refused cell pastes nothing, and a paste is one undo step. The bridge is not used; the model is not called.
 * The table's sizing (fixed widths, row heights, drag handles) is looked at in jsdom.
 */
import { describe, expect, it } from 'vitest'
import { readWorkbook } from '../plugins/aios.office/viewer/workbook.js'
import {
  EMPTY_EDIT_STATE,
  applyEdits,
  checkCellInput,
  editCountAfter,
  planBlock,
  undoEdit,
  type BatchEdit
} from '../plugins/aios.office/viewer/cell-edit.js'
import {
  MAX_PASTE_CHARS,
  MAX_REPORTED_CELLS,
  MAX_REPORTED_CHARS,
  clipRect,
  parsePastedTsv,
  rangeToTsv,
  rectCellCount,
  rectOf,
  reportedRangeText,
  tsvField
} from '../plugins/_shared/sheet-range.js'
import { MAX_CELL_EDITS, columnName, type CellEdit } from '../src/shared/xlsx-cells.js'
import { renderSheetTable } from '../plugins/_shared/sheet-view.js'
import { makeXlsx } from './helpers/xlsx.js'

const S1 = 'xl/worksheets/sheet1.xml'

describe('TSV for the clipboard', () => {
  it('quotes only fields with a tab, a newline or a quote (as Excel writes text/plain)', () => {
    expect(tsvField('plain')).toBe('plain')
    expect(tsvField('a\tb')).toBe('"a\tb"')
    expect(tsvField('line1\nline2')).toBe('"line1\nline2"')
    expect(tsvField('say "hi"')).toBe('"say ""hi"""')
  })

  it('a range becomes rows of tab-separated shown values; cells past the data are empty', () => {
    const rows = [
      ['Name', 2.5, true],
      [new Date(Date.UTC(2026, 11, 8)), null, 'x\ty']
    ]
    expect(rangeToTsv(rows, rectOf({ row: 0, col: 0 }, { row: 2, col: 2 }))).toBe('Name\t2.5\tTRUE\n2026-12-08\t\t"x\ty"\n\t\t')
  })

  it('pasted text reads back to the same cells (quotes, CRLF, the trailing newline Excel adds)', () => {
    const text = rangeToTsv([['a', 'b\nc'], ['"q"', '']], rectOf({ row: 0, col: 0 }, { row: 1, col: 1 }))
    expect(parsePastedTsv(`${text}\r\n`, 100)).toEqual({ ok: true, rows: [['a', 'b\nc'], ['"q"', '']], width: 2 })
    expect(parsePastedTsv('1\t2\r\n3\r\n', 100)).toEqual({ ok: true, rows: [['1', '2'], ['3']], width: 2 })
    expect(parsePastedTsv('', 100)).toEqual({ ok: true, rows: [], width: 0 })
  })

  it('refuses a paste over the cell or character limit', () => {
    expect(parsePastedTsv('1\t2\t3\n4', 3)).toEqual({ ok: false, reason: 'tooLarge' })
    expect(parsePastedTsv('x'.repeat(MAX_PASTE_CHARS + 1), 10)).toEqual({ ok: false, reason: 'tooLarge' })
  })

  it('rectangles: corners in any order, the count, and clipping to the drawn window', () => {
    const rect = rectOf({ row: 5, col: 3 }, { row: 1, col: 0 })
    expect(rect).toEqual({ r1: 1, c1: 0, r2: 5, c2: 3 })
    expect(rectCellCount(rect)).toBe(20)
    expect(clipRect(rect, 3, 2)).toEqual({ r1: 1, c1: 0, r2: 2, c2: 1 })
    expect(clipRect(rect, 1, 2)).toBeNull()
  })
})

function book(extra = '') {
  return readWorkbook(
    makeXlsx({
      sheets: [
        {
          name: 'Data',
          body:
            '<sheetData>' +
            '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><f t="shared" ref="C1:C2" si="0">A1*B1</f><v>2</v></c></row>' +
            '<row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>4</v></c><c r="C2"><f t="shared" si="0"/><v>12</v></c></row>' +
            '</sheetData><mergeCells count="1"><mergeCell ref="E1:F2"/></mergeCells>' +
            extra
        }
      ]
    })
  )
}

describe('the paste / range-clear gate (planBlock — the same gate as typing)', () => {
  const wb = book()
  const sheet = wb.sheets[0]
  if (sheet === undefined) throw new Error('no sheet')

  it('values, text and formulas are interpreted as when typed; unchanged cells are skipped', () => {
    const plan = planBlock(wb, sheet, [], { row: 0, col: 0 }, [
      ['1', 'hello'],
      ['7', "'=x"]
    ])
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    // A1 = 1 is unchanged (skipped); B1 becomes text; A2 = 7; B2 is the text "=x" (a leading ' is an escape, as when typed).
    expect(plan.batch.map((b) => [b.edit.ref, b.edit.value])).toEqual([
      ['B1', { t: 's', v: 'hello' }],
      ['A2', { t: 'n', v: 7 }],
      ['B2', { t: 's', v: '=x' }]
    ])
    const formula = planBlock(wb, sheet, [], { row: 3, col: 0 }, [['=SUM(A1:B2)']])
    expect(formula.ok && formula.batch[0]?.edit.value).toEqual({ t: 'f', v: 'SUM(A1:B2)' })
  })

  it('a formula refused when typed is refused when pasted (allow-list of functions, unknown sheets, syntax) — nothing is pasted', () => {
    for (const [text, reason] of [
      ['=WEBSERVICE("https://x.example")', 'formulaFunction'],
      ['=Other!A1', 'formulaUnknownSheet'],
      ['=SUM(A1', 'formulaSyntax']
    ] as const) {
      const plan = planBlock(wb, sheet, [], { row: 4, col: 0 }, [['ok', text]])
      expect(plan).toEqual({ ok: false, row: 4, col: 1, reason })
      // The same reason as typing it into that cell.
      expect(checkCellInput(wb, sheet, [], 4, 1, text, false)).toEqual({ ok: false, reason })
    }
  })

  it('locked cells refuse the whole block: a shared formula, the inside of a merge, a protected sheet', () => {
    expect(planBlock(wb, sheet, [], { row: 1, col: 1 }, [['5', '6']])).toEqual({ ok: false, row: 1, col: 2, reason: 'sharedFormula' })
    expect(planBlock(wb, sheet, [], { row: 0, col: 4 }, [['a', 'b']])).toEqual({ ok: false, row: 0, col: 5, reason: 'merged' })
    const locked = book('<sheetProtection sheet="1"/>')
    const lockedSheet = locked.sheets[0]
    if (lockedSheet === undefined) throw new Error('no sheet')
    expect(planBlock(locked, lockedSheet, [], { row: 9, col: 9 }, [['x']])).toEqual({ ok: false, row: 9, col: 9, reason: 'protected' })
  })

  it('clearing a range over the empty inside of a merge is not refused (nothing to write there); a non-empty locked cell still is', () => {
    const empty = [Array.from({ length: 2 }, () => '')]
    expect(planBlock(wb, sheet, [], { row: 0, col: 4 }, empty)).toEqual({ ok: true, batch: [] })
    expect(planBlock(wb, sheet, [], { row: 0, col: 1 }, [['', '']])).toEqual({ ok: false, row: 0, col: 2, reason: 'sharedFormula' })
    // Typing into the inside of a merge shows the lock even with the same (empty) text, as before.
    expect(checkCellInput(wb, sheet, [], 0, 5, '', false)).toEqual({ ok: false, reason: 'merged' })
  })

  it('a pasted block is one undo step', () => {
    const plan = planBlock(wb, sheet, [], { row: 5, col: 0 }, [['1', '2'], ['3', '4']])
    if (!plan.ok) throw new Error('refused')
    const state = applyEdits(EMPTY_EDIT_STATE, plan.batch, wb.date1904)
    expect(state.edits.map((e) => e.ref)).toEqual(['A6', 'B6', 'A7', 'B7'])
    expect(state.undo).toHaveLength(1)
    expect(undoEdit(state).edits).toEqual([])
    expect(applyEdits(EMPTY_EDIT_STATE, [], wb.date1904)).toBe(EMPTY_EDIT_STATE)
    expect(state.edits.every((e) => e.sheet === S1)).toBe(true)
  })
})

describe('renderSheetTable sizing (column widths / row heights)', () => {
  const view = { extent: { rows: 3, columns: 3 }, shownRows: 3, shownColumns: 3 }
  const rows = [
    ['a', 'b', 'c'],
    ['d', 'e', 'f'],
    ['g', 'h', 'i']
  ]

  it('without sizing it is the table as before (no handles, no fixed widths)', () => {
    const table = renderSheetTable(document, rows, view)
    expect(table.querySelector('[data-resize]')).toBeNull()
    expect(table.querySelector<HTMLElement>('td')?.style.width).toBe('')
    expect(table.querySelector<HTMLElement>('thead th[data-col="1"]')?.textContent).toBe('B')
    expect(table.querySelector<HTMLElement>('tbody th[data-row="2"]')?.textContent).toBe('3')
  })

  it('fixes the width of sized columns on the heading and every cell, sets row heights, and adds handles', () => {
    const table = renderSheetTable(document, rows, view, undefined, undefined, {
      columnWidth: (c) => (c === 1 ? 80 : null),
      rowHeight: (r) => (r === 2 ? 40 : null),
      onResize: () => undefined
    })
    const column = Array.from(table.querySelectorAll<HTMLElement>('tbody tr')).map((tr) => tr.children[2] as HTMLElement)
    expect(column.map((td) => td.style.maxWidth)).toEqual(['80px', '80px', '80px'])
    expect(table.querySelector<HTMLElement>('thead th[data-col="1"]')?.style.width).toBe('80px')
    expect(table.querySelector<HTMLElement>('tbody td')?.style.width).toBe('')
    const last = table.tBodies[0]?.rows[2]
    expect(last?.style.height).toBe('40px')
    expect(last?.classList.contains('office-sized')).toBe(true)
    expect(table.querySelectorAll('thead [data-resize="col"]')).toHaveLength(3)
    expect(table.querySelectorAll('tbody [data-resize="row"]')).toHaveLength(3)
  })
})

/** An edit whose `sheet` counts its reads (every search or merge over a list of edits reads it), to fix the cost by operations, not by time. */
function counted(sheet: string, ref: string, value: CellEdit['value'], reads: { n: number }): CellEdit {
  const edit = { ref, value } as { ref: string; value: CellEdit['value']; sheet?: string }
  Object.defineProperty(edit, 'sheet', {
    enumerable: true,
    get: () => {
      reads.n++
      return sheet
    }
  })
  return edit as CellEdit
}

describe('a big paste stays linear (review of TODO 1396)', () => {
  const wb = book()
  const sheet = wb.sheets[0]
  if (sheet === undefined) throw new Error('no sheet')
  const N = 9_000
  const E = 1_000

  it('applyEdits merges 9,000 cells over 1,000 edits with a bounded number of reads (was quadratic)', () => {
    const reads = { n: 0 }
    const existing = Array.from({ length: E }, (_, i) => counted(S1, `A${1000 + i}`, { t: 'n', v: i }, reads))
    const batch: BatchEdit[] = Array.from({ length: N }, (_, i) => ({
      edit: counted(S1, `${columnName(i % 90)}${10 + Math.floor(i / 90)}`, { t: 'n', v: i }, reads),
      original: null,
      originalFormula: null
    }))
    reads.n = 0
    const state = applyEdits({ ...EMPTY_EDIT_STATE, edits: existing }, batch, wb.date1904)
    expect(state.edits).toHaveLength(E + N)
    expect(state.undo).toHaveLength(1)
    expect(reads.n).toBeLessThanOrEqual(4 * (E + N))
  })

  it('planBlock checks 9,000 cells against 1,000 edits with a bounded number of reads (was one search per cell)', () => {
    const reads = { n: 0 }
    const existing = Array.from({ length: E }, (_, i) => counted(S1, `A${1000 + i}`, { t: 'n', v: i }, reads))
    const texts = Array.from({ length: N / 90 }, (_, r) => Array.from({ length: 90 }, (_, c) => String(r * 90 + c)))
    reads.n = 0
    const plan = planBlock(wb, sheet, existing, { row: 9, col: 0 }, texts)
    expect(plan.ok && plan.batch.length).toBe(N)
    expect(reads.n).toBeLessThanOrEqual(4 * (E + N))
  })

  it('the edit limit is counted in one pass before merging (cells already edited are not counted twice)', () => {
    const reads = { n: 0 }
    const existing = Array.from({ length: 9_500 }, (_, i) =>
      counted(S1, `${columnName(i % 100)}${1 + Math.floor(i / 100)}`, { t: 'n', v: i }, reads)
    )
    const batch = (from: number, count: number): BatchEdit[] =>
      Array.from({ length: count }, (_, i) => ({
        edit: { sheet: S1, ref: `${columnName((from + i) % 100)}${1 + Math.floor((from + i) / 100)}`, value: { t: 'n', v: -1 } },
        original: null,
        originalFormula: null
      }))
    reads.n = 0
    expect(editCountAfter(existing, batch(9_000, 1_000))).toBe(10_000)
    expect(editCountAfter(existing, batch(9_000, 1_001)) > MAX_CELL_EDITS).toBe(true)
    // Overwriting edited cells only does not grow the list.
    expect(editCountAfter(existing, batch(0, 9_500))).toBe(9_500)
    expect(reads.n).toBeLessThanOrEqual(2 * 9_500)
  })

  it('the order is the one the per-cell rule gave: an overwritten cell keeps its place, a reverted one leaves', () => {
    const a: CellEdit = { sheet: S1, ref: 'A9', value: { t: 'n', v: 1 } }
    const b: CellEdit = { sheet: S1, ref: 'B9', value: { t: 'n', v: 2 } }
    const start = { ...EMPTY_EDIT_STATE, edits: [a, b] }
    const next = applyEdits(
      start,
      [
        { edit: { ...a, value: { t: 'n', v: 5 } }, original: null, originalFormula: null },
        { edit: { ...b, value: { t: 'empty' } }, original: null, originalFormula: null },
        { edit: { sheet: S1, ref: 'C9', value: { t: 's', v: 'x' } }, original: null, originalFormula: null }
      ],
      wb.date1904
    )
    expect(next.edits.map((e) => [e.ref, e.value])).toEqual([
      ['A9', { t: 'n', v: 5 }],
      ['C9', { t: 's', v: 'x' }]
    ])
  })
})

describe('the range reported as the selection is bounded (review of TODO 1396)', () => {
  const rows = Array.from({ length: 5000 }, (_, r) => Array.from({ length: 26 }, (_, c) => `${r}:${c}`))

  it('a small range is its TSV', () => {
    expect(reportedRangeText(rows, rectOf({ row: 0, col: 0 }, { row: 1, col: 1 }), 'A1:B2')).toEqual({
      text: '0:0\t0:1\n1:0\t1:1',
      truncated: false
    })
  })

  it('a big range is its address and its first rows, within the character bound, formatting only those cells', () => {
    let formatted = 0
    const reported = reportedRangeText(rows, rectOf({ row: 0, col: 0 }, { row: 4999, col: 25 }), 'A1:Z5000', (cell) => {
      formatted++
      return String(cell ?? '')
    })
    expect(reported.truncated).toBe(true)
    expect(reported.text.startsWith('A1:Z5000\n0:0\t0:1')).toBe(true)
    expect(reported.text.length).toBeLessThanOrEqual('A1:Z5000\n'.length + MAX_REPORTED_CHARS)
    expect(formatted).toBeLessThanOrEqual(MAX_REPORTED_CELLS)
  })

  it('a single row wider than the cell bound is cut by columns', () => {
    const wide = [Array.from({ length: 3000 }, () => 'x')]
    const reported = reportedRangeText(wide, rectOf({ row: 0, col: 0 }, { row: 0, col: 2999 }), 'A1:DKJ1')
    expect(reported.truncated).toBe(true)
    expect(reported.text.split('\n')[1]?.split('\t')).toHaveLength(MAX_REPORTED_CELLS)
  })
})

describe('a heading-edge drag and redraws (review of TODO 1396)', () => {
  const view = { extent: { rows: 2, columns: 2 }, shownRows: 2, shownColumns: 2 }
  const rows = [
    ['a', 'b'],
    ['c', 'd']
  ]
  function pointer(target: EventTarget, type: string, clientX: number): void {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    target.dispatchEvent(event)
  }
  function draw(log: string[], start: () => boolean = () => true): HTMLTableElement {
    const table = renderSheetTable(document, rows, view, undefined, undefined, {
      columnWidth: () => 50,
      rowHeight: () => null,
      onResize: (axis, index, px) => void log.push(`resize ${axis} ${index} ${px}`),
      onResizeStart: () => {
        log.push('start')
        return start()
      },
      onResizeEnd: () => void log.push('end')
    })
    document.body.replaceChildren(table)
    return table
  }
  const handle = (table: HTMLTableElement): Element => table.querySelector('thead th[data-col="0"] [data-resize]')!

  it('a drag reports its size once, then ends', () => {
    const log: string[] = []
    const table = draw(log)
    pointer(handle(table), 'pointerdown', 100)
    pointer(document, 'pointermove', 130)
    pointer(document, 'pointerup', 130)
    // jsdom has no layout: the starting width is 0, so the size is the clamped move.
    expect(log).toEqual(['start', 'resize col 0 30', 'end'])
  })

  it('a table drawn again during the drag abandons it: no size, no end, and its listeners are gone', () => {
    const log: string[] = []
    const old = draw(log)
    pointer(handle(old), 'pointerdown', 100)
    const fresh = draw(log)
    pointer(document, 'pointermove', 160)
    pointer(document, 'pointerup', 160)
    expect(log).toEqual(['start'])
    // The old drag no longer restyles anything (its move listener was removed with it).
    expect(old.querySelector<HTMLElement>('thead th[data-col="0"]')?.style.width).toBe('50px')
    expect(fresh.classList.contains('office-resizing-col')).toBe(false)
  })

  it('a table taken out of the page during the drag records nothing', () => {
    const log: string[] = []
    const table = draw(log)
    pointer(handle(table), 'pointerdown', 100)
    pointer(document, 'pointermove', 150)
    table.remove()
    pointer(document, 'pointerup', 150)
    expect(log).toEqual(['start'])
  })

  it('a start hook that refuses cancels the drag', () => {
    const log: string[] = []
    const table = draw(log, () => false)
    pointer(handle(table), 'pointerdown', 100)
    pointer(document, 'pointermove', 150)
    pointer(document, 'pointerup', 150)
    expect(log).toEqual(['start'])
    expect(table.querySelector<HTMLElement>('thead th[data-col="0"]')?.style.width).toBe('50px')
  })
})
