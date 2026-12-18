/**
 * `aios.office` — shows `.docx` / `.xlsx` read-only (TODO 405 (4), ARCHITECTURE.md 7.3 / 7.4).
 *
 * As in `aios.image`, the contents arrive as a **URL served by main's `aios-res://`** (review C-2: a viewer that claims files with the manifest's
 * `extensions` and has `editable: false` is given a URL, not the body). The viewer only fetches that URL
 * and does not read the file. Before serving, the Broker checks allow rules, exclusions and realpath (A-4).
 *
 * - `.docx` -> draw `convertDocx` (mammoth -> DOMPurify) of `office.ts` into `.office-doc`.
 * - `.xlsx` / `.xlsm` -> read all sheets with `readWorkbook`, shown as sheet tabs + a table. A large table draws only the range from `sheet.ts`.
 *   If the host sets `editable` (TODO 1212 stage 1 / stage 2, `resource.cellEdits`), cell values and formulas can be edited (formulas are not calculated —
 *   the cell written and the cells that depend on it get a "stale value" mark): cell selection (arrows, Tab, Enter),
 *   input (start with F2 / double-click / typing, commit with Enter / Tab, cancel with Esc), the formula bar, and undo / redo. The edits are
 *   only the list of edits (`@shared/xlsx-cells.ts`) returned to the host with `reportDraft`; saving is the host's (main writes the difference).
 *
 * A resend of only the theme or language (a repeated `resource`) does not reread. For xlsx only the wording is redrawn.
 */
import '@pluginshared/viewer.css'
import { connect } from '@pluginshared/bridge.js'
import { createDomFind } from '@pluginshared/dom-find.js'
import { vt } from '@pluginshared/i18n.js'
import { plainSelection } from '@pluginshared/selection.js'
import { viewerLinkAction } from '@shared/link.js'
import { MAX_OFFICE_BYTES, convertDocx, officeKindOf, readWorkbook, type Workbook } from './office.js'
import { initialWindow, sheetExtent, type SheetWindow } from '@pluginshared/sheet.js'
import {
  createRestoreSlot,
  scrollPointOf,
  scrollPositionOf,
  sheetPositionOf,
  sheetViewOf
} from '@pluginshared/view-position.js'
import { renderSheetFooter, renderSheetTable, type SheetSizing } from '@pluginshared/sheet-view.js'
import {
  clipRect,
  isSingleCell,
  parsePastedTsv,
  rangeToTsv,
  rectCellCount,
  rectOf,
  reportedRangeText,
  type CellPoint,
  type CellRect
} from '@pluginshared/sheet-range.js'
import {
  MAX_CELL_EDITS,
  MAX_COLUMNS,
  MAX_ROWS,
  CELL_LOCK_REASONS,
  formatRef,
  type CellInputResult,
  type CellLockReason,
  type FormulaCell
} from '@shared/xlsx-cells.js'
import {
  MAX_SIZE_EDITS,
  collapseSizeEdits,
  pxToColumnWidth,
  pxToRowHeight,
  serializeCellDraft,
  sizeLockOf,
  type SizeAxis,
  type SizeEdit,
  type SizeLockReason
} from '@shared/xlsx-sizes.js'
import {
  EMPTY_EDIT_STATE,
  applyEdit,
  applyEdits,
  applySize,
  cellInputText,
  checkCellInput,
  editCountAfter,
  planBlock,
  type CellRefusal,
  columnPx,
  displayRows,
  formulaCellsOf,
  formulaTextAt,
  inputTextAt,
  isStale,
  isUncomputed,
  redoEdit,
  rowPx,
  staleKeys,
  restoreDraft,
  undoEdit,
  type EditState
} from './cell-edit.js'
import { cellLockOf } from './workbook.js'

const bridge = connect('aios.office')

/**
 * The display position (TODO 1427 item 10, ARCHITECTURE 5.3.2): docx is the document's vertical scroll; xlsx is the sheet (`part`) and its
 * scroll. A position that arrives before the file has been read and drawn waits here.
 */
const restore = createRestoreSlot()

/** Reports the current view: the sheet and its scroll (xlsx) or the document's scroll (docx). Nothing while nothing is drawn. */
function reportView(): void {
  if (uri === '' || root === null) return
  const sheetScroll = root.querySelector<HTMLElement>('.office-sheet-scroll')
  if (workbook !== null) {
    const point = { top: sheetScroll?.scrollTop ?? 0, left: sheetScroll?.scrollLeft ?? 0 }
    bridge.reportScrollPosition(uri, sheetPositionOf({ sheet: activeSheet, ...point }))
    return
  }
  const doc = root.querySelector<HTMLElement>('.office-doc')
  if (doc !== null) bridge.reportScrollPosition(uri, scrollPositionOf({ top: doc.scrollTop, left: 0 }))
}

/** Returns to a reported view. A position of another unit (a docx scroll for a workbook, or the reverse) is ignored. */
function applyView(raw: unknown): void {
  if (root === null) return
  if (workbook !== null) {
    const view = sheetViewOf(raw, workbook.sheets.length)
    if (view === null) return
    if (view.sheet !== activeSheet) {
      activeSheet = view.sheet
      selection = null
      rangeEnd = null
      editing = null
      notice = null
      renderWorkbook()
    }
    root.querySelector<HTMLElement>('.office-sheet-scroll')?.scrollTo(view.left, view.top)
    return
  }
  const point = scrollPointOf(raw)
  const doc = root.querySelector<HTMLElement>('.office-doc')
  if (point !== null && doc !== null) doc.scrollTop = point.top
}

bridge.onRestorePosition((event) => {
  if (event.uri !== uri) return
  // Drawn: apply now. Still reading: `showDocx` / `showXlsx` take it after drawing.
  if (workbook !== null || root?.querySelector('.office-doc') != null) applyView(event.position)
  else restore.set(event.uri, event.position)
})
const root = document.getElementById('root')

/** The file being shown (the destination of the selection report). */
let uri = ''
/** The key that decides whether to reread (the same URL, size and version count as a resend). */
let loadedKey = ''
/** The load generation. Discards the results of old fetches / conversions. */
let generation = 0
/** The xlsx state (to redraw on a language resend). */
let workbook: Workbook | null = null
let activeSheet = 0
let sheetWindows: SheetWindow[] = []

// ---- Editing cell values (TODO 1212 stage 1) ----
/** Whether the host allowed editing (`resource.cellEdits` -> `editable`). */
let editable = false
let editState: EditState = EMPTY_EDIT_STATE
/** The formula cells of the workbook (material for the stale-value mark). Built only once when it is read. */
let formulaCells: FormulaCell[] = []
/** The selected cell (in the sheet being shown). */
let selection: { row: number; col: number } | null = null
/** The cell being typed into. */
let editing: { row: number; col: number; initial: string } | null = null
/** A one-line notice, such as the reason an input was refused. Cleared on the next operation. */
let notice: string | null = null

// ---- Range selection, copy / paste, column widths and row heights (TODO 1396) ----
/**
 * The other corner of the selected range (`selection` is the active cell and the anchor). null = only the active cell.
 * The range is drawn as one rectangle over the cells (`.office-range`), not as a class on every cell.
 */
let rangeEnd: CellPoint | null = null
/** A mouse drag over the cells in progress (the range follows the pointer without redrawing the table). */
let drag: { moved: boolean; changed: boolean } | null = null
/**
 * The last range reported as the selection: its sheet + address and the edit list it was read with (so nothing is rebuilt or resent on a redraw that
 * changed neither). `key: null` = nothing reported yet for this file.
 */
let reportedRange: { key: string | null; edits: EditState['edits'] | null } = { key: null, edits: null }
/** Widths / heights changed in a read-only view (shown only, never written; dropped with the file). */
let displaySizes: SizeEdit[] = []
/** A cell input was committed when a drag on a heading edge started; redraw when it ends (to drop the input) unless the resize redrew already. */
let redrawAfterResize = false

/** Cells examined at most by clearing a range (Delete / Backspace) or pasting. */
const MAX_RANGE_CELLS = 100_000

const SIZE_LOCK_MESSAGES: Record<SizeLockReason, Parameters<typeof vt>[0]> = {
  protected: 'sizeLockProtected',
  signed: 'sizeLockSigned',
  signedMacro: 'sizeLockSigned',
  hidden: 'sizeLockHidden',
  outline: 'sizeLockOutline',
  layout: 'sizeLockLayout'
}

const LOCK_MESSAGES: Record<CellLockReason, Parameters<typeof vt>[0]> = {
  sharedFormula: 'cellLockSharedFormula',
  arrayFormula: 'cellLockArrayFormula',
  merged: 'cellLockMerged',
  tableHeader: 'cellLockTableHeader',
  pivot: 'cellLockPivot',
  richValue: 'cellLockRichValue',
  protected: 'cellLockProtected',
  signed: 'cellLockSigned',
  signedMacro: 'cellLockSignedMacro'
}

/** The wording for reasons an input was refused (including the formulas of TODO 1212 stage 2). */
const INPUT_MESSAGES: Record<Extract<CellInputResult, { ok: false }>['reason'], Parameters<typeof vt>[0]> = {
  tooLong: 'cellTooLong',
  formulaSyntax: 'formulaSyntax',
  formulaTooLong: 'formulaTooLong',
  formulaDynamic: 'formulaDynamic',
  formulaUnsupportedRef: 'formulaUnsupportedRef',
  formulaUnknownSheet: 'formulaUnknownSheet',
  formulaFunction: 'formulaFunction'
}

/**
 * Search within the document (TODO 819). For docx it searches `.office-doc`; for xlsx, the `.office-sheet-scroll` of the sheet being shown
 * (sheets not shown and rows before "show more" are not in the DOM, so they are not searched).
 */
root?.classList.add('office-root')
const find = createDomFind({
  host: root ?? document.body,
  target: () => root?.querySelector<HTMLElement>('.office-doc, .office-sheet-scroll') ?? null
})
// Cmd+F / Ctrl+F. The host does not send back Cmd+F pressed inside a viewer (only Ctrl+F on mac becomes the host's body search).
document.addEventListener('keydown', (event) => {
  if (find.handleKey(event)) event.preventDefault()
})

function message(text: string): void {
  if (root === null) return
  root.textContent = ''
  const div = document.createElement('div')
  div.className = 'message'
  div.textContent = text
  root.append(div)
  find.refresh()
}

function reasonOf(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : String(err)
}

/**
 * Links in the body (same rule as aios.markdown, 5.1). Inside the iframe it does not follow them itself: `http(s):` / `mailto:` ask
 * the host to open externally, and relative and `file:` ones ask the host to open. A `#id` inside the document (footnotes, table of contents)
 * scrolls within this document.
 */
function onLinkClick(event: MouseEvent): void {
  const anchor = (event.target as Element | null)?.closest('a')
  if (anchor === null || anchor === undefined) return
  event.preventDefault()
  const href = anchor.getAttribute('href')
  if (href === null) return
  if (href.startsWith('#') && href.length > 1) {
    document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ block: 'start' })
    return
  }
  const action = viewerLinkAction(href)
  if (action === 'none') return
  if (action === 'external') bridge.openExternal(href)
  else bridge.openLink(href)
}

/** Report the selection inside the drawn document / table (item 97). No lines are attached (they cannot be mapped back to original lines). */
document.addEventListener('selectionchange', () => {
  // An editable sheet reports its cell range instead (`reportRange`); the native text selection there is off.
  if (uri === '' || (editable && workbook !== null)) return
  const selection = document.getSelection()
  const body = root?.querySelector('.office-doc, .office-sheet-scroll') ?? null
  const inside =
    selection !== null && body !== null && selection.anchorNode !== null && body.contains(selection.anchorNode)
  bridge.reportSelection(uri, inside ? plainSelection(selection.toString()) : null)
})

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.arrayBuffer()
}

async function showDocx(bytes: ArrayBuffer, gen: number): Promise<void> {
  const result = await convertDocx(bytes)
  if (gen !== generation || root === null) return
  if (result.html.trim() === '') {
    message(vt('docxEmpty'))
    return
  }
  root.textContent = ''
  const body = document.createElement('div')
  body.className = 'office-doc'
  // `result.html` is a string after DOMPurify (office.ts).
  body.innerHTML = result.html
  body.addEventListener('click', onLinkClick)
  body.addEventListener('scroll', reportView, { passive: true })
  root.append(body)
  find.refresh()
  const held = restore.take(uri)
  if (held !== null) applyView(held)
}

/** The size of the current sheet's display (when editable, one extra row and column is added at the right and bottom so empty cells can be written too). */
function extentWithMargin(rows: Parameters<typeof sheetExtent>[0]): { rows: number; columns: number } {
  const extent = sheetExtent(rows)
  if (!editable) return extent
  return { rows: Math.min(MAX_ROWS, extent.rows + 1), columns: Math.min(MAX_COLUMNS, extent.columns + 1) }
}

/** Fit the range to the new size (if everything was visible, show what was added too). The selected cell is always shown. */
function fitWindow(view: SheetWindow, extent: { rows: number; columns: number }): SheetWindow {
  const allRows = view.shownRows >= view.extent.rows
  const allColumns = view.shownColumns >= view.extent.columns
  let shownRows = allRows ? view.shownRows + Math.max(0, extent.rows - view.extent.rows) : view.shownRows
  let shownColumns = allColumns ? view.shownColumns + Math.max(0, extent.columns - view.extent.columns) : view.shownColumns
  if (selection !== null) {
    shownRows = Math.max(shownRows, selection.row + 1)
    shownColumns = Math.max(shownColumns, selection.col + 1)
  }
  return { extent, shownRows: Math.min(extent.rows, shownRows), shownColumns: Math.min(extent.columns, shownColumns) }
}

function currentSheet(): Workbook['sheets'][number] | null {
  return workbook?.sheets[activeSheet] ?? null
}

function lockAt(row: number, col: number): CellLockReason | null {
  const sheet = currentSheet()
  if (workbook === null || sheet === null) return null
  return cellLockOf(workbook, sheet.facts, row, col)
}

/** Return the draft to the host (an empty string if there are no edits). Widths / heights ride on the same draft (TODO 1396). */
function reportEdits(): void {
  if (uri !== '') bridge.reportDraft(uri, serializeCellDraft({ edits: editState.edits, sizes: editState.sizes }))
}

/** The wording of a refusal from the cell gate (`checkCellInput`): a lock reason or an input problem. */
function refusalMessage(reason: CellRefusal): string {
  return (CELL_LOCK_REASONS as readonly string[]).includes(reason)
    ? vt(LOCK_MESSAGES[reason as CellLockReason])
    : vt(INPUT_MESSAGES[reason as Exclude<CellRefusal, CellLockReason>])
}

/** Validate the input and add it to the edit list (through the one cell gate, `checkCellInput`). If refused, show a notice and return false. */
function commitInput(row: number, col: number, text: string): boolean {
  const sheet = currentSheet()
  if (workbook === null || sheet === null || !editable) return false
  const checked = checkCellInput(workbook, sheet, editState.edits, row, col, text, false)
  if (!checked.ok) {
    notice = refusalMessage(checked.reason)
    return false
  }
  if (checked.batch === null) return true
  const next = applyEdit(editState, checked.batch.edit, checked.batch.original, workbook.date1904, checked.batch.originalFormula)
  if (next !== editState) {
    editState = next
    reportEdits()
  }
  return true
}

/** The selected range (the active cell alone when there is no other corner). null without a selection. */
function currentRect(): CellRect | null {
  if (selection === null) return null
  return rectOf(selection, rangeEnd ?? selection)
}

/**
 * Write a block of texts from `at` (paste, or clearing a range) **all or nothing** (`planBlock`: every cell through the same gate as typing). If one is
 * refused, nothing is written and the first refusal is shown with its cell. Otherwise the whole block is one undo step. Returns whether it was written.
 */
function writeBlock(
  sheet: Workbook['sheets'][number],
  at: CellPoint,
  texts: readonly (readonly string[])[],
  refused: 'pasteRefused' | 'clearRefused'
): boolean {
  if (workbook === null) return false
  const plan = planBlock(workbook, sheet, editState.edits, at, texts)
  if (!plan.ok) {
    notice = vt(refused, { ref: formatRef(plan.row, plan.col), reason: refusalMessage(plan.reason) })
    return false
  }
  // Refused before the edits are merged (review of TODO 1396): the count is an upper bound taken in one pass.
  if (editCountAfter(editState.edits, plan.batch) > MAX_CELL_EDITS) {
    notice = vt('tooManyEdits', { limit: MAX_CELL_EDITS })
    return false
  }
  const next = applyEdits(editState, plan.batch, workbook.date1904)
  notice = null
  if (next !== editState) {
    editState = next
    reportEdits()
  }
  return true
}

/** Paste TSV at the top-left of the selection (TODO 1396). The pasted block becomes the selection, as in Excel. */
function pasteText(text: string): void {
  const sheet = currentSheet()
  const rect = currentRect()
  if (!editable || workbook === null || sheet === null || rect === null) return
  const parsed = parsePastedTsv(text, MAX_RANGE_CELLS)
  if (!parsed.ok) {
    notice = vt('pasteTooLarge', { limit: MAX_RANGE_CELLS })
  } else if (parsed.rows.length === 0 || parsed.width === 0) {
    return
  } else if (rect.r1 + parsed.rows.length > MAX_ROWS || rect.c1 + parsed.width > MAX_COLUMNS) {
    notice = vt('pasteOutOfSheet')
  } else if (writeBlock(sheet, { row: rect.r1, col: rect.c1 }, parsed.rows, 'pasteRefused')) {
    selection = { row: rect.r1, col: rect.c1 }
    const end = { row: rect.r1 + parsed.rows.length - 1, col: rect.c1 + parsed.width - 1 }
    rangeEnd = end.row === rect.r1 && end.col === rect.c1 ? null : end
    revealRange(end)
  }
  renderWorkbook()
  focusGrid()
}

/** Delete / Backspace over a range: empty every cell (all or nothing, one undo step). */
function clearRange(rect: CellRect): void {
  const sheet = currentSheet()
  if (!editable || sheet === null) return
  if (rectCellCount(rect) > MAX_RANGE_CELLS) {
    notice = vt('clearTooLarge', { limit: MAX_RANGE_CELLS })
  } else {
    const texts = Array.from({ length: rect.r2 - rect.r1 + 1 }, () => new Array<string>(rect.c2 - rect.c1 + 1).fill(''))
    writeBlock(sheet, { row: rect.r1, col: rect.c1 }, texts, 'clearRefused')
  }
  renderWorkbook()
  focusGrid()
}

/** Make sure a cell is drawn (widen the drawn window to it). */
function revealRange(point: CellPoint): void {
  const view = sheetWindows[activeSheet]
  if (view === undefined) return
  sheetWindows[activeSheet] = {
    extent: view.extent,
    shownRows: Math.min(view.extent.rows, Math.max(view.shownRows, point.row + 1)),
    shownColumns: Math.min(view.extent.columns, Math.max(view.shownColumns, point.col + 1))
  }
}

/** Shift+arrow: move the other corner of the range (within the table's size). */
function extendSelection(dRow: number, dCol: number): void {
  const sheet = currentSheet()
  if (sheet === null || workbook === null || selection === null) return
  const extent = extentWithMargin(displayRows(sheet, editState.edits, workbook.date1904))
  const from = rangeEnd ?? selection
  const end = {
    row: Math.max(0, Math.min(extent.rows - 1, from.row + dRow)),
    col: Math.max(0, Math.min(extent.columns - 1, from.col + dCol))
  }
  rangeEnd = end.row === selection.row && end.col === selection.col ? null : end
  notice = null
  revealRange(end)
  renderWorkbook()
  root
    ?.querySelector<HTMLElement>(`td[data-row="${end.row}"][data-col="${end.col}"]`)
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  focusGrid()
}

/** Select whole columns / rows / the sheet from a heading (within the table's size: the data and the one spare row / column). */
function selectHeading(kind: 'col' | 'row' | 'all', index: number, extend: boolean): void {
  const sheet = currentSheet()
  if (sheet === null || workbook === null) return
  const extent = extentWithMargin(displayRows(sheet, editState.edits, workbook.date1904))
  if (extent.rows === 0 || extent.columns === 0) return
  const lastRow = extent.rows - 1
  const lastCol = extent.columns - 1
  if (kind === 'all') {
    selection = { row: 0, col: 0 }
    rangeEnd = { row: lastRow, col: lastCol }
  } else if (kind === 'col') {
    const from = extend && selection !== null ? selection.col : index
    selection = { row: 0, col: from }
    rangeEnd = { row: lastRow, col: index }
  } else {
    const from = extend && selection !== null ? selection.row : index
    selection = { row: from, col: 0 }
    rangeEnd = { row: index, col: lastCol }
  }
  if (rangeEnd.row === selection.row && rangeEnd.col === selection.col) rangeEnd = null
  editing = null
  notice = null
  renderWorkbook()
  focusGrid()
}

/**
 * A heading's edge was dragged (TODO 1396). An editable book records the size in the draft (one undo step, written to the `.xlsx` on save) after the
 * same check main makes (`sizeLockOf`); a refused one goes back with the reason. A read-only view only shows it.
 */
function resize(axis: SizeAxis, index: number, px: number): void {
  const sheet = currentSheet()
  if (workbook === null || sheet === null) return
  redrawAfterResize = false
  const size: SizeEdit = { sheet: sheet.path, axis, index, size: axis === 'col' ? pxToColumnWidth(px) : pxToRowHeight(px) }
  if (!editable) {
    displaySizes = collapseSizeEdits([...displaySizes, size])
  } else {
    const lock = sizeLockOf(workbook.signature, sheet.layout, axis, index)
    if (lock !== null) {
      notice = vt(SIZE_LOCK_MESSAGES[lock])
    } else {
      const next = applySize(editState, sheet, size)
      if (next.sizes.length > MAX_SIZE_EDITS) {
        notice = vt('tooManyEdits', { limit: MAX_SIZE_EDITS })
      } else {
        notice = null
        if (next !== editState) {
          editState = next
          reportEdits()
        }
      }
    }
  }
  renderWorkbook()
}

/** The widths / heights for drawing the current sheet (the draft's changes over the file's, or the shown-only ones of a read-only view). */
function sheetSizing(sheet: Workbook['sheets'][number]): SheetSizing {
  const sizes = editable ? editState.sizes : displaySizes
  return {
    columnWidth: (col) => columnPx(sheet, sizes, col),
    rowHeight: (row) => rowPx(sheet, sizes, row),
    onResize: resize,
    // The press on the handle prevents the default, so a cell being typed into never blurs: commit it first. A refused text cancels the drag (the
    // reason is shown). A committed one is not redrawn until the drag ends, so the drag keeps its table (`onResizeEnd` redraws if `resize` did not).
    onResizeStart: () => {
      if (editing === null) return true
      const ok = settleEditing()
      if (!ok) {
        renderWorkbook()
        focusGrid()
        return false
      }
      redrawAfterResize = true
      return true
    },
    onResizeEnd: () => {
      if (!redrawAfterResize) return
      redrawAfterResize = false
      renderWorkbook()
      focusGrid()
    }
  }
}

/** Draw the range rectangle over the drawn part of the range (hidden for a single cell). Also used while dragging, without redrawing the table. */
function drawRange(): void {
  const scroll = root?.querySelector<HTMLElement>('.office-sheet-scroll')
  const table = scroll?.querySelector<HTMLTableElement>('table.office-sheet')
  if (scroll === null || scroll === undefined || table === null || table === undefined) return
  let overlay = scroll.querySelector<HTMLElement>('.office-range')
  const rect = currentRect()
  const body = table.tBodies[0]
  const shownColumns = (table.tHead?.rows[0]?.cells.length ?? 1) - 1
  const clipped = rect === null || isSingleCell(rect) || body === undefined ? null : clipRect(rect, body.rows.length, shownColumns)
  const first = clipped === null ? undefined : body?.rows[clipped.r1]?.cells[clipped.c1 + 1]
  const last = clipped === null ? undefined : body?.rows[clipped.r2]?.cells[clipped.c2 + 1]
  if (first === undefined || last === undefined) {
    overlay?.remove()
    scroll.classList.remove('office-has-range')
    return
  }
  if (overlay === null) {
    overlay = document.createElement('div')
    overlay.className = 'office-range'
    scroll.append(overlay)
  }
  scroll.classList.add('office-has-range')
  overlay.style.left = `${table.offsetLeft + first.offsetLeft}px`
  overlay.style.top = `${table.offsetTop + first.offsetTop}px`
  overlay.style.width = `${last.offsetLeft + last.offsetWidth - first.offsetLeft}px`
  overlay.style.height = `${last.offsetTop + last.offsetHeight - first.offsetTop}px`
  const ref = root?.querySelector('.office-cell-ref')
  if (ref !== null && ref !== undefined && rect !== null) ref.textContent = rangeLabel(rect)
}

function rangeLabel(rect: CellRect): string {
  const a = formatRef(rect.r1, rect.c1)
  return isSingleCell(rect) ? a : `${a}:${formatRef(rect.r2, rect.c2)}`
}

/** The cells of the range as TSV of the values shown (what Excel puts on `text/plain`). */
function rangeText(rect: CellRect): string {
  const sheet = currentSheet()
  if (sheet === null || workbook === null) return ''
  return rangeToTsv(displayRows(sheet, editState.edits, workbook.date1904), rect)
}

/**
 * Report a range of more than one cell as the selection (item 97); a single cell reports none. Only when the range or the edits changed (compared by the
 * rectangle and the edit list, without building any text), and bounded (`reportedRangeText`: a big range is its address and its first cells).
 */
function reportRange(): void {
  if (uri === '' || !editable) return
  const rect = currentRect()
  const range = rect === null || isSingleCell(rect) ? null : rect
  const key = range === null ? '' : `${activeSheet}\n${rangeLabel(range)}`
  if (key === reportedRange.key && (range === null || editState.edits === reportedRange.edits)) return
  reportedRange = { key, edits: editState.edits }
  const sheet = currentSheet()
  if (range === null || sheet === null || workbook === null) {
    bridge.reportSelection(uri, null)
    return
  }
  const reported = reportedRangeText(displayRows(sheet, editState.edits, workbook.date1904), range, rangeLabel(range))
  const selected = plainSelection(reported.text)
  bridge.reportSelection(uri, selected === null ? null : { ...selected, truncated: selected.truncated || reported.truncated })
}

function changeEdits(next: EditState): void {
  if (next === editState) return
  editState = next
  editing = null
  notice = null
  reportEdits()
  renderWorkbook()
}

/** Move the selected cell (within the table's size). */
function moveSelection(dRow: number, dCol: number): void {
  const sheet = currentSheet()
  if (sheet === null || workbook === null) return
  const extent = extentWithMargin(displayRows(sheet, editState.edits, workbook.date1904))
  const from = selection ?? { row: 0, col: 0 }
  selection = {
    row: Math.max(0, Math.min(extent.rows - 1, from.row + dRow)),
    col: Math.max(0, Math.min(extent.columns - 1, from.col + dCol))
  }
  rangeEnd = null
  notice = null
  renderWorkbook()
  root
    ?.querySelector<HTMLElement>('td.office-selected')
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  focusGrid()
}

function focusGrid(): void {
  root?.querySelector<HTMLElement>('.office-sheet-scroll')?.focus({ preventScroll: true })
}

/** Start input into a cell. If there is a reason to refuse, only show a notice. */
function startEditing(row: number, col: number, initial?: string): void {
  const sheet = currentSheet()
  if (workbook === null || sheet === null || !editable) return
  selection = { row, col }
  rangeEnd = null
  const lock = lockAt(row, col)
  if (lock !== null) {
    notice = vt(LOCK_MESSAGES[lock])
    editing = null
    renderWorkbook()
    focusGrid()
    return
  }
  editing = { row, col, initial: initial ?? inputTextAt(sheet, editState.edits, row, col, workbook.date1904) }
  notice = null
  renderWorkbook()
  focusCellInput()
}

/** Put the focus in the drawn cell input with the caret at the end. */
function focusCellInput(): void {
  const input = root?.querySelector<HTMLInputElement>('input.office-cell-input')
  if (input !== null && input !== undefined) {
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    input.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

/** What has been typed into the cell input so far (null when no cell is being typed into). */
function typedText(): string | null {
  if (editing === null) return null
  return root?.querySelector<HTMLInputElement>('input.office-cell-input')?.value ?? editing.initial
}

/**
 * Commit the cell being typed into before an operation that redraws the table while the input still has the focus (review of TODO 1396: a press on
 * a heading, Shift+click and a heading-edge drag prevent the default, so the blur that normally commits never comes, and the redraw dropped the typing).
 * Returns false when the gate refused the text: as with Enter, the input ends with the reason shown, and the caller must not go on (the selection stays).
 * The caller redraws either way.
 */
function settleEditing(): boolean {
  const typed = typedText()
  if (editing === null || typed === null) return true
  const { row, col } = editing
  editing = null
  return commitInput(row, col, typed)
}

/** Redraw while keeping what is being typed (a resend of the theme / language): the input is rebuilt from the typed text and keeps the focus. */
function redrawKeepingInput(): void {
  const typed = typedText()
  if (editing !== null && typed !== null) editing = { ...editing, initial: typed }
  renderWorkbook()
  if (editing !== null) focusCellInput()
  const held = restore.take(uri)
  if (held !== null) applyView(held)
}

/** End input. If `value` is absent, it is a cancel. If it could be committed, only then does it move by `move`. */
function finishEditing(move: { dRow: number; dCol: number } | null, value?: string): void {
  if (editing === null) return
  const { row, col } = editing
  editing = null
  const ok = value === undefined ? true : commitInput(row, col, value)
  if (ok && move !== null) {
    moveSelection(move.dRow, move.dCol)
    return
  }
  renderWorkbook()
  focusGrid()
}

function cellInput(initial: string): HTMLInputElement {
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'office-cell-input'
  input.value = initial
  input.spellcheck = false
  input.addEventListener('keydown', (event) => {
    event.stopPropagation()
    if (event.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      finishEditing({ dRow: event.shiftKey ? -1 : 1, dCol: 0 }, input.value)
    } else if (event.key === 'Tab') {
      event.preventDefault()
      finishEditing({ dRow: 0, dCol: event.shiftKey ? -1 : 1 }, input.value)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      finishEditing(null)
    }
  })
  // Pressed somewhere else: commit (same as Excel). If it came off because of a redraw, `editing` was already cleared first.
  input.addEventListener('blur', () => {
    if (editing !== null && input.isConnected) finishEditing(null, input.value)
  })
  return input
}

/** The top band: the cell's address and value (the formula bar). A formula cell is `=` + the formula. A cell with a reason to refuse is read-only. */
function renderFormulaBar(): HTMLElement {
  const bar = document.createElement('div')
  bar.className = 'toolbar office-formula-bar'
  const ref = document.createElement('span')
  ref.className = 'office-cell-ref'
  const rect = currentRect()
  ref.textContent = rect === null ? '' : rangeLabel(rect)
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'office-formula-input'
  input.setAttribute('aria-label', vt('cellValueLabel'))
  input.spellcheck = false
  const sheet = currentSheet()
  const at = selection
  if (at === null || sheet === null) {
    input.readOnly = true
  } else {
    const lock = lockAt(at.row, at.col)
    if (lock === 'sharedFormula' || lock === 'arrayFormula') {
      const formula = formulaTextAt(sheet, at.row, at.col)
      input.value = formula === null ? cellInputText(sheet.rows[at.row]?.[at.col] ?? null) : `=${formula}`
    } else if (workbook !== null) {
      input.value = inputTextAt(sheet, editState.edits, at.row, at.col, workbook.date1904)
    }
    input.readOnly = lock !== null
    if (lock !== null) input.title = vt(LOCK_MESSAGES[lock])
    const original = input.value
    input.addEventListener('keydown', (event) => {
      event.stopPropagation()
      if (event.isComposing) return
      if (event.key === 'Enter' && !input.readOnly) {
        event.preventDefault()
        if (commitInput(at.row, at.col, input.value)) moveSelection(1, 0)
        else renderWorkbook()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        input.value = original
        focusGrid()
      }
    })
  }
  bar.append(ref, input)
  return bar
}

/** Draw the xlsx (tabs + formula bar + table + the "more" button). Called on a sheet switch, showing more, a language change and every edit. */
function renderWorkbook(): void {
  if (root === null || workbook === null) return
  const book = workbook
  const scrollTop = root.querySelector('.office-sheet-scroll')?.scrollTop ?? 0
  const scrollLeft = root.querySelector('.office-sheet-scroll')?.scrollLeft ?? 0
  root.textContent = ''

  if (book.sheets.length > 1) {
    const tabs = document.createElement('div')
    tabs.className = 'toolbar office-tabs'
    tabs.setAttribute('role', 'tablist')
    book.sheets.forEach((sheet, index) => {
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', String(index === activeSheet))
      tab.textContent = sheet.name
      if (index === activeSheet) tab.className = 'active'
      tab.addEventListener('click', () => {
        if (activeSheet === index) return
        activeSheet = index
        selection = null
        rangeEnd = null
        editing = null
        notice = null
        renderWorkbook()
        root.querySelector('.office-sheet-scroll')?.scrollTo(0, 0)
        // The sheet is part of the position, and a sheet already at the top fires no scroll event.
        reportView()
      })
      tabs.append(tab)
    })
    root.append(tabs)
  }

  const sheet = book.sheets[activeSheet]
  const saved = sheetWindows[activeSheet]
  if (sheet === undefined || saved === undefined) return
  const rows = displayRows(sheet, editState.edits, book.date1904)
  const view = fitWindow(saved, extentWithMargin(rows))
  sheetWindows[activeSheet] = view

  if (editable) root.append(renderFormulaBar())
  if (notice !== null) {
    const line = document.createElement('div')
    line.className = 'office-notice'
    line.setAttribute('role', 'status')
    line.textContent = notice
    root.append(line)
  }
  const stale = editState.edits.length === 0 ? new Set<string>() : staleKeys(book, formulaCells, editState.edits)
  if (stale.size > 0) {
    const line = document.createElement('div')
    line.className = 'office-notice stale'
    line.textContent = vt('staleValues', { count: stale.size })
    root.append(line)
  }

  if (view.extent.rows === 0 || view.extent.columns === 0) {
    const empty = document.createElement('div')
    empty.className = 'message'
    empty.textContent = vt('sheetEmpty')
    root.append(empty)
    find.refresh()
    return
  }

  const edited = new Set(editState.edits.filter((e) => e.sheet === sheet.path).map((e) => e.ref))
  const staleTitle = vt('staleCell')
  const uncomputedTitle = vt('cellNotComputed')
  const anyUncomputed = [...sheet.facts.formulas.values()].some((fact) => !fact.computed)
  const scroll = document.createElement('div')
  scroll.className = 'office-sheet-scroll'
  // To receive key operations for the selected cell (arrows, typing).
  if (editable) scroll.tabIndex = 0
  const table = renderSheetTable(document, rows, view, undefined, (td, row, col) => {
    if (!editable && stale.size === 0 && !anyUncomputed) return
    td.dataset.row = String(row)
    td.dataset.col = String(col)
    if (edited.has(formatRef(row, col))) td.classList.add('office-edited')
    if (stale.size > 0 && isStale(stale, sheet, row, col)) {
      td.classList.add('office-stale')
      td.title = staleTitle
    } else if (anyUncomputed && isUncomputed(sheet, editState.edits, row, col)) {
      td.classList.add('office-stale')
      td.title = uncomputedTitle
    }
    if (editing !== null && editing.row === row && editing.col === col) {
      td.classList.add('office-editing')
      td.textContent = ''
      td.append(cellInput(editing.initial))
    } else if (selection !== null && selection.row === row && selection.col === col) {
      td.classList.add('office-selected')
    }
  }, sheetSizing(sheet))
  if (editable) {
    table.classList.add('editable')
    // TODO 1396: a press selects the cell (Shift extends the range from the active cell), and moving with the button down drags a range.
    // The table is redrawn when the button is released (`endDrag`), not on every move. A press on a heading selects the column / row / sheet.
    table.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return
      const target = event.target as Element | null
      if (target?.closest('[data-resize]')) return
      const heading = target?.closest<HTMLElement>('th')
      if (heading !== null && heading !== undefined) {
        event.preventDefault()
        // The default is prevented, so the cell input never blurs: commit what is typed first (a refusal stops here with the reason).
        if (!settleEditing()) {
          renderWorkbook()
          focusGrid()
          return
        }
        if (heading.classList.contains('office-corner')) selectHeading('all', 0, false)
        else if (heading.dataset.col !== undefined) selectHeading('col', Number(heading.dataset.col), event.shiftKey)
        else if (heading.dataset.row !== undefined) selectHeading('row', Number(heading.dataset.row), event.shiftKey)
        return
      }
      const td = target?.closest<HTMLElement>('td')
      if (td === null || td === undefined || td.dataset.row === undefined) return
      if (td.classList.contains('office-editing')) return
      const at = { row: Number(td.dataset.row), col: Number(td.dataset.col) }
      const before = JSON.stringify([selection, rangeEnd, notice])
      let settled = false
      if (event.shiftKey && selection !== null) {
        event.preventDefault()
        // Same as a heading: no blur comes, so commit the typing before the range grows (and redraw on release to drop the input).
        settled = editing !== null
        if (!settleEditing()) {
          renderWorkbook()
          focusGrid()
          return
        }
        rangeEnd = at.row === selection.row && at.col === selection.col ? null : at
      } else {
        selection = at
        rangeEnd = null
      }
      notice = null
      drag = { moved: false, changed: settled || JSON.stringify([selection, rangeEnd, notice]) !== before }
      drawRange()
    })
    table.addEventListener('dblclick', (event) => {
      const td = (event.target as Element | null)?.closest('td')
      if (td === null || td === undefined || td.dataset.row === undefined) return
      if (td.classList.contains('office-editing')) return
      startEditing(Number(td.dataset.row), Number(td.dataset.col))
    })
  }
  scroll.append(table)
  root.append(scroll)
  root.append(
    renderSheetFooter(document, view, (next) => {
      sheetWindows[activeSheet] = next
      renderWorkbook()
    })
  )
  scroll.scrollTop = scrollTop
  scroll.scrollLeft = scrollLeft
  scroll.addEventListener('scroll', reportView, { passive: true })
  drawRange()
  reportRange()
  find.refresh()
}

/** While the button is down after a press on a cell, the other corner of the range follows the pointer (only the rectangle moves). */
document.addEventListener('mousemove', (event) => {
  if (drag === null || selection === null) return
  if ((event.buttons & 1) === 0) {
    endDrag()
    return
  }
  const td = (event.target as Element | null)?.closest?.<HTMLElement>('td[data-row]')
  if (td === null || td === undefined) return
  const at = { row: Number(td.dataset.row), col: Number(td.dataset.col) }
  const next = at.row === selection.row && at.col === selection.col ? null : at
  if (next?.row === rangeEnd?.row && next?.col === rangeEnd?.col) return
  rangeEnd = next
  drag.moved = true
  drag.changed = true
  document.getSelection()?.removeAllRanges()
  drawRange()
})

function endDrag(): void {
  if (drag === null) return
  const changed = drag.changed
  drag = null
  // Redraw only when something changed (a second press on the same cell keeps the table, so a double-click lands on the same cells).
  if (changed) renderWorkbook()
  focusGrid()
}

document.addEventListener('mouseup', (event) => {
  if (event.button === 0) endDrag()
})

/**
 * Copy (TODO 1396): ⌘C / Ctrl+C / the Edit menu on the sheet puts the selected range on the clipboard as TSV of the **values shown** (as Excel does for
 * `text/plain`). It uses the copy event the browser raises for the user's own copy, so it needs no clipboard permission (T25). Inside an input field
 * (the cell being typed into, the formula bar, the search box) the field's normal copy is left alone.
 */
document.addEventListener('copy', (event) => {
  if (!editable || workbook === null || event.clipboardData === null) return
  if ((event.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]')) return
  // Text the user selected outside the table (a notice, a sheet tab) is copied as it is.
  const text = document.getSelection()
  if (text !== null && !text.isCollapsed && text.toString() !== '') return
  const rect = currentRect()
  if (rect === null) return
  event.clipboardData.setData('text/plain', rangeText(rect))
  event.preventDefault()
})

/**
 * Paste (TODO 1396): ⌘V / Ctrl+V / the Edit menu on the sheet writes the clipboard's text (TSV) from the top-left of the selection. The text arrives in the
 * paste event of the user's own paste (the viewer cannot read the clipboard by itself — `clipboard-read` is not granted). Each cell goes through the same
 * gate as typing (`checkInput`): text starting with `=` is a formula with the same allow-list of functions, and if any cell is refused nothing is pasted.
 * Inside an input field the field's normal paste is left alone.
 */
document.addEventListener('paste', (event) => {
  if (!editable || workbook === null || event.clipboardData === null) return
  if ((event.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]')) return
  event.preventDefault()
  pasteText(event.clipboardData.getData('text/plain'))
})

/** Keys above the table (only when editable). Keys inside input fields (search, formula bar, cell) are ignored. */
document.addEventListener('keydown', (event) => {
  if (!editable || workbook === null || event.defaultPrevented || event.isComposing) return
  const target = event.target as Element | null
  if (target?.closest?.('input, textarea, [contenteditable="true"]')) return
  const mod = event.metaKey || event.ctrlKey
  if (mod && !event.altKey && event.key.toLowerCase() === 'z') {
    event.preventDefault()
    changeEdits(event.shiftKey ? redoEdit(editState) : undoEdit(editState))
    return
  }
  if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'y') {
    event.preventDefault()
    changeEdits(redoEdit(editState))
    return
  }
  // ⌘A / Ctrl+A: the whole sheet (TODO 1396). ⌘C / ⌘V are not keys here: they come as the copy / paste events below.
  if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
    event.preventDefault()
    selectHeading('all', 0, false)
    return
  }
  if (mod || event.altKey) return
  const moves: Record<string, readonly [number, number]> = {
    ArrowUp: [-1, 0],
    ArrowDown: [1, 0],
    ArrowLeft: [0, -1],
    ArrowRight: [0, 1]
  }
  const move = moves[event.key]
  if (move !== undefined) {
    event.preventDefault()
    // Shift+arrow grows / shrinks the range from the active cell (TODO 1396); a plain arrow drops the range.
    if (event.shiftKey && selection !== null) extendSelection(move[0], move[1])
    else moveSelection(move[0], move[1])
    return
  }
  if (event.key === 'Escape' && rangeEnd !== null) {
    event.preventDefault()
    rangeEnd = null
    renderWorkbook()
    focusGrid()
    return
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    moveSelection(0, event.shiftKey ? -1 : 1)
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    moveSelection(event.shiftKey ? -1 : 1, 0)
    return
  }
  if (selection === null) return
  if (event.key === 'F2') {
    event.preventDefault()
    startEditing(selection.row, selection.col)
    return
  }
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    const rect = currentRect()
    if (rect !== null && !isSingleCell(rect)) {
      clearRange(rect)
      return
    }
    if (commitInput(selection.row, selection.col, '')) notice = null
    renderWorkbook()
    focusGrid()
    return
  }
  if (event.key.length === 1) {
    // Start input by typing (starting from that character).
    event.preventDefault()
    startEditing(selection.row, selection.col, event.key)
  }
})

/** The view kept when the same file is reread (after a save): the sheet, the selected cell and the range. */
interface KeepView {
  readonly sheetPath: string
  readonly selection: { row: number; col: number } | null
  /** The other corner of the selected range (TODO 1396: an autosave in the middle of work does not drop the range). */
  readonly rangeEnd: CellPoint | null
  readonly window: SheetWindow
  /** The cell being typed into and the text typed so far (review of TODO 1396: a reread after an autosave dropped the typing). */
  readonly editing: { row: number; col: number; initial: string } | null
}

async function showXlsx(bytes: ArrayBuffer, gen: number, draft: string | null, keep: KeepView | null): Promise<void> {
  const book = await readWorkbook(bytes)
  if (gen !== generation) return
  workbook = book
  formulaCells = formulaCellsOf(book)
  const kept = keep === null ? -1 : book.sheets.findIndex((sheet) => sheet.path === keep.sheetPath)
  activeSheet = kept >= 0 ? kept : 0
  selection = kept >= 0 ? (keep?.selection ?? null) : null
  rangeEnd = kept >= 0 ? (keep?.rangeEnd ?? null) : null
  reportedRange = { key: null, edits: null }
  editing = null
  notice = null
  sheetWindows = book.sheets.map((sheet, index) =>
    index === kept && keep !== null ? keep.window : initialWindow(sheetExtent(sheet.rows))
  )
  // Apply the restored draft (from the host's table). Edits this workbook cannot write are dropped, and if any were dropped, resend.
  // The draft may carry widths / heights too (TODO 1396); those this workbook cannot write are dropped the same way.
  const restored = restoreDraft(book, draft, editable)
  editState = restored.state
  // A draft this version cannot read is left as it is in the host (review of TODO 1396); editing here replaces it, and the notice says so.
  if (restored.unreadable && editable) notice = vt('draftUnreadable')
  if (restored.resend) reportEdits()
  if (book.sheets.length === 0) {
    message(vt('sheetEmpty'))
    return
  }
  // The typing goes on in the same cell if it can still be written (the reread may have brought a lock, e.g. the sheet was protected outside).
  // The old input is still on screen while the file is read again: take what was typed into it meanwhile too.
  const keptTyping = kept >= 0 && editable ? (keep?.editing ?? null) : null
  const live = root?.querySelector<HTMLInputElement>('input.office-cell-input')?.value
  const typing = keptTyping === null ? null : { ...keptTyping, initial: live ?? keptTyping.initial }
  if (typing !== null && lockAt(typing.row, typing.col) === null) editing = typing
  renderWorkbook()
  if (editing !== null) focusCellInput()
  const held = restore.take(uri)
  if (held !== null) applyView(held)
}

bridge.onResource((event) => {
  if (root === null) return
  const resource = event.resource
  const kind = officeKindOf(event.uri)
  const key =
    resource.kind === 'binary'
      ? `${event.uri}\n${resource.resourceUrl}\n${resource.size}\n${event.revision ?? ''}`
      : ''
  if (key !== '' && key === loadedKey) {
    // A resend of only the theme or language. Do not reread; swap only the xlsx wording (keeping what is being typed into a cell).
    if (workbook !== null) redrawKeepingInput()
    return
  }

  generation++
  const gen = generation
  // A position held for an earlier read is not this one's (the host sends a restore right after this `resource`).
  restore.clear()
  if (uri !== '' && uri !== event.uri) bridge.reportSelection(uri, null)
  // A reread of the same file (after a save) keeps the sheet, the selected cell and the range, and does not insert "loading".
  const sameFile = uri === event.uri && workbook !== null
  const activeSheetNow = workbook?.sheets[activeSheet]
  const typedNow = typedText()
  const typingNow = editing !== null && typedNow !== null ? { ...editing, initial: typedNow } : null
  const windowNow = sheetWindows[activeSheet]
  const keep: KeepView | null =
    sameFile && activeSheetNow !== undefined && windowNow !== undefined
      ? { sheetPath: activeSheetNow.path, selection, rangeEnd, window: windowNow, editing: typingNow }
      : null
  uri = event.uri
  loadedKey = ''
  editable = event.editable && kind === 'xlsx'
  if (!sameFile) {
    workbook = null
    sheetWindows = []
    displaySizes = []
  }
  editState = EMPTY_EDIT_STATE
  drag = null
  editing = null

  if (resource.kind === 'error') {
    message(vt('cannotOpen', { reason: resource.message }))
    return
  }
  if (resource.kind !== 'binary' || kind === null) {
    message(vt('notOffice'))
    return
  }
  if (resource.size > MAX_OFFICE_BYTES) {
    message(
      vt('officeTooLarge', {
        size: (resource.size / 1024 / 1024).toFixed(1),
        limit: MAX_OFFICE_BYTES / 1024 / 1024
      })
    )
    return
  }

  loadedKey = key
  if (!sameFile) message(vt('officeLoading'))
  void (async () => {
    try {
      const bytes = await fetchBytes(resource.resourceUrl)
      if (gen !== generation) return
      if (kind === 'docx') await showDocx(bytes, gen)
      else await showXlsx(bytes, gen, event.draft, keep)
    } catch (err) {
      if (gen !== generation) return
      // A version that failed is not remembered (the next resend rereads it). The body is not logged.
      loadedKey = ''
      message(vt('cannotOpen', { reason: reasonOf(err) }))
    }
  })()
})
