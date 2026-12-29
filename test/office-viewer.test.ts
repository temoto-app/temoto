// @vitest-environment jsdom
/**
 * Conversion and table range of `aios.office` (TODO 405 (4), wave 21 bundle H).
 *
 * The real .docx / .xlsx (`test/fixtures/office/`, hand-written minimal OOXML made by `make-fixtures.mjs`) go through mammoth → DOMPurify / fflate + DOMParser.
 * DOM rendering and the bridge are not used (they cannot run outside the iframe).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { linkDocx } from '../scripts/smoke/full-lib.mjs'
import { gateAnchor } from '../src/shared/markdown/anchor-gate.js'
import { renderMarkdown } from '../src/shared/markdown/render.js'
import { MAX_OFFICE_BYTES, convertDocxInput, officeKindOf, readWorkbook, sanitizeDocumentHtml } from '../plugins/aios.office/viewer/office.js'
import {
  WorkbookError,
  excelSerialToDate,
  isDateFormatCode,
  parseCellRef,
  resolvePart
} from '../plugins/aios.office/viewer/workbook.js'
import {
  COLUMN_STEP,
  INITIAL_COLUMNS,
  INITIAL_ROWS,
  ROW_STEP,
  columnLabel,
  formatCell,
  growColumns,
  growRows,
  initialWindow,
  isNumericCell,
  moreColumns,
  moreRows,
  sheetExtent
} from '../plugins/_shared/sheet.js'

const fixtures = join(process.cwd(), 'test/fixtures/office')

function fixture(name: string): ArrayBuffer {
  const buf = readFileSync(join(fixtures, name))
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
}

describe('officeKindOf', () => {
  it('claims only docx / xlsx (also with uppercase and a query)', () => {
    expect(officeKindOf('file:///a/b/report.docx')).toBe('docx')
    expect(officeKindOf('file:///a/b/BOOK.XLSX')).toBe('xlsx')
    expect(officeKindOf('file:///a/b/c.xlsx?x=1#y')).toBe('xlsx')
    // With macros (TODO 1212 stage 2) it is a table, the same as xlsx.
    expect(officeKindOf('file:///a/b/Macro.XLSM')).toBe('xlsx')
    expect(officeKindOf('file:///a/b/bin.xlsb')).toBeNull()
    expect(officeKindOf('file:///a/b/old.doc')).toBeNull()
    expect(officeKindOf('file:///a/b/old.xls')).toBeNull()
    expect(officeKindOf('file:///a/b/deck.pptx')).toBeNull()
    expect(officeKindOf('file:///a/b.docx/noext')).toBeNull()
  })

  it('the limit is 32 MB', () => {
    expect(MAX_OFFICE_BYTES).toBe(32 * 1024 * 1024)
  })
})

/** In Node the Node build of mammoth is read, so it is passed as `{ buffer }` (the viewer's bundle uses the browser build's `{ arrayBuffer }`). */
function docx(): ReturnType<typeof convertDocxInput> {
  return convertDocxInput({ buffer: readFileSync(join(fixtures, 'sample.docx')) })
}

describe('convertDocx (mammoth → DOMPurify)', () => {
  it('turns headings, bold, tables and images (data URL) into HTML', async () => {
    const { html } = await docx()
    expect(html).toContain('<h1>Heading paragraph</h1>')
    expect(html).toContain('<strong>Bold</strong>')
    expect(html).toContain('<td><p>A1</p></td>')
    expect(html).toMatch(/<img [^>]*src="data:image\/png;base64,/)
  })

  it('keeps a <script> inside the document as text (not an element)', async () => {
    const { html } = await docx()
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    const box = document.createElement('div')
    box.innerHTML = html
    expect(box.querySelector('script')).toBeNull()
  })

  it('keeps https links and DOMPurify drops a javascript: href', async () => {
    const { html } = await docx()
    const box = document.createElement('div')
    box.innerHTML = html
    const hrefs = Array.from(box.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toContain('https://example.com/')
    expect(hrefs.some((h) => h !== null && h.toLowerCase().startsWith('javascript:'))).toBe(false)
  })

  describe('links keep the same range as Markdown (TODO 1542)', () => {
    /** The `href`s left after the conversion (null = dropped), in order. */
    const hrefsOf = async (targets: readonly string[]): Promise<(string | null)[]> => {
      const { html } = await convertDocxInput({ buffer: Buffer.from(linkDocx(targets.map((t, i) => [`link ${i}`, t]))) })
      const box = document.createElement('div')
      box.innerHTML = html
      return Array.from(box.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    }

    it('file:, thread://, relative and external links keep their target', async () => {
      const kept = ['file:///Users/x/a%20b.txt', 'thread://t1/e1', 'docs/a.md', 'note.txt:42', 'https://example.com/', 'mailto:a@example.com']
      expect(await hrefsOf(kept)).toEqual(kept)
    })

    it('script, data and every other scheme lose it, also in disguise', async () => {
      const bad = [
        'javascript:alert(1)',
        'JavaScript:alert(1)',
        ' javascript:alert(1)',
        'javascript:42',
        'vbscript:x',
        'data:text/html,x',
        'aios-res://x/y',
        'aios-local://x',
        'blob:x',
        'ftp://example.com/',
        'tel:123x'
      ]
      expect(await hrefsOf(bad)).toEqual(bad.map(() => null))
    })

    it('a scheme split by characters a browser ignores is still that scheme', () => {
      // XML turns a raw line break in an attribute into a space, so these are given to the hook itself.
      for (const href of ['java\tscript:42', 'java\nscript:42', '\u0001javascript:42']) {
        const a = document.createElement('a')
        a.setAttribute('href', href)
        gateAnchor(a)
        expect(a.getAttribute('href')).toBeNull()
      }
    })

    it('only the href of a link was widened: any other URI attribute loses file: and thread:', () => {
      const box = document.createElement('div')
      box.innerHTML = sanitizeDocumentHtml(
        [
          '<img src="file:///etc/x.png" alt="file: a note">',
          '<img src=" FI\tLE:///etc/x.png">',
          '<img src="thread://t1/e1">',
          '<img src="aios-res:42">',
          '<video src="file:///x.mp4" poster="file:///x.png"></video>',
          '<svg><image href="file:///x.png"></image></svg>',
          '<map><area href="file:///x"></map>',
          '<blockquote cite="file:///x">q</blockquote>'
        ].join('')
      )
      const left = Array.from(box.querySelectorAll('*')).flatMap((e) => Array.from(e.attributes).map((a) => `${a.name}=${a.value}`))
      expect(left).toEqual(['alt=file: a note'])
      const kept = '<img src="data:image/png;base64,AAAA"><a href="file:///x">x</a>'
      expect(sanitizeDocumentHtml(kept)).toContain('src="data:image/png;base64,AAAA"')
      expect(sanitizeDocumentHtml(kept)).toContain('href="file:///x"')
    })

    it('the Markdown renderer keeps a local image (main resolves it) but no thread: one', () => {
      expect(renderMarkdown('![a](file:///x/a.png)').html).toContain('src="file:///x/a.png"')
      expect(renderMarkdown('![a](thread://t1/e1)').html).not.toContain('thread:')
    })

    it('the Markdown renderer gives the same answers', async () => {
      const targets = ['file:///Users/x/a.txt', 'thread://t1/e1', 'docs/a.md', 'https://example.com/', 'ftp://example.com/', 'aios-res://x/y', 'blob:x']
      const box = document.createElement('div')
      box.innerHTML = targets.map((t, i) => renderMarkdown(`[link ${i}](${t})`).html).join('')
      expect(await hrefsOf(targets)).toEqual(Array.from(box.querySelectorAll('a')).map((a) => a.getAttribute('href')))
    })
  })

  it('rejects a byte string that is not a zip (the viewer shows the ja "cannot open" text)', async () => {
    await expect(convertDocxInput({ buffer: Buffer.from('not a zip') })).rejects.toThrow()
  })
})

describe('readWorkbook (synchronous fflate inflation + DOMParser)', () => {
  it('returns the sheets in order excluding hidden sheets', async () => {
    const book = await readWorkbook(fixture('sample.xlsx'))
    expect(book.sheets.map((s) => s.name)).toEqual(['List', 'Empty'])
    expect(book.sheets[1]?.rows).toEqual([])
  })

  it('shared strings (excluding phonetics), inline, numbers, dates, booleans, errors and formula values', async () => {
    const book = await readWorkbook(fixture('sample.xlsx'))
    const rows = book.sheets[0]?.rows ?? []
    expect(rows[0]).toEqual(['Name', 'Inline', null, ' padded text '])
    expect(rows[1]?.[0]).toBe('東京都')
    expect(rows[1]?.[1]).toBe(42)
    expect(formatCell(rows[1]?.[2])).toBe('0.3')
    expect(rows[2]).toEqual([])
    expect(formatCell(rows[3]?.[0])).toBe('2026-10-04')
    expect(formatCell(rows[3]?.[1])).toBe('2026-10-04 12:00')
    // `0.00"m"` does not count the m inside the quotes → it stays a number.
    expect(rows[3]?.[2]).toBe(1.5)
    // Only the time: 0.75 with format 20 (h:mm).
    expect(formatCell(rows[3]?.[3])).toBe('18:00')
    expect(rows[4]?.slice(0, 3)).toEqual([true, '#DIV/0!', 'Namex'])
    expect(sheetExtent(rows)).toEqual({ rows: 5, columns: 4 })
  })

  it('WorkbookError for a non-zip or a zip without a workbook', async () => {
    await expect(readWorkbook(strToU8('nope').buffer as ArrayBuffer)).rejects.toBeInstanceOf(WorkbookError)
    const empty = zipSync({ 'a.xml': strToU8('<a/>') })
    await expect(readWorkbook(empty.buffer as ArrayBuffer)).rejects.toThrow('no-workbook')
  })

  it('does not inflate a part whose declared size exceeds the limit (zip bomb)', async () => {
    // fflate passes the central directory's originalSize to the filter. A large XML filled with zeros shrinks to tens of KB.
    const big = new Uint8Array(129 * 1024 * 1024)
    const bomb = zipSync({ 'xl/worksheets/sheet1.xml': big }, { level: 1 })
    await expect(readWorkbook(bomb.buffer as ArrayBuffer)).rejects.toThrow('part-too-large')
  }, 30_000)
})

describe('small parts of the workbook', () => {
  it('resolvePart turns relative and absolute targets into paths inside the zip', () => {
    expect(resolvePart('xl/workbook.xml', 'worksheets/sheet1.xml')).toBe('xl/worksheets/sheet1.xml')
    expect(resolvePart('xl/workbook.xml', '/xl/worksheets/sheet2.xml')).toBe('xl/worksheets/sheet2.xml')
    expect(resolvePart('xl/workbook.xml', '../docProps/app.xml')).toBe('docProps/app.xml')
    expect(resolvePart('', 'xl/workbook.xml')).toBe('xl/workbook.xml')
  })

  it('parseCellRef', () => {
    expect(parseCellRef('A1')).toEqual({ row: 0, col: 0 })
    expect(parseCellRef('AB12')).toEqual({ row: 11, col: 27 })
    expect(parseCellRef('$C$3')).toEqual({ row: 2, col: 2 })
    expect(parseCellRef('1A')).toBeNull()
  })

  it('isDateFormatCode', () => {
    expect(isDateFormatCode('yyyy/mm/dd')).toBe(true)
    expect(isDateFormatCode('[$-411]ggge"年"m"月"d"日"')).toBe(true)
    expect(isDateFormatCode('[h]:mm:ss')).toBe(true)
    expect(isDateFormatCode('0.00"m"')).toBe(false)
    expect(isDateFormatCode('[Red]#,##0;[Blue]-#,##0')).toBe(false)
    expect(isDateFormatCode('#,##0\\ "円"')).toBe(false)
    expect(isDateFormatCode('General')).toBe(false)
  })

  it('excelSerialToDate handles the 1900 / 1904 systems', () => {
    expect(excelSerialToDate(46299, false).toISOString()).toBe('2026-10-04T00:00:00.000Z')
    expect(excelSerialToDate(46299 - 1462, true).toISOString()).toBe('2026-10-04T00:00:00.000Z')
    expect(excelSerialToDate(1 / 3, false).toISOString()).toBe('1899-12-30T08:00:00.000Z')
  })
})

describe('sheet: the drawn range of a large sheet', () => {
  it('starts with INITIAL_ROWS x INITIAL_COLUMNS and continues STEP at a time', () => {
    let view = initialWindow({ rows: 2000, columns: 120 })
    expect([view.shownRows, view.shownColumns]).toEqual([INITIAL_ROWS, INITIAL_COLUMNS])
    expect(moreRows(view)).toBe(ROW_STEP)
    view = growRows(view)
    expect(view.shownRows).toBe(INITIAL_ROWS + ROW_STEP)
    view = growColumns(growColumns(view))
    expect(view.shownColumns).toBe(120)
    expect(moreColumns(view)).toBe(0)
    while (moreRows(view) > 0) view = growRows(view)
    expect(view.shownRows).toBe(2000)
    expect(COLUMN_STEP).toBeGreaterThan(0)
  })

  it('a small sheet is drawn entirely', () => {
    const view = initialWindow({ rows: 3, columns: 2 })
    expect([view.shownRows, view.shownColumns, moreRows(view), moreColumns(view)]).toEqual([3, 2, 0, 0])
  })

  it('sheetExtent does not count trailing empty rows and columns', () => {
    expect(sheetExtent([['a', null, ''], [], [null, 1], [], ['']])).toEqual({ rows: 3, columns: 2 })
    expect(sheetExtent([])).toEqual({ rows: 0, columns: 0 })
  })

  it('columnLabel', () => {
    expect([0, 25, 26, 51, 52, 701, 702].map(columnLabel)).toEqual(['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA'])
  })

  it('formatCell / isNumericCell', () => {
    expect(formatCell(null)).toBe('')
    expect(formatCell(true)).toBe('TRUE')
    expect(formatCell(0.1 + 0.2)).toBe('0.3')
    expect(formatCell(new Date('2026-01-02T03:04:05Z'))).toBe('2026-01-02 03:04:05')
    expect(isNumericCell(3)).toBe(true)
    expect(isNumericCell(new Date(0))).toBe(true)
    expect(isNumericCell('3')).toBe(false)
  })
})
