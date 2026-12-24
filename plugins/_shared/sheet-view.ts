/**
 * The table DOM (TODO 1215, wave 83). Shared by the `.xlsx` sheet of `aios.office` and the `.csv` / `.tsv` table of `aios.text`.
 * How many rows / columns to draw and the cell strings are pure functions in `sheet.ts`. This file only builds the `<table>` and the "show more" band.
 *
 * The look is `.office-sheet*` in `viewer.css` (the column headings A, B, ... and row numbers are sticky; colors only from variables). The class names are
 * as they were when named in `aios.office` (`.office-sheet-scroll`, the target of in-document search, is also looked up by this name).
 */
import { vt } from './i18n.js'
import {
  columnLabel,
  formatCell,
  growColumns,
  growRows,
  isNumericCell,
  moreColumns,
  moreRows,
  type SheetCell,
  type SheetRows,
  type SheetWindow
} from './sheet.js'

/**
 * Column widths and row heights (TODO 1396). Sizes are CSS pixels; null means the automatic width / natural height (the look before 1396).
 * With `onResize`, the column headings and row numbers get a drag handle on their right / bottom edge; the drag resizes live and calls `onResize`
 * once when released (the caller records the size and redraws).
 */
export interface SheetSizing {
  readonly columnWidth: (col: number) => number | null
  readonly rowHeight: (row: number) => number | null
  readonly onResize?: (axis: 'col' | 'row', index: number, px: number) => void
  /** Called on the press on a handle, before anything moves. Returning false cancels the drag. It must not redraw the table when it returns true. */
  readonly onResizeStart?: () => boolean
  /** Called when a drag ends (after `onResize` when the size changed), unless the drag was abandoned because the table was redrawn. */
  readonly onResizeEnd?: () => void
  /** Restyles a column while its edge is dragged. Omitted = the width is set on every cell of the column (TODO 1502: the `.xlsx` table has a `<colgroup>`). */
  readonly applyColumn?: (col: number, px: number) => void
}

/**
 * The heading-edge drag in progress (one per document). Drawing a new table abandons it — its listeners are removed and nothing is reported — so an old
 * drag never records a size against a table that shows something else (review of TODO 1396).
 */
let abandonResize: (() => void) | null = null

/** Abandon the heading-edge drag in progress, if any (no `onResize` / `onResizeEnd`). `renderSheetTable` calls it; a caller may too. */
export function cancelSheetResize(): void {
  abandonResize?.()
}

/** Drag bounds in pixels (a column narrower than this cannot be grabbed again; a row can never be drawn lower than its text). */
export const MIN_COLUMN_PX = 12
export const MAX_COLUMN_PX = 1785
export const MIN_ROW_PX = 12
export const MAX_ROW_PX = 545

/** Fix a cell's width (border-box, so the width is the whole column). The text is cut with an ellipsis (`.office-sheet` cells already clip). */
function fixWidth(cell: HTMLElement, px: number): void {
  const value = `${px}px`
  cell.style.boxSizing = 'border-box'
  cell.style.width = value
  cell.style.minWidth = value
  cell.style.maxWidth = value
}

/**
 * The table (column headings + row numbers + cells). Draws only the range of `view`. Cells with a true `numeric` are right-aligned (`td.num`).
 * `decorate` is called per cell (the `.xlsx` editing - TODO 1212 stage 1 - puts position, selection and old-value markers there).
 * Column headings carry `data-col` and row numbers `data-row` (0-based), so a click on a heading can select the column / row (TODO 1396).
 */
export function renderSheetTable(
  doc: Document,
  rows: SheetRows,
  view: SheetWindow,
  numeric: (cell: SheetCell) => boolean = isNumericCell,
  decorate?: (td: HTMLTableCellElement, row: number, col: number) => void,
  sizing?: SheetSizing
): HTMLTableElement {
  // The table a drag was following is about to be replaced.
  cancelSheetResize()
  const table = doc.createElement('table')
  table.className = 'office-sheet'
  const widths: (number | null)[] = []
  for (let c = 0; c < view.shownColumns; c++) widths.push(sizing?.columnWidth(c) ?? null)
  const head = doc.createElement('thead')
  const headRow = doc.createElement('tr')
  const corner = doc.createElement('th')
  corner.className = 'office-corner'
  headRow.append(corner)
  for (let c = 0; c < view.shownColumns; c++) {
    const th = doc.createElement('th')
    th.textContent = columnLabel(c)
    th.dataset.col = String(c)
    const width = widths[c] ?? null
    if (width !== null) fixWidth(th, width)
    if (sizing?.onResize !== undefined) th.append(resizeHandle(doc, 'col'))
    headRow.append(th)
  }
  head.append(headRow)
  table.append(head)

  const body = doc.createElement('tbody')
  for (let r = 0; r < view.shownRows; r++) {
    const row = rows[r] ?? []
    const tr = doc.createElement('tr')
    const height = sizing?.rowHeight(r) ?? null
    if (height !== null) {
      tr.style.height = `${height}px`
      tr.className = 'office-sized'
    }
    const th = doc.createElement('th')
    th.textContent = String(r + 1)
    th.dataset.row = String(r)
    if (sizing?.onResize !== undefined) th.append(resizeHandle(doc, 'row'))
    tr.append(th)
    for (let c = 0; c < view.shownColumns; c++) {
      const cell = row[c]
      const td = doc.createElement('td')
      td.textContent = formatCell(cell)
      if (numeric(cell)) td.className = 'num'
      const width = widths[c] ?? null
      if (width !== null) fixWidth(td, width)
      decorate?.(td, r, c)
      tr.append(td)
    }
    body.append(tr)
  }
  table.append(body)
  if (sizing?.onResize !== undefined) wireResize(table, sizing)
  return table
}

export function resizeHandle(doc: Document, axis: 'col' | 'row'): HTMLSpanElement {
  const handle = doc.createElement('span')
  handle.className = axis === 'col' ? 'office-col-resize' : 'office-row-resize'
  handle.dataset.resize = axis
  handle.title = vt(axis === 'col' ? 'sheetResizeColumn' : 'sheetResizeRow')
  handle.setAttribute('aria-hidden', 'true')
  return handle
}

/**
 * Dragging a heading's edge. The column / row follows the pointer (only that column's cells or that row are restyled — the table is not rebuilt),
 * and `onResize` gets the final size once. The click that ends the drag does not reach the heading (no column / row selection by a resize).
 */
export function wireResize(table: HTMLTableElement, sizing: SheetSizing): void {
  table.addEventListener('pointerdown', (event) => {
    const handle = (event.target as Element | null)?.closest<HTMLElement>('[data-resize]')
    if (handle === null || handle === undefined || event.button !== 0) return
    const th = handle.parentElement
    if (th === null) return
    event.preventDefault()
    event.stopPropagation()
    const axis = handle.dataset.resize === 'row' ? 'row' : 'col'
    const index = Number(axis === 'col' ? th.dataset.col : th.dataset.row)
    if (!Number.isInteger(index)) return
    if (sizing.onResizeStart !== undefined && !sizing.onResizeStart()) return
    // A start hook that redrew anyway leaves this table behind: nothing to drag.
    if (!table.isConnected) return
    cancelSheetResize()
    const rect = th.getBoundingClientRect()
    const start = axis === 'col' ? rect.width : (th.parentElement?.getBoundingClientRect().height ?? rect.height)
    const origin = axis === 'col' ? event.clientX : event.clientY
    let size = Math.round(start)
    const apply = (px: number): void => {
      if (axis === 'col' && sizing.applyColumn !== undefined) sizing.applyColumn(index, px)
      else if (axis === 'col') {
        fixWidth(th, px)
        for (const tr of Array.from(table.tBodies[0]?.rows ?? [])) {
          const td = tr.cells[index + 1]
          if (td !== undefined) fixWidth(td, px)
        }
      } else {
        const tr = th.parentElement as HTMLTableRowElement | null
        if (tr !== null) {
          tr.style.height = `${px}px`
          tr.classList.add('office-sized')
        }
      }
    }
    // Capture keeps the moves coming while the pointer is outside the frame; the listeners are on the document so a drag without capture still works.
    try {
      handle.setPointerCapture(event.pointerId)
    } catch {
      // Not an active pointer (a synthetic event): the document listeners below still follow it.
    }
    const doc = table.ownerDocument
    table.classList.add(axis === 'col' ? 'office-resizing-col' : 'office-resizing-row')
    const move = (e: PointerEvent): void => {
      const delta = (axis === 'col' ? e.clientX : e.clientY) - origin
      const [min, max] = axis === 'col' ? [MIN_COLUMN_PX, MAX_COLUMN_PX] : [MIN_ROW_PX, MAX_ROW_PX]
      size = Math.round(Math.min(max, Math.max(min, start + delta)))
      apply(size)
    }
    const pointerId = event.pointerId
    const stop = (): void => {
      doc.removeEventListener('pointermove', move)
      doc.removeEventListener('pointerup', end)
      doc.removeEventListener('pointercancel', end)
      table.classList.remove('office-resizing-col', 'office-resizing-row')
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
      } catch {
        // The pointer is already gone.
      }
      if (abandonResize === stop) abandonResize = null
    }
    const end = (e: PointerEvent): void => {
      stop()
      // A drag whose table was replaced meanwhile records nothing (the new table may show another sheet or another file).
      if (!table.isConnected) return
      if (e.type === 'pointerup' && size !== Math.round(start)) sizing.onResize?.(axis, index, size)
      sizing.onResizeEnd?.()
    }
    abandonResize = stop
    doc.addEventListener('pointermove', move)
    doc.addEventListener('pointerup', end)
    doc.addEventListener('pointercancel', end)
  })
  // The click that follows a drag on the handle must not select the column / row.
  table.addEventListener(
    'click',
    (event) => {
      if ((event.target as Element | null)?.closest?.('[data-resize]')) event.stopPropagation()
    },
    true
  )
}

/**
 * The band under the table: "showing n / N rows, m / M columns" and the "more rows" / "right columns" buttons. Pressing one calls `onGrow` with the expanded range
 * (the caller redraws).
 */
export function renderSheetFooter(
  doc: Document,
  view: SheetWindow,
  onGrow: (next: SheetWindow) => void
): HTMLDivElement {
  const footer = doc.createElement('div')
  footer.className = 'toolbar office-sheet-footer'
  const info = doc.createElement('span')
  info.className = 'office-sheet-info'
  info.textContent = vt('sheetShown', {
    rows: view.shownRows,
    totalRows: view.extent.rows,
    columns: view.shownColumns,
    totalColumns: view.extent.columns
  })
  footer.append(info)
  const addRows = moreRows(view)
  if (addRows > 0) {
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'office-sheet-more-rows'
    button.textContent = vt('sheetMoreRows', { count: addRows })
    button.addEventListener('click', () => onGrow(growRows(view)))
    footer.append(button)
  }
  const addColumns = moreColumns(view)
  if (addColumns > 0) {
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = 'office-sheet-more-columns'
    button.textContent = vt('sheetMoreColumns', { count: addColumns })
    button.addEventListener('click', () => onGrow(growColumns(view)))
    footer.append(button)
  }
  return footer
}
