/**
 * The drawn `.xlsx` sheet (TODO 1502, ARCHITECTURE 7.4.9): the values of `WorkbookSheet.rows` with the looks of the file. The table of `.csv` / `.tsv`
 * stays the plain one of `_shared/sheet-view.ts`.
 *
 * - Only what is seen is in the DOM: a hidden row has no `<tr>`, and a hidden column and the inside of a merge have no `<td>` (the visible top-left cell of a
 *   merge has the spans). So **the place of an element in the DOM is not its row or column**: use `SheetTable.rows`, `frozenCells` and `data-row` / `data-col`.
 * - The layout is fixed (`<colgroup>` with the file's widths), so a text never widens its column. A text wider than its cell is drawn over the empty cells
 *   beside it, as Excel does; the inner box is cut where the next value starts. A number that does not fit loses decimals (`General`) or becomes `####`
 *   (the real text stays in the DOM for the search, and in the tooltip).
 * - The file is untrusted, and bounds on counts multiply: the work of one drawing has bounds of its own (`DrawBudget`). What is past a bound is drawn plainer
 *   (no conditional look, a shorter text), never not at all.
 * - Styles come only from the checked values of `styles.ts`. Cells that look the same share one generated class (`SheetTable.style`; an inline style on every
 *   cell made the style recalculation of a wide sheet about twice as slow). The sheet is white in both themes (`--sheet-*` in `viewer.css`).
 */
import { MAX_COLUMNS, type CellRange } from '@shared/xlsx-cells.js'
import { rowHeightToPx, type ColSpec, type SheetLayout } from '@shared/xlsx-sizes.js'
import { columnLabel, formatCell, type SheetCell, type SheetRows, type SheetWindow } from '../../_shared/sheet.js'
import { cancelSheetResize, resizeHandle, wireResize, type SheetSizing } from '../../_shared/sheet-view.js'
import { comparable, type ReadValue } from './cond-format.js'
import { MAX_CELL_TEXT, formatValue, generalText, isGeneralCode } from './number-format.js'
import {
  DEFAULT_LOOK,
  digitRatio,
  edgeCss,
  fontFamily,
  formatCodeOf,
  maxDigitWidth,
  type BookStyles,
  type CellLook,
  type Edge,
  type FontLook,
  type PartialLook,
  type TableLook,
  type TablePart
} from './styles.js'
import { cellPosKey, dateToExcelSerial, type SheetFormat, type TableArea, type WorkbookSheet } from './workbook.js'

/** Width in pixels of a one-line text in a CSS font. */
export type MeasureText = (text: string, font: string) => number

export interface SheetTableOptions {
  readonly rows: SheetRows
  readonly view: SheetWindow
  readonly sheet: WorkbookSheet
  readonly styles: BookStyles
  readonly date1904: boolean
  /** The display language is Japanese (the system date format follows it). */
  readonly ja: boolean
  /** The width / height the user or the file chose, null = the default. */
  readonly sizing: SheetSizing
  /** The cell being typed into: nothing is drawn over it. */
  readonly editing: { readonly row: number; readonly col: number } | null
  /** Called for every visible cell, with the position of the value it shows (the top-left of a merge). */
  readonly decorate: (td: HTMLTableCellElement, row: number, col: number) => void
  readonly measure?: MeasureText
}

/** Where the columns are and what is frozen, in pixels from the left of the table (sizes known before the layout). */
export interface SheetGeometry {
  readonly headWidth: number
  /** Left edge of each drawn column, and the right edge of the last one at the end. */
  readonly columnX: readonly number[]
  readonly frozenRows: number
  readonly frozenColumns: number
}

export interface SheetTable {
  readonly table: HTMLTableElement
  /** The rules of the generated classes. Attach it next to the table. */
  readonly style: HTMLStyleElement
  readonly geometry: SheetGeometry
  /** The drawn rows (hidden ones are missing). */
  readonly rows: ReadonlyMap<number, HTMLTableRowElement>
  /** The cells of the frozen rows / columns. */
  readonly frozenCells: readonly { readonly td: HTMLTableCellElement; readonly row: number; readonly col: number }[]
}

// ---- Bounds on the work of one drawing ----

/** Bounds for a hostile file; an ordinary sheet stays far below all of them. Each is spent in the order the cells are drawn, so a redraw gives the same. */
class DrawBudget {
  /** Conditional rules looked at, one per rule and cell (`cond-format.ts` keeps each of them cheap). */
  conditions = 500_000
  /** Columns walked over to find where a text may run. */
  spill = 1_000_000
  /** Characters put into the table. Past it a long text is cut to `SHORT_TEXT`. */
  characters = 4_000_000
}

/** A cell never has more than this many conditional looks at once (the strongest ones). */
const MAX_MATCHED_RULES = 16
/** Characters of a cell drawn when `DrawBudget.characters` is spent. */
const SHORT_TEXT = 256
/** A longer text is measured by its first characters (this also keeps the keys of the measuring cache short). */
const MEASURED_TEXT = 1_000

// ---- Hidden rows and columns, merges ----

export function isRowHidden(format: SheetFormat, row: number): boolean {
  return format.hiddenRows.has(row) || (format.zeroHeight && !format.listedRows.has(row))
}

/** 0-based hidden columns of the sheet as a test (`<col hidden>`, or a width of 0, which is how some writers hide one). */
export function hiddenColumns(sheet: WorkbookSheet): (col: number) => boolean {
  const at = columnSpecs(sheet)
  return (col) => {
    const attrs = at(col)?.attrs
    const hidden = attrs?.get('hidden')
    return hidden === '1' || hidden === 'true' || parseFloat(attrs?.get('width') ?? '') === 0
  }
}

const specTables = new WeakMap<SheetLayout, (col: number) => ColSpec | undefined>()

/** The `<col>` of a column by a table made once per sheet (a search per column is quadratic in a file with a `<col>` for each of 16,384 columns). */
export function columnSpecs(sheet: WorkbookSheet): (col: number) => ColSpec | undefined {
  const { layout } = sheet
  const known = specTables.get(layout)
  if (known !== undefined) return known
  const table = new Int32Array(layout.cols.length === 0 ? 0 : MAX_COLUMNS)
  // Overlapping ranges are not valid; the first one wins, and the filling stops after a few times the sheet's width.
  let budget = MAX_COLUMNS * 8
  for (let i = 0; i < layout.cols.length && budget > 0; i++) {
    const spec = layout.cols[i]
    if (spec === undefined) continue
    for (let c = spec.min - 1; c < spec.max && budget > 0; c++, budget--) if (table[c] === 0) table[c] = i + 1
  }
  const at = (col: number): ColSpec | undefined => layout.cols[(table[col] ?? 0) - 1]
  specTables.set(layout, at)
  return at
}

/** The merge a cell is in (null if none). */
export function mergeAt(merges: readonly CellRange[], row: number, col: number): CellRange | null {
  return merges.find((m) => row >= m.r1 && row <= m.r2 && col >= m.c1 && col <= m.c2) ?? null
}

/** The visible cell that shows (row, col): itself, or the first visible cell of its merge. null when every cell of it is hidden. */
export function displayCell(sheet: WorkbookSheet, row: number, col: number): { row: number; col: number } | null {
  const range = mergeAt(sheet.facts.merges, row, col) ?? { r1: row, c1: col, r2: row, c2: col }
  const hiddenColumn = hiddenColumns(sheet)
  let r = range.r1
  while (r <= range.r2 && isRowHidden(sheet.format, r)) r++
  let c = range.c1
  while (c <= range.c2 && hiddenColumn(c)) c++
  return r > range.r2 || c > range.c2 ? null : { row: r, col: c }
}

/**
 * The cell to select for (row, col) inside `extent`: the top-left of the merge it is in, and **always one that is seen**. A hidden row / column moves on to the
 * next visible one, or back to the last one. null when no cell of the sheet is visible.
 */
export function nearestShown(sheet: WorkbookSheet, row: number, col: number, extent: { rows: number; columns: number }): { row: number; col: number } | null {
  const near = (from: number, count: number, hidden: (i: number) => boolean): number | null => {
    const start = Math.max(0, Math.min(from, count - 1))
    for (let i = start; i < count; i++) if (!hidden(i)) return i
    for (let i = start - 1; i >= 0; i--) if (!hidden(i)) return i
    return null
  }
  const clamped = { row: Math.max(0, Math.min(row, extent.rows - 1)), col: Math.max(0, Math.min(col, extent.columns - 1)) }
  const at =
    displayCell(sheet, clamped.row, clamped.col) ??
    ((): { row: number; col: number } | null => {
      const r = near(clamped.row, extent.rows, (i) => isRowHidden(sheet.format, i))
      const c = near(clamped.col, extent.columns, hiddenColumns(sheet))
      return r === null || c === null ? null : { row: r, col: c }
    })()
  if (at === null) return null
  const merge = mergeAt(sheet.facts.merges, at.row, at.col)
  return merge === null ? at : { row: merge.r1, col: merge.c1 }
}

/** A range grown until no merge sticks out of it (as Excel selects). */
export function growOverMerges(merges: readonly CellRange[], range: CellRange): CellRange {
  let { r1, c1, r2, c2 } = range
  // Merges do not overlap in a valid file, so a few passes settle it; the work is bounded for one where they chain.
  const passes = Math.min(100, Math.max(2, Math.ceil(5_000_000 / Math.max(1, merges.length))))
  for (let pass = 0, changed = true; changed && pass < passes; pass++) {
    changed = false
    for (const m of merges) {
      if (m.r1 > r2 || m.r2 < r1 || m.c1 > c2 || m.c2 < c1) continue
      if (m.r1 >= r1 && m.r2 <= r2 && m.c1 >= c1 && m.c2 <= c2) continue
      r1 = Math.min(r1, m.r1)
      c1 = Math.min(c1, m.c1)
      r2 = Math.max(r2, m.r2)
      c2 = Math.max(c2, m.c2)
      changed = true
    }
  }
  return { r1, c1, r2, c2 }
}

/**
 * How many rows to draw so that `want` rows that are not hidden are among them (a filtered sheet may hide thousands: without this the table would look
 * empty until "show more" was pressed many times). Passing over a hidden row costs nothing in the DOM.
 */
export function rowsToShow(format: SheetFormat, from: number, want: number, total: number): number {
  let row = from
  for (let shown = 0; row < total && shown < want; row++) if (!isRowHidden(format, row)) shown++
  return row
}

/** Upper bound on the cells looked at for merges in one drawing (overlapping merges in a hostile file). */
const MAX_MERGED_CELLS = 400_000

interface MergeCell {
  readonly range: CellRange
  /** The visible cell that shows the merge. */
  readonly shows: boolean
  readonly rowSpan: number
  readonly colSpan: number
}

function mergeCells(merges: readonly CellRange[], view: SheetWindow, hiddenRow: (r: number) => boolean, hiddenCol: (c: number) => boolean): Map<number, MergeCell> {
  const out = new Map<number, MergeCell>()
  let budget = MAX_MERGED_CELLS
  for (const range of merges) {
    if (range.r1 >= view.shownRows || range.c1 >= view.shownColumns) continue
    const r2 = Math.min(range.r2, view.shownRows - 1)
    const c2 = Math.min(range.c2, view.shownColumns - 1)
    budget -= (r2 - range.r1 + 1) * (c2 - range.c1 + 1)
    if (budget < 0) break
    const rows: number[] = []
    for (let r = range.r1; r <= r2; r++) if (!hiddenRow(r)) rows.push(r)
    const cols: number[] = []
    for (let c = range.c1; c <= c2; c++) if (!hiddenCol(c)) cols.push(c)
    // Overlapping merges are not valid: the first one keeps its cells.
    if (rows.some((r) => cols.some((c) => out.has(r * 16_384 + c)))) continue
    for (const r of rows) {
      for (const c of cols) {
        out.set(r * 16_384 + c, { range, shows: r === rows[0] && c === cols[0], rowSpan: rows.length, colSpan: cols.length })
      }
    }
  }
  return out
}

// ---- Looks: the cell's own, the table style, the conditional formats ----

/** A color a conditional format or a table gives wins over the default text color, but `null` borders etc. stay. */
function withPartial(look: CellLook, part: PartialLook, edges: Partial<Record<'left' | 'right' | 'top' | 'bottom', Edge>>): CellLook {
  return {
    ...look,
    fill: part.fill ?? look.fill,
    font: {
      ...look.font,
      color: part.fontColor ?? look.font.color,
      bold: part.bold ?? look.font.bold,
      italic: part.italic ?? look.font.italic,
      underline: part.underline === undefined ? look.font.underline : part.underline,
      strike: part.strike ?? look.font.strike
    },
    borders: { ...look.borders, ...edges }
  }
}

interface TablePlace {
  readonly area: TableArea
  readonly look: TableLook
}

/** The parts of the table style that apply to a cell, weakest first, with the edges of each part's region. */
function tableParts(area: TableArea, row: number, col: number, stripe: number): readonly [TablePart, { top: boolean; bottom: boolean; left: boolean; right: boolean }][] {
  const { r1, c1, r2, c2 } = area.range
  const first = col === c1
  const last = col === c2
  const row1 = { top: true, bottom: true, left: first, right: last }
  const out: [TablePart, { top: boolean; bottom: boolean; left: boolean; right: boolean }][] = [
    ['wholeTable', { top: row === r1, bottom: row === r2, left: first, right: last }]
  ]
  if (row < r1 + area.headerRows) return [...out, ['headerRow', row1]]
  if (row > r2 - area.totalRows) return [...out, ['totalRow', row1]]
  const column = { top: row === r1 + area.headerRows, bottom: row === r2 - area.totalRows, left: true, right: true }
  if (area.columnStripes) out.push([(col - c1) % 2 === 0 ? 'firstColumnStripe' : 'secondColumnStripe', column])
  if (area.rowStripes) out.push([stripe % 2 === 0 ? 'firstRowStripe' : 'secondRowStripe', row1])
  if (area.firstColumn && first) out.push(['firstColumn', column])
  if (area.lastColumn && last) out.push(['lastColumn', column])
  return out
}

/** Resolves the look of cells. The same combination gives the same object, so its CSS is built once. */
class LookResolver {
  private readonly memo = new Map<string, CellLook>()
  private readonly tables: readonly TablePlace[]
  private readonly normal: FontLook
  private readonly columnSpec: (col: number) => ColSpec | undefined

  constructor(
    private readonly options: SheetTableOptions,
    private readonly read: ReadValue,
    private readonly budget: DrawBudget,
    /** How many visible rows are before each drawn row (stripes count visible rows only). */
    private readonly visibleBefore: Int32Array
  ) {
    const { sheet, styles } = options
    this.normal = styles.looks[0]?.font ?? DEFAULT_LOOK.font
    this.columnSpec = columnSpecs(sheet)
    this.tables = sheet.format.tables.flatMap((area) => {
      const look = styles.tableLook(area.style)
      return look === null ? [] : [{ area, look }]
    })
  }

  private stripeOf(area: TableArea, row: number): number {
    return (this.visibleBefore[row] ?? 0) - (this.visibleBefore[area.range.r1 + area.headerRows] ?? 0)
  }

  /** The tables and rules that touch a row, each rule with only its ranges there (looked up once per row). */
  rowContext(row: number): { tables: readonly TablePlace[]; rules: readonly { readonly index: number; readonly ranges: readonly CellRange[] }[] } {
    const rules: { index: number; ranges: CellRange[] }[] = []
    const { conditions } = this.options.sheet.format
    conditions.forEach((rule, index) => {
      const ranges = rule.ranges.filter((r) => row >= r.r1 && row <= r.r2)
      if (ranges.length > 0) rules.push({ index, ranges })
    })
    return { tables: this.tables.filter(({ area }) => row >= area.range.r1 && row <= area.range.r2), rules }
  }

  look(row: number, col: number, context: ReturnType<LookResolver['rowContext']>): CellLook {
    const { sheet, styles } = this.options
    const own = sheet.format.cellStyles[row]?.[col] ?? sheet.format.rowStyles.get(row) ?? Number(this.columnSpec(col)?.attrs.get('style') ?? '0')
    const base = styles.looks[own] ?? styles.looks[0] ?? DEFAULT_LOOK
    const place = context.tables.find(({ area }) => col >= area.range.c1 && col <= area.range.c2)
    const matched: number[] = []
    // The cell is read once, before its rules.
    const value = context.rules.length === 0 ? null : this.read(row, col)
    for (const { index, ranges } of context.rules) {
      if (this.budget.conditions-- <= 0 || matched.length >= MAX_MATCHED_RULES) break
      if (!ranges.some((r) => col >= r.c1 && col <= r.c2)) continue
      const rule = sheet.format.conditions[index]
      if (rule === undefined || !rule.test(value, row, col, this.read)) continue
      matched.push(index)
      if (rule.stop) break
    }
    if (place === undefined && matched.length === 0) return base
    const parts = place === undefined ? [] : tableParts(place.area, row, col, place.area.rowStripes ? this.stripeOf(place.area, row) : 0)
    const key = `${own}|${place === undefined ? '' : this.tables.indexOf(place)}|${parts.map(([p, e]) => `${p}${Number(e.top)}${Number(e.bottom)}${Number(e.left)}${Number(e.right)}`).join()}|${matched.join()}`
    const known = this.memo.get(key)
    if (known !== undefined) return known
    let look = place === undefined ? base : this.underTable(base, place.look, parts)
    // The strongest rule is applied last.
    for (const i of matched.reverse()) {
      const part = sheet.format.conditions[i]?.look ?? {}
      const { left, right, top, bottom } = part.borders ?? {}
      look = withPartial(look, part, { ...(left && { left }), ...(right && { right }), ...(top && { top }), ...(bottom && { bottom }) })
    }
    this.memo.set(key, look)
    return look
  }

  /** The table style shows where the cell has nothing of its own (its font counts as its own only where it differs from the default font). */
  private underTable(base: CellLook, table: TableLook, parts: ReturnType<typeof tableParts>): CellLook {
    let look: CellLook = { ...DEFAULT_LOOK, font: { ...DEFAULT_LOOK.font, color: null } }
    for (const [name, edge] of parts) {
      const part = table[name]
      if (part === undefined) continue
      const b = part.borders ?? {}
      const pick = (at: boolean, outer: Edge | undefined, inner: Edge | undefined): Edge | undefined => (at ? outer : inner)
      const edges = {
        left: pick(edge.left, b.left, b.vertical),
        right: pick(edge.right, b.right, b.vertical),
        top: pick(edge.top, b.top, b.horizontal),
        bottom: pick(edge.bottom, b.bottom, b.horizontal)
      }
      look = withPartial(look, part, Object.fromEntries(Object.entries(edges).filter(([, e]) => e !== undefined)))
    }
    const { font, borders } = base
    return {
      ...base,
      fill: base.fill ?? look.fill,
      font: {
        ...font,
        color: font.color !== this.normal.color ? font.color : (look.font.color ?? font.color),
        bold: font.bold || look.font.bold,
        italic: font.italic || look.font.italic
      },
      borders: {
        left: borders.left ?? look.borders.left,
        right: borders.right ?? look.borders.right,
        top: borders.top ?? look.borders.top,
        bottom: borders.bottom ?? look.borders.bottom
      }
    }
  }
}

// ---- Text ----

/** Points -> CSS pixels (96 dpi). */
function fontPx(font: FontLook): number {
  return Math.round(((font.size * 4) / 3) * 100) / 100
}

/** Line height of a line of text over its font size. */
const LINE = 1.2

/** Padding of a cell on each side, and the grid line on its right. */
const PAD = 2
const GRID = 1

function cssFont(font: FontLook): string {
  return `${font.italic ? 'italic ' : ''}${font.bold ? 'bold ' : ''}${fontPx(font)}px ${fontFamily(font.name)}`
}

/** A rough width without a layout engine: used where there is no canvas (tests), and to skip measuring texts that surely fit. */
function estimateWidth(text: string, px: number, digit: number): number {
  let em = 0
  for (const ch of text) {
    if (/[0-9]/.test(ch)) em += digit
    else if (/[.,:;'|! ilI]/.test(ch)) em += 0.27
    else em += ch.charCodeAt(0) < 0x2000 ? 0.55 : 1
  }
  return em * px
}

/** A `MeasureText` with a canvas (one per page) and a bounded memory of what it measured. */
export function createMeasure(doc: Document): MeasureText {
  let context: CanvasRenderingContext2D | null = null
  try {
    context = doc.createElement('canvas').getContext('2d')
  } catch {
    // No canvas (jsdom): the estimate below.
  }
  const known = new Map<string, Map<string, number>>()
  let size = 0
  let characters = 0
  return (text, font) => {
    if (context === null) return estimateWidth(text, Number(/([\d.]+)px/.exec(font)?.[1] ?? '13'), 0.55)
    let widths = known.get(font)
    if (widths === undefined) known.set(font, (widths = new Map()))
    let width = widths.get(text)
    if (width === undefined) {
      context.font = font
      width = context.measureText(text).width
      characters += text.length
      if (++size > 100_000 || characters > 4_000_000) {
        known.clear()
        known.set(font, (widths = new Map()))
        size = 0
        characters = 0
      }
      widths.set(text, width)
    }
    return width
  }
}

const ERROR_TEXT = /^#(?:DIV\/0!|N\/A|NAME\?|NULL!|NUM!|REF!|VALUE!|SPILL!|CALC!|GETTING_DATA)$/

interface CellText {
  readonly text: string
  readonly kind: 'text' | 'number' | 'center'
  /** The number behind a `General` cell (it can be shown with fewer decimals). */
  readonly general: number | null
  readonly color: string | null
}

/** What a cell shows: its value in its number format, or as before (`formatCell`) when the format is not understood. */
export function cellText(cell: SheetCell, look: CellLook, date1904: boolean, ja: boolean): CellText {
  if (cell === null || cell === undefined || cell === '') return { text: '', kind: 'text', general: null, color: null }
  if (typeof cell === 'boolean' || (typeof cell === 'string' && ERROR_TEXT.test(cell))) {
    return { text: formatCell(cell), kind: 'center', general: null, color: null }
  }
  const code = formatCodeOf(look, ja)
  if (typeof cell === 'string') {
    const shown = code === null || isGeneralCode(code) || code === '@' ? null : formatValue(code, cell, { date1904, ja })
    return { text: shown?.text ?? cell, kind: 'text', general: null, color: shown?.color ?? null }
  }
  if (typeof cell === 'number' && code !== null && isGeneralCode(code)) {
    return { text: Number.isFinite(cell) ? generalText(cell, 11) : String(cell), kind: 'number', general: cell, color: null }
  }
  const value = cell instanceof Date ? dateToExcelSerial(cell, date1904) : cell
  const shown = code === null ? null : formatValue(code, value, { date1904, ja })
  return { text: shown?.text ?? formatCell(cell), kind: 'number', general: null, color: shown?.color ?? null }
}

/**
 * `cellText` of numbers and dates by look and value: a sheet is drawn again on every edit, with the same objects. Forgotten as a whole when it grows too
 * big. **Never keyed by a text of the file**: long texts of one length can share a hash, and every lookup would then compare them in full.
 */
let textMemo = { key: '', entries: 0, characters: 0, looks: new Map<CellLook, Map<number | Date, CellText>>() }

function cachedCellText(cell: SheetCell, look: CellLook, date1904: boolean, ja: boolean): CellText {
  if (typeof cell !== 'number' && !(cell instanceof Date)) return cellText(cell, look, date1904, ja)
  const key = `${date1904}${ja}`
  if (textMemo.key !== key || textMemo.entries > 200_000 || textMemo.characters > 8_000_000) textMemo = { key, entries: 0, characters: 0, looks: new Map() }
  let texts = textMemo.looks.get(look)
  if (texts === undefined) textMemo.looks.set(look, (texts = new Map()))
  let text = texts.get(cell)
  if (text === undefined) {
    texts.set(cell, (text = cellText(cell, look, date1904, ja)))
    textMemo.entries++
    textMemo.characters += text.text.length
  }
  return text
}

// ---- Drawing ----

function lookCss(look: CellLook, normal: FontLook): string {
  const { font } = look
  let out = ''
  if (font.name !== normal.name) out += `font-family:${fontFamily(font.name)};`
  if (font.size !== normal.size) out += `font-size:${fontPx(font)}px;`
  if (font.bold !== normal.bold) out += `font-weight:${font.bold ? 700 : 400};`
  if (font.italic !== normal.italic) out += `font-style:${font.italic ? 'italic' : 'normal'};`
  if (font.color !== null) out += `color:${font.color};`
  if (font.underline !== null || font.strike) {
    out += `text-decoration:${font.underline === null ? '' : 'underline '}${font.strike ? 'line-through ' : ''}${font.underline === 'double' ? 'double' : 'solid'};`
  }
  if (look.fill !== null) out += `background-color:${look.fill};`
  if (look.align.vertical !== 'bottom') out += `vertical-align:${look.align.vertical};`
  return out
}

function heavier(a: Edge | null, b: Edge | null): Edge | null {
  return a === null ? b : b === null || b.width <= a.width ? a : b
}

/** The sheet's table. Attach it, then call `freezeSheet` (the heights of frozen rows are known only after the layout). */
export function renderStyledTable(doc: Document, options: SheetTableOptions): SheetTable {
  // The table a drag was following is about to be replaced.
  cancelSheetResize()
  const { rows, view, sheet, styles, date1904, ja, sizing, editing, decorate } = options
  const { format, facts } = sheet
  const budget = new DrawBudget()
  const measureText = options.measure ?? estimateMeasure
  const measure: MeasureText = (text, font) =>
    text.length <= MEASURED_TEXT ? measureText(text, font) : (measureText(text.slice(0, MEASURED_TEXT), font) * text.length) / MEASURED_TEXT
  const normal = styles.looks[0]?.font ?? DEFAULT_LOOK.font
  const mdw = maxDigitWidth(normal)
  const colHidden = hiddenColumns(sheet)
  const hiddenCols = Array.from({ length: view.shownColumns }, (_, c) => colHidden(c))
  const defaultWidth = defaultColumnPx(format, mdw)
  const widthOf = (c: number): number => (c < view.shownColumns ? (widths[c] ?? 0) : colHidden(c) ? 0 : (sizing.columnWidth(c) ?? defaultWidth))
  const widths = hiddenCols.map((hidden, c) => (hidden ? 0 : (sizing.columnWidth(c) ?? defaultWidth)))
  const headWidth = Math.max(32, String(view.shownRows).length * 8 + 14)
  const columnX: number[] = [headWidth]
  for (const width of widths) columnX.push((columnX[columnX.length - 1] ?? 0) + width)
  const hiddenRow = (r: number): boolean => isRowHidden(format, r)
  const merged = mergeCells(facts.merges, view, hiddenRow, (c) => hiddenCols[c] === true)
  const frozenRows = format.frozenRows < view.extent.rows ? Math.min(format.frozenRows, view.shownRows) : 0
  const frozenColumns = format.frozenColumns < view.extent.columns ? Math.min(format.frozenColumns, view.shownColumns) : 0

  const lastFrozen = hiddenCols.findLastIndex((hidden, c) => !hidden && c < frozenColumns)
  const freezeClass = (c: number): string => (c >= lastFrozen ? 'office-freeze-col office-freeze-edge' : 'office-freeze-col')

  const read: ReadValue = (row, col) => comparable(rows[row]?.[col], (date) => dateToExcelSerial(date, date1904))
  const visibleRows: number[] = []
  const visibleBefore = new Int32Array(view.shownRows)
  for (let r = 0; r < view.shownRows; r++) {
    visibleBefore[r] = visibleRows.length
    if (!hiddenRow(r)) visibleRows.push(r)
  }
  const visibleCols: number[] = []
  for (let c = 0; c < view.shownColumns; c++) if (hiddenCols[c] !== true) visibleCols.push(c)
  const resolver = new LookResolver(options, read, budget, visibleBefore)
  const cssOf = new Map<CellLook, string>()
  /** Declarations -> generated class. */
  const classes = new Map<string, string>()

  const table = doc.createElement('table')
  table.className = `office-sheet office-xlsx${format.showGridLines ? '' : ' office-no-grid'}`
  table.style.cssText = `font-family:${fontFamily(normal.name)};font-size:${fontPx(normal)}px;font-weight:${normal.bold ? 700 : 400};font-style:${normal.italic ? 'italic' : 'normal'};`
  table.style.width = `${columnX[columnX.length - 1] ?? headWidth}px`

  const group = doc.createElement('colgroup')
  const colElements: (HTMLElement | null)[] = []
  const headCol = doc.createElement('col')
  headCol.style.width = `${headWidth}px`
  group.append(headCol)
  widths.forEach((width, c) => {
    if (hiddenCols[c] === true) {
      colElements.push(null)
      return
    }
    const col = doc.createElement('col')
    col.style.width = `${width}px`
    colElements.push(col)
    group.append(col)
  })
  table.append(group)

  const head = doc.createElement('thead')
  const headRow = doc.createElement('tr')
  const corner = doc.createElement('th')
  corner.className = 'office-corner'
  headRow.append(corner)
  for (const c of visibleCols) {
    const th = doc.createElement('th')
    th.textContent = columnLabel(c)
    th.dataset.col = String(c)
    if (c < frozenColumns) {
      th.className = freezeClass(c)
      th.style.left = `${columnX[c] ?? 0}px`
    }
    if (sizing.onResize !== undefined) th.append(resizeHandle(doc, 'col'))
    headRow.append(th)
  }
  head.append(headRow)
  table.append(head)

  const rowHeight = (r: number): { px: number; fixed: boolean } => {
    const chosen = sizing.rowHeight(r)
    if (chosen !== null) return { px: chosen, fixed: true }
    const ht = format.rowHeights.get(r)
    if (ht !== undefined) return { px: rowHeightToPx(ht), fixed: true }
    return { px: format.defaultRowHeight === null ? 20 : rowHeightToPx(format.defaultRowHeight), fixed: false }
  }

  const lookRow = (r: number | undefined): CellLook[] => {
    if (r === undefined) return []
    const context = resolver.rowContext(r)
    const looks: CellLook[] = []
    for (const c of visibleCols) looks[c] = resolver.look(r, c, context)
    return looks
  }
  const nextCol = new Map<number, number>()
  visibleCols.forEach((c, i) => nextCol.set(c, visibleCols[i + 1] ?? -1))

  /** Whether another cell's text may be drawn over this one. */
  const free = (r: number, c: number): boolean => {
    const cell = rows[r]?.[c]
    return (
      (cell === null || cell === undefined || cell === '') &&
      !merged.has(r * 16_384 + c) &&
      !(editing !== null && editing.row === r && editing.col === c) &&
      !facts.formulas.has(cellPosKey(r, c))
    )
  }

  const body = doc.createElement('tbody')
  let looks = lookRow(visibleRows[0])
  const drawnRows = new Map<number, HTMLTableRowElement>()
  const frozenCells: { td: HTMLTableCellElement; row: number; col: number }[] = []
  let shownIndex = 0
  for (const r of visibleRows) {
    const tr = doc.createElement('tr')
    const th = doc.createElement('th')
    th.textContent = String(r + 1)
    th.dataset.row = String(r)
    tr.append(th)
    drawnRows.set(r, tr)
    shownIndex++
    const below = lookRow(visibleRows[shownIndex])
    if (sizing.onResize !== undefined) th.append(resizeHandle(doc, 'row'))
    const height = rowHeight(r)
    tr.style.height = `${height.px}px`
    if (r < frozenRows) tr.className = `office-freeze-row${visibleRows[shownIndex] === undefined || (visibleRows[shownIndex] ?? 0) >= frozenRows ? ' office-freeze-last' : ''}`

    /** Columns whose right grid line is covered by a text drawn over it. */
    const covered = new Set<number>()
    const cells: { td: HTMLTableCellElement; css: string; c: number; last: number; look: CellLook; span: MergeCell | undefined }[] = []
    for (const c of visibleCols) {
      const span = merged.get(r * 16_384 + c)
      if (span !== undefined && !span.shows) continue
      const td = doc.createElement('td')
      tr.append(td)
      if (r < frozenRows || c < frozenColumns) frozenCells.push({ td, row: r, col: c })
      // The visible cell of a merge shows the value and the look of its top-left cell.
      const at = span === undefined ? { row: r, col: c } : { row: span.range.r1, col: span.range.c1 }
      const look = span === undefined || (at.row === r && at.col === c) ? (looks[c] ?? DEFAULT_LOOK) : resolver.look(at.row, at.col, resolver.rowContext(at.row))
      let width = widths[c] ?? 0
      let last = c
      if (span !== undefined) {
        if (span.rowSpan > 1) td.rowSpan = span.rowSpan
        if (span.colSpan > 1) td.colSpan = span.colSpan
        last = Math.min(span.range.c2, view.shownColumns - 1)
        width = (columnX[last + 1] ?? 0) - (columnX[c] ?? 0)
      }
      let css = cssOf.get(look)
      if (css === undefined) cssOf.set(look, (css = lookCss(look, normal)))
      const clip = height.fixed && (span === undefined || span.rowSpan === 1) ? height.px : null
      const color = drawText(td, at.row, at.col, c, last, look, width, span !== undefined, clip, covered)
      if (color !== null) css += `color:${color};`
      if (c < frozenColumns) {
        td.className += ` ${freezeClass(last)}`
        css += `left:${columnX[c] ?? 0}px;`
      }
      cells.push({ td, css, c, last, look, span })
      decorate(td, at.row, at.col)
    }
    // The borders come last: the texts of the row decide which grid lines are covered. Each cell draws its right and bottom lines.
    for (const { td, css, c, last, look, span } of cells) {
      const next = nextCol.get(span === undefined ? c : visibleCols.findLast((v) => v <= last) ?? c) ?? -1
      const rightLook = span === undefined || last === c ? look : (looks[last] ?? look)
      const beside = next < 0 ? undefined : looks[next]
      const right = heavier(rightLook.borders.right, beside?.borders.left ?? null)
      let bottomLook = look
      let under: CellLook | undefined = below[c]
      if (span !== undefined && span.rowSpan > 1) {
        const lastRow = visibleRows.findLast((v) => v <= span.range.r2) ?? r
        bottomLook = resolver.look(lastRow, span.range.c1, resolver.rowContext(lastRow))
        const after = visibleRows[shownIndex - 1 + span.rowSpan]
        under = after === undefined ? undefined : resolver.look(after, c, resolver.rowContext(after))
      }
      const bottom = heavier(bottomLook.borders.bottom, under?.borders.top ?? null)
      let line = ''
      if (right !== null) line += `border-right:${edgeCss(right)};`
      else if (look.fill !== null || (beside !== undefined && beside.fill !== null) || covered.has(last)) line += 'border-right-color:transparent;'
      if (bottom !== null) line += `border-bottom:${edgeCss(bottom)};`
      else if (look.fill !== null || (under !== undefined && under.fill !== null)) line += 'border-bottom-color:transparent;'
      if (c === visibleCols[0] && look.borders.left !== null) line += `border-left:${edgeCss(look.borders.left)};`
      if (r === visibleRows[0] && look.borders.top !== null) line += `border-top:${edgeCss(look.borders.top)};`
      const declarations = css + line
      if (declarations === '') continue
      let name = classes.get(declarations)
      if (name === undefined) classes.set(declarations, (name = `x${classes.size}`))
      td.classList.add(name)
    }
    body.append(tr)
    looks = below
  }
  table.append(body)
  const style = doc.createElement('style')
  // The table's classes are repeated so that these win over the general rules of the sheet in `viewer.css`.
  style.textContent = [...classes].map(([css, name]) => `.office-sheet.office-xlsx.office-xlsx td.${name}{${css}}`).join('\n')

  /**
   * Puts the text of a cell into its `<td>`: alignment, wrapping, and what happens when it is wider than the cell. Returns the color its number format gives.
   * `c`..`last` are the drawn columns of the cell (more than one in a merge); `clip` is the height of a row that may not grow.
   */
  function drawText(
    td: HTMLTableCellElement,
    row: number,
    col: number,
    c: number,
    last: number,
    look: CellLook,
    cellWidth: number,
    inMerge: boolean,
    clip: number | null,
    covered: Set<number>
  ): string | null {
    let shown = cachedCellText(rows[row]?.[col], look, date1904, ja)
    if (shown.text === '') return shown.color
    if (shown.text.length > SHORT_TEXT && budget.characters <= 0) shown = { ...shown, text: shown.text.slice(0, SHORT_TEXT) }
    else if (shown.text.length > MAX_CELL_TEXT) shown = { ...shown, text: shown.text.slice(0, MAX_CELL_TEXT) }
    budget.characters -= shown.text.length
    const { align, font } = look
    const px = fontPx(font)
    const wide = shown.kind === 'text'
    const wrap = align.wrap && wide
    const side = align.horizontal === null ? (shown.kind === 'number' ? 'right' : shown.kind === 'center' ? 'center' : 'left') : align.horizontal
    const h = side === 'right' ? 'right' : side === 'center' || side === 'centerContinuous' ? 'center' : 'left'
    if (h === 'right') td.classList.add('num')
    else if (h === 'center') td.classList.add('office-center')
    const indent = align.indent * (mdw + 2)
    let host: HTMLElement = td
    const inner = (className: string): HTMLElement => {
      const box = doc.createElement('div')
      box.className = className
      td.append(box)
      host = box
      return box
    }
    // A row with a height of its own does not grow with its text: cut it.
    const tall = clip !== null && (wrap || px * LINE + GRID > clip)
    if (wrap) {
      td.classList.add('office-wrap')
      if (indent > 0 || tall) {
        const box = inner('office-clip')
        if (tall) box.style.maxHeight = `${Math.max(1, (clip ?? 0) - GRID)}px`
        if (indent > 0) box.style[h === 'right' ? 'paddingRight' : 'paddingLeft'] = `${indent}px`
      }
      host.textContent = shown.text
      return shown.color
    }
    // Without wrapping, Excel shows the lines of a text one after another on one line.
    let text = wide ? shown.text.replace(/\r?\n/g, '') : shown.text
    // `centerContinuous`: centered over the empty cells after it that have the same alignment.
    let end = last
    if (side === 'centerContinuous' && !inMerge) {
      for (let k = c + 1; k < view.shownColumns && free(row, k); k++) {
        // A hidden column has no look (it is not drawn) and no width.
        if (hiddenCols[k] === true) continue
        if (looks[k]?.align.horizontal !== 'centerContinuous') break
        cellWidth += widths[k] ?? 0
        covered.add(end)
        end = k
      }
    }
    const inside = cellWidth - GRID
    const room = inside - 2 * PAD - (h === 'center' ? 0 : indent)
    const digit = digitRatio(font.name)
    const surelyFits = text.length * px * 1.05 <= room
    let width = surelyFits ? 0 : measure(text, cssFont(font))
    const spread = end !== last
    if (width <= room && indent === 0 && !tall && !spread) {
      td.textContent = text
      return shown.color
    }
    if (width === 0) width = measure(text, cssFont(font))
    if (width > room && (align.shrink || !wide)) {
      let scale = Math.max(0.1, room / width)
      let fits = align.shrink
      if (!fits) {
        // The font of the file may be missing here and its stand-in wider: judge by the file's font and draw slightly smaller.
        fits = estimateWidth(text, px, digit) <= room + 1 && scale >= 0.7
        if (!fits && shown.general !== null) {
          for (let chars = Math.min(11, Math.ceil(room / (digit * px)) + 1); chars > 0; chars--) {
            const shorter = generalText(shown.general, chars, true)
            const shorterWidth = shorter === null ? Infinity : measure(shorter, cssFont(font))
            if (shorter !== null && (shorterWidth <= room || estimateWidth(shorter, px, digit) <= room + 1)) {
              text = shorter
              scale = Math.min(1, room / shorterWidth)
              fits = true
              break
            }
          }
        }
      }
      if (fits) {
        td.title = text === shown.text ? '' : formatCell(rows[row]?.[col])
        if (scale < 1 || indent > 0) {
          const box = inner('office-shrunk')
          if (scale < 1) box.style.fontSize = `${Math.floor(px * scale * 100) / 100}px`
          if (indent > 0) box.style[h === 'right' ? 'paddingRight' : 'paddingLeft'] = `${indent}px`
        }
        host.textContent = text
        return shown.color
      }
      td.classList.add('office-hash')
      td.title = text
      td.textContent = text
      return shown.color
    }
    // Where the text starts, from the left edge of the cell.
    const from = h === 'left' ? PAD + indent : h === 'right' ? inside - PAD - indent - width : (inside - width) / 2
    let extendRight = 0
    let extendLeft = 0
    if (wide && !inMerge && !spread && side !== 'fill') {
      const needRight = from + width - inside
      const rowLength = rows[row]?.length ?? 0
      for (let k = last + 1, edge = last; needRight > extendRight && budget.spill-- > 0; k++) {
        if (k >= view.shownColumns && k >= rowLength) {
          extendRight = needRight
          break
        }
        if (!free(row, k)) break
        extendRight += widthOf(k)
        covered.add(edge)
        edge = k
      }
      for (let k = c - 1; k >= 0 && -from > extendLeft && budget.spill-- > 0 && free(row, k); k--) {
        extendLeft += widths[k] ?? 0
        covered.add(k)
      }
    }
    // Cut at the cell's own edge, starting at the left: no box is needed.
    if (width > room && h === 'left' && extendRight === 0 && indent === 0 && !tall && !spread) {
      td.classList.add('office-cut')
      td.textContent = text
      return shown.color
    }
    const boxLeft = -Math.min(extendLeft, Math.max(0, -from))
    const boxRight = inside + Math.min(extendRight, Math.max(0, from + width - inside + PAD))
    const cut = from < boxLeft || from + width > boxRight + 0.5
    const box = inner(cut || tall ? 'office-spill office-cut' : 'office-spill')
    box.style.width = `${Math.round(boxRight - boxLeft)}px`
    box.style.marginLeft = `${Math.round(boxLeft - PAD)}px`
    box.style.textIndent = `${Math.round(from - boxLeft)}px`
    if (tall) box.style.maxHeight = `${Math.max(1, (clip ?? 0) - GRID)}px`
    box.textContent = text
    return shown.color
  }

  if (sizing.onResize !== undefined) {
    wireResize(table, {
      ...sizing,
      applyColumn: (c, px) => {
        const col = colElements[c]
        if (col === null || col === undefined) return
        col.style.width = `${px}px`
        table.style.width = `${(columnX[columnX.length - 1] ?? 0) - (widths[c] ?? 0) + px}px`
      }
    })
  }
  return { table, style, geometry: { headWidth, columnX, frozenRows, frozenColumns }, rows: drawnRows, frozenCells }
}

const estimateMeasure: MeasureText = (text, font) => estimateWidth(text, Number(/([\d.]+)px/.exec(font)?.[1] ?? '13'), 0.55)

/** The width of a column the file says nothing about: `defaultColWidth`, else `baseColWidth` characters + padding, in steps of 8 px. */
export function defaultColumnPx(format: SheetFormat, mdw: number): number {
  if (format.defaultColumnWidth !== null) return Math.trunc(((256 * format.defaultColumnWidth + Math.trunc(128 / mdw)) / 256) * mdw)
  return Math.ceil((format.baseColumnWidth * mdw + 2 * Math.ceil(mdw / 4) + 1) / 8) * 8
}

/** The share of the visible area that frozen rows / columns may take. Above it nothing is frozen, or the rest could never be scrolled into view. */
const MAX_FROZEN_SHARE = 0.7

/**
 * Keeps the frozen rows / columns in view (after the table is attached, and again when the area changes size). Also tells the browser how much of the
 * area the headings cover, so that scrolling a cell or a search hit into view does not leave it under them.
 */
export function freezeSheet(scroll: HTMLElement, { table, geometry, rows }: SheetTable): { top: number; left: number } {
  const headHeight = table.tHead?.offsetHeight ?? 0
  let top = headHeight
  const tops: [HTMLElement, number][] = []
  for (let r = 0; r < geometry.frozenRows; r++) {
    const tr = rows.get(r)
    if (tr === undefined) continue
    tops.push([tr, top])
    top += tr.offsetHeight
  }
  const left = geometry.columnX[geometry.frozenColumns] ?? geometry.headWidth
  const rowsFit = geometry.frozenRows > 0 && top <= scroll.clientHeight * MAX_FROZEN_SHARE
  const colsFit = geometry.frozenColumns > 0 && left <= scroll.clientWidth * MAX_FROZEN_SHARE
  for (const [tr, y] of tops) tr.style.top = `${y}px`
  table.classList.toggle('office-frozen-rows', rowsFit)
  table.classList.toggle('office-frozen-cols', colsFit)
  const covered = { top: rowsFit ? top : headHeight, left: colsFit ? left : geometry.headWidth }
  scroll.style.scrollPadding = `${covered.top}px 0 0 ${covered.left}px`
  return covered
}
