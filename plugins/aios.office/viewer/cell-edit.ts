/**
 * The editing state for cell values and formulas of `.xlsx` / `.xlsm` (TODO 1212 stage 1 / stage 2, ARCHITECTURE 7.4.9.1). **It depends on neither the DOM nor the bridge**
 * (tests call it directly). `main.ts` draws it.
 *
 * - An edit is represented as "the original workbook + a list of edits". The list is the host's draft (the string from `serializeCellEdits`), and saving goes host ->
 *   main (`ViewerBroker.write` -> `xlsx-cells-write.ts`). The viewer does not write the file.
 * - An edit that returns to the original value is removed from the list (if all are returned, the draft is empty = not unsaved).
 * - undo / redo is a stack of copies of the edit list.
 * - The stale-value mark is `staleFormulaCells` (aios does not calculate). A cell rewritten into a formula also has no value, so it gets the mark.
 * - The "original value" of a formula cell is the formula (shown with `=` prepended). Returning it to the same formula removes it from the edit list.
 */
import {
  cellKey,
  collapseCellEdits,
  displayFormula,
  formatRef,
  formulaCellKey,
  normalizeFormulaInput,
  parseCellInput,
  parseRef,
  staleFormulaCells,
  unknownSheetIn,
  type CellEdit,
  type CellInputResult,
  type CellLockReason,
  type CellValue,
  type ChangedCell,
  type FormulaCell
} from '@shared/xlsx-cells.js'
import {
  collapseSizeEdits,
  columnWidthToPx,
  fileColumnWidth,
  fileRowHeight,
  parseCellDraft,
  rowHeightToPx,
  serializeCellDraft,
  sizeLockOf,
  type SizeAxis,
  type SizeEdit
} from '@shared/xlsx-sizes.js'
import { formatCell, type SheetCell } from '../../_shared/sheet.js'
import { cellLockOf, cellPosKey, dateToExcelSerial, excelSerialToDate, type Workbook, type WorkbookSheet } from './workbook.js'

/** One undo step: the edit list and the size list together (TODO 1396 — a paste or a resize is one step). */
export interface EditSnapshot {
  readonly edits: readonly CellEdit[]
  readonly sizes: readonly SizeEdit[]
}

export interface EditState extends EditSnapshot {
  readonly undo: readonly EditSnapshot[]
  readonly redo: readonly EditSnapshot[]
}

export const EMPTY_EDIT_STATE: EditState = { edits: [], sizes: [], undo: [], redo: [] }

/** The upper limit of the undo depth. */
const MAX_UNDO = 200

/**
 * Whether the file's value and the value to write are the same (if so, it is not kept in the edit list). `originalFormula` is the formula of the cell if the original is a formula
 * (as in the file) — a formula cell counts as the same only when returned to the same formula (typing the same value as the cached value is an edit that turns a formula into a value).
 */
export function sameAsOriginal(original: SheetCell, value: CellValue, date1904: boolean, originalFormula: string | null = null): boolean {
  if (originalFormula !== null) return value.t === 'f' && value.v === originalFormula
  switch (value.t) {
    case 'f':
      return false
    case 'empty':
      return original === null || original === undefined || original === ''
    case 's':
      return typeof original === 'string' && original === value.v
    case 'b':
      return typeof original === 'boolean' && original === value.v
    case 'n':
      if (typeof original === 'number') return original === value.v
      if (original instanceof Date) return original.getTime() === excelSerialToDate(value.v, date1904).getTime()
      return false
  }
}

/** The value to write -> the value shown in the table. A number in a cell whose original is a date (a date format) is shown as a date. */
export function displayValue(value: CellValue, original: SheetCell, date1904: boolean): SheetCell {
  switch (value.t) {
    case 'f':
      // Not calculated, so there is no value. Show the formula (paired with the "not calculated" mark).
      return `=${displayFormula(value.v)}`
    case 'empty':
      return null
    case 's':
      return value.v
    case 'b':
      return value.v
    case 'n':
      return original instanceof Date ? excelSerialToDate(value.v, date1904) : value.v
  }
}

/** The string shown in the input field (the initial value of the formula bar and the cell input). */
export function cellInputText(cell: SheetCell): string {
  if (typeof cell === 'string') return cell
  return formatCell(cell)
}

function originalOf(sheet: WorkbookSheet, row: number, col: number): SheetCell {
  return sheet.rows[row]?.[col] ?? null
}

/** The formula in the original file (not shared, and holding a formula). null if none. */
export function originalFormulaAt(sheet: WorkbookSheet, row: number, col: number): string | null {
  const fact = sheet.facts.formulas.get(cellPosKey(row, col))
  return fact?.kind === 'normal' ? fact.text : null
}

/**
 * The string shown in the input field (formula bar, cell input). For a formula cell (the original formula or a rewritten one) it is `=` + the formula; otherwise the value as a string.
 * It is also compared against this to tell whether the cell was committed untouched.
 */
export function inputTextAt(sheet: WorkbookSheet, edits: readonly CellEdit[], row: number, col: number, date1904: boolean): string {
  const edit = editAt(edits, sheet.path, formatRef(row, col))
  if (edit !== undefined) {
    if (edit.value.t === 'f') return `=${displayFormula(edit.value.v)}`
    return cellInputText(displayValue(edit.value, originalOf(sheet, row, col), date1904))
  }
  const formula = sheet.facts.formulas.get(cellPosKey(row, col))?.text ?? null
  if (formula !== null) return `=${displayFormula(formula)}`
  return cellInputText(originalOf(sheet, row, col))
}

/** Apply one edit (removed from the list if it returned to the original). `originalFormula` is the formula if the original cell is a formula. */
export function applyEdit(
  state: EditState,
  edit: CellEdit,
  original: SheetCell,
  date1904: boolean,
  originalFormula: string | null = null
): EditState {
  const known = state.edits.find((e) => e.sheet === edit.sheet && e.ref === edit.ref)
  const reverts = sameAsOriginal(original, edit.value, date1904, originalFormula)
  if (known === undefined && reverts) return state
  if (known !== undefined && JSON.stringify(known.value) === JSON.stringify(edit.value)) return state
  const next = reverts
    ? state.edits.filter((e) => e !== known)
    : collapseCellEdits([...state.edits, edit])
  return pushStep(state, { edits: next, sizes: state.sizes })
}

/** Make `next` the current lists and push the old ones as one undo step (redo is cleared). */
function pushStep(state: EditState, next: EditSnapshot): EditState {
  return { ...next, undo: [...state.undo, { edits: state.edits, sizes: state.sizes }].slice(-MAX_UNDO), redo: [] }
}

/** One cell of a batch (a paste or a range clear): the edit and what `applyEdit` needs to know about the original cell. */
export interface BatchEdit {
  readonly edit: CellEdit
  readonly original: SheetCell
  readonly originalFormula: string | null
}

/**
 * Apply several edits as **one undo step** (TODO 1396: a paste or clearing a range goes back with a single undo). Each cell follows the same rules as
 * `applyEdit` (an edit back to the original value leaves the list). Returns `state` itself when nothing changes.
 */
export function applyEdits(state: EditState, batch: readonly BatchEdit[], date1904: boolean): EditState {
  // Review of TODO 1396: one map for the whole batch (applying `applyEdit` per cell searched and rebuilt the list each time — quadratic in a big paste).
  // The order is the one `collapseCellEdits` gives: an overwritten cell keeps its place (a Map keeps the first insertion's place), and a cell that left
  // the list and came back goes to the end.
  const merged = new Map<string, CellEdit>()
  for (const edit of state.edits) merged.set(cellKey(edit.sheet, edit.ref), edit)
  let changed = false
  for (const item of batch) {
    const key = cellKey(item.edit.sheet, item.edit.ref)
    const known = merged.get(key)
    const reverts = sameAsOriginal(item.original, item.edit.value, date1904, item.originalFormula)
    if (known === undefined && reverts) continue
    if (known !== undefined && JSON.stringify(known.value) === JSON.stringify(item.edit.value)) continue
    if (reverts) merged.delete(key)
    else merged.set(key, item.edit)
    changed = true
  }
  if (!changed) return state
  return pushStep(state, { edits: [...merged.values()], sizes: state.sizes })
}

/**
 * The most edits the list can hold after applying `batch` (cells already in the list are not counted twice; reverts are not subtracted). Linear, so
 * a paste over the limit is refused before `applyEdits` runs.
 */
export function editCountAfter(edits: readonly CellEdit[], batch: readonly BatchEdit[]): number {
  const index = editIndex(edits)
  const added = new Set<string>()
  for (const item of batch) {
    const key = cellKey(item.edit.sheet, item.edit.ref)
    if (!index.has(key)) added.add(key)
  }
  return edits.length + added.size
}

export function undoEdit(state: EditState): EditState {
  const previous = state.undo[state.undo.length - 1]
  if (previous === undefined) return state
  return { ...previous, undo: state.undo.slice(0, -1), redo: [...state.redo, { edits: state.edits, sizes: state.sizes }] }
}

export function redoEdit(state: EditState): EditState {
  const next = state.redo[state.redo.length - 1]
  if (next === undefined) return state
  return { ...next, undo: [...state.undo, { edits: state.edits, sizes: state.sizes }], redo: state.redo.slice(0, -1) }
}

/** The value that writes a cell back to what the file holds (its formula, else its value). */
function originalValue(book: Workbook, sheet: WorkbookSheet, row: number, col: number): CellValue {
  const formula = originalFormulaAt(sheet, row, col)
  if (formula !== null) return { t: 'f', v: formula }
  const cell = originalOf(sheet, row, col)
  if (cell === null || cell === undefined || cell === '') return { t: 'empty' }
  if (cell instanceof Date) return { t: 'n', v: dateToExcelSerial(cell, book.date1904) }
  if (typeof cell === 'number') return { t: 'n', v: cell }
  if (typeof cell === 'boolean') return { t: 'b', v: cell }
  return { t: 's', v: cell }
}

/**
 * What was done since `base` to reach `now` (both over `book`), as a list that can be applied to a later version of the file (TODO 1559: edits
 * made while the saved file is read again). A cell of `base` that is no longer listed (undone, or typed back) gets the value `book` holds; a
 * size that went back gets the file's size, and is left out when the file gives none.
 */
export function changesSince(book: Workbook, base: EditSnapshot, now: EditSnapshot): EditSnapshot {
  const before = editIndex(base.edits)
  const after = editIndex(now.edits)
  const edits = now.edits.filter((edit) => JSON.stringify(before.get(cellKey(edit.sheet, edit.ref))?.value) !== JSON.stringify(edit.value))
  for (const old of base.edits) {
    const sheet = book.sheets.find((s) => s.path === old.sheet)
    const at = parseRef(old.ref)
    if (after.has(cellKey(old.sheet, old.ref)) || sheet === undefined || at === null) continue
    edits.push({ sheet: old.sheet, ref: old.ref, value: originalValue(book, sheet, at.row, at.col) })
  }
  const sizes = now.sizes.filter((size) => sizeAt(base.sizes, size.sheet, size.axis, size.index)?.size !== size.size)
  for (const old of base.sizes) {
    const sheet = book.sheets.find((s) => s.path === old.sheet)
    if (sheet === undefined || sizeAt(now.sizes, old.sheet, old.axis, old.index) !== undefined) continue
    const size = fileSizeOf(sheet, old.axis, old.index)
    if (size !== null) sizes.push({ ...old, size })
  }
  return { edits, sizes }
}

/** Puts `changes` (from `changesSince`) on top of `state` as one undo step each for cells and sizes, dropping what `book` cannot write. */
export function applyChanges(book: Workbook, state: EditState, changes: EditSnapshot): EditState {
  const batch: BatchEdit[] = []
  for (const edit of usableEdits(book, changes.edits)) {
    const sheet = book.sheets.find((s) => s.path === edit.sheet)
    const at = parseRef(edit.ref)
    if (sheet === undefined || at === null) continue
    batch.push({ edit, original: originalOf(sheet, at.row, at.col), originalFormula: originalFormulaAt(sheet, at.row, at.col) })
  }
  let next = applyEdits(state, batch, book.date1904)
  for (const size of usableSizes(book, changes.sizes)) {
    const sheet = book.sheets.find((s) => s.path === size.sheet)
    if (sheet !== undefined) next = applySize(next, sheet, size)
  }
  return next
}

// ---- Column widths and row heights (TODO 1396) ----

/** The size the file gives (characters for a column, points for a row), or null. */
export function fileSizeOf(sheet: WorkbookSheet, axis: SizeAxis, index: number): number | null {
  return axis === 'col' ? fileColumnWidth(sheet.layout, index) : fileRowHeight(sheet.layout, index)
}

/** The size change of that column / row (undefined if none). */
export function sizeAt(sizes: readonly SizeEdit[], sheetPath: string, axis: SizeAxis, index: number): SizeEdit | undefined {
  return sizes.find((s) => s.sheet === sheetPath && s.axis === axis && s.index === index)
}

/**
 * Apply one width / height change as one undo step. Going back to the file's size leaves the list (so resizing back is not "unsaved").
 * Returns `state` itself when nothing changes.
 */
export function applySize(state: EditState, sheet: WorkbookSheet, size: SizeEdit): EditState {
  const known = sizeAt(state.sizes, size.sheet, size.axis, size.index)
  const reverts = fileSizeOf(sheet, size.axis, size.index) === size.size
  if (known === undefined && reverts) return state
  if (known !== undefined && known.size === size.size) return state
  const next = reverts ? state.sizes.filter((s) => s !== known) : collapseSizeEdits([...state.sizes, size])
  return pushStep(state, { edits: state.edits, sizes: next })
}

/** The width of a column in pixels (the change, else the file's `<col>`), or null for the sheet's default. `mdw` = `maxDigitWidth` of the workbook. */
export function columnPx(sheet: WorkbookSheet, sizes: readonly SizeEdit[], col: number, mdw?: number): number | null {
  const width = sizeAt(sizes, sheet.path, 'col', col)?.size ?? fileColumnWidth(sheet.layout, col)
  return width === null ? null : columnWidthToPx(width, mdw)
}

/** The displayed height of a row in pixels (the change, else the file's custom height), or null for the natural height. */
export function rowPx(sheet: WorkbookSheet, sizes: readonly SizeEdit[], row: number): number | null {
  const height = sizeAt(sizes, sheet.path, 'row', row)?.size ?? fileRowHeight(sheet.layout, row)
  return height === null ? null : rowHeightToPx(height)
}

/** Narrow restored size changes to the ones this workbook can write (unknown sheets and locked columns / rows are dropped). */
export function usableSizes(book: Workbook, sizes: readonly SizeEdit[]): SizeEdit[] {
  return sizes.filter((size) => {
    const sheet = book.sheets.find((s) => s.path === size.sheet)
    return sheet !== undefined && sizeLockOf(book.signature, sheet.layout, size.axis, size.index) === null
  })
}

/**
 * The edits of a list by `cellKey`, built once per list (the lists are never changed in place — every change makes a new array — so the array is the key).
 * Review of TODO 1396: a per-cell search made a paste over many edits quadratic, and the same for drawing a window of cells.
 */
const editIndexes = new WeakMap<readonly CellEdit[], ReadonlyMap<string, CellEdit>>()

function editIndex(edits: readonly CellEdit[]): ReadonlyMap<string, CellEdit> {
  let index = editIndexes.get(edits)
  if (index === undefined) {
    const built = new Map<string, CellEdit>()
    for (const edit of edits) built.set(cellKey(edit.sheet, edit.ref), edit)
    index = built
    editIndexes.set(edits, index)
  }
  return index
}

/** The current edit of that cell (undefined if none). */
export function editAt(edits: readonly CellEdit[], sheetPath: string, ref: string): CellEdit | undefined {
  return editIndex(edits).get(cellKey(sheetPath, ref))
}

/** The table with the edits overlaid on the sheet's values (the original table is not changed). */
export function displayRows(sheet: WorkbookSheet, edits: readonly CellEdit[], date1904: boolean): SheetCell[][] {
  const mine = edits.filter((e) => e.sheet === sheet.path)
  if (mine.length === 0) return sheet.rows
  const rows: SheetCell[][] = sheet.rows.slice()
  // Each touched row is copied once (copying it per edit was quadratic for a long row of edits).
  const copied = new Set<number>()
  for (const edit of mine) {
    const at = parseRef(edit.ref)
    if (at === null) continue
    while (rows.length <= at.row) rows.push([])
    let row = rows[at.row] ?? []
    if (!copied.has(at.row)) {
      row = row.slice()
      rows[at.row] = row
      copied.add(at.row)
    }
    while (row.length <= at.col) row.push(null)
    row[at.col] = displayValue(edit.value, originalOf(sheet, at.row, at.col), date1904)
  }
  return rows
}

/**
 * Narrow a restored draft (from the host's table) to only the edits this workbook can write. Edits for unknown sheets or for cells with a reason to refuse are dropped
 * (e.g. a restore after the file was changed outside). If anything was dropped, the caller resends the draft.
 */
export function usableEdits(book: Workbook, edits: readonly CellEdit[]): CellEdit[] {
  return edits.filter((edit) => {
    const sheet = book.sheets.find((s) => s.path === edit.sheet)
    const at = parseRef(edit.ref)
    if (sheet === undefined || at === null || cellLockOf(book, sheet.facts, at.row, at.col) !== null) return false
    if (edit.value.t !== 'f') return true
    // A formula must reference only sheets of this workbook (e.g. a restore after a sheet was renamed outside).
    const checked = normalizeFormulaInput(edit.value.v)
    return checked.ok && !unknownSheetIn(checked.sheets, book.sheetNames)
  })
}

export interface RestoredDraft {
  readonly state: EditState
  /** Send the draft back (some of it could not be used here, so the host's copy is narrowed to what this workbook can write). */
  readonly resend: boolean
  /** The draft could not be read at all (a newer version's form, or damaged). It is not resent, so the host keeps it. */
  readonly unreadable: boolean
}

/**
 * The draft restored from the host's table -> the edit state. Edits / sizes this workbook cannot write are dropped and the narrowed draft is resent.
 * **A draft that does not parse is never overwritten** (review of TODO 1396: resending the empty draft erased a newer version's edits as a whole).
 */
export function restoreDraft(book: Workbook, draft: string | null, editable: boolean): RestoredDraft {
  if (draft === null || draft === '') return { state: EMPTY_EDIT_STATE, resend: false, unreadable: false }
  const parsed = parseCellDraft(draft)
  if (parsed === null) return { state: EMPTY_EDIT_STATE, resend: false, unreadable: true }
  const edits = editable ? usableEdits(book, parsed.edits) : []
  const sizes = editable ? usableSizes(book, parsed.sizes) : []
  return { state: { edits, sizes, undo: [], redo: [] }, resend: serializeCellDraft({ edits, sizes }) !== draft, unreadable: false }
}

/** The formula cells of the whole workbook (material for the stale-value mark). Built only once when the workbook is read. */
export function formulaCellsOf(book: Workbook): FormulaCell[] {
  const out: FormulaCell[] = []
  for (const sheet of book.sheets) {
    for (const [key, formula] of sheet.facts.formulas) {
      const [row, col] = key.split(',').map(Number)
      if (row === undefined || col === undefined) continue
      out.push({ sheet: sheet.name, row, col, refs: formula.refs, opaque: formula.opaque })
    }
  }
  return out
}

/**
 * The keys (`formulaCellKey`) of formula cells with stale values: formula cells that depend (directly or indirectly) on an edit, and the cells rewritten
 * into formulas themselves (they hold no value). A cell rewritten from a formula into a value is excluded (it is no longer a formula).
 */
export function staleKeys(book: Workbook, formulas: readonly FormulaCell[], edits: readonly CellEdit[]): Set<string> {
  const changed: ChangedCell[] = []
  const edited: { key: string; formula: boolean }[] = []
  for (const edit of edits) {
    const sheet = book.sheets.find((s) => s.path === edit.sheet)
    const at = parseRef(edit.ref)
    if (sheet === undefined || at === null) continue
    changed.push({ sheet: sheet.name, row: at.row, col: at.col })
    edited.push({ key: formulaCellKey(sheet.name, at.row, at.col), formula: edit.value.t === 'f' })
  }
  const stale = staleFormulaCells(formulas, changed)
  for (const item of edited) {
    if (item.formula) stale.add(item.key)
    else stale.delete(item.key)
  }
  return stale
}

/** Whether it is a formula cell in the file with no cached value (not calculated). A cell with an edit is not considered (the edit mark wins). */
export function isUncomputed(sheet: WorkbookSheet, edits: readonly CellEdit[], row: number, col: number): boolean {
  if (editAt(edits, sheet.path, formatRef(row, col)) !== undefined) return false
  return sheet.facts.formulas.get(cellPosKey(row, col))?.computed === false
}

export function isStale(stale: ReadonlySet<string>, sheet: WorkbookSheet, row: number, col: number): boolean {
  return stale.has(formulaCellKey(sheet.name, row, col))
}

/** The formula shown in the formula bar (formula cells only, in the on-screen form). A child of a shared formula has no formula (null). */
export function formulaTextAt(sheet: WorkbookSheet, row: number, col: number): string | null {
  const text = sheet.facts.formulas.get(cellPosKey(row, col))?.text ?? null
  return text === null ? null : displayFormula(text)
}

// ---- The gate for writing a cell (TODO 1396: typing, the formula bar, paste and clearing a range share it) ----

/** Why a cell cannot take a text: its lock (`cellLockOf`) or the interpretation of the input (`parseCellInput`, including the formula checks). */
export type CellRefusal = CellLockReason | Extract<CellInputResult, { ok: false }>['reason']

export type CellCheck =
  | { readonly ok: true; readonly batch: BatchEdit | null }
  | { readonly ok: false; readonly reason: CellRefusal }

/**
 * **The one gate for writing a text into a cell.** The refusal reasons of the cell (the same rule main re-checks before writing) and the interpretation of the
 * input (a number, a date in a date cell, text, or a formula through the allow-list of functions of TODO 1212 stage 2). `batch: null` means nothing to write
 * (the same text as now — so the string `123` is not turned into a number by committing it untouched).
 * `unchangedFirst` (paste / clear) skips an unchanged cell before its lock is looked at, so clearing a range over the empty inside of a merge is not refused;
 * typing (`false`) shows the lock even then, as before.
 */
export function checkCellInput(
  book: Workbook,
  sheet: WorkbookSheet,
  edits: readonly CellEdit[],
  row: number,
  col: number,
  text: string,
  unchangedFirst: boolean,
  shownRows: readonly (readonly SheetCell[])[] | null = null
): CellCheck {
  const unchanged = text === inputTextAt(sheet, edits, row, col, book.date1904)
  if (unchangedFirst && unchanged) return { ok: true, batch: null }
  const lock = cellLockOf(book, sheet.facts, row, col)
  if (lock !== null) return { ok: false, reason: lock }
  if (unchanged) return { ok: true, batch: null }
  const shown = (shownRows ?? displayRows(sheet, edits, book.date1904))[row]?.[col] ?? null
  const original = originalOf(sheet, row, col)
  const parsed = parseCellInput(text, {
    date: original instanceof Date || shown instanceof Date,
    date1904: book.date1904,
    sheetNames: book.sheetNames
  })
  if (!parsed.ok) return { ok: false, reason: parsed.reason }
  return {
    ok: true,
    batch: { edit: { sheet: sheet.path, ref: formatRef(row, col), value: parsed.value }, original, originalFormula: originalFormulaAt(sheet, row, col) }
  }
}

export type BlockPlan =
  | { readonly ok: true; readonly batch: readonly BatchEdit[] }
  | { readonly ok: false; readonly row: number; readonly col: number; readonly reason: CellRefusal }

/**
 * A block of texts written from `at` (a paste, or clearing a range) — **all or nothing**: every cell goes through `checkCellInput`, and the first refused cell
 * stops the whole block (nothing of it is applied). The caller applies `batch` with `applyEdits` as one undo step.
 */
export function planBlock(
  book: Workbook,
  sheet: WorkbookSheet,
  edits: readonly CellEdit[],
  at: { readonly row: number; readonly col: number },
  texts: readonly (readonly string[])[]
): BlockPlan {
  const batch: BatchEdit[] = []
  // The table with the edits overlaid is built once for the whole block (not once per cell).
  const shownRows = displayRows(sheet, edits, book.date1904)
  for (let r = 0; r < texts.length; r++) {
    const line = texts[r] ?? []
    for (let c = 0; c < line.length; c++) {
      const row = at.row + r
      const col = at.col + c
      const checked = checkCellInput(book, sheet, edits, row, col, line[c] ?? '', true, shownRows)
      if (!checked.ok) return { ok: false, row, col, reason: checked.reason }
      if (checked.batch !== null) batch.push(checked.batch)
    }
  }
  return { ok: true, batch }
}
