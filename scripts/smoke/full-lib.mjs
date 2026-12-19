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

/** Wave 130 bundle 2 (TODO 1426 (4) / 1418): a unified diff of one file with `count` hunks of one changed line each (`@@ … @@ hunk N`). */
export function manyHunkPatch(count) {
  const out = ['diff --git a/many.txt b/many.txt', '--- a/many.txt', '+++ b/many.txt']
  for (let k = 0; k < count; k++) {
    const start = k * 20 + 1
    out.push(`@@ -${start},5 +${start},5 @@ hunk ${k + 1}`, ` a${k}`, ` b${k}`, `-old ${k}`, `+new ${k}`, ` c${k}`, ` d${k}`)
  }
  return `${out.join('\n')}\n`
}
