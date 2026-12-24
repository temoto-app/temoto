// @vitest-environment jsdom
/**
 * The drawn `.xlsx` sheet (TODO 1502): `renderStyledTable` over workbooks read by `readWorkbook`. There is no layout in jsdom, so texts are measured as
 * 10 px per character, and the widths checked are those the renderer writes.
 */
import { describe, expect, it } from 'vitest'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { initialWindow, type SheetWindow } from '../plugins/_shared/sheet.js'
import { columnPx, rowPx } from '../plugins/aios.office/viewer/cell-edit.js'
import {
  growOverMerges,
  isRowHidden,
  mergeAt,
  renderStyledTable,
  rowsToShow,
  type SheetTable
} from '../plugins/aios.office/viewer/sheet-table.js'
import { readWorkbook, type Workbook } from '../plugins/aios.office/viewer/workbook.js'
import { MAX_COLUMNS } from '../src/shared/xlsx-cells.js'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { styledXlsx } from '../scripts/smoke/full-lib.mjs'
import { TABLE_REL, makeXlsx, type XlsxSpec } from './helpers/xlsx.js'

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

const t = (ref: string, text: string, s = 0): string => `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`
const n = (ref: string, value: number, s = 0): string => `<c r="${ref}" s="${s}"><v>${value}</v></c>`
const row = (r: number, cells: string, attrs = ''): string => `<row r="${r}" ${attrs}>${cells}</row>`
const data = (...rows: string[]): string => `<sheetData>${rows.join('')}</sheetData>`

/** Styles by index: 0 plain, 1 right, 2 center, 3 wrap, 4 red fill, 5 bold white on blue, 6 `0.00`, 7 bottom + right borders, 8 indent 1. */
const STYLES = `<styleSheet xmlns="${NS}"><fonts><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Arial"/></font></fonts>
<fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFF0000"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0000FF"/></patternFill></fill></fills>
<borders><border/><border><right style="medium"><color rgb="FF00FF00"/></right><bottom style="double"/></border></borders>
<cellXfs><xf/><xf><alignment horizontal="right"/></xf><xf><alignment horizontal="center"/></xf><xf><alignment wrapText="1"/></xf><xf fillId="1"/><xf fontId="1" fillId="2"/><xf numFmtId="2"/><xf borderId="1"/><xf><alignment horizontal="left" indent="1"/></xf></cellXfs>
<dxfs><dxf><font><color rgb="FF112233"/></font><fill><patternFill><bgColor rgb="FFABCDEF"/></patternFill></fill></dxf></dxfs></styleSheet>`

function book(body: string, extra: Partial<XlsxSpec> = {}, rels?: string): Workbook {
  const parts = { 'xl/styles.xml': STYLES, ...extra.parts }
  return readWorkbook(makeXlsx({ ...extra, parts, sheets: [{ name: 'S', body, ...(rels === undefined ? {} : { rels }) }] }))
}

function draw(wb: Workbook, over: { view?: SheetWindow; editing?: { row: number; col: number } } = {}): SheetTable & { td: (row: number, col: number) => HTMLElement; css: (row: number, col: number) => string } {
  const sheet = wb.sheets[0]
  if (sheet === undefined) throw new Error('no sheet')
  const drawn = renderStyledTable(document, {
    rows: sheet.rows,
    view: over.view ?? { extent: { rows: 6, columns: 6 }, shownRows: 6, shownColumns: 6 },
    sheet,
    styles: wb.styles,
    date1904: wb.date1904,
    ja: true,
    sizing: { columnWidth: (c) => columnPx(sheet, [], c), rowHeight: (r) => rowPx(sheet, [], r) },
    editing: over.editing ?? null,
    decorate: (td, r, c) => {
      td.dataset.at = `${r},${c}`
    },
    measure: (text) => text.length * 10
  })
  const td = (r: number, c: number): HTMLElement => drawn.table.querySelector<HTMLElement>(`td[data-at="${r},${c}"]`) as HTMLElement
  const css = (r: number, c: number): string => {
    const name = Array.from(td(r, c).classList).find((x) => /^x\d+$/.test(x))
    return new RegExp(`td\\.${name}\\{(.*)\\}`).exec(drawn.style.textContent ?? '')?.[1] ?? ''
  }
  return { ...drawn, td, css }
}

const box = (td: HTMLElement): { width: number; left: number; indent: number; cut: boolean } | null => {
  const el = td.querySelector<HTMLElement>('.office-spill')
  if (el === null) return null
  return { width: parseFloat(el.style.width), left: parseFloat(el.style.marginLeft), indent: parseFloat(el.style.textIndent), cut: el.classList.contains('office-cut') }
}

describe('a text wider than its cell (the default column is 64 px)', () => {
  it('runs over the empty cells on its right and hides their grid lines', () => {
    const { td, css } = draw(book(data(row(1, t('A1', 'x'.repeat(10))))))
    expect(box(td(0, 0))).toMatchObject({ indent: 2, cut: false })
    expect(td(0, 0).textContent).toBe('x'.repeat(10))
    expect(css(0, 0)).toContain('border-right-color:transparent')
    expect(css(0, 1)).toBe('')
  })

  it('is cut where the next value starts: at its own cell, or after the empty ones', () => {
    const beside = draw(book(data(row(1, t('A1', 'x'.repeat(10)) + n('B1', 1)))))
    expect(beside.td(0, 0).classList.contains('office-cut')).toBe(true)
    expect(box(beside.td(0, 0))).toBeNull()
    const later = draw(book(data(row(1, t('A1', 'x'.repeat(30)) + n('C1', 1)))))
    expect(box(later.td(0, 0))).toMatchObject({ width: 63 + 64, cut: true })
  })

  it('a right-aligned text runs to the left, a centered one to both sides', () => {
    const { td } = draw(book(data(row(1, t('C1', 'x'.repeat(10), 1)), row(2, t('C2', 'x'.repeat(12), 2)))))
    // 100 px of text ending 2 px before the right edge (63): it starts 39 px left of the cell.
    expect(box(td(0, 2))).toMatchObject({ left: -39 - 2, width: 63 + 39, indent: 0, cut: false })
    expect(box(td(1, 2))?.left).toBeCloseTo(-28 - 2, -1)
    expect(box(td(1, 2))?.cut).toBe(false)
  })

  it('stops at a formula without a value, a merge and the cell being typed into', () => {
    const formula = draw(book(data(row(1, t('A1', 'x'.repeat(10)) + '<c r="B1" t="str"><f>""</f><v></v></c>'))))
    expect(formula.td(0, 0).classList.contains('office-cut')).toBe(true)
    const merged = draw(book(`${data(row(1, t('A1', 'x'.repeat(10))))}<mergeCells><mergeCell ref="B1:C1"/></mergeCells>`))
    expect(merged.td(0, 0).classList.contains('office-cut')).toBe(true)
    const editing = draw(book(data(row(1, t('A1', 'x'.repeat(10))))), { editing: { row: 0, col: 1 } })
    expect(editing.td(0, 0).classList.contains('office-cut')).toBe(true)
  })

  it('a wrapping text and a merged one do not run over', () => {
    const { td } = draw(book(`${data(row(1, t('A1', 'x'.repeat(10), 3)), row(2, t('A2', 'x'.repeat(30))))}<mergeCells><mergeCell ref="A2:B2"/></mergeCells>`))
    expect(td(0, 0).classList.contains('office-wrap')).toBe(true)
    expect(td(1, 0).classList.contains('office-cut')).toBe(true)
  })

  it('an indented text starts further in', () => {
    const { td } = draw(book(data(row(1, t('A1', 'ab', 8)))))
    expect(box(td(0, 0))?.indent).toBe(2 + 9)
  })
})

describe('a number wider than its cell', () => {
  it('General loses decimals; a formatted one becomes #### with the real text kept', () => {
    const { td } = draw(book(data(row(1, n('A1', 3.14159265) + n('B1', 1) + n('C1', 123456789.5, 6)))))
    expect(td(0, 0).textContent).toMatch(/^3\.14\d*$/)
    expect(td(0, 0).classList.contains('office-hash')).toBe(false)
    expect(td(0, 2).classList.contains('office-hash')).toBe(true)
    expect(td(0, 2).textContent).toBe('123456789.50')
    expect(td(0, 2).title).toBe('123456789.50')
  })

  it('is aligned right, a boolean and an error in the middle', () => {
    const { td } = draw(book(data(row(1, n('A1', 1, 6) + '<c r="B1" t="b"><v>1</v></c><c r="C1" t="e"><v>#N/A</v></c>'))))
    expect(td(0, 0).textContent).toBe('1.00')
    expect(td(0, 0).classList.contains('num')).toBe(true)
    expect(td(0, 1).classList.contains('office-center')).toBe(true)
    expect(td(0, 2).classList.contains('office-center')).toBe(true)
  })
})

describe('looks', () => {
  it('font, fill and borders; a line belongs to the cell on its left / above, and a fill hides the grid', () => {
    const { css } = draw(book(data(row(1, t('A1', 'a', 5) + t('B1', 'b', 7) + t('C1', 'c')), row(2, t('B2', 'd', 4)))))
    expect(css(0, 0)).toContain('font-weight:700;')
    expect(css(0, 0)).toContain('color:#ffffff;')
    expect(css(0, 0)).toContain('background-color:#0000ff;')
    expect(css(0, 0)).toContain('border-right-color:transparent')
    expect(css(0, 1)).toContain('border-right:2px solid #00ff00')
    expect(css(0, 1)).toContain('border-bottom:3px double var(--sheet-fg)')
  })

  it('a row and a column style reach the cells the file does not list', () => {
    const { css } = draw(book(`<cols><col min="3" max="3" width="9" style="4"/></cols>${data(row(1, t('A1', 'a')), row(2, '', 's="5" customFormat="1"'))}`))
    expect(css(0, 2)).toContain('#ff0000')
    expect(css(1, 4)).toContain('#0000ff')
    expect(css(1, 2)).toContain('#0000ff')
  })

  it('a table style: heading, stripes over visible rows only, and the fill of the cell itself wins', () => {
    const wb = book(
      `${data(row(1, t('A1', 'h')), row(2, n('A2', 1)), row(3, n('A3', 2), 'hidden="1"'), row(4, n('A4', 3)), row(5, n('A5', 4, 4)))}`,
      { parts: { 'xl/tables/table1.xml': `<table xmlns="${NS}" ref="A1:B5"><tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/></table>` } },
      TABLE_REL('../tables/table1.xml')
    )
    const { css } = draw(wb)
    expect(css(0, 0)).toContain('background-color:#4472c4')
    expect(css(0, 0)).toContain('color:#ffffff')
    expect(css(1, 0)).toContain('background-color:#dae3f3')
    expect(css(3, 0)).not.toContain('background-color')
    expect(css(4, 0)).toContain('background-color:#ff0000')
    expect(css(4, 1)).toContain('background-color:#dae3f3')
  })

  it('conditional formats: a comparison, text, alternate rows; an unknown rule is skipped', () => {
    const rule = (type: string, formula: string, more = ''): string => `<cfRule type="${type}" dxfId="0" priority="1" ${more}><formula>${formula}</formula></cfRule>`
    const wb = book(
      data(row(1, n('A1', 5) + t('B1', 'Done!') + n('C1', 1) + n('D1', 1)), row(2, n('A2', 50) + t('B2', 'x') + n('C2', 1) + n('D2', 9))) +
        `<conditionalFormatting sqref="A1:A2">${rule('cellIs', '10', 'operator="greaterThan"')}</conditionalFormatting>` +
        `<conditionalFormatting sqref="B1:B2">${rule('containsText', 'NOT(ISERROR(SEARCH("done",B1)))', 'operator="containsText" text="done"')}</conditionalFormatting>` +
        `<conditionalFormatting sqref="C1:C2">${rule('expression', 'MOD(ROW(),2)=0')}</conditionalFormatting>` +
        `<conditionalFormatting sqref="D1:D2">${rule('expression', '$A1&gt;=50')}${rule('expression', 'SUM(A:A)&gt;1')}</conditionalFormatting>`
    )
    const { css } = draw(wb)
    const on = [0, 1].map((r) => [0, 1, 2, 3].map((c) => css(r, c).includes('#abcdef')))
    expect(on).toEqual([
      [false, true, false, false],
      [true, false, true, true]
    ])
  })
})

describe('merges, hidden rows / columns, sizes', () => {
  it('a merge is one cell with spans; the cells inside are not drawn', () => {
    const { td, table } = draw(book(`${data(row(1, t('A1', 'm') + t('D1', 'x')))}<mergeCells><mergeCell ref="A1:C2"/></mergeCells>`))
    expect((td(0, 0) as HTMLTableCellElement).colSpan).toBe(3)
    expect((td(0, 0) as HTMLTableCellElement).rowSpan).toBe(2)
    expect(td(1, 1)).toBeNull()
    expect(td(0, 3).textContent).toBe('x')
    expect(table.tBodies[0]?.rows[1]?.cells).toHaveLength(1 + 3)
  })

  it('a merge that starts in a hidden column is shown by its first visible cell, as the cell of its top-left', () => {
    const { td, table } = draw(book(`<cols><col min="1" max="1" width="9" hidden="1"/></cols>${data(row(1, t('A1', 'm')))}<mergeCells><mergeCell ref="A1:C1"/></mergeCells>`))
    expect(td(0, 0).textContent).toBe('m')
    expect((td(0, 0) as HTMLTableCellElement).colSpan).toBe(2)
    expect(table.tBodies[0]?.rows[0]?.cells[1]).toBe(td(0, 0))
  })

  it('hidden rows and columns are not drawn, and the widths and heights are those of the file', () => {
    const wb = book(`<sheetFormatPr defaultRowHeight="18"/><cols><col min="2" max="2" width="20" customWidth="1"/><col min="3" max="3" width="9" hidden="1"/></cols>${data(row(1, t('A1', 'a'), 'ht="30"'), row(2, t('A2', 'b'), 'hidden="1"'), row(3, t('A3', 'c')))}`)
    const { table, geometry, rows } = draw(wb)
    expect([0, 1, 2].map((r) => rows.get(r)?.style.height)).toEqual(['40px', undefined, '24px'])
    expect(table.tBodies[0]?.rows).toHaveLength(5)
    const widths = geometry.columnX.slice(1).map((x, i) => x - (geometry.columnX[i] ?? 0))
    expect(widths.slice(0, 4)).toEqual([64, 140, 0, 64])
    expect(Array.from(table.querySelectorAll<HTMLElement>('thead th[data-col]')).map((th) => th.dataset.col)).toEqual(['0', '1', '3', '4', '5'])
    expect(table.querySelectorAll('col')).toHaveLength(1 + 5)
  })

  it('rowsToShow does not count hidden rows', () => {
    const wb = book(data(...Array.from({ length: 100 }, (_, i) => row(i + 1, n(`A${i + 1}`, i), i >= 2 && i < 90 ? 'hidden="1"' : ''))))
    const format = wb.sheets[0]!.format
    expect(rowsToShow(format, 0, 5, 100)).toBe(93)
    expect(rowsToShow(format, 0, 500, 100)).toBe(100)
    expect(isRowHidden(format, 50)).toBe(true)
  })

  it('mergeAt and growOverMerges', () => {
    const merges = [
      { r1: 0, c1: 0, r2: 1, c2: 1 },
      { r1: 1, c1: 2, r2: 3, c2: 2 }
    ]
    expect(mergeAt(merges, 1, 1)).toBe(merges[0])
    expect(mergeAt(merges, 5, 5)).toBeNull()
    expect(growOverMerges(merges, { r1: 1, c1: 1, r2: 1, c2: 2 })).toEqual({ r1: 0, c1: 0, r2: 3, c2: 2 })
  })

  it('reads the frozen pane, the grid lines and the default sizes', () => {
    const view = (pane: string, attrs = ''): string => `<sheetViews><sheetView workbookViewId="0" ${attrs}>${pane}</sheetView></sheetViews>${data(row(1, t('A1', 'a')))}`
    const format = book(view('<pane xSplit="1" ySplit="2" topLeftCell="B3" state="frozen"/>', 'showGridLines="0"')).sheets[0]!.format
    expect([format.frozenRows, format.frozenColumns, format.showGridLines]).toEqual([2, 1, false])
    // A split (not frozen) pane is in twips, and a huge count is not kept.
    expect(book(view('<pane ySplit="2000" state="split"/>')).sheets[0]!.format.frozenRows).toBe(0)
    expect(book(view('<pane ySplit="99999" state="frozen"/>')).sheets[0]!.format.frozenRows).toBe(0)
  })
})

describe('a broken or hostile workbook still opens', () => {
  const values = (wb: Workbook): unknown => wb.sheets[0]?.rows[0]?.[0]

  it('a styles.xml or theme that is not XML', () => {
    const bytes = makeXlsx({ sheets: [{ name: 'S', body: data(row(1, t('A1', 'ok', 5))) }], parts: { 'xl/styles.xml': '<styleSheet><fonts>' } })
    const wb = readWorkbook(bytes)
    expect(values(wb)).toBe('ok')
    expect(draw(wb).td(0, 0).textContent).toBe('ok')
    const files = unzipSync(styledXlsx(3))
    files['xl/theme/theme1.xml'] = strToU8('not xml')
    expect(readWorkbook(zipSync(files)).sheets).toHaveLength(2)
  })

  it('nothing of the file reaches the generated CSS as it is', () => {
    const evil = STYLES.replace('val="Arial"', 'val="x&quot;;background:url(https://x.example)"').replace('rgb="FF00FF00"', 'rgb="url(https://x.example)"').replace('style="double"', 'style="1px;}"')
    const { style, table } = draw(book(data(row(1, t('A1', 'a', 5) + t('B1', 'b', 7))), { parts: { 'xl/styles.xml': evil } }))
    expect(style.textContent).not.toMatch(/url|x\.example/)
    expect(table.style.cssText).not.toMatch(/url/)
  })

  it('cells and rows outside the sheet are ignored instead of growing the table', () => {
    const wb = book(data(row(1, t('A1', 'ok') + n('ZZZ1', 1)), row(9_000_000_000, n('A9000000000', 1))))
    expect(values(wb)).toBe('ok')
    expect(wb.sheets[0]?.rows).toHaveLength(1)
    expect(wb.sheets[0]?.rows[0]?.length).toBeLessThan(MAX_COLUMNS)
  })

  it('a formula of quotes does not hang', () => {
    const quotes = '&quot;'.repeat(4000)
    const wb = book(`${data(row(1, t('A1', 'ok')))}<conditionalFormatting sqref="A1"><cfRule type="expression" dxfId="0" priority="1"><formula>${quotes}</formula></cfRule></conditionalFormatting>`)
    expect(wb.sheets[0]?.format.conditions).toEqual([])
  })
})

/**
 * Bounds multiply (review of TODO 1502): each input fills several bounds at once. The number of elements is exact; the time limit only tells seconds from
 * minutes, so that a loaded machine does not fail it. The times are printed for the notes.
 */
describe('the work of one drawing is bounded', () => {
  const LIMIT_MS = 15_000
  const first = (rows: number, columns: number): SheetWindow => initialWindow({ rows, columns })
  function timed(name: string, wb: Workbook, view: SheetWindow): ReturnType<typeof draw> {
    const started = performance.now()
    const drawn = draw(wb, { view })
    const ms = performance.now() - started
    console.log(`1502 bound: ${name}: ${ms.toFixed(0)} ms, ${drawn.table.querySelectorAll('*').length} elements`)
    expect(ms, name).toBeLessThan(LIMIT_MS)
    return drawn
  }

  it('hidden rows make no elements, however many there are, and "show more" goes past them', () => {
    const total = 300_000
    const rows = Array.from({ length: total }, (_, i) => `<row r="${i + 1}"${i >= 10 && i < total - 5 ? ' hidden="1"' : ''}><c r="A${i + 1}"><v>1</v></c></row>`)
    const wb = book(`<sheetData>${rows.join('')}</sheetData>`)
    const shownRows = rowsToShow(wb.sheets[0]!.format, 0, 200, total)
    expect(shownRows).toBe(total)
    const { table } = timed('300,000 hidden rows', wb, { extent: { rows: total, columns: 2 }, shownRows, shownColumns: 2 })
    expect(table.tBodies[0]?.rows).toHaveLength(15)
  }, 60_000)

  it('hidden columns make no elements', () => {
    const wb = book(`<cols><col min="2" max="16383" width="9" hidden="1"/></cols>${data(...Array.from({ length: 200 }, (_, i) => row(i + 1, t(`A${i + 1}`, 'x'.repeat(5000)) + n(`XFD${i + 1}`, 1))))}`)
    const { table } = timed('16,382 hidden columns x 200 rows', wb, { extent: { rows: 200, columns: MAX_COLUMNS }, shownRows: 200, shownColumns: MAX_COLUMNS })
    expect(table.querySelectorAll('td')).toHaveLength(400)
  }, 60_000)

  it('a format that repeats the text is not used past the length of a cell, and long texts share a bound', () => {
    const styles = STYLES.replace('<styleSheet xmlns="' + NS + '">', `<styleSheet xmlns="${NS}"><numFmts><numFmt numFmtId="200" formatCode="${'@'.repeat(400)}"/></numFmts>`).replace('<xf numFmtId="2"/>', '<xf numFmtId="200"/>')
    const long = 'long '.repeat(6000)
    const cells = Array.from({ length: 200 }, (_, r) => row(r + 1, Array.from({ length: 50 }, (_x, c) => `<c r="${String.fromCharCode(65 + (c % 26))}${r + 1}" s="6" t="s"><v>0</v></c>`).slice(0, 26).join('')))
    const wb = book(data(...cells), { sharedStrings: [long], parts: { 'xl/styles.xml': styles } })
    const { table, td } = timed('5,200 cells of 30,000 characters in "@" x 400', wb, first(200, 26))
    expect(td(0, 0).textContent).toBe(long)
    expect(table.textContent?.length).toBeLessThan(4_000_000 + 2 * 32_767 + 5200 * 300)
  }, 60_000)

  it('conditional formats: the ranges of a sheet and the checks of a drawing', () => {
    const sqref = Array.from({ length: 1000 }, () => 'A1:XFD1048576').join(' ')
    const rule = (i: number): string => `<cfRule type="containsText" dxfId="0" priority="${i}" text="zzz"><formula>1</formula></cfRule>`
    const blocks = Array.from({ length: 50 }, (_, b) => `<conditionalFormatting sqref="${sqref}">${Array.from({ length: 10 }, (_x, i) => rule(b * 10 + i)).join('')}</conditionalFormatting>`).join('')
    const cells = Array.from({ length: 200 }, (_, r) => row(r + 1, Array.from({ length: 26 }, (_x, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s"><v>0</v></c>`).join('')))
    const wb = book(data(...cells) + blocks, { sharedStrings: ['y'.repeat(30_000)] })
    const conditions = wb.sheets[0]!.format.conditions
    expect(conditions.reduce((sum, c) => sum + c.ranges.length, 0)).toBeLessThanOrEqual(500)
    timed('500 rules x 1,000 ranges of the whole sheet', wb, first(200, 26))
  }, 60_000)

  it('conditional formats: every kind of rule at its longest, over empty and over full cells', () => {
    const cyrillic = (count: number): string => 'Ж'.repeat(count)
    const kinds: Record<string, (i: number) => string> = {
      cellIs: (i) => `type="cellIs" operator="equal"><formula>"${cyrillic(500)}${i}"</formula>`,
      between: (i) => `type="cellIs" operator="between"><formula>"${cyrillic(500)}${i}"</formula><formula>"${cyrillic(501)}${i}"</formula>`,
      reference: () => `type="cellIs" operator="lessThan"><formula>$A$1</formula>`,
      expression: (i) => `type="expression"><formula>A1="${cyrillic(500)}${i}"</formula>`,
      containsText: (i) => `type="containsText" operator="containsText" text="${cyrillic(28)}x${i}"><formula>1</formula>`,
      notContainsText: () => `type="notContainsText" text="${cyrillic(1)}"><formula>1</formula>`,
      beginsWith: (i) => `type="beginsWith" text="${cyrillic(28)}x${i}"><formula>1</formula>`,
      endsWith: (i) => `type="endsWith" text="x${i}${cyrillic(28)}"><formula>1</formula>`,
      containsBlanks: () => `type="containsBlanks"><formula>1</formula>`,
      stripes: () => `type="expression"><formula>MOD(ROW(),2)=5</formula>`
    }
    for (const [kind, body] of Object.entries(kinds)) {
      const rules = Array.from({ length: 500 }, (_, i) => `<cfRule dxfId="0" priority="${i + 1}" ${body(i)}</cfRule>`).join('')
      const cf = `<conditionalFormatting sqref="A1:XFD1048576">${rules}</conditionalFormatting>`
      const full = data(...Array.from({ length: 200 }, (_, r) => row(r + 1, Array.from({ length: 26 }, (_x, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s"><v>0</v></c>`).join(''))))
      const text = kind === 'containsBlanks' ? ' '.repeat(30_000) : cyrillic(30_000)
      for (const [cells, name] of [[data(), 'empty'], [full, 'full']] as const) {
        const wb = book(cells + cf, { sharedStrings: [text] })
        expect(wb.sheets[0]!.format.conditions, kind).toHaveLength(50)
        timed(`500 x ${kind}, ${name} cells`, wb, { extent: { rows: 200, columns: 50 }, shownRows: 200, shownColumns: 50 })
      }
    }
    const tooLong = `<cfRule dxfId="0" priority="1" type="cellIs" operator="equal"><formula>"${cyrillic(8000)}"</formula></cfRule><cfRule dxfId="0" priority="2" type="containsText" text="${cyrillic(8000)}"/>`
    expect(book(`${data()}<conditionalFormatting sqref="A1">${tooLong}</conditionalFormatting>`).sheets[0]!.format.conditions).toEqual([])
  }, 120_000)

  it('thousands of different long texts with one length and one beginning', () => {
    // Past 16,383 characters a string's hash is its length only, so as keys of a map these would all collide.
    const strings = Array.from({ length: 5200 }, (_, i) => 'k'.repeat(17_000) + String(i).padStart(6, '0'))
    const cells = Array.from({ length: 200 }, (_, r) => row(r + 1, Array.from({ length: 26 }, (_x, c) => `<c r="${String.fromCharCode(65 + c)}${r + 1}" t="s" s="${c % 2 === 0 ? 0 : 6}"><v>${r * 26 + c}</v></c>`).join('')))
    const rules = Array.from({ length: 50 }, (_, i) => `<cfRule type="cellIs" operator="equal" dxfId="0" priority="${i + 1}"><formula>$A$${i + 1}</formula></cfRule>`).join('')
    const wb = book(`${data(...cells)}<conditionalFormatting sqref="A1:Z200">${rules}</conditionalFormatting>`, { sharedStrings: strings })
    timed('5,200 different texts of 17,006 characters, 50 rules', wb, first(200, 26))
    timed('the same again', wb, first(200, 26))
  }, 120_000)

  it('a text longer than what is compared never meets a condition by its cut', () => {
    const long = 'a'.repeat(300)
    const rule = (attrs: string, formula: string, priority: number): string => `<cfRule ${attrs} dxfId="0" priority="${priority}"><formula>${formula}</formula></cfRule>`
    const cf = `<conditionalFormatting sqref="A1">${rule('type="cellIs" operator="equal"', '$B$1', 1)}${rule('type="endsWith" text="a"', '1', 2)}${rule('type="notContainsText" text="z"', '1', 3)}</conditionalFormatting>`
    const { css } = draw(book(data(row(1, t('A1', `${long}z`) + t('B1', `${long}y`))) + cf))
    expect(css(0, 0)).not.toContain('#abcdef')
  })

  it('a comparison is still without case, on both sides', () => {
    const cf = '<conditionalFormatting sqref="A1:B1"><cfRule type="cellIs" operator="equal" dxfId="0" priority="1"><formula>"DoNe"</formula></cfRule></conditionalFormatting>'
    const { css } = draw(book(data(row(1, t('A1', 'dOnE') + t('B1', 'other'))) + cf))
    expect([css(0, 0).includes('#abcdef'), css(0, 1).includes('#abcdef')]).toEqual([true, false])
  })

  it('many rules that all match give one bounded look', () => {
    const rules = Array.from({ length: 500 }, (_, i) => `<cfRule type="cellIs" operator="greaterThan" dxfId="0" priority="${i}"><formula>${-i}</formula></cfRule>`).join('')
    const cells = Array.from({ length: 200 }, (_, r) => row(r + 1, Array.from({ length: 26 }, (_x, c) => n(`${String.fromCharCode(65 + c)}${r + 1}`, r * 26 + c + 1, r % 9)).join('')))
    const wb = book(`${data(...cells)}<conditionalFormatting sqref="A1:Z1000">${rules}</conditionalFormatting>`)
    const { table } = timed('500 matching rules', wb, first(200, 26))
    expect(table.querySelectorAll('td')).toHaveLength(5200)
  }, 60_000)

  it('overlapping merges, a <col> for every column, overlapping tables', () => {
    const merges = Array.from({ length: 5000 }, (_, i) => `<mergeCell ref="A${i + 1}:XFD1048576"/>`).join('')
    const cols = Array.from({ length: MAX_COLUMNS }, () => '<col min="1" max="16384" width="9"/>').join('')
    const parts: Record<string, string> = { 'xl/styles.xml': STYLES }
    let rels = ''
    for (let i = 0; i < 300; i++) {
      parts[`xl/tables/table${i}.xml`] = `<table xmlns="${NS}" ref="A1:XFD1048576"><tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/></table>`
      rels += `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table${i}.xml"/>`
    }
    const wb = book(`<cols>${cols}</cols>${data(row(300, t('A300', 'x')))}<mergeCells>${merges}</mergeCells>`, { parts }, rels)
    expect(wb.sheets[0]?.format.tables).toHaveLength(200)
    timed('5,000 merges, 16,384 <col>, 300 tables over everything', wb, first(1000, 1000))
  }, 60_000)

  it('texts that look for room over a very wide empty row', () => {
    const wb = book(data(...Array.from({ length: 200 }, (_, r) => row(r + 1, t(`A${r + 1}`, 'x'.repeat(32_000)) + t(`XFC${r + 1}`, 'y'.repeat(32_000), 1) + n(`XFD${r + 1}`, 1)))))
    timed('two texts of 32,000 characters x 200 rows of 16,384 columns', wb, first(200, MAX_COLUMNS))
  }, 60_000)

  it('the hostile styles: borders, a palette and a theme past their sizes', () => {
    const many = (count: number, xml: string): string => new Array<string>(count).fill(xml).join('')
    const styles = `<styleSheet xmlns="${NS}"><numFmts>${Array.from({ length: 5000 }, (_, i) => `<numFmt numFmtId="${200 + i}" formatCode="${'['.repeat(500)}${i}"/>`).join('')}</numFmts><fonts>${many(1000, '<font><sz val="11"/></font>')}</fonts><fills>${many(1000, '<fill><patternFill patternType="solid"><fgColor indexed="5000"/></patternFill></fill>')}</fills><borders>${many(1000, '<border><left style="thin"><color theme="4000"/></left></border>')}</borders><cellXfs>${Array.from({ length: 70_000 }, (_, i) => `<xf numFmtId="${200 + (i % 5000)}" fontId="${i % 1000}" fillId="${i % 1000}" borderId="${i % 1000}"/>`).join('')}</cellXfs><colors><indexedColors>${many(70_000, '<rgbColor rgb="FF112233"/>')}</indexedColors></colors></styleSheet>`
    const started = performance.now()
    const wb = book(data(row(1, n('A1', 1, 65_000))), { parts: { 'xl/styles.xml': styles } })
    console.log(`1502 bound: reading 70,000 styles: ${(performance.now() - started).toFixed(0)} ms`)
    expect(performance.now() - started).toBeLessThan(LIMIT_MS)
    expect(wb.styles.looks).toHaveLength(65_536)
    timed('one cell of them', wb, first(1, 1))
  }, 60_000)
})

describe('the list of the request (the fixture of the smoke test)', () => {
  it('the title runs over the empty cells, the heading and the alternate rows have their colors, and the dates their format', () => {
    const wb = readWorkbook(styledXlsx(10))
    const { td, css } = draw(wb, { view: initialWindow({ rows: 20, columns: 9 }) })
    expect(box(td(0, 0))?.cut).toBe(false)
    expect(css(9, 0)).toContain('background-color:#0070c0')
    expect(css(9, 0)).toContain('color:#ffffff')
    expect(css(10, 3)).not.toContain('background-color')
    expect(css(11, 3)).toContain('background-color:#ddebf7')
    expect(td(10, 6).textContent).toBe('2026/08/18 13:34')
    expect(td(10, 1).classList.contains('office-center')).toBe(true)
    expect(wb.sheets[0]?.format.frozenRows).toBe(10)
    // Sheet "Looks": centered over A:F with column C hidden (12 + 12 + 10 + 6 + 12 characters wide), the text of 19 characters is 190 px.
    const second = draw({ ...wb, sheets: wb.sheets.slice(1) }, { view: initialWindow({ rows: 17, columns: 8 }) })
    expect(box(second.td(13, 0))).toMatchObject({ width: 84 + 84 + 70 + 42 + 84 - 1, indent: Math.round((363 - 190) / 2) })
  })
})
