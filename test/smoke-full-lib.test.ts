/**
 * The pure parts of `npm run smoke:full` (TODO 1381, `scripts/smoke/full-lib.mjs` and the check table `full-points.mjs`).
 * Electron is never started here.
 */
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import * as lib from '../scripts/smoke/full-lib.mjs'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { POINTS } from '../scripts/smoke/full-points.mjs'

describe('smoke:full helpers', () => {
  it('builds a valid PNG of the requested size', () => {
    const png: Buffer = lib.checkerPng(16, 16)
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(png.readUInt32BE(16)).toBe(16)
    expect(png.readUInt32BE(20)).toBe(16)
    expect(png.subarray(png.length - 8, png.length - 4).toString('ascii')).toBe('IEND')
  })

  it('reads the gateway tool results from the fake backend log exactly, whatever the timeline shows', () => {
    const inner = { opened: true, url: 'http://127.0.0.1:1/x', text: 'textbox "Message" [e1]' }
    const line = (value: unknown) => `2026-12-13T00:00:00.000Z ptool result ${JSON.stringify({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] }, jsonrpc: '2.0', id: 4 })}`
    const log = ['2026-12-13T00:00:00.000Z turn "x"', line(inner), line({ ok: true }), '2026-12-13T00:00:01.000Z ptool result not json', '2026-12-13T00:00:02.000Z ptool result {"result":{"content":[{"type":"text","text":"plain words"}]}}'].join('\n')
    expect(lib.ptoolResultsIn(log)).toEqual([inner, { ok: true }, 'plain words'])
  })

  it('reads approval events of one tool after a log position', () => {
    const rows = [
      { event: 'approval.auto', tool: 'Bash', reason: 'default' },
      { event: 'approval.queued', tool: 'Bash', reason: 'strict' },
      { event: 'approval.queued', tool: 'Edit', reason: 'strict' },
      { event: 'other' }
    ]
    expect(lib.approvalEventsSince(rows, 1, 'Bash')).toEqual([{ kind: 'queued', tool: 'Bash', reason: 'strict' }])
    expect(lib.approvalEventsSince(rows, 0, 'Bash')).toHaveLength(2)
  })

  it('counts non-overlapping occurrences', () => {
    expect(lib.countOccurrences('a-a-a', 'a')).toBe(3)
    expect(lib.countOccurrences('aaaa', 'aa')).toBe(2)
    expect(lib.countOccurrences('abc', '')).toBe(0)
  })

  it('prunes only its own run directories', () => {
    const names = ['2026-1-full', '2026-2-full', '2026-3-full', '2026-4']
    expect(lib.fullRunsToPrune(names, 2)).toEqual(['2026-1-full'])
    expect(lib.fullRunsToPrune(names, 5)).toEqual([])
  })

  it('summarizes results', () => {
    expect(lib.summarize([{ id: 'a', ok: true }, { id: 'b', ok: false }])).toEqual({ total: 2, passed: 1, failedIds: ['b'] })
  })

  it('has unique check ids, each with a TODO reference and a title', () => {
    expect(lib.duplicateIds(POINTS)).toEqual([])
    for (const p of POINTS as { id: string; ref: string; title: string; run: unknown }[]) {
      expect(p.ref).toMatch(/TODO|T\d+/)
      expect(p.title.length).toBeGreaterThan(10)
      expect(typeof p.run).toBe('function')
    }
    expect(POINTS.length).toBeGreaterThanOrEqual(15)
  })

  it('rejects a check that runs past its limit with PointTimeout', async () => {
    const never = new Promise<void>(() => undefined)
    await expect(lib.withLimit('slow-one', 20, () => never)).rejects.toBeInstanceOf(lib.PointTimeout)
    await expect(lib.withLimit('fast-one', 200, async () => 'done')).resolves.toBe('done')
  })

  it('reports the checks that were not run after a time-out', () => {
    const row = lib.abortedResult('b', ['c', 'd'])
    expect(row.ok).toBe(false)
    expect(row.notRun).toEqual(['c', 'd'])
    expect(row.error).toContain('b timed out')
    expect(row.error).toContain('2 check(s) not run')
  })
})
