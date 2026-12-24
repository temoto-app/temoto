/**
 * Column widths and row heights of `.xlsx` / `.xlsm` (TODO 1396, ARCHITECTURE 7.4.9.1). **Pure functions that depend on neither the DOM nor Node**, so the viewer
 * (`aios.office`) and main (`xlsx-cells-write.ts`) decide with the same rules.
 *
 * - **Draft**: the `/1` draft of `xlsx-cells.ts` grows an optional `sizes` field next to `edits` (same format name). The parser of the builds before
 *   TODO 1396 (0.115.x) reads `format` and `edits` only and ignores other fields, so a build the user goes back to (`hold`) keeps the cell edits and
 *   drops only the widths / heights (its viewer resends the draft without them; its main writes the cells as before). `test/xlsx-draft-compat.test.ts`
 *   runs a copy of that parser. A draft without sizes is byte-for-byte the `/1` draft it was before. `aios.xlsx-cells/2` (the first form of TODO 1396,
 *   which an older viewer read as "no edits" and cleared) is still read, never written.
 * - **Units** are the file's: a column width is in "characters" (the `width` of `<col>`, ECMA-376 18.3.1.13) and a row height in points (`ht` of `<row>`).
 *   The screen converts with the maximum digit width of the workbook's default font (TODO 1502; 7 px for Calibri 11 / Aptos Narrow 11 when not given)
 *   and 96 dpi. Only the viewer converts: the draft and main hold the file's units.
 * - **Refusal reasons** (`SizeLockReason`): hidden columns / rows, grouped (outline) columns / rows, a `<cols>` that cannot be rewritten safely, a protected sheet,
 *   a signed workbook. The viewer shows the reason before a drag ends; main re-checks before writing and refuses with `locked` without writing anything.
 */
import { CELL_EDITS_FORMAT, MAX_COLUMNS, MAX_ROWS, isSheetPart, parseEditItems, serializeCellEdits, type CellEdit } from './xlsx-cells.js'

/**
 * The format name the first form of TODO 1396 gave a draft with sizes (merged in wave 116, replaced in its review). Read only: drafts are written as `/1`
 * with a `sizes` field, which older builds read without losing the cell edits.
 */
export const LEGACY_CELL_DRAFT_SIZES_FORMAT = 'aios.xlsx-cells/2'

/** Upper bound on the number of size changes in one draft (after collapsing). */
export const MAX_SIZE_EDITS = 10_000

/** Column width bounds in characters (Excel's maximum is 255). A width must be a multiple of 1/256 (what `pxToColumnWidth` produces). */
export const MIN_COLUMN_WIDTH = 1
export const MAX_COLUMN_WIDTH = 255
/** Row height bounds in points (Excel's maximum is 409). A height must be a multiple of 0.25 pt. */
export const MIN_ROW_HEIGHT = 1
export const MAX_ROW_HEIGHT = 409

/** Maximum digit width in pixels of the default font (Calibri 11 and Aptos Narrow 11 are both 7 px at 96 dpi). */
export const MAX_DIGIT_WIDTH = 7

export type SizeAxis = 'col' | 'row'

/** One width / height change. `index` is 0-based. `size` is in the file's unit (characters for columns, points for rows). */
export interface SizeEdit {
  /** Path of the sheet part inside the zip (the same as `CellEdit.sheet`). */
  readonly sheet: string
  readonly axis: SizeAxis
  readonly index: number
  readonly size: number
}

/** The whole draft: cell edits and size changes. */
export interface CellDraft {
  readonly edits: readonly CellEdit[]
  readonly sizes: readonly SizeEdit[]
}

export const EMPTY_CELL_DRAFT: CellDraft = { edits: [], sizes: [] }

// ---- Units ----

/** Stored column width (characters) -> pixels (ECMA-376 18.3.1.13: Truncate(((256 * width + Truncate(128 / MDW)) / 256) * MDW)). */
export function columnWidthToPx(width: number, mdw = MAX_DIGIT_WIDTH): number {
  return Math.trunc(((256 * width + Math.trunc(128 / mdw)) / 256) * mdw)
}

/** Pixels -> stored column width (a multiple of 1/256, clamped to the bounds). `columnWidthToPx(pxToColumnWidth(px)) === px` inside the bounds. */
export function pxToColumnWidth(px: number, mdw = MAX_DIGIT_WIDTH): number {
  const width = Math.trunc((Math.round(px) * 256) / mdw) / 256
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width))
}

/** Row height (points) -> pixels at 96 dpi. */
export function rowHeightToPx(points: number): number {
  return Math.round((points * 4) / 3)
}

/** Pixels -> row height in points (a multiple of 0.75, clamped to the bounds). */
export function pxToRowHeight(px: number): number {
  return Math.min(MAX_ROW_HEIGHT, Math.max(MIN_ROW_HEIGHT, Math.round(px) * 0.75))
}

/** Whether a size is one this app writes (in bounds, and on the grid of the unit so that the decimal written to the file is short and exact). */
export function isValidSize(axis: SizeAxis, size: number): boolean {
  if (!Number.isFinite(size)) return false
  if (axis === 'col') return size >= MIN_COLUMN_WIDTH && size <= MAX_COLUMN_WIDTH && Number.isInteger(size * 256)
  return size >= MIN_ROW_HEIGHT && size <= MAX_ROW_HEIGHT && Number.isInteger(size * 4)
}

// ---- Draft ----

function sizeKey(size: Pick<SizeEdit, 'sheet' | 'axis' | 'index'>): string {
  return `${size.sheet}\n${size.axis}\n${size.index}`
}

/** Collapse changes of the same column / row (the last one wins; the order is the order first touched). */
export function collapseSizeEdits(sizes: readonly SizeEdit[]): SizeEdit[] {
  const order: string[] = []
  const last = new Map<string, SizeEdit>()
  for (const size of sizes) {
    const key = sizeKey(size)
    if (!last.has(key)) order.push(key)
    last.set(key, size)
  }
  return order.map((key) => last.get(key) as SizeEdit)
}

/**
 * Draft -> string. Without sizes it is exactly `serializeCellEdits` (format `/1`, empty when there is nothing). With sizes it is the same `/1` object with a
 * `sizes` field after `edits` (an older parser ignores the field and keeps the edits).
 */
export function serializeCellDraft(draft: CellDraft): string {
  const sizes = collapseSizeEdits(draft.sizes)
  if (sizes.length === 0) return serializeCellEdits(draft.edits)
  const edits = serializeCellEdits(draft.edits)
  return JSON.stringify({
    format: CELL_EDITS_FORMAT,
    edits: edits === '' ? [] : (JSON.parse(edits) as { edits: unknown[] }).edits,
    sizes: sizes.map((s) => ({ sheet: s.sheet, axis: s.axis, index: s.index, size: s.size }))
  })
}

function parseSizeItems(items: unknown): SizeEdit[] | null {
  if (!Array.isArray(items)) return null
  const sizes: SizeEdit[] = []
  for (const item of items as unknown[]) {
    if (typeof item !== 'object' || item === null) return null
    const record = item as Record<string, unknown>
    const axis = record.axis
    if (axis !== 'col' && axis !== 'row') return null
    if (!isSheetPart(record.sheet) || typeof record.index !== 'number' || typeof record.size !== 'number') return null
    const limit = axis === 'col' ? MAX_COLUMNS : MAX_ROWS
    if (!Number.isInteger(record.index) || record.index < 0 || record.index >= limit) return null
    if (!isValidSize(axis, record.size)) return null
    sizes.push({ sheet: record.sheet, axis, index: record.index, size: record.size })
  }
  const collapsed = collapseSizeEdits(sizes)
  return collapsed.length > MAX_SIZE_EDITS ? null : collapsed
}

/**
 * Draft string -> draft. **It comes from the renderer / viewer, so the whole shape is validated**: null if even one thing is wrong (nothing is written).
 * `/1` is the draft of TODO 1212 with an optional `sizes` field (TODO 1396); the legacy `/2` has the same fields.
 */
export function parseCellDraft(text: string): CellDraft | null {
  if (text === '') return EMPTY_CELL_DRAFT
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  if (record.format !== CELL_EDITS_FORMAT && record.format !== LEGACY_CELL_DRAFT_SIZES_FORMAT) return null
  const edits = parseEditItems(record.edits)
  const sizes = record.sizes === undefined ? [] : parseSizeItems(record.sizes)
  return edits === null || sizes === null ? null : { edits, sizes }
}

// ---- Refusal reasons ----

/** Reasons a column width / row height cannot be written. */
export type SizeLockReason =
  /** The sheet is protected. */
  | 'protected'
  /** A workbook with a document signature or a signed macro (the same as the cell edits). */
  | 'signed'
  | 'signedMacro'
  /** A hidden column / row (`hidden="1"`, or every row hidden by `<sheetFormatPr zeroHeight="1">`). Setting a size would not show it, and a drag on it is confusing. */
  | 'hidden'
  /** A grouped column / row (`outlineLevel` > 0 or `collapsed`). Splitting a group's `<col>` is avoided. */
  | 'outline'
  /** The sheet's `<cols>` is in a shape this app does not rewrite (several `<cols>`, ranges out of order or overlapping, a `<col>` with children or bad numbers). */
  | 'layout'

/** One `<col>` of the file (`min` / `max` are 1-based as written). `attrs` are the other attributes by their written name. */
export interface ColSpec {
  readonly min: number
  readonly max: number
  readonly attrs: ReadonlyMap<string, string>
}

/** The layout facts of one `<row>` that matter for a height change (rows without any of these are not recorded). */
export interface RowSpec {
  /** `ht` when `customHeight` is set (a height the author chose); null otherwise. */
  readonly height: number | null
  readonly hidden: boolean
  readonly outline: boolean
}

/** The layout facts of a sheet (read by the viewer with DOMParser and by main with its scanner, then judged here). */
export interface SheetLayout {
  readonly cols: readonly ColSpec[]
  /** The `<cols>` cannot be rewritten safely (`layout`). */
  readonly colsProblem: boolean
  /** 0-based row -> facts. */
  readonly rows: ReadonlyMap<number, RowSpec>
  /** `<sheetFormatPr zeroHeight="1">`: rows are hidden unless listed. */
  readonly zeroHeight: boolean
  readonly protectedSheet: boolean
}

export const EMPTY_SHEET_LAYOUT: SheetLayout = {
  cols: [],
  colsProblem: false,
  rows: new Map(),
  zeroHeight: false,
  protectedSheet: false
}

/** An OOXML boolean attribute. */
export function xmlFlag(value: string | null | undefined): boolean {
  return value === '1' || value === 'true'
}

function attrOf(attrs: ReadonlyMap<string, string>, name: string): string | null {
  return attrs.get(name) ?? null
}

/** Whether a `<col>` / `<row>` is part of a group (outline). */
export function isOutlined(attrs: ReadonlyMap<string, string>): boolean {
  const level = Number(attrOf(attrs, 'outlineLevel') ?? '0')
  return (Number.isFinite(level) && level > 0) || xmlFlag(attrOf(attrs, 'collapsed'))
}

/**
 * Builds a `ColSpec` from the written attributes. null if `min` / `max` are missing or out of range (the whole `<cols>` is then a `layout` problem).
 */
export function colSpecOf(attrs: ReadonlyMap<string, string>): ColSpec | null {
  const min = Number(attrOf(attrs, 'min'))
  const max = Number(attrOf(attrs, 'max'))
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > MAX_COLUMNS) return null
  const rest = new Map(attrs)
  rest.delete('min')
  rest.delete('max')
  return { min, max, attrs: rest }
}

/** Whether a list of `<col>` is in the shape the writer handles: ascending and not overlapping. */
export function colsInOrder(cols: readonly ColSpec[]): boolean {
  for (let i = 1; i < cols.length; i++) {
    const prev = cols[i - 1]
    const cur = cols[i]
    if (prev === undefined || cur === undefined || cur.min <= prev.max) return false
  }
  return true
}

/** The `<col>` covering a 0-based column (undefined if none). */
export function colSpecAt(cols: readonly ColSpec[], col: number): ColSpec | undefined {
  return cols.find((spec) => col + 1 >= spec.min && col + 1 <= spec.max)
}

/** The width the file gives a 0-based column (characters), or null (the sheet's default, shown with the automatic width). Hidden columns give null. */
export function fileColumnWidth(layout: SheetLayout, col: number): number | null {
  return columnSpecWidth(colSpecAt(layout.cols, col))
}

/** The width a `<col>` gives (characters), or null when there is none, it is hidden or it has no width. */
export function columnSpecWidth(spec: ColSpec | undefined): number | null {
  if (spec === undefined || xmlFlag(attrOf(spec.attrs, 'hidden'))) return null
  const width = Number(attrOf(spec.attrs, 'width') ?? 'NaN')
  return Number.isFinite(width) && width > 0 ? width : null
}

/** The height the file gives a 0-based row (points, only when `customHeight`), or null. Hidden rows give null. */
export function fileRowHeight(layout: SheetLayout, row: number): number | null {
  const spec = layout.rows.get(row)
  if (spec === undefined || spec.hidden) return null
  return spec.height
}

/** The reason a size cannot be written (null if it can). The same rule in the viewer and in main. */
export function sizeLockOf(
  signature: 'signed' | 'signedMacro' | null,
  layout: SheetLayout,
  axis: SizeAxis,
  index: number
): SizeLockReason | null {
  if (signature !== null) return signature
  if (layout.protectedSheet) return 'protected'
  if (axis === 'col') {
    if (layout.colsProblem) return 'layout'
    const spec = colSpecAt(layout.cols, index)
    if (spec === undefined) return null
    if (xmlFlag(attrOf(spec.attrs, 'hidden'))) return 'hidden'
    if (isOutlined(spec.attrs)) return 'outline'
    return null
  }
  if (layout.zeroHeight) return 'hidden'
  const spec = layout.rows.get(index)
  if (spec === undefined) return null
  if (spec.hidden) return 'hidden'
  if (spec.outline) return 'outline'
  return null
}
