/**
 * The pure parts of `npm run smoke:full` (TODO 1381): the file builders the checks need, the approval-log reading, the result
 * summary and the pruning of old run directories. Nothing here spawns, reads files or opens sockets, so
 * `test/smoke-full-lib.test.ts` checks it without starting Electron.
 *
 * The checks themselves are in `full-points.mjs`; the runner is `full.mjs`; the launch is `harness.mjs`.
 */
import { Buffer } from 'node:buffer'
import { deflateSync } from 'node:zlib'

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
