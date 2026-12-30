/**
 * `aios.office` — shows `.docx` / `.xlsx` read-only (TODO 405 (4), ARCHITECTURE.md 7.3 / 7.4).
 *
 * As in `aios.image`, the contents arrive as a **URL served by main's `aios-res://`** (review C-2: a viewer that claims files with the manifest's
 * `extensions` and has `editable: false` is given a URL, not the body). The viewer only fetches that URL
 * and does not read the file. Before serving, the Broker checks allow rules, exclusions and realpath (A-4).
 *
 * - `.docx` -> draw `convertDocx` (mammoth -> DOMPurify) of `office.ts` into `.office-doc`.
 * - `.xlsx` / `.xlsm` -> read all sheets with `readWorkbook`, shown as sheet tabs + a table with the looks of the file (`sheet-table.ts`,
 *   TODO 1502). A large table draws only the range from `sheet.ts`.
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
import { viewerLocale, vt } from '@pluginshared/i18n.js'
import { plainSelection } from '@pluginshared/selection.js'
import { viewerLinkAction } from '@shared/link.js'
import { MAX_OFFICE_BYTES, convertDocx, officeKindOf, readWorkbook, type Workbook } from './office.js'
import { growColumns, initialWindow, moreColumns, sheetExtent, type SheetWindow } from '@pluginshared/sheet.js'
import {
  createRestoreSlot,
  scrollPointOf,
  scrollPositionOf,
  sheetPositionOf,
  sheetViewOf
} from '@pluginshared/view-position.js'
import { renderSheetFooter, type SheetSizing } from '@pluginshared/sheet-view.js'
import {
  clipRect,
  isSingleCell,
  parsePastedTsv,
  rangeToTsv,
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
  collapseCellEdits,
  formatRef,
  parseRef,
  type CellInputResult,
  type CellLockReason,
  type FormulaCell
} from '@shared/xlsx-cells.js'
import {
  MAX_SIZE_EDITS,
  collapseSizeEdits,
  columnSpecWidth,
  columnWidthToPx,
  fileRowHeight,
  parseCellDraft,
  pxToColumnWidth,
  pxToRowHeight,
  serializeCellDraft,
  rowHeightToPx,
  sizeLockOf,
  type SizeAxis,
  type SizeEdit,
  type SizeLockReason
} from '@shared/xlsx-sizes.js'
import {
  EMPTY_EDIT_STATE,
  applyChanges,
  applyEdit,
  applyEdits,
  applySize,
  changesSince,
  cellInputText,
  checkCellInput,
  editCountAfter,
  planBlock,
  type BatchEdit,
  type CellRefusal,
  displayRows,
  formulaCellsOf,
  formulaTextAt,
  inputTextAt,
  isStale,
  isUncomputed,
  redoEdit,
  staleKeys,
  restoreDraft,
  undoEdit,
  type EditState
} from './cell-edit.js'
import {
  columnSpecs,
  createMeasure,
  displayCell,
    freezeSheet,
  growOverMerges,
  hiddenColumns,
  isRowHidden,
  mergeAt,
  nearestShown,
  renderStyledTable,
  rowsToShow,
  type SheetTable
} from './sheet-table.js'
import { DEFAULT_FONT, maxDigitWidth } from './styles.js'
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
      select(null)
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
/** The table on screen and what its headings and frozen parts cover (null while no sheet is drawn). */
let drawn: {
  readonly sheet: SheetTable
  covered: { top: number; left: number }
  /** What the table was drawn from: while it is the same, a move of the selection does not need a new table (`redrawSelection`). */
  readonly edits: EditState
  readonly view: SheetWindow
  readonly plain: boolean
} | null = null
const measure = createMeasure(document)
/** A pane that changes size may gain or lose the room for the frozen rows / columns. */
const paneSize =
  typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(() => {
        const scroll = sheetScroll()
        if (drawn !== null && scroll !== null) drawn.covered = freezeSheet(scroll, drawn.sheet)
      })

function sheetScroll(): HTMLElement | null {
  return root?.querySelector<HTMLElement>('.office-sheet-scroll') ?? null
}

// ---- Editing cell values (TODO 1212 stage 1) ----
/** Whether the host allowed editing (`resource.cellEdits` -> `editable`). */
let editable = false
let editState: EditState = EMPTY_EDIT_STATE
/**
 * TODO 1559: not null while the same file is being read again (after a save): the edit state when that began. The old table stays usable
 * meanwhile, so `editState` goes on from it; what was done since is what the host is told and what is put on the new workbook.
 */
let rereadBase: EditState | null = null
/**
 * The draft the host sent with the latest of those reads: edits that are **not** in the file (null after a save). They stay part of what is
 * reported, or an edit made during the read would replace them in the host's table, for good if the read fails.
 */
let rereadDraft: string | null = null
/** The formula cells of the workbook (material for the stale-value mark). Built only once when it is read. */
let formulaCells: FormulaCell[] = []
/**
 * The selected cell (in the sheet being shown). **Always a cell that is seen**: only `select` sets it, and `settleSelection` holds it to that when the
 * sheet changes under it. Every write starts from it or from a cell on screen, so nothing is written where the user does not see it.
 */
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
/** The corner the range starts at when that is not the active cell (a heading selects from the first row / column even when it is hidden). */
let rangeStart: CellPoint | null = null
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

/** How far empty cells with a fill or a border are drawn past the last value (a file may style whole pages of empty cells). */
const STYLED_ROWS_PAST = 500
const STYLED_COLUMNS_PAST = 50

/** The size of a sheet: its values, then the styled empty cells and the merges around them (TODO 1502). */
function contentExtent(sheet: Workbook['sheets'][number], rows: Parameters<typeof sheetExtent>[0]): { rows: number; columns: number } {
  const values = sheetExtent(rows)
  let { rows: lastRow, columns: lastColumn } = sheet.format.extent
  for (const merge of sheet.facts.merges) {
    if (merge.r1 >= values.rows || merge.c1 >= values.columns) continue
    lastRow = Math.max(lastRow, merge.r2 + 1)
    lastColumn = Math.max(lastColumn, merge.c2 + 1)
  }
  return {
    rows: Math.max(values.rows, Math.min(lastRow, values.rows + STYLED_ROWS_PAST)),
    columns: Math.max(values.columns, Math.min(lastColumn, values.columns + STYLED_COLUMNS_PAST))
  }
}

/** The size of a sheet's display (when editable, one extra row and column is added at the right and bottom so empty cells can be written too). */
function extentWithMargin(sheet: Workbook['sheets'][number], rows: Parameters<typeof sheetExtent>[0]): { rows: number; columns: number } {
  const extent = contentExtent(sheet, rows)
  if (!editable) return extent
  return { rows: Math.min(MAX_ROWS, extent.rows + 1), columns: Math.min(MAX_COLUMNS, extent.columns + 1) }
}

/** The first drawn range of a sheet. Hidden rows do not count toward the number of rows drawn at first. */
function firstWindow(sheet: Workbook['sheets'][number]): SheetWindow {
  const view = initialWindow(contentExtent(sheet, sheet.rows))
  return { ...view, shownRows: rowsToShow(sheet.format, 0, view.shownRows, view.extent.rows) }
}

/** Fit the range to the new size (if everything was visible, show what was added too). The selected cell is always shown. */
function fitWindow(view: SheetWindow, extent: { rows: number; columns: number }): SheetWindow {
  const allRows = view.shownRows >= view.extent.rows
  const allColumns = view.shownColumns >= view.extent.columns
  let shownRows = allRows ? view.shownRows + Math.max(0, extent.rows - view.extent.rows) : view.shownRows
  let shownColumns = allColumns ? view.shownColumns + Math.max(0, extent.columns - view.extent.columns) : view.shownColumns
  const sheet = currentSheet()
  const at = selection === null || sheet === null ? null : displayCell(sheet, selection.row, selection.col)
  if (at !== null) {
    shownRows = Math.max(shownRows, at.row + 1)
    shownColumns = Math.max(shownColumns, at.col + 1)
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
  if (uri === '') return
  // While the file is read again (TODO 1559): what was done since, on top of the edits the host says are not in the file.
  let draft: { readonly edits: typeof editState.edits; readonly sizes: typeof editState.sizes } = editState
  if (rereadBase !== null && workbook !== null) {
    const changes = changesSince(workbook, rereadBase, editState)
    const unsaved = rereadDraft === null ? null : parseCellDraft(rereadDraft)
    draft = {
      edits: collapseCellEdits([...(unsaved?.edits ?? []), ...changes.edits]),
      sizes: collapseSizeEdits([...(unsaved?.sizes ?? []), ...changes.sizes])
    }
  }
  bridge.reportDraft(uri, serializeCellDraft({ edits: draft.edits, sizes: draft.sizes }))
}

/** The wording of a refusal from the cell gate (`checkCellInput`): a lock reason or an input problem. */
function refusalMessage(reason: CellRefusal): string {
  return (CELL_LOCK_REASONS as readonly string[]).includes(reason)
    ? vt(LOCK_MESSAGES[reason as CellLockReason])
    : vt(INPUT_MESSAGES[reason as Exclude<CellRefusal, CellLockReason>])
}

/** Whether a cell is on screen (its `<td>` exists). The entries that write ask this last, whatever led to them. */
function isDrawn(row: number, col: number): boolean {
  return root?.querySelector(`td[data-row="${row}"][data-col="${col}"]`) != null
}

/** Validate the input and add it to the edit list (through the one cell gate, `checkCellInput`). If refused, show a notice and return false. */
function commitInput(row: number, col: number, text: string): boolean {
  const sheet = currentSheet()
  if (workbook === null || sheet === null || !editable || !isDrawn(row, col)) return false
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
  // One selected cell is that cell, also when it is a merge. A range takes in the whole of every merge it touches, as Excel does.
  if (rangeEnd === null) return rectOf(selection, selection)
  return growOverMerges(currentSheet()?.facts.merges ?? [], rectOf(rangeStart ?? selection, rangeEnd))
}

/**
 * **The one place the selection is set.** The active cell is the visible cell nearest to `at` (`nearestShown`); the range (from `start`, or from that cell, to
 * `end`) is kept apart, so it may take in hidden rows and columns. null = nothing selected, also when no cell of the sheet is visible.
 */
function select(at: CellPoint | null, end: CellPoint | null = null, start: CellPoint | null = null): void {
  const sheet = currentSheet()
  // The extent of now, not of the last drawing: an edit just committed may have added a row.
  selection =
    at === null || sheet === null || workbook === null
      ? null
      : nearestShown(sheet, at.row, at.col, extentWithMargin(sheet, displayRows(sheet, editState.edits, workbook.date1904)))
  rangeEnd = selection === null ? null : end
  rangeStart = rangeEnd === null ? null : start
}

/** Hold the selection, the range and the cell being typed into to a sheet that may have changed (an undo that makes it smaller, a reread). Called by every drawing. */
function settleSelection(sheet: Workbook['sheets'][number], extent: { rows: number; columns: number }): void {
  const inside = (p: CellPoint | null): CellPoint | null =>
    p === null ? null : { row: Math.max(0, Math.min(p.row, extent.rows - 1)), col: Math.max(0, Math.min(p.col, extent.columns - 1)) }
  if (selection !== null) selection = nearestShown(sheet, selection.row, selection.col, extent)
  rangeEnd = selection === null ? null : inside(rangeEnd)
  rangeStart = rangeEnd === null ? null : inside(rangeStart)
  if (rangeStart === null && rangeEnd !== null && rangeEnd.row === selection?.row && rangeEnd.col === selection.col) rangeEnd = null
  if (editing !== null && displayCell(sheet, editing.row, editing.col) === null) editing = null
}

/** The visible rows of a range when the sheet has a filter (its hidden rows are then left out, as in Excel); null = the whole range counts. */
function filteredRows(sheet: Workbook['sheets'][number], rect: CellRect): number[] | null {
  if (!sheet.format.filtered) return null
  const rows: number[] = []
  for (let r = rect.r1; r <= rect.r2; r++) if (!isRowHidden(sheet.format, r)) rows.push(r)
  return rows.length === rect.r2 - rect.r1 + 1 ? null : rows
}

/** The values of a range as they are copied and reported: without the rows a filter hides. */
function rangeValues(sheet: Workbook['sheets'][number], rect: CellRect, date1904: boolean): { rows: ReturnType<typeof displayRows>; rect: CellRect } | null {
  const rows = displayRows(sheet, editState.edits, date1904)
  const kept = filteredRows(sheet, rect)
  if (kept === null) return { rows, rect }
  return kept.length === 0 ? null : { rows: kept.map((r) => rows[r] ?? []), rect: { ...rect, r1: 0, r2: kept.length - 1 } }
}

/**
 * The cell one step from `from` (an arrow, Tab, Enter): over the whole merge it is in, past hidden rows / columns, and to the top-left of a merge it enters.
 * Stays where it is when only hidden cells are left that way.
 */
function step(sheet: Workbook['sheets'][number], from: CellPoint, dRow: number, dCol: number, extent: { rows: number; columns: number }): CellPoint {
  const merge = mergeAt(sheet.facts.merges, from.row, from.col)
  // Along the other axis it goes on from where the cell is seen (a merge may begin in a hidden row).
  const seen = displayCell(sheet, from.row, from.col) ?? from
  let row = dRow === 0 ? seen.row : merge === null ? from.row : dRow > 0 ? merge.r2 : merge.r1
  let col = dCol === 0 ? seen.col : merge === null ? from.col : dCol > 0 ? merge.c2 : merge.c1
  const hiddenColumn = hiddenColumns(sheet)
  do {
    row += dRow
    col += dCol
    if (row < 0 || col < 0 || row >= extent.rows || col >= extent.columns) return from
  } while ((dRow !== 0 && isRowHidden(sheet.format, row)) || (dCol !== 0 && hiddenColumn(col)))
  return { row, col }
}

/**
 * Write a block of texts from `at` (paste, or clearing a range) **all or nothing** (`planBlock`: every cell through the same gate as typing). If one is
 * refused, nothing is written and the first refusal is shown with its cell. Otherwise the whole block is one undo step. Returns the edits, or null when refused.

 */
function writeBlock(
  sheet: Workbook['sheets'][number],
  at: CellPoint,
  texts: readonly (readonly string[])[],
  refused: 'pasteRefused' | 'clearRefused'
): readonly BatchEdit[] | null {
  if (workbook === null) return null
  const plan = planBlock(workbook, sheet, editState.edits, at, texts)
  if (!plan.ok) {
    notice = vt(refused, { ref: formatRef(plan.row, plan.col), reason: refusalMessage(plan.reason) })
    return null
  }
  // Refused before the edits are merged (review of TODO 1396): the count is an upper bound taken in one pass.
  if (editCountAfter(editState.edits, plan.batch) > MAX_CELL_EDITS) {
    notice = vt('tooManyEdits', { limit: MAX_CELL_EDITS })
    return null
  }
  const next = applyEdits(editState, plan.batch, workbook.date1904)
  notice = null
  if (next !== editState) {
    editState = next
    reportEdits()
  }
  return plan.batch
}

/** Paste TSV at the top-left of the selection (TODO 1396). The pasted block becomes the selection, as in Excel. */
function pasteText(text: string): void {
  const sheet = currentSheet()
  const rect = currentRect()
  const extent = sheetWindows[activeSheet]?.extent
  if (!editable || workbook === null || sheet === null || rect === null || extent === undefined) return
  // The top-left of the selection, or the first cell from there that is seen (a heading may select from a hidden column).
  const at = nearestShown(sheet, rect.r1, rect.c1, extent)
  if (at === null) return
  const parsed = parsePastedTsv(text, MAX_RANGE_CELLS)
  if (!parsed.ok) {
    notice = vt('pasteTooLarge', { limit: MAX_RANGE_CELLS })
  } else if (parsed.rows.length === 0 || parsed.width === 0) {
    return
  } else {
    const end = { row: at.row + parsed.rows.length - 1, col: at.col + parsed.width - 1 }
    if (end.row >= MAX_ROWS || end.col >= MAX_COLUMNS) {
      notice = vt('pasteOutOfSheet')
    } else if (filteredRows(sheet, rectOf(at, end)) !== null) {
      // Which row of the text belongs to which row left by the filter is a guess: refuse instead of writing where it is not seen.
      notice = vt('pasteFiltered')
    } else if (isDrawn(at.row, at.col)) {
      const written = writeBlock(sheet, at, parsed.rows, 'pasteRefused')
      if (written !== null) {
        select(at, end.row === at.row && end.col === at.col ? null : end)
        // The table may have grown by the paste; the drawing holds the range to it.
        revealRange(end)
        const unseen = hiddenCount(sheet, written)
        if (unseen > 0) notice = vt('pastedHidden', { count: unseen })
      }
    }
  }
  renderWorkbook()
  focusGrid()
}

/** How many of the cells just written are not seen (in a row or column hidden by hand). */
function hiddenCount(sheet: Workbook['sheets'][number], written: ReturnType<typeof writeBlock>): number {
  return (written ?? []).filter(({ edit }) => {
    const at = parseRef(edit.ref)
    return at !== null && displayCell(sheet, at.row, at.col) === null
  }).length
}

/** Delete / Backspace over a range: empty every cell (all or nothing, one undo step). */
function clearRange(rect: CellRect): void {
  const sheet = currentSheet()
  const extent = sheetWindows[activeSheet]?.extent
  if (!editable || sheet === null || extent === undefined) return
  const kept = filteredRows(sheet, rect)
  const columns = rect.c2 - rect.c1 + 1
  if ((kept?.length ?? rect.r2 - rect.r1 + 1) * columns > MAX_RANGE_CELLS) {
    notice = vt('clearTooLarge', { limit: MAX_RANGE_CELLS })
  } else if (selection !== null && isDrawn(selection.row, selection.col)) {
    // A row the filter hides is an empty line of the block: nothing in it is touched.
    const visible = kept === null ? null : new Set(kept)
    const line = new Array<string>(columns).fill('')
    const texts = Array.from({ length: rect.r2 - rect.r1 + 1 }, (_, i) => (visible === null || visible.has(rect.r1 + i) ? line : []))
    const cleared = writeBlock(sheet, { row: rect.r1, col: rect.c1 }, texts, 'clearRefused')
    // Rows and columns hidden by hand are part of the range, as in Excel, but not silently.
    const unseen = hiddenCount(sheet, cleared)
    if (unseen > 0) notice = vt('clearedHidden', { count: unseen })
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
  const extent = extentWithMargin(sheet, displayRows(sheet, editState.edits, workbook.date1904))
  const end = step(sheet, rangeEnd ?? selection, dRow, dCol, extent)
  rangeEnd = rangeStart === null && end.row === selection.row && end.col === selection.col ? null : end
  notice = null
  if (drawn !== null && (end.row >= drawn.view.shownRows || end.col >= drawn.view.shownColumns)) revealRange(end)
  redrawSelection()
  scrollToCell(end)
  focusGrid()
}

/** Select whole columns / rows / the sheet from a heading (within the table's size: the data and the one spare row / column). */
function selectHeading(kind: 'col' | 'row' | 'all', index: number, extend: boolean): void {
  const sheet = currentSheet()
  if (sheet === null || workbook === null) return
  const extent = extentWithMargin(sheet, displayRows(sheet, editState.edits, workbook.date1904))
  if (extent.rows === 0 || extent.columns === 0) return
  const lastRow = extent.rows - 1
  const lastCol = extent.columns - 1
  // The range starts at the first row / column even when it is hidden; the active cell is the first one that is seen (`select`).
  const from = { row: 0, col: 0 }
  const end = { row: lastRow, col: lastCol }
  if (kind === 'col') {
    from.col = extend && selection !== null ? selection.col : index
    end.col = index
  } else if (kind === 'row') {
    from.row = extend && selection !== null ? selection.row : index
    end.row = index
  }
  select(from, end.row === from.row && end.col === from.col ? null : end, from)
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
  const size: SizeEdit = { sheet: sheet.path, axis, index, size: axis === 'col' ? pxToColumnWidth(px, digitWidth()) : pxToRowHeight(px) }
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

/** The unit of the file's column widths in pixels (by the workbook's default font). */
function digitWidth(): number {
  return maxDigitWidth(workbook?.styles.looks[0]?.font ?? DEFAULT_FONT)
}

/** The widths / heights for drawing the current sheet (the draft's changes over the file's, or the shown-only ones of a read-only view). */
function sheetSizing(sheet: Workbook['sheets'][number]): SheetSizing {
  // The changes by index, and one table of the `<col>`s: the sizes are asked for every drawn row and column.
  const changed = { col: new Map<number, number>(), row: new Map<number, number>() }
  for (const size of editable ? editState.sizes : displaySizes) if (size.sheet === sheet.path) changed[size.axis].set(size.index, size.size)
  const mdw = digitWidth()
  const specAt = columnSpecs(sheet)
  return {
    columnWidth: (col) => {
      const width = changed.col.get(col) ?? columnSpecWidth(specAt(col))
      return width === null ? null : columnWidthToPx(width, mdw)
    },
    rowHeight: (row) => {
      const height = changed.row.get(row) ?? fileRowHeight(sheet.layout, row)
      return height === null ? null : rowHeightToPx(height)
    },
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

/**
 * Draw the range rectangle over the drawn part of the range (hidden for a single cell). Also used while dragging, without redrawing the table.
 * Frozen cells lie above the rectangle, so they are tinted one by one.
 */
function drawRange(): void {
  const scroll = sheetScroll()
  if (scroll === null || drawn === null) return
  const { table, geometry, rows, frozenCells } = drawn.sheet
  let overlay = scroll.querySelector<HTMLElement>('.office-range')
  const rect = currentRect()
  const clipped = rect === null || isSingleCell(rect) ? null : clipRect(rect, drawn.view.shownRows, geometry.columnX.length - 1)
  const rowsKept = table.classList.contains('office-frozen-rows') ? geometry.frozenRows : 0
  const columnsKept = table.classList.contains('office-frozen-cols') ? geometry.frozenColumns : 0
  for (const { td, row, col } of frozenCells) {
    const inside = clipped !== null && row >= clipped.r1 && row <= clipped.r2 && col >= clipped.c1 && col <= clipped.c2
    td.classList.toggle('office-in-range', inside && (row < rowsKept || col < columnsKept))
  }
  // Hidden rows have no place of their own: the rectangle runs between the visible ones.
  const visible = (from: number, dir: 1 | -1): { tr: HTMLElement; row: number } | null => {
    if (clipped === null) return null
    for (let row = from; row >= clipped.r1 && row <= clipped.r2; row += dir) {
      const tr = rows.get(row)
      if (tr !== undefined) return { tr, row }
    }
    return null
  }
  const first = clipped === null ? null : visible(clipped.r1, 1)
  const last = clipped === null ? null : visible(clipped.r2, -1)
  if (clipped === null || first === null || last === null) {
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
  const top = rowTop(drawn.sheet, first.tr, first.row)
  const left = geometry.columnX[clipped.c1] ?? 0
  overlay.style.left = `${left}px`
  overlay.style.top = `${top}px`
  overlay.style.width = `${(geometry.columnX[clipped.c2 + 1] ?? left) - left}px`
  overlay.style.height = `${rowTop(drawn.sheet, last.tr, last.row) + last.tr.offsetHeight - top}px`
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
  const values = rangeValues(sheet, rect, workbook.date1904)
  return values === null ? '' : rangeToTsv(values.rows, values.rect)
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
  const values = range === null || sheet === null || workbook === null ? null : rangeValues(sheet, range, workbook.date1904)
  if (range === null || values === null) {
    bridge.reportSelection(uri, null)
    return
  }
  const reported = reportedRangeText(values.rows, values.rect, rangeLabel(range))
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
  const extent = extentWithMargin(sheet, displayRows(sheet, editState.edits, workbook.date1904))
  const from = selection ?? nearestShown(sheet, 0, 0, extent)
  if (from === null) return
  select(step(sheet, from, dRow, dCol, extent))
  notice = null
  redrawSelection()
  if (selection !== null) scrollToCell(selection)
  focusGrid()
}

/** Where a drawn row is in the scrolled content (a frozen row moves with the scroll, so its place is the one it keeps at the top). */
function rowTop(table: SheetTable, tr: HTMLElement, row: number): number {
  return row < table.geometry.frozenRows ? parseFloat(tr.style.top) || 0 : tr.offsetTop
}

/** Scroll just enough to see a cell beside the headings and the frozen parts. A frozen row / column is always in view, so that direction stays. */
function scrollToCell(cell: CellPoint): void {
  const scroll = sheetScroll()
  const sheet = currentSheet()
  const at = (sheet === null ? null : displayCell(sheet, cell.row, cell.col)) ?? cell
  const tr = drawn?.sheet.rows.get(at.row)
  if (scroll === null || drawn === null || tr === undefined) return
  const { geometry, table } = drawn.sheet
  const { top, left } = drawn.covered
  if (at.row >= geometry.frozenRows || !table.classList.contains('office-frozen-rows')) {
    const y = rowTop(drawn.sheet, tr, at.row)
    if (y < scroll.scrollTop + top) scroll.scrollTop = y - top
    else if (y + tr.offsetHeight > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = Math.min(y - top, y + tr.offsetHeight - scroll.clientHeight)
  }
  if (at.col >= geometry.frozenColumns || !table.classList.contains('office-frozen-cols')) {
    const x = geometry.columnX[at.col] ?? 0
    const right = geometry.columnX[at.col + 1] ?? x
    if (x < scroll.scrollLeft + left) scroll.scrollLeft = x - left
    else if (right > scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = Math.min(x - left, right - scroll.clientWidth)
  }
}

/**
 * Show the current selection. Only the selected cell, the range and the formula bar change when nothing else did since the table was drawn; building the
 * table again for every arrow key took most of a second on a big sheet (TODO 1502). Otherwise everything is drawn (`renderWorkbook`).
 */
function redrawSelection(): void {
  const bar = root?.querySelector('.office-formula-bar')
  const unchanged = drawn !== null && drawn.plain && editing === null && notice === null && drawn.edits === editState && drawn.view === sheetWindows[activeSheet]
  const visible = selection === null || drawn === null || (selection.row < drawn.view.shownRows && selection.col < drawn.view.shownColumns)
  if (drawn === null || !unchanged || !visible || bar === null || bar === undefined) {
    renderWorkbook()
    return
  }
  const { table } = drawn.sheet
  table.querySelector('td.office-selected')?.classList.remove('office-selected')
  if (selection !== null) table.querySelector(`td[data-row="${selection.row}"][data-col="${selection.col}"]`)?.classList.add('office-selected')
  const typing = barTyping()
  bar.replaceWith(renderFormulaBar())
  keepBarTyping(typing)
  drawRange()
  reportRange()
}

/** Cells drawn at most when columns are added by scrolling (more than this and only the button below the table adds them). */
const MAX_AUTO_CELLS = 40_000

/** Scrolled to the right end while columns are left: draw the next ones, so that scrolling alone reaches every column (TODO 1502). */
function growAtRightEdge(): void {
  const scroll = sheetScroll()
  const view = sheetWindows[activeSheet]
  if (scroll === null || view === undefined || moreColumns(view) === 0 || editing !== null || drag !== null) return
  // Not while the formula bar is being typed into (an IME composition would break off), nor during a search (its current match would change).
  if (document.activeElement?.classList.contains('office-formula-input') === true || find.isOpen()) return
  if (scroll.scrollLeft <= 0 || scroll.scrollLeft + scroll.clientWidth < scroll.scrollWidth - 1) return
  const next = growColumns(view)
  if (next.shownRows * next.shownColumns > MAX_AUTO_CELLS) return
  const focused = document.activeElement === scroll
  sheetWindows[activeSheet] = next
  renderWorkbook()
  if (focused) focusGrid()
}

function focusGrid(): void {
  root?.querySelector<HTMLElement>('.office-sheet-scroll')?.focus({ preventScroll: true })
}

/** Start input into a cell. If there is a reason to refuse, only show a notice. */
function startEditing(row: number, col: number, initial?: string): void {
  const sheet = currentSheet()
  if (workbook === null || sheet === null || !editable || !isDrawn(row, col)) return
  select({ row, col })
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
    if (editing !== null) scrollToCell(editing)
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

interface BarTyping {
  readonly cell: string
  /** The typed text, or null when nothing was typed (then only the focus is worth keeping). */
  readonly value: string | null
  /** What the bar was drawn with. */
  readonly original: string | undefined
  readonly focused: boolean
  readonly caret: readonly [number | null, number | null]
}

/** What is typed into the formula bar and not committed yet (null when it is as it was drawn). */
function barTyping(): BarTyping | null {
  const input = root?.querySelector<HTMLInputElement>('.office-formula-input')
  if (input === null || input === undefined || input.readOnly || input.dataset.cell === undefined) return null
  const focused = document.activeElement === input
  const original = input.dataset.original
  const value = input.value === original ? null : input.value
  if (!focused && value === null) return null
  return { cell: input.dataset.cell, value, original, focused, caret: [input.selectionStart, input.selectionEnd] }
}

/** Puts it into the bar that was drawn anew, if that is still about the same cell. */
function keepBarTyping(typing: BarTyping | null): void {
  const input = root?.querySelector<HTMLInputElement>('.office-formula-input')
  if (typing === null || editing !== null || input === null || input === undefined || input.readOnly || input.dataset.cell !== typing.cell) return
  // Untouched, the bar shows the cell as it is now: an old value kept here would be written over a change made outside by the next Enter.
  // Typed and left (Delete on the grid, undo), it is dropped once the cell has another value.
  if (typing.value !== null && (typing.focused || input.dataset.original === typing.original)) input.value = typing.value
  if (!typing.focused) return
  input.focus()
  input.setSelectionRange(typing.caret[0], typing.caret[1])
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
    input.dataset.cell = `${sheet.path}\n${formatRef(at.row, at.col)}`
    input.dataset.original = original
    input.addEventListener('keydown', (event) => {
      event.stopPropagation()
      if (event.isComposing) return
      if (event.key === 'Enter' && !input.readOnly) {
        event.preventDefault()
        if (commitInput(at.row, at.col, input.value)) moveSelection(1, 0)
        else {
          input.value = original
          renderWorkbook()
        }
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
  const typing = barTyping()
  root.textContent = ''
  drawn = null
  paneSize?.disconnect()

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
        select(null)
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
  const extent = extentWithMargin(sheet, rows)
  settleSelection(sheet, extent)
  const view = fitWindow(saved, extent)
  sheetWindows[activeSheet] = view

  if (editable) {
    root.append(renderFormulaBar())
    keepBarTyping(typing)
  }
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
  scroll.className = 'office-sheet-scroll office-xlsx-scroll'
  // To receive key operations for the selected cell (arrows, typing).
  if (editable) scroll.tabIndex = 0
  const decorate = (td: HTMLTableCellElement, row: number, col: number): void => {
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
      // The looks of the value it had (`####` is transparent text, a cut hides the end of the input). The table is drawn again when the input ends.
      td.classList.remove('office-hash', 'office-cut', 'office-wrap')
      td.removeAttribute('title')
      td.textContent = ''
      td.append(cellInput(editing.initial))
    } else if (selection !== null && selection.row === row && selection.col === col) {
      td.classList.add('office-selected')
    }
  }
  const styled = renderStyledTable(document, {
    rows,
    view,
    sheet,
    styles: book.styles,
    date1904: book.date1904,
    ja: viewerLocale() === 'ja',
    sizing: sheetSizing(sheet),
    editing,
    decorate,
    measure
  })
  const table = styled.table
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
      const before = JSON.stringify([selection, rangeStart, rangeEnd, notice])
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
        rangeStart = null
        rangeEnd = at.row === selection.row && at.col === selection.col ? null : at
      } else {
        select(at)
      }
      notice = null
      drag = { moved: false, changed: settled || JSON.stringify([selection, rangeStart, rangeEnd, notice]) !== before }
      drawRange()
    })
    table.addEventListener('dblclick', (event) => {
      const td = (event.target as Element | null)?.closest('td')
      if (td === null || td === undefined || td.dataset.row === undefined) return
      if (td.classList.contains('office-editing')) return
      startEditing(Number(td.dataset.row), Number(td.dataset.col))
    })
  }
  scroll.append(styled.style, table)
  root.append(scroll)
  root.append(
    renderSheetFooter(document, view, (next) => {
      // Rows a filter hides do not use up the step.
      const more = next.shownRows - view.shownRows
      sheetWindows[activeSheet] = { ...next, shownRows: more > 0 ? rowsToShow(sheet.format, view.shownRows, more, next.extent.rows) : next.shownRows }
      renderWorkbook()
    })
  )
  drawn = {
    sheet: styled,
    covered: freezeSheet(scroll, styled),
    edits: editState,
    view,
    plain: editing === null && notice === null
  }
  paneSize?.observe(scroll)
  scroll.scrollTop = scrollTop
  scroll.scrollLeft = scrollLeft
  // A text that runs out of a frozen column is cut there once the columns beside it have moved.
  const scrolled = (): void => void scroll.classList.toggle('office-scrolled-x', scroll.scrollLeft > 0)
  scrolled()
  scroll.addEventListener('scroll', scrolled, { passive: true })
  scroll.addEventListener('scroll', reportView, { passive: true })
  scroll.addEventListener('scroll', growAtRightEdge, { passive: true })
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
  if (changed) redrawSelection()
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
    select(selection)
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

async function showXlsx(bytes: ArrayBuffer, gen: number, draft: string | null, sameFile: boolean): Promise<void> {
  const book = await readWorkbook(bytes)
  if (gen !== generation) return
  // A reread keeps the sheet, the selected cell, the range and the typing as they are **now**: the old table was usable during the read
  // (TODO 1559). Nothing below waits, so nothing can happen between this and the new table.
  const previousSheet = sameFile ? workbook?.sheets[activeSheet] : undefined
  const previousWindow = sheetWindows[activeSheet]
  const typed = typedText()
  const typing = editing !== null && typed !== null ? { ...editing, initial: typed } : null
  const changes = workbook !== null && rereadBase !== null && editState !== rereadBase ? changesSince(workbook, rereadBase, editState) : null
  rereadBase = null
  workbook = book
  formulaCells = formulaCellsOf(book)
  const kept = previousSheet === undefined ? -1 : book.sheets.findIndex((sheet) => sheet.path === previousSheet.path)
  activeSheet = kept >= 0 ? kept : 0
  reportedRange = { key: null, edits: null }
  editing = null
  drag = null
  notice = null
  sheetWindows = book.sheets.map((sheet, index) =>
    index === kept && previousWindow !== undefined ? previousWindow : firstWindow(sheet)
  )
  // Apply the restored draft (from the host's table). Edits this workbook cannot write are dropped, and if any were dropped, resend.
  // The draft may carry widths / heights too (TODO 1396); those this workbook cannot write are dropped the same way.
  const restored = restoreDraft(book, draft, editable)
  editState = changes !== null && editable ? applyChanges(book, restored.state, changes) : restored.state
  // After the draft: its edits may reach past the file's last row.
  if (kept >= 0) select(selection, rangeEnd, rangeStart)
  else select(null)
  // A draft this version cannot read is left as it is in the host (review of TODO 1396); editing here replaces it, and the notice says so.
  if (restored.unreadable && editable) notice = vt('draftUnreadable')
  // What was done during the read is now the draft (it may have collapsed into the file's values).
  if (restored.resend || (changes !== null && editable)) reportEdits()
  if (book.sheets.length === 0) {
    message(vt('sheetEmpty'))
    return
  }
  // The typing goes on in the same cell if it can still be written (the reread may have brought a lock, e.g. the sheet was protected outside).
  if (kept >= 0 && editable && typing !== null && lockAt(typing.row, typing.col) === null) editing = typing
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
  uri = event.uri
  loadedKey = ''
  editable = event.editable && kind === 'xlsx'
  if (!sameFile) {
    workbook = null
    sheetWindows = []
    displaySizes = []
  }
  if (sameFile && kind === 'xlsx') {
    // The old table stays usable until the new one is drawn: the state goes on, and `showXlsx` carries what is done meanwhile (TODO 1559).
    // A reread that supersedes (or follows a failed) one keeps the first starting point.
    rereadBase ??= editState
    rereadDraft = event.draft
  } else {
    rereadBase = null
    editState = EMPTY_EDIT_STATE
    drag = null
    editing = null
  }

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
      else await showXlsx(bytes, gen, event.draft, sameFile)
    } catch (err) {
      if (gen !== generation) return
      // A version that failed is not remembered (the next resend rereads it). The body is not logged.
      loadedKey = ''
      message(vt('cannotOpen', { reason: reasonOf(err) }))
    }
  })()
})
