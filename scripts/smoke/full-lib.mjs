/**
 * The pure parts of `npm run smoke:full` (TODO 1381): the file builders the checks need, the approval-log reading, the result
 * summary and the pruning of old run directories. Nothing here spawns, reads files or opens sockets, so
 * `test/smoke-full-lib.test.ts` checks it without starting Electron.
 *
 * The checks themselves are in `full-points.mjs`; the runner is `full.mjs`; the launch is `harness.mjs`.
 */
import { Buffer } from 'node:buffer'
import { deflateSync } from 'node:zlib'
import { strToU8, zipSync } from 'fflate'

/** The suffix of a `smoke:full` run directory under `out/smoke/` (the quick smoke's directories have none). */
export const FULL_RUN_SUFFIX = '-full'

/** The hard limit for one whole `smoke:full` run (the launch, every check, one restart and the cleanup). */
export const FULL_TOTAL_TIMEOUT_MS = 600_000

/** The default limit for one check on its own. A check that needs more says so in its table row. */
export const POINT_TIMEOUT_MS = 45_000

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/** A `width` x `height` RGB PNG in a checker pattern (small images are what the "Nearest" check needs: 16 x 16). */
export function checkerPng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1)
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const on = (x + y) % 2 === 0
      raw[row + 1 + x * 3] = on ? 220 : 20
      raw[row + 2 + x * 3] = on ? 60 : 160
      raw[row + 3 + x * 3] = on ? 60 : 220
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

const OOXML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const OOXML_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const OOXML_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OOXML_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const zipText = (files) => zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])))

/** TODO 1441: a minimal .docx with `paragraphs` numbered paragraphs (long enough to scroll). */
export function longDocx(paragraphs) {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const body = Array.from({ length: paragraphs }, (_, i) => `<w:p><w:r><w:t>Paragraph ${i + 1} of the long document</w:t></w:r></w:p>`).join('')
  return zipText({
    '[Content_Types].xml': `${OOXML}<Types xmlns="${OOXML_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `${OOXML}<w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`
  })
}

/** TODO 1542: a minimal .docx with one paragraph per link: `[text, target][]` (external relationships, as Word writes a hyperlink). */
export function linkDocx(links) {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
  const esc = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
  const body = links.map(([text], i) => `<w:p><w:hyperlink r:id="rId${i + 1}"><w:r><w:t>${esc(text)}</w:t></w:r></w:hyperlink></w:p>`).join('')
  const rels = links.map(([, target], i) => `<Relationship Id="rId${i + 1}" Type="${OOXML_REL}/hyperlink" Target="${esc(target)}" TargetMode="External"/>`).join('')
  return zipText({
    '[Content_Types].xml': `${OOXML}<Types xmlns="${OOXML_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}">${rels}</Relationships>`,
    'word/document.xml': `${OOXML}<w:document xmlns:w="${W}" xmlns:r="${OOXML_REL}"><w:body>${body}</w:body></w:document>`
  })
}

/** TODO 1441: a minimal .xlsx with two sheets ("First" / "Second") of `rows` rows each; column A says which sheet (`second-1`, ...). */
export function twoSheetXlsx(rows) {
  const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const sheet = (tag) =>
    `${OOXML}<worksheet xmlns="${S}"><sheetData>` +
    Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${tag}-${i + 1}</t></is></c><c r="B${i + 1}"><v>${i}</v></c></row>`).join('') +
    '</sheetData></worksheet>'
  return zipText({
    '[Content_Types].xml': `${OOXML}<Types xmlns="${OOXML_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
    '_rels/.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/_rels/workbook.xml.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${OOXML_REL}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    'xl/workbook.xml': `${OOXML}<workbook xmlns="${S}" xmlns:r="${OOXML_REL}"><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/worksheets/sheet1.xml': sheet('first'),
    'xl/worksheets/sheet2.xml': sheet('second')
  })
}

/** TODO 1441: a zip of `count` small text entries (a list long enough to scroll). */
export function manyEntryZip(count) {
  const files = {}
  for (let i = 0; i < count; i++) files[`entry-${String(i).padStart(3, '0')}.txt`] = `entry ${i}\n`
  return zipText(files)
}

/** TODO 1441: a unified diff of one file with `lines` lines, every tenth one changed (long enough to scroll). */
export function longPatch(lines) {
  const out = ['diff --git a/long.txt b/long.txt', '--- a/long.txt', '+++ b/long.txt', `@@ -1,${lines} +1,${lines} @@`]
  for (let i = 0; i < lines; i++) out.push(i % 10 === 5 ? `-old ${i}\n+new ${i}` : ` line ${i}`)
  return `${out.join('\n')}\n`
}

/** TODO 1542: a PDF with one A4 page per text (Helvetica, near the top of the page; ASCII without parentheses or backslashes). */
export function textPdf(pages) {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>']
  pages.forEach((text, i) => {
    const content = `BT /F1 24 Tf 72 780 Td (${text}) Tj ET`
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`)
    objects.push(`<</Length ${content.length}>>\nstream\n${content}\nendstream`)
  })
  let out = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const at = out.length
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
    return at
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`
  return Buffer.from(`${out}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`, 'latin1')
}

/** A unified diff with one file and one changed line (what `aios.diff` shows for a `.patch` file). */
export function samplePatch(marker) {
  return [
    'diff --git a/sample.txt b/sample.txt',
    '--- a/sample.txt',
    '+++ b/sample.txt',
    '@@ -1,3 +1,3 @@',
    ' first line',
    '-old line',
    `+new line ${marker}`,
    ' last line',
    ''
  ].join('\n')
}

/**
 * The approval events (`approval.queued` / `approval.auto`) in the app's log rows after the first `skip` rows, for one tool.
 * Each is `{ kind: 'queued' | 'auto', tool, reason }`.
 */
export function approvalEventsSince(rows, skip, tool) {
  const found = []
  for (const row of rows.slice(skip)) {
    if (row.event !== 'approval.queued' && row.event !== 'approval.auto') continue
    if (row.tool !== tool) continue
    found.push({ kind: row.event === 'approval.queued' ? 'queued' : 'auto', tool: row.tool, reason: row.reason ?? null })
  }
  return found
}

/** The number of times `needle` occurs in `text` (the timeline repeats a line once per turn). */
/**
 * TODO 1410 (7): the tool results the fake backend's `ptool` wrote to its log (`<time> ptool result <json>`, one per call, exact).
 * Reading them replaces cutting the result out of the timeline text: the timeline renders markdown, so from an `http://` URL on the
 * quotes of the printed result stay escaped while before it they are not, and no unescaping fits both halves (a value with a real quote in
 * it breaks). Each entry is the inner JSON the gateway's tool returned (`content[0].text` parsed), or its raw text when that is not JSON.
 */
export function ptoolResultsIn(logText) {
  const out = []
  for (const line of logText.split('\n')) {
    const at = line.indexOf(' ptool result ')
    if (at < 0) continue
    let outer
    try {
      outer = JSON.parse(line.slice(at + ' ptool result '.length))
    } catch {
      continue
    }
    const result = outer?.result ?? outer
    const text = result?.content?.[0]?.text
    if (typeof text !== 'string') {
      out.push(result)
      continue
    }
    try {
      out.push(JSON.parse(text))
    } catch {
      out.push(text)
    }
  }
  return out
}

export function countOccurrences(text, needle) {
  if (needle === '') return 0
  let count = 0
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count += 1
  return count
}

/** Which old `smoke:full` run directories to delete so that at most `keep` remain (names sort by time). */
export function fullRunsToPrune(names, keep) {
  const own = names.filter((n) => n.endsWith(FULL_RUN_SUFFIX)).sort()
  return own.slice(0, Math.max(0, own.length - keep))
}

/** The one-line summary of a run: how many checks passed out of how many, and which failed. */
export function summarize(results) {
  const failed = results.filter((r) => !r.ok)
  return {
    total: results.length,
    passed: results.length - failed.length,
    failedIds: failed.map((r) => r.id)
  }
}

/** Checks that two lists of check ids have no duplicates (a duplicate would overwrite a screenshot and confuse the report). */
export function duplicateIds(points) {
  const seen = new Set()
  const dup = []
  for (const p of points) {
    if (seen.has(p.id)) dup.push(p.id)
    seen.add(p.id)
  }
  return dup
}

/** Thrown when one check runs past its own limit. The runner stops the whole run after it (see `abortedResult`). */
export class PointTimeout extends Error {
  constructor(id, ms) {
    super(`check ${id} exceeded its limit of ${ms} ms`)
    this.name = 'PointTimeout'
    this.pointId = id
  }
}

/**
 * Run `run()` and reject with `PointTimeout` after `ms`. The work itself cannot be cancelled (it is a chain of CDP calls), so
 * the caller must not start another check on the same app afterwards: the late steps of the timed-out one would land on it.
 */
export async function withLimit(id, ms, run) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = globalThis.setTimeout(() => reject(new PointTimeout(id, ms)), ms)
  })
  try {
    return await Promise.race([run(), limit])
  } finally {
    globalThis.clearTimeout(timer)
  }
}

/** The result row added when a check timed out and the rest were not run (an honest "stopped", not a flaky pass or fail). */
export function abortedResult(timedOutId, notRunIds) {
  return {
    id: 'aborted',
    title: 'the run stopped after a check timed out',
    ref: 'TODO 1381',
    ok: false,
    ms: 0,
    error: `stopped because ${timedOutId} timed out (it may still be driving the app): ${notRunIds.length} check(s) not run${notRunIds.length > 0 ? ` (${notRunIds.join(', ')})` : ''}`,
    notRun: notRunIds
  }
}

/**
 * Wave 130 bundle 1 (TODO 1432 / 1439 / 1403): page expressions for the Files tree checks. Pure string builders, like the rest of
 * this file. The tree is virtualized (the rows of /tmp come first), so a row that is not drawn yet makes the expression scroll the
 * tree one step and return null; the caller polls it.
 */

/** The centre of the Files tree row whose own label is exactly `name` (scrolled into the middle), or null after one scroll step. */
export function treeRowCenterExpr(name) {
  return `(() => {
  const label = (e) => e.innerText.split(String.fromCharCode(10)).map((x) => x.trim()).filter((x) => x !== '' && x !== '▸' && x !== '▾')
  const rows = [...document.querySelectorAll('[role=treeitem]')]
  const row = rows.find((e) => label(e).includes(${JSON.stringify(name)}))
  if (!row) {
    let box = rows[0] ?? null
    while (box && box.scrollHeight <= box.clientHeight + 1) box = box.parentElement
    if (box) { window.__rowScan = ((window.__rowScan ?? -400) + 400) % (box.scrollHeight + 400); box.scrollTop = window.__rowScan }
    return null
  }
  row.scrollIntoView({ block: 'center' })
  const r = row.getBoundingClientRect()
  return { x: Math.round(r.left + Math.min(60, r.width / 3)), y: Math.round(r.top + r.height / 2), expanded: row.getAttribute('aria-expanded') }
})()`
}

/** What the Files hover bubble shows now: its text lines, the preview frame and picture, and the row it describes. null when none. */
export const FILE_TIP_STATE = `(() => {
  const tip = document.querySelector('.file-detail-tip')
  if (!tip) return null
  const frame = tip.querySelector('.file-detail-preview')
  const img = frame?.querySelector('img') ?? null
  const described = document.querySelector('[role=treeitem][aria-describedby]')
  return {
    lines: tip.innerText.split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean),
    frame: frame ? { w: Math.round(frame.getBoundingClientRect().width), h: Math.round(frame.getBoundingClientRect().height) } : null,
    img: img ? { natural: [img.naturalWidth, img.naturalHeight], complete: img.complete } : null,
    describedRow: described ? described.innerText.trim() : null
  }
})()`

/**
 * The file names of the name-order check (TODO 1437 / 1439 2) in the order the Files tree must list them with the name sort: case mixed,
 * `file2` before `file10`, kana by reading. Ten, so the "… N more" row (TODO 904) does not cut the folder.
 */
export const NAME_ORDER_FILES = Object.freeze([
  'full-ord-Apple.txt',
  'full-ord-apricot.txt',
  'full-ord-Banana.txt',
  'full-ord-file2.txt',
  'full-ord-File3.txt',
  'full-ord-file10.txt',
  'full-ord-あめ.txt',
  'full-ord-かき.txt',
  'full-ord-がっこう.txt',
  'full-ord-ぎんこう.txt'
])

/**
 * Wave 130 bundle 2 (TODO 1399 (19)): a one-sheet .xlsx whose column B is declared wide (`<col min="2" max="2" width="40">`) and
 * column C narrow (width 4); A says the row, B and C carry text. The viewer should draw B wider than C (the file's widths are shown).
 */
export function colWidthXlsx(rows) {
  const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const sheet =
    `${OOXML}<worksheet xmlns="${S}"><cols><col min="2" max="2" width="40" customWidth="1"/><col min="3" max="3" width="4" customWidth="1"/></cols><sheetData>` +
    Array.from({ length: rows }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c><c r="B${i + 1}" t="inlineStr"><is><t>wide-${i + 1}</t></is></c><c r="C${i + 1}" t="inlineStr"><is><t>n-${i + 1}</t></is></c></row>`).join('') +
    '</sheetData></worksheet>'
  return zipText({
    '[Content_Types].xml': `${OOXML}<Types xmlns="${OOXML_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
    '_rels/.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/_rels/workbook.xml.rels': `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}"><Relationship Id="rId1" Type="${OOXML_REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/workbook.xml': `${OOXML}<workbook xmlns="${S}" xmlns:r="${OOXML_REL}"><sheets><sheet name="Widths" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/worksheets/sheet1.xml': sheet
  })
}

/**
 * TODO 1502: a list as people write it in Excel: a title and a note that run over the empty cells beside them, a small summary, a blue heading with white bold
 * text, light blue alternate rows, a centered column, a date format, a pane frozen under the heading (sheet "List"), and a table style, merges,
 * hidden columns / rows, number formats, a narrow number and conditional formats (sheet "Looks").
 */
export function styledXlsx(rows) {
  const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const text = (ref, value, s = 0) => `<c r="${ref}" s="${s}" t="inlineStr"><is><t>${esc(value)}</t></is></c>`
  const num = (ref, value, s = 0) => `<c r="${ref}" s="${s}"><v>${value}</v></c>`
  const row = (r, cells, attrs = '') => `<row r="${r}"${attrs}>${cells}</row>`
  const LETTERS = 'ABCDEFGH'
  const fonts = [
    '<font><sz val="11"/><color theme="1"/><name val="游ゴシック"/></font>',
    '<font><b/><sz val="14"/><color theme="1"/><name val="游ゴシック"/></font>',
    '<font><sz val="10"/><color rgb="FF808080"/><name val="游ゴシック"/></font>',
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="游ゴシック"/></font>',
    '<font><b/><sz val="11"/><color theme="1"/><name val="游ゴシック"/></font>',
    '<font><i/><u/><strike/><sz val="11"/><color rgb="FFC00000"/><name val="Times New Roman"/></font>'
  ]
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>', ...['FF0070C0', 'FFDDEBF7'].map((c) => `<fill><patternFill patternType="solid"><fgColor rgb="${c}"/></patternFill></fill>`)]
  const line = (side) => `<${side} style="thin"><color rgb="FFBFBFBF"/></${side}>`
  const borders = ['<border/>', `<border>${line('left')}${line('right')}${line('top')}${line('bottom')}</border>`, '<border><left style="thick"><color rgb="FFFF0000"/></left><right style="double"><color auto="1"/></right><top style="medium"><color theme="4"/></top><bottom style="dashed"><color auto="1"/></bottom></border>']
  const align = (h, more = '') => `<alignment${h === '' ? '' : ` horizontal="${h}"`}${more}/>`
  const xf = (font, fill, border, fmt, a = '') => `<xf numFmtId="${fmt}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0">${a}</xf>`
  const xfs = [
    xf(0, 0, 0, 0), xf(1, 0, 0, 0), xf(2, 0, 0, 0), xf(4, 3, 1, 0, align('center')), xf(0, 0, 1, 0), // 0-4
    xf(4, 0, 1, 3), xf(3, 2, 1, 0, align('center', ' vertical="center"')), // 5-6
    xf(0, 0, 1, 0, align('center')), xf(0, 3, 1, 0, align('center')), xf(0, 3, 1, 0), // 7-9
    xf(0, 0, 1, 3), xf(0, 3, 1, 3), xf(0, 0, 1, 164), xf(0, 3, 1, 164), // 10-13
    xf(4, 3, 2, 0, align('center', ' vertical="center"')), xf(0, 0, 0, 0, align('left', ' vertical="top" wrapText="1"')), // 14-15
    xf(0, 0, 0, 165), xf(0, 0, 0, 10), xf(0, 0, 0, 11), xf(5, 0, 0, 0), xf(0, 0, 0, 0, align('right')), xf(0, 0, 0, 0, align('left', ' indent="2"')), // 16-21
    xf(0, 0, 0, 0, align('centerContinuous')) // 22
  ]
  const styles = `${OOXML}<styleSheet xmlns="${S}"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy/mm/dd\\ hh:mm"/><numFmt numFmtId="165" formatCode="&quot;¥&quot;#,##0;[Red]&quot;¥&quot;\\-#,##0"/></numFmts><fonts>${fonts.join('')}</fonts><fills>${fills.join('')}</fills><borders>${borders.join('')}</borders><cellXfs>${xfs.join('')}</cellXfs><dxfs><dxf><font><b/><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf></dxfs></styleSheet>`
  const cols = (widths) => `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" ${typeof w === 'number' ? `width="${w}" customWidth="1"` : 'width="9" hidden="1"'}/>`).join('')}</cols>`
  const heads = ['No.', '区分', 'フォルダ', 'ファイル名', '拡張子', 'サイズ (KB)', '更新日時', 'フルパス']
  const list = [
    row(1, text('A1', '共有フォルダのファイル一覧 (DUMMY-A / DUMMY-B)', 1), ' ht="24" customHeight="1"'),
    row(2, text('A2', '対象: /Volumes/share/project の下の全部のファイル。更新日時は取得した時点の値です。', 2)),
    row(4, text('A4', '区分', 3) + text('B4', '件数', 3) + text('C4', '合計 (KB)', 3)),
    row(5, text('A5', 'DUMMY-A の資料', 4) + num('B5', 120, 10) + num('C5', 1234567, 10)),
    row(6, text('A6', 'DUMMY-B', 4) + num('B6', 80, 10) + num('C6', 7654321, 10)),
    row(7, text('A7', '合計', 5) + num('B7', 200, 5) + num('C7', 8888888, 5)),
    row(10, heads.map((h, i) => text(`${LETTERS[i]}10`, h, 6)).join(''), ' ht="21" customHeight="1"')
  ]
  for (let i = 0; i < rows; i++) {
    const r = 11 + i
    const b = i % 2 === 0 ? 0 : 1
    list.push(row(r, num(`A${r}`, i + 1, 7 + b) + text(`B${r}`, i % 3 === 0 ? 'DUMMY-A' : 'DUMMY-B', 7 + b) + text(`C${r}`, `folder-${i % 7}`, [4, 9][b]) + text(`D${r}`, `report_${String(i + 1).padStart(4, '0')}_final_version.xlsx`, [4, 9][b]) + text(`E${r}`, '.xlsx', 7 + b) + num(`F${r}`, (i + 1) * 1234, 10 + b) + num(`G${r}`, 46252 + i / 7 + 0.5653, 12 + b) + text(`H${r}`, `/Volumes/share/project/folder-${i % 7}/report_${String(i + 1).padStart(4, '0')}_final_version.xlsx`, [4, 9][b])))
  }
  const listSheet = `${OOXML}<worksheet xmlns="${S}"><sheetViews><sheetView showGridLines="0" workbookViewId="0"><pane ySplit="10" topLeftCell="A11" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="18.75"/>${cols([6, 11, 14, 34, 8, 13, 18, 70])}<sheetData>${list.join('')}</sheetData></worksheet>`
  const looks = [
    row(1, text('A1', 'Merged over A1:D2', 14)),
    row(3, text('A3', 'Name') + text('B3', 'Q1') + text('C3', 'hidden') + text('D3', 'Q2')),
    ...Array.from({ length: 6 }, (_, i) => row(4 + i, text(`A${4 + i}`, `Item ${i + 1}`) + num(`B${4 + i}`, (i - 2) * 1500, 16) + text(`C${4 + i}`, 'x') + num(`D${4 + i}`, i / 7, 17), i === 1 ? ' hidden="1"' : '')),
    row(11, text('A11', 'wrapped text that needs several lines in this narrow cell', 15) + text('B11', 'long text cut by the next value') + num('D11', 1) + num('E11', 123456789.123, 10)),
    row(12, text('A12', 'styled', 19) + num('B12', 0.000012345, 18) + num('D12', 3.14159265358979) + num('E12', 46252.5, 12)),
    row(13, text('F13', 'right-aligned text that runs to the left', 20) + text('G13', 'indented', 21)),
    row(14, text('A14', 'centered across A:F', 22) + ['B', 'C', 'D', 'E', 'F'].map((c) => `<c r="${c}14" s="22"/>`).join('')),
    row(16, text('E16', 'done') + text('F16', 'open') + text('G16', 'done'))
  ]
  const looksSheet = `${OOXML}<worksheet xmlns="${S}"><sheetFormatPr defaultRowHeight="18.75"/>${cols([12, 12, null, 10, 6, 12, 12])}<sheetData>${looks.join('')}</sheetData><mergeCells count="1"><mergeCell ref="A1:D2"/></mergeCells><conditionalFormatting sqref="E16:G16"><cfRule type="cellIs" dxfId="0" priority="1" operator="equal"><formula>"done"</formula></cfRule></conditionalFormatting><tableParts count="1"><tablePart r:id="rId1" xmlns:r="${OOXML_REL}"/></tableParts></worksheet>`
  const rels = (items) => `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}">${items.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="${OOXML_REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`
  const scheme = [['dk1', '000000'], ['lt1', 'FFFFFF'], ['dk2', '44546A'], ['lt2', 'E7E6E6'], ['accent1', '4472C4'], ['accent2', 'ED7D31'], ['accent3', 'A5A5A5'], ['accent4', 'FFC000'], ['accent5', '5B9BD5'], ['accent6', '70AD47'], ['hlink', '0563C1'], ['folHlink', '954F72']]
  const part = (type) => `application/vnd.openxmlformats-officedocument.spreadsheetml.${type}+xml`
  return zipText({
    '[Content_Types].xml': `${OOXML}<Types xmlns="${OOXML_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${part('sheet.main')}"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${part('worksheet')}"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="${part('worksheet')}"/><Override PartName="/xl/styles.xml" ContentType="${part('styles')}"/><Override PartName="/xl/tables/table1.xml" ContentType="${part('table')}"/><Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>`,
    '_rels/.rels': rels([['officeDocument', 'xl/workbook.xml']]),
    'xl/_rels/workbook.xml.rels': rels([['worksheet', 'worksheets/sheet1.xml'], ['worksheet', 'worksheets/sheet2.xml'], ['styles', 'styles.xml'], ['theme', 'theme/theme1.xml']]),
    'xl/workbook.xml': `${OOXML}<workbook xmlns="${S}" xmlns:r="${OOXML_REL}"><sheets><sheet name="List" sheetId="1" r:id="rId1"/><sheet name="Looks" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/styles.xml': styles,
    'xl/theme/theme1.xml': `${OOXML}<a:theme xmlns:a="${A}" name="Office"><a:themeElements><a:clrScheme name="Office">${scheme.map(([n, c]) => `<a:${n}><a:srgbClr val="${c}"/></a:${n}>`).join('')}</a:clrScheme></a:themeElements></a:theme>`,
    'xl/worksheets/sheet1.xml': listSheet,
    'xl/worksheets/sheet2.xml': looksSheet,
    'xl/worksheets/_rels/sheet2.xml.rels': rels([['table', '../tables/table1.xml']]),
    'xl/tables/table1.xml': `${OOXML}<table xmlns="${S}" id="1" name="T" displayName="T" ref="A3:D9"><autoFilter ref="A3:D9"/><tableColumns count="4"><tableColumn id="1" name="Name"/><tableColumn id="2" name="Q1"/><tableColumn id="3" name="hidden"/><tableColumn id="4" name="Q2"/></tableColumns><tableStyleInfo name="TableStyleMedium2" showRowStripes="1"/></table>`
  })
}

/** Wave 130 bundle 2 (TODO 1426 (4) / 1418): a unified diff of one file with `count` hunks of one changed line each (`@@ … @@ hunk N`). */
export function manyHunkPatch(count) {
  const out = ['diff --git a/many.txt b/many.txt', '--- a/many.txt', '+++ b/many.txt']
  for (let k = 0; k < count; k++) {
    const start = k * 20 + 1
    out.push(`@@ -${start},5 +${start},5 @@ hunk ${k + 1}`, ` a${k}`, ` b${k}`, `-old ${k}`, `+new ${k}`, ` c${k}`, ` d${k}`)
  }
  return `${out.join('\n')}\n`
}

/**
 * TODO 1212 (field check 1223): a workbook whose first sheet holds a table (A1:B3), a sum under it (B5) and a reference to another workbook, plus a
 * pivot cache. `LINKED_XLSX_PARTS` are the parts an edit of one cell must leave as they are.
 */
export const LINKED_XLSX_PARTS = Object.freeze(['xl/tables/table1.xml', 'xl/externalLinks/externalLink1.xml', 'xl/externalLinks/_rels/externalLink1.xml.rels', 'xl/pivotCache/pivotCacheDefinition1.xml', 'xl/worksheets/_rels/sheet1.xml.rels'])
export function linkedXlsx() {
  const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const sheetml = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  const text = (ref, value) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
  const rels = (rows) => `${OOXML}<Relationships xmlns="${OOXML_PKG_REL}">${rows.map(([id, type, target, extra = '']) => `<Relationship Id="${id}" Type="${OOXML_REL}/${type}" Target="${target}"${extra}/>`).join('')}</Relationships>`
  const parts = [
    ['/xl/workbook.xml', 'sheet.main'],
    ['/xl/worksheets/sheet1.xml', 'worksheet'],
    ['/xl/tables/table1.xml', 'table'],
    ['/xl/externalLinks/externalLink1.xml', 'externalLink'],
    ['/xl/pivotCache/pivotCacheDefinition1.xml', 'pivotCacheDefinition']
  ]
  return zipText({
    '[Content_Types].xml': `${OOXML}<Types xmlns="${OOXML_TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${parts.map(([name, type]) => `<Override PartName="${name}" ContentType="${sheetml}.${type}+xml"/>`).join('')}</Types>`,
    '_rels/.rels': rels([['rId1', 'officeDocument', 'xl/workbook.xml']]),
    'xl/_rels/workbook.xml.rels': rels([['rId1', 'worksheet', 'worksheets/sheet1.xml'], ['rId2', 'externalLink', 'externalLinks/externalLink1.xml'], ['rId3', 'pivotCacheDefinition', 'pivotCache/pivotCacheDefinition1.xml']]),
    'xl/workbook.xml': `${OOXML}<workbook xmlns="${S}" xmlns:r="${OOXML_REL}"><sheets><sheet name="Linked" sheetId="1" r:id="rId1"/></sheets><externalReferences><externalReference r:id="rId2"/></externalReferences><pivotCaches><pivotCache cacheId="1" r:id="rId3"/></pivotCaches></workbook>`,
    'xl/worksheets/sheet1.xml':
      `${OOXML}<worksheet xmlns="${S}" xmlns:r="${OOXML_REL}"><sheetData><row r="1">${text('A1', 'Name')}${text('B1', 'Val')}</row>` +
      `<row r="2">${text('A2', 'linked-x')}<c r="B2"><v>2</v></c></row><row r="3">${text('A3', 'linked-y')}<c r="B3"><v>3</v></c></row>` +
      '<row r="5"><c r="B5"><f>SUM(B2:B3)</f><v>5</v></c><c r="C5"><f>[1]Ext!A1</f><v>9</v></c></row></sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>',
    'xl/worksheets/_rels/sheet1.xml.rels': rels([['rId1', 'table', '../tables/table1.xml']]),
    'xl/tables/table1.xml': `${OOXML}<table xmlns="${S}" id="1" name="T1" displayName="T1" ref="A1:B3"><autoFilter ref="A1:B3"/><tableColumns count="2"><tableColumn id="1" name="Name"/><tableColumn id="2" name="Val"/></tableColumns></table>`,
    'xl/externalLinks/externalLink1.xml': `${OOXML}<externalLink xmlns="${S}"><externalBook xmlns:r="${OOXML_REL}" r:id="rId1"><sheetNames><sheetName val="Ext"/></sheetNames></externalBook></externalLink>`,
    'xl/externalLinks/_rels/externalLink1.xml.rels': rels([['rId1', 'externalLinkPath', 'other.xlsx', ' TargetMode="External"']]),
    'xl/pivotCache/pivotCacheDefinition1.xml': `${OOXML}<pivotCacheDefinition xmlns="${S}" recordCount="0"><cacheSource type="worksheet"><worksheetSource name="T1"/></cacheSource><cacheFields count="2"><cacheField name="Name"/><cacheField name="Val"/></cacheFields></pivotCacheDefinition>`
  })
}
