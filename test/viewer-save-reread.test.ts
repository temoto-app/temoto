/**
 * TODO 1559: what the pane holds after a save. The draft can grow while the file is written and while it is read again; in either case what
 * was read must not replace what the viewer shows.
 */
import { describe, expect, it } from 'vitest'
import { resourceAfterSave } from '../src/renderer/src/viewer-save-reread.js'
import type { ViewerResource } from '../src/shared/types.js'

const before = { kind: 'binary', resourceUrl: 'aios-res://t?m=1', size: 10, mtimeMs: 1, cellEdits: true } as const
const read = { kind: 'binary', resourceUrl: 'aios-res://t?m=2', size: 12, mtimeMs: 2, cellEdits: true } as const
const written = { mtimeMs: 2, size: 12 }

function setup(draft: string | null = 'saved'): {
  draft: { now: string | null }
  reads: Array<(resource: ViewerResource) => void>
  run: (resource?: Parameters<typeof resourceAfterSave>[0]['resource']) => ReturnType<typeof resourceAfterSave>
} {
  const state = { now: draft }
  const reads: Array<(resource: ViewerResource) => void> = []
  return {
    draft: state,
    reads,
    run: (resource = before) =>
      resourceAfterSave({
        resource,
        saved: 'saved',
        written,
        draftNow: () => state.now,
        read: () => new Promise((resolve) => reads.push(resolve))
      })
  }
}

describe('resourceAfterSave', () => {
  it('shows what was read when nothing was edited', async () => {
    const t = setup()
    const after = t.run()
    t.reads[0]!(read)
    expect(await after).toEqual({ newer: false, resource: read })
  })

  it('does not read again when the draft grew during the write, and keeps the URL and size the viewer compares', async () => {
    const t = setup('saved+1')
    expect(await t.run()).toEqual({ newer: true, resource: { ...before, mtimeMs: 2 } })
    expect(t.reads).toHaveLength(0)
  })

  it('keeps the old contents when edits arrive while reading, however late the answer is', async () => {
    const t = setup()
    const after = t.run()
    t.draft.now = 'saved+1'
    await new Promise((resolve) => setTimeout(resolve, 5))
    t.draft.now = 'saved+2'
    t.reads[0]!(read)
    expect(await after).toEqual({ newer: true, resource: { ...before, mtimeMs: 2 } })
  })

  it('an edit that was taken back while reading leaves nothing newer', async () => {
    const t = setup()
    const after = t.run()
    t.draft.now = 'saved+1'
    t.draft.now = 'saved'
    t.reads[0]!(read)
    expect((await after).newer).toBe(false)
  })

  it('advances only the base when the file cannot be read back', async () => {
    const t = setup()
    const after = t.run()
    t.reads[0]!({ kind: 'error', message: 'binary' })
    expect(await after).toEqual({ newer: false, resource: { ...before, mtimeMs: 2, size: 12 } })
  })

  it('a text body is never read again', async () => {
    const t = setup('saved+1')
    const after = await t.run({ kind: 'text', text: 'old', mtimeMs: 1, size: 3, truncated: false })
    expect(after).toEqual({ newer: true, resource: { kind: 'text', text: 'saved', mtimeMs: 2, size: 12, truncated: false } })
    expect(t.reads).toHaveLength(0)
  })
})
