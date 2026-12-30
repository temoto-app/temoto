/**
 * What the pane shows after a successful save (ARCHITECTURE 7.4.9.1). Outside `ViewerPane` so that the order of the events around the
 * two round trips (write, then read) can be tested.
 */
import type { ViewerResource } from '@shared/types.js'

export interface AfterSave {
  /** The resource to hold from now on. */
  readonly resource: ViewerResource
  /** There are edits the write did not include: keep the draft, and do not advance the content version. */
  readonly newer: boolean
}

export async function resourceAfterSave(options: {
  readonly resource: Exclude<ViewerResource, { readonly kind: 'error' }>
  /** The draft that was written. */
  readonly saved: string
  readonly written: { readonly mtimeMs: number; readonly size: number }
  /** The draft as it is now. */
  readonly draftNow: () => string | null
  readonly read: () => Promise<ViewerResource>
}): Promise<AfterSave> {
  const { resource, saved, draftNow, read } = options
  const { mtimeMs, size } = options.written
  const edited = (): boolean => draftNow() !== null && draftNow() !== saved
  if (resource.kind === 'text') return { resource: { ...resource, text: saved, mtimeMs, size }, newer: edited() }
  // Edits added during the save: the viewer stays on what it shows (original workbook + the list of edits) and only the base mtime
  // advances. The size stays too: the viewer reads the file again when it changes, and would drop the list (TODO 1212 stage 1).
  const stay: AfterSave = { resource: { ...resource, mtimeMs }, newer: true }
  if (edited()) return stay
  // Make the viewer re-read the workbook that was written (the URL changes with the mtime - `withCacheBust`). If it cannot be read, only the base advances.
  const reread = await read()
  // TODO 1559: edits made while reading are just as new. Showing what was read would drop them.
  if (edited()) return stay
  return { resource: reread.kind === 'binary' ? { ...reread, mtimeMs, size } : { ...resource, mtimeMs, size }, newer: false }
}
