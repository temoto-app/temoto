/**
 * Cell ranges of a table and the tab-separated text that goes through the clipboard (TODO 1396). Pure functions without the DOM
 * (`test/sheet-range.test.ts` calls them directly). The drawing of the range (one rectangle over the cells) is the viewer's.
 *
 * - **Copy** gives TSV the way Excel puts a range on `text/plain`: cells separated by a tab, rows by a newline, and a cell containing a tab, a newline or
 *   a `"` is wrapped in `"` with `"` doubled. Excel, Numbers and Google Sheets read it back as the same cells.
 * - **Paste** reads TSV with the same lenient reader as the `.tsv` table (`csv.ts`): quoted fields may hold tabs and newlines, CRLF / LF / CR all end a row,
 *   and the newline after the last row (Excel always adds one) does not make an extra row. Rows may have different lengths (only the given fields are written).
 */
import { parseDelimited } from './csv.js'
import { clipSelectionText } from './selection.js'
import { formatCell, type SheetCell, type SheetRows } from './sheet.js'

export interface CellPoint {
  readonly row: number
  readonly col: number
}

/** A rectangle of cells, both ends inclusive, 0-based (`r1 <= r2`, `c1 <= c2`). */
export interface CellRect {
  readonly r1: number
  readonly c1: number
  readonly r2: number
  readonly c2: number
}

/** The rectangle spanned by two corners (in any order). */
export function rectOf(a: CellPoint, b: CellPoint): CellRect {
  return { r1: Math.min(a.row, b.row), c1: Math.min(a.col, b.col), r2: Math.max(a.row, b.row), c2: Math.max(a.col, b.col) }
}

export function rectCellCount(rect: CellRect): number {
  return (rect.r2 - rect.r1 + 1) * (rect.c2 - rect.c1 + 1)
}

export function isSingleCell(rect: CellRect): boolean {
  return rect.r1 === rect.r2 && rect.c1 === rect.c2
}

/** Clamp a rectangle to the drawn window (null if nothing of it is drawn). */
export function clipRect(rect: CellRect, rows: number, columns: number): CellRect | null {
  if (rect.r1 >= rows || rect.c1 >= columns || rows <= 0 || columns <= 0) return null
  return { r1: rect.r1, c1: rect.c1, r2: Math.min(rect.r2, rows - 1), c2: Math.min(rect.c2, columns - 1) }
}

/** One field of TSV: wrapped in quotes only when it holds a tab, a newline or a quote (as Excel writes it). */
export function tsvField(text: string): string {
  return /[\t\n\r"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** The cells of a rectangle as TSV (rows joined by `\n`, no newline after the last row). Cells past the data are empty fields. */
export function rangeToTsv(rows: SheetRows, rect: CellRect, format: (cell: SheetCell) => string = formatCell): string {
  const lines: string[] = []
  for (let r = rect.r1; r <= rect.r2; r++) {
    const row = rows[r] ?? []
    const fields: string[] = []
    for (let c = rect.c1; c <= rect.c2; c++) fields.push(tsvField(format(row[c])))
    lines.push(fields.join('\t'))
  }
  return lines.join('\n')
}

/** Upper bound on the characters of pasted text (so a huge clipboard does not freeze the iframe while it is read). */
export const MAX_PASTE_CHARS = 4 * 1024 * 1024

export type PastedTsv =
  | { readonly ok: true; readonly rows: readonly (readonly string[])[]; readonly width: number }
  | { readonly ok: false; readonly reason: 'tooLarge' }

/**
 * Pasted text -> rows of fields. `tooLarge` when the text or the cell count is over the bounds (nothing is pasted then).
 * An empty clipboard gives no rows.
 */
export function parsePastedTsv(text: string, maxCells: number): PastedTsv {
  if (text.length > MAX_PASTE_CHARS) return { ok: false, reason: 'tooLarge' }
  const rows = parseDelimited(text, '\t').rows
  let cells = 0
  let width = 0
  for (const row of rows) {
    cells += row.length
    if (row.length > width) width = row.length
  }
  if (cells > maxCells) return { ok: false, reason: 'tooLarge' }
  return { ok: true, rows, width }
}

/**
 * Bounds on the range reported as the selection (item 97: it rides into the agent's context). A bigger range is reported as its address on the first line
 * and the TSV of its first cells (review of TODO 1396: a whole-sheet range was rebuilt and sent in full on every redraw). Copy is not bounded by these.
 */
export const MAX_REPORTED_CELLS = 1_000
export const MAX_REPORTED_CHARS = 4_000

export interface ReportedRange {
  readonly text: string
  /** True when only the address and the first part of the range are in `text`. */
  readonly truncated: boolean
}

/**
 * The text reported for a range: the TSV when it fits the bounds, else `label` (e.g. `A1:Z5000`), a newline and the TSV of the first rows that fit
 * (the rows are cut first, then the characters). Only the cells that end up in the text are formatted.
 */
export function reportedRangeText(
  rows: SheetRows,
  rect: CellRect,
  label: string,
  format: (cell: SheetCell) => string = formatCell
): ReportedRange {
  const width = rect.c2 - rect.c1 + 1
  const fitsCells = rectCellCount(rect) <= MAX_REPORTED_CELLS
  const head: CellRect = fitsCells
    ? rect
    : {
        r1: rect.r1,
        c1: rect.c1,
        r2: rect.r1 + Math.max(0, Math.floor(MAX_REPORTED_CELLS / width) - 1),
        c2: width > MAX_REPORTED_CELLS ? rect.c1 + MAX_REPORTED_CELLS - 1 : rect.c2
      }
  const tsv = rangeToTsv(rows, head, format)
  if (fitsCells && tsv.length <= MAX_REPORTED_CHARS) return { text: tsv, truncated: false }
  return { text: `${label}\n${clipSelectionText(tsv, MAX_REPORTED_CHARS).text}`, truncated: true }
}
