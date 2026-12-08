// @vitest-environment jsdom
/**
 * Review of TODO 1396: a draft with column widths / row heights read by the build before them (0.115.x — the build `hold` can go back to).
 * That build's code cannot be changed, so its draft parser and serializer are **copied here as they were** (`git show bb2bc325:src/shared/xlsx-cells.ts`,
 * `parseCellEdits` / `serializeCellEdits` / `collapseCellEdits` / `isCellValue` / `isSheetPart`; the helpers they call — `normalizeFormulaInput`,
 * `parseRef`, `formatRef`, `cellKey` — are imported, they have not changed since), and so are the lines of its viewer that restore a draft
 * (`showXlsx` of `plugins/aios.office/viewer/main.ts` at the same commit).
 *
 * What is fixed: the old build keeps the cell edits of a new draft (the widths are lost, which is allowed), resends a draft that still holds them,
 * and its save writes exactly what it writes for the same cells in its own draft form (nothing broken). The model is not called.
 */
import { describe, expect, it } from 'vitest'
import { readWorkbook } from '../plugins/aios.office/viewer/workbook.js'
import { usableEdits } from '../plugins/aios.office/viewer/cell-edit.js'
import { applyCellEdits } from '../src/main/capability/xlsx-cells-write.js'
import {
  MAX_CELL_EDITS,
  MAX_CELL_TEXT,
  cellKey,
  formatRef,
  normalizeFormulaInput,
  parseRef,
  type CellEdit,
  type CellValue
} from '../src/shared/xlsx-cells.js'
import { LEGACY_CELL_DRAFT_SIZES_FORMAT, serializeCellDraft, type SizeEdit } from '../src/shared/xlsx-sizes.js'
import { makeXlsx } from './helpers/xlsx.js'

// ---- The draft reader / writer of 0.115.3 (bb2bc325), copied as they were ----

const V0115_FORMAT = 'aios.xlsx-cells/1'
const V0115_MAX_PART_PATH = 512

function v0115IsCellValue(value: unknown): value is CellValue {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  switch (record.t) {
    case 'n':
      return typeof record.v === 'number' && Number.isFinite(record.v)
    case 's':
      return typeof record.v === 'string' && record.v.length <= MAX_CELL_TEXT
    case 'b':
      return typeof record.v === 'boolean'
    case 'f': {
      if (typeof record.v !== 'string') return false
      const checked = normalizeFormulaInput(record.v)
      return checked.ok && checked.formula === record.v
    }
    case 'empty':
      return true
    default:
      return false
  }
}

function v0115IsSheetPart(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= V0115_MAX_PART_PATH &&
    value.endsWith('.xml') &&
    !value.startsWith('/') &&
    // eslint-disable-next-line no-control-regex -- the copied check rejects control characters
    !/[\u0000-\u001f\\]/.test(value) &&
    !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  )
}

function v0115CollapseCellEdits(edits: readonly CellEdit[]): CellEdit[] {
  const order: string[] = []
  const last = new Map<string, CellEdit>()
  for (const edit of edits) {
    const key = cellKey(edit.sheet, edit.ref)
    if (!last.has(key)) order.push(key)
    last.set(key, edit)
  }
  return order.map((key) => last.get(key) as CellEdit)
}

function v0115SerializeCellEdits(edits: readonly CellEdit[]): string {
  const collapsed = v0115CollapseCellEdits(edits)
  if (collapsed.length === 0) return ''
  return JSON.stringify({
    format: V0115_FORMAT,
    edits: collapsed.map((edit) => ({ sheet: edit.sheet, ref: edit.ref, value: edit.value }))
  })
}

function v0115ParseCellEdits(text: string): CellEdit[] | null {
  if (text === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  if (record.format !== V0115_FORMAT || !Array.isArray(record.edits)) return null
  const edits: CellEdit[] = []
  for (const item of record.edits as unknown[]) {
    if (typeof item !== 'object' || item === null) return null
    const edit = item as Record<string, unknown>
    if (!v0115IsSheetPart(edit.sheet) || typeof edit.ref !== 'string' || !v0115IsCellValue(edit.value)) return null
    const at = parseRef(edit.ref)
    if (at === null || edit.ref.includes('$')) return null
    edits.push({ sheet: edit.sheet, ref: formatRef(at.row, at.col), value: edit.value })
  }
  const collapsed = v0115CollapseCellEdits(edits)
  if (collapsed.length > MAX_CELL_EDITS) return null
  return collapsed
}

/** The restore step of the 0.115.3 viewer (`showXlsx`): the edits it keeps and the draft it sends back (null = sends nothing). */
function v0115ViewerRestore(book: ReturnType<typeof readWorkbook>, draft: string): { edits: CellEdit[]; resent: string | null } {
  const parsed = v0115ParseCellEdits(draft) ?? []
  const usable = usableEdits(book, parsed)
  return { edits: usable, resent: draft !== '' && v0115SerializeCellEdits(usable) !== draft ? v0115SerializeCellEdits(usable) : null }
}

// ---- The cases ----

const S1 = 'xl/worksheets/sheet1.xml'
const FILE = Buffer.from(
  makeXlsx({
    sheets: [
      {
        name: 'Data',
        body: '<cols><col min="2" max="2" width="12" customWidth="1"/></cols><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row></sheetData>'
      }
    ]
  })
)
const edits: CellEdit[] = [
  { sheet: S1, ref: 'A1', value: { t: 'n', v: 10 } },
  { sheet: S1, ref: 'C2', value: { t: 'f', v: 'SUM(A1:B1)' } }
]
const sizes: SizeEdit[] = [
  { sheet: S1, axis: 'col', index: 1, size: 20 },
  { sheet: S1, axis: 'row', index: 0, size: 30 }
]

describe('a draft with widths read by 0.115.x (the build hold goes back to)', () => {
  const draft = serializeCellDraft({ edits, sizes })
  const book = readWorkbook(FILE)

  it('its parser keeps the cell edits (the widths are dropped)', () => {
    expect(v0115ParseCellEdits(draft)).toEqual(edits)
  })

  it('its viewer keeps the edits and resends a draft that still holds them', () => {
    const restored = v0115ViewerRestore(book, draft)
    expect(restored.edits).toEqual(edits)
    expect(restored.resent).not.toBeNull()
    expect(v0115ParseCellEdits(restored.resent ?? '')).toEqual(edits)
    // The resent draft is the plain cell draft, which this build reads back without sizes.
    expect(restored.resent).toBe(serializeCellDraft({ edits, sizes: [] }))
  })

  it('its save writes exactly what it writes for the same cells in its own draft (no broken file)', async () => {
    const fromNew = v0115ParseCellEdits(draft)
    const fromOld = v0115ParseCellEdits(v0115SerializeCellEdits(edits))
    expect(fromNew).toEqual(fromOld)
    const written = await applyCellEdits(FILE, fromNew ?? [])
    expect(written.equals(await applyCellEdits(FILE, fromOld ?? []))).toBe(true)
    const reread = readWorkbook(written)
    expect(reread.sheets[0]?.rows[0]?.[0]).toBe(10)
  })

  it('a draft with only widths reads as no edits there (its save leaves the file as it is)', async () => {
    const only = serializeCellDraft({ edits: [], sizes })
    expect(v0115ParseCellEdits(only)).toEqual([])
    expect((await applyCellEdits(FILE, [])).equals(FILE)).toBe(true)
  })

  it('the first form of 1396 (format /2) was not readable there — the reason the form changed', () => {
    const legacy = JSON.stringify({ format: LEGACY_CELL_DRAFT_SIZES_FORMAT, edits, sizes })
    expect(v0115ParseCellEdits(legacy)).toBeNull()
    // Its viewer took that as "no edits" and resent the empty draft: the edits were erased.
    expect(v0115ViewerRestore(book, legacy)).toEqual({ edits: [], resent: '' })
  })
})
