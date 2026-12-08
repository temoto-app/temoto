// @vitest-environment jsdom
/**
 * TODO 1396: column widths and row heights of `.xlsx` / `.xlsm` — the shared rules (`src/shared/xlsx-sizes.ts`: units, the draft with sizes, refusal reasons),
 * the diff rewrite in main (`applyCellEdits` with sizes: only `<cols>` / `<row>` start tags change, every other part keeps its bytes) and the round trip
 * through the viewer's reader (`readWorkbook` reads the written widths back). The model is not called.
 */
import { describe, expect, it } from 'vitest'
import { readWorkbook } from '../plugins/aios.office/viewer/workbook.js'
import { applySize, columnPx, rowPx, undoEdit, EMPTY_EDIT_STATE } from '../plugins/aios.office/viewer/cell-edit.js'
import { applyCellEdits, XlsxCellsError } from '../src/main/capability/xlsx-cells-write.js'
import { readEntry, readZip } from '../src/main/capability/zip-rewrite.js'
import { makeXlsx } from './helpers/xlsx.js'
import { parseCellEdits, serializeCellEdits, type CellEdit } from '../src/shared/xlsx-cells.js'
import {
  EMPTY_SHEET_LAYOUT,
  LEGACY_CELL_DRAFT_SIZES_FORMAT,
  columnWidthToPx,
  fileColumnWidth,
  fileRowHeight,
  parseCellDraft,
  pxToColumnWidth,
  pxToRowHeight,
  rowHeightToPx,
  serializeCellDraft,
  sizeLockOf,
  type SheetLayout,
  type SizeEdit
} from '../src/shared/xlsx-sizes.js'

const S1 = 'xl/worksheets/sheet1.xml'
const col = (index: number, size: number, sheet = S1): SizeEdit => ({ sheet, axis: 'col', index, size })
const row = (index: number, size: number, sheet = S1): SizeEdit => ({ sheet, axis: 'row', index, size })

function rawLocalRecords(bytes: Buffer): Map<string, Buffer> {
  const zip = readZip(bytes)
  const out = new Map<string, Buffer>()
  for (const entry of zip.entries) {
    const start = entry.localOffset
    const nameLen = bytes.readUInt16LE(start + 26)
    const extraLen = bytes.readUInt16LE(start + 28)
    out.set(entry.name, bytes.subarray(start, start + 30 + nameLen + extraLen + entry.compressedSize))
  }
  return out
}

async function partText(bytes: Buffer, name: string): Promise<string> {
  const zip = readZip(bytes)
  const entry = zip.entries.find((e) => e.name === name)
  if (entry === undefined) throw new Error(`no ${name}`)
  return (await readEntry(zip, entry, 1 << 26)).toString('utf8')
}

function bookWith(body: string, parts: Record<string, string | Uint8Array> = {}): Buffer {
  return Buffer.from(
    makeXlsx({
      sheets: [{ name: 'Data', body }, { name: 'Two', body: '<sheetData/>' }],
      sharedStrings: ['Name'],
      parts: { 'xl/media/image1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), ...parts }
    })
  )
}

const BODY =
  '<dimension ref="A1:F3"/><sheetFormatPr defaultRowHeight="15"/>' +
  '<cols><col min="2" max="6" width="12" style="2" customWidth="1"/><col min="9" max="9" width="30" customWidth="1" bestFit="1"/></cols>' +
  '<sheetData>' +
  '<row r="1" spans="1:6" x14ac:dyDescent="0.25" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>2</v></c></row>' +
  '<row r="3" ht="30" customHeight="1"><c r="A3"><v>7</v></c></row>' +
  '</sheetData>'

async function rejectCode(file: Buffer, sizes: SizeEdit[], code: string, detail: string): Promise<void> {
  const err = await applyCellEdits(file, [], sizes).catch((e: unknown) => e)
  expect(err).toBeInstanceOf(XlsxCellsError)
  expect((err as XlsxCellsError).code).toBe(code)
  expect((err as XlsxCellsError).detail).toBe(detail)
}

describe('units (characters / points <-> pixels)', () => {
  it('the default column width 8.43 characters (stored 9.140625) is 64 px, and a row of 15 pt is 20 px', () => {
    expect(columnWidthToPx(9.140625)).toBe(64)
    expect(pxToColumnWidth(64)).toBe(9.140625)
    expect(rowHeightToPx(15)).toBe(20)
    expect(pxToRowHeight(20)).toBe(15)
  })

  it('pixels survive the trip through the file unit inside the bounds', () => {
    for (let px = 12; px <= 1785; px++) expect(columnWidthToPx(pxToColumnWidth(px))).toBe(px)
    for (let px = 12; px <= 545; px++) expect(rowHeightToPx(pxToRowHeight(px))).toBe(px)
  })

  it('clamps to Excel limits (255 characters, 409 pt)', () => {
    expect(pxToColumnWidth(5000)).toBe(255)
    expect(pxToRowHeight(5000)).toBe(409)
  })
})

describe('the draft with sizes', () => {
  const edits: CellEdit[] = [{ sheet: S1, ref: 'A1', value: { t: 'n', v: 1 } }]

  it('without sizes it is exactly the cell-only draft (format /1)', () => {
    expect(serializeCellDraft({ edits, sizes: [] })).toBe(serializeCellEdits(edits))
    expect(serializeCellDraft({ edits: [], sizes: [] })).toBe('')
  })

  it('with sizes it stays format /1 with a sizes field and reads back; the cell-only reader keeps the edits', () => {
    const text = serializeCellDraft({ edits, sizes: [col(3, 20), row(0, 22.5), col(3, 21)] })
    expect(JSON.parse(text).format).toBe('aios.xlsx-cells/1')
    expect(parseCellDraft(text)).toEqual({ edits, sizes: [col(3, 21), row(0, 22.5)] })
    // Review of TODO 1396: the reader of TODO 1212 (older builds) reads the cells and ignores the sizes, instead of losing the edits.
    expect(parseCellEdits(text)).toEqual(edits)
  })

  it('still reads the legacy /2 draft (never written any more)', () => {
    const legacy = JSON.stringify({ format: LEGACY_CELL_DRAFT_SIZES_FORMAT, edits: [], sizes: [row(1, 30)] })
    expect(parseCellDraft(legacy)).toEqual({ edits: [], sizes: [row(1, 30)] })
    expect(parseCellDraft(JSON.stringify({ format: 'aios.xlsx-cells/3', edits: [] }))).toBeNull()
  })

  it('refuses sizes off the unit grid, out of bounds, with a bad index or axis', () => {
    const bad = (size: unknown): string => JSON.stringify({ format: 'aios.xlsx-cells/1', edits: [], sizes: [size] })
    expect(parseCellDraft(bad({ sheet: S1, axis: 'col', index: 0, size: 10.1 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'col', index: 0, size: 256 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'row', index: 0, size: 0 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'row', index: 0, size: 15.1 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'col', index: 16384, size: 10 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'row', index: -1, size: 10 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'cell', index: 0, size: 10 }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: '../x.xml', axis: 'col', index: 0, size: 10 }))).toBeNull()
    expect(parseCellDraft(JSON.stringify({ format: 'aios.xlsx-cells/1', edits: [], sizes: 'x' }))).toBeNull()
    expect(parseCellDraft(bad({ sheet: S1, axis: 'row', index: 2, size: 22.5 }))).toEqual({ edits: [], sizes: [row(2, 22.5)] })
  })
})

describe('sizeLockOf (the same rule in the viewer and in main)', () => {
  const layout = (over: Partial<SheetLayout>): SheetLayout => ({ ...EMPTY_SHEET_LAYOUT, ...over })
  const spec = (min: number, max: number, attrs: Record<string, string>) => ({ min, max, attrs: new Map(Object.entries(attrs)) })

  it('hidden and grouped columns / rows, a protected sheet, signatures and an unreadable <cols>', () => {
    expect(sizeLockOf(null, EMPTY_SHEET_LAYOUT, 'col', 0)).toBeNull()
    expect(sizeLockOf('signed', EMPTY_SHEET_LAYOUT, 'col', 0)).toBe('signed')
    expect(sizeLockOf('signedMacro', EMPTY_SHEET_LAYOUT, 'row', 0)).toBe('signedMacro')
    expect(sizeLockOf(null, layout({ protectedSheet: true }), 'row', 0)).toBe('protected')
    const cols = [spec(1, 1, { hidden: '1' }), spec(2, 3, { outlineLevel: '1' }), spec(4, 4, { collapsed: 'true' }), spec(5, 5, { width: '9' })]
    expect(sizeLockOf(null, layout({ cols }), 'col', 0)).toBe('hidden')
    expect(sizeLockOf(null, layout({ cols }), 'col', 2)).toBe('outline')
    expect(sizeLockOf(null, layout({ cols }), 'col', 3)).toBe('outline')
    expect(sizeLockOf(null, layout({ cols }), 'col', 4)).toBeNull()
    expect(sizeLockOf(null, layout({ cols, colsProblem: true }), 'col', 4)).toBe('layout')
    const rows = new Map([
      [0, { height: null, hidden: true, outline: false }],
      [1, { height: 20, hidden: false, outline: true }]
    ])
    expect(sizeLockOf(null, layout({ rows }), 'row', 0)).toBe('hidden')
    expect(sizeLockOf(null, layout({ rows }), 'row', 1)).toBe('outline')
    expect(sizeLockOf(null, layout({ rows }), 'row', 2)).toBeNull()
    expect(sizeLockOf(null, layout({ zeroHeight: true }), 'row', 2)).toBe('hidden')
  })
})

describe('applyCellEdits with sizes (main writes only <cols> / <row> start tags)', () => {
  it('a sizes-only draft changes only the sheet part: workbook.xml and every other part keep their bytes (no fullCalcOnLoad)', async () => {
    const before = bookWith(BODY)
    const after = await applyCellEdits(before, [], [col(3, 20), row(0, 22.5)])
    const a = rawLocalRecords(before)
    const b = rawLocalRecords(after)
    expect([...b.keys()]).toEqual([...a.keys()])
    for (const [name, raw] of a) {
      if (name === S1) continue
      expect(Buffer.compare(raw, b.get(name) ?? Buffer.alloc(0)), name).toBe(0)
    }
    expect(await partText(after, 'xl/workbook.xml')).not.toContain('fullCalcOnLoad')
  })

  it('splits a <col> range keeping every other attribute, and the viewer reads the same widths back', async () => {
    const after = await applyCellEdits(bookWith(BODY), [], [col(3, 20)])
    const xml = await partText(after, S1)
    expect(xml).toContain(
      '<cols><col min="2" max="3" width="12" style="2" customWidth="1"/><col min="4" max="4" style="2" width="20" customWidth="1"/>' +
        '<col min="5" max="6" width="12" style="2" customWidth="1"/><col min="9" max="9" width="30" customWidth="1" bestFit="1"/></cols>'
    )
    // Everything outside <cols> is the same text.
    const original = await partText(bookWith(BODY), S1)
    expect(xml.replace(/<cols>.*<\/cols>/, '')).toBe(original.replace(/<cols>.*<\/cols>/, ''))
    const sheet = readWorkbook(after).sheets[0]
    if (sheet === undefined) throw new Error('no sheet')
    expect([1, 2, 3, 4, 5].map((c) => fileColumnWidth(sheet.layout, c))).toEqual([12, 12, 20, 12, 12])
    expect(fileColumnWidth(sheet.layout, 8)).toBe(30)
    expect(fileColumnWidth(sheet.layout, 0)).toBeNull()
  })

  it('a column without <col> gets a new one in order; the resized piece of a bestFit range loses bestFit', async () => {
    const after = await applyCellEdits(bookWith(BODY), [], [col(0, 5), col(7, 9.140625), col(8, 40), col(20, 1)])
    const xml = await partText(after, S1)
    expect(xml).toContain(
      '<cols><col min="1" max="1" width="5" customWidth="1"/><col min="2" max="6" width="12" style="2" customWidth="1"/>' +
        '<col min="8" max="8" width="9.140625" customWidth="1"/><col min="9" max="9" width="40" customWidth="1"/>' +
        '<col min="21" max="21" width="1" customWidth="1"/></cols>'
    )
    const sheet = readWorkbook(after).sheets[0]
    expect(sheet?.layout.colsProblem).toBe(false)
  })

  it('a sheet without <cols> gets one right before <sheetData> (also when <sheetData/> is empty and a row is added)', async () => {
    const plain = await applyCellEdits(bookWith('<sheetFormatPr defaultRowHeight="15"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'), [], [col(1, 10)])
    expect(await partText(plain, S1)).toContain('<sheetFormatPr defaultRowHeight="15"/><cols><col min="2" max="2" width="10" customWidth="1"/></cols><sheetData>')
    const empty = await applyCellEdits(bookWith('<sheetData/>'), [], [col(0, 10), row(1, 30)])
    expect(await partText(empty, S1)).toContain(
      '<cols><col min="1" max="1" width="10" customWidth="1"/></cols><sheetData><row r="2" ht="30" customHeight="1"/></sheetData>'
    )
    expect(readWorkbook(empty).sheets[0]?.layout.rows.get(1)?.height).toBe(30)
  })

  it('row heights: an existing row keeps its cells and other attributes, a missing row is added in order, and a cell edit in the same row combines', async () => {
    const after = await applyCellEdits(bookWith(BODY), [{ sheet: S1, ref: 'C3', value: { t: 'n', v: 9 } }], [row(0, 22.5), row(1, 45), row(2, 15)])
    const xml = await partText(after, S1)
    expect(xml).toContain(
      '<row r="1" spans="1:6" x14ac:dyDescent="0.25" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac" ht="22.5" customHeight="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>2</v></c></row>'
    )
    expect(xml).toContain('<row r="2" ht="45" customHeight="1"/><row r="3" ht="15" customHeight="1"><c r="A3"><v>7</v></c><c r="C3" s="2"><v>9</v></c></row>')
    // A cell edit is in the draft, so the workbook is told to recalculate as before.
    expect(await partText(after, 'xl/workbook.xml')).toContain('fullCalcOnLoad="1"')
    const sheet = readWorkbook(after).sheets[0]
    if (sheet === undefined) throw new Error('no sheet')
    expect([0, 1, 2].map((r) => fileRowHeight(sheet.layout, r))).toEqual([22.5, 45, 15])
  })

  it('refuses without writing: hidden / grouped columns and rows, an unreadable <cols>, protection, zeroHeight, signatures', async () => {
    const cols = (inner: string): Buffer => bookWith(`<cols>${inner}</cols><sheetData/>`)
    await rejectCode(cols('<col min="1" max="3" width="9" hidden="1"/>'), [col(1, 10)], 'locked', 'hidden')
    await rejectCode(cols('<col min="1" max="3" width="9" outlineLevel="1"/>'), [col(1, 10)], 'locked', 'outline')
    await rejectCode(cols('<col min="1" max="3" width="9"/><col min="2" max="4" width="9"/>'), [col(5, 10)], 'locked', 'layout')
    await rejectCode(cols('<col min="3" max="3" width="9"/><col min="1" max="1" width="9"/>'), [col(5, 10)], 'locked', 'layout')
    await rejectCode(cols('<col min="0" max="1" width="9"/>'), [col(5, 10)], 'locked', 'layout')
    await rejectCode(bookWith('<cols><col min="1" max="1"/></cols><cols><col min="3" max="3"/></cols><sheetData/>'), [col(5, 10)], 'locked', 'layout')
    await rejectCode(bookWith('<sheetData><row r="2" hidden="1"/></sheetData>'), [row(1, 30)], 'locked', 'hidden')
    await rejectCode(bookWith('<sheetData><row r="2" outlineLevel="2"/></sheetData>'), [row(1, 30)], 'locked', 'outline')
    await rejectCode(bookWith('<sheetFormatPr defaultRowHeight="15" zeroHeight="1"/><sheetData/>'), [row(1, 30)], 'locked', 'hidden')
    await rejectCode(bookWith('<sheetData/><sheetProtection sheet="1"/>'), [col(0, 10)], 'locked', 'protected')
    await rejectCode(bookWith('<sheetData/>', { '_xmlsignatures/sig1.xml': '<s/>' }), [col(0, 10)], 'locked', 'signed')
    await rejectCode(bookWith('<sheetData/>'), [col(0, 10.1)], 'unsupported', 'bad-size')
    await rejectCode(bookWith('<sheetData/>'), [col(0, 10, 'xl/worksheets/nope.xml')], 'unsupported', 'not-a-worksheet')
  })

  it('a sized column next to a hidden one is still written (only the target range decides)', async () => {
    const after = await applyCellEdits(bookWith('<cols><col min="1" max="1" width="9" hidden="1"/></cols><sheetData/>'), [], [col(1, 10)])
    expect(await partText(after, S1)).toContain('<cols><col min="1" max="1" width="9" hidden="1"/><col min="2" max="2" width="10" customWidth="1"/></cols>')
  })
})

describe('the viewer side of sizes (cell-edit.ts)', () => {
  const book = readWorkbook(bookWith(BODY))
  const sheet = book.sheets[0]
  if (sheet === undefined) throw new Error('no sheet')

  it('shows the file widths / heights and the changes over them; going back to the file size leaves the draft; undo is one step', () => {
    expect(columnPx(sheet, [], 0)).toBeNull()
    expect(columnPx(sheet, [], 1)).toBe(columnWidthToPx(12))
    expect(rowPx(sheet, [], 2)).toBe(40)
    expect(rowPx(sheet, [], 0)).toBeNull()
    let state = applySize(EMPTY_EDIT_STATE, sheet, col(1, 20))
    expect(state.sizes).toEqual([col(1, 20)])
    expect(columnPx(sheet, state.sizes, 1)).toBe(columnWidthToPx(20))
    expect(applySize(state, sheet, col(1, 20))).toBe(state)
    const back = applySize(state, sheet, col(1, 12))
    expect(back.sizes).toEqual([])
    state = undoEdit(back)
    expect(state.sizes).toEqual([col(1, 20)])
    expect(applySize(EMPTY_EDIT_STATE, sheet, row(2, 30))).toBe(EMPTY_EDIT_STATE)
  })
})
