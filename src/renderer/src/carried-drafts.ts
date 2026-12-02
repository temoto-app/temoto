/**
 * The renderer side of carrying unsaved drafts over a restart for an update (TODO 1333, ARCHITECTURE 8.5).
 *
 * - **Collect**: right before an update restart main asks every window (`update.onCollectDrafts`). The answer is the Composer text per thread and (TODO 1337
 *   item 3) the viewer's draft table (TODO 312 - the file being shown is mirrored into it). **Attachments cannot be carried**, so a window holding any
 *   answers `carriable: false` and the restart waits (losing text is worse than waiting). Over the size limits is the same (`blocked: 'viewer'` for the
 *   viewer's table).
 * - **Restore**: at launch the window asks once for each (`update.takeCarriedDrafts` / `takeCarriedViewerDrafts`) and puts them back into the Composer's
 *   `drafts` and the viewer's `viewerDrafts` **without overwriting anything the window already holds**. The viewer's drafts are then acknowledged
 *   (`ackCarriedViewerDrafts`), and only that removes main's stored copy. A viewer that opens a file waits for this first (`whenCarriedDraftsRestored`), so the
 *   restore-on-open (`restoreDraft`) sees them - including the conflict band when the file changed on disk during the restart.
 *
 * Independent of React and electron (the API and the stores are passed in), so `test/carried-drafts.test.ts` tests it directly.
 */
import type { Attachment } from '@shared/thread.js'
import {
  parseCarriedDrafts,
  parseCarriedViewerDrafts,
  type CarriedDrafts,
  type CarriedDraftsReply,
  type CarriedDraftsRequest,
  type CarriedViewerDrafts,
  type CarriedViewerDraftsHandout
} from '@shared/update.js'
import type { DraftTable } from './viewer-drafts.js'

export interface CarriedDraftsSources {
  readonly drafts: Readonly<Record<string, string>>
  readonly attachments: Readonly<Record<string, readonly Attachment[]>>
  /** TODO 1337 item 3: the viewer's draft table. */
  readonly viewerDrafts?: DraftTable
}

/** What this window answers to a collect request. */
export function collectCarriedDrafts(sources: CarriedDraftsSources): CarriedDraftsReply {
  for (const list of Object.values(sources.attachments)) if (list.length > 0) return { carriable: false }
  const composer: Record<string, string> = {}
  for (const [threadId, text] of Object.entries(sources.drafts)) if (text.trim() !== '') composer[threadId] = text
  const drafts = parseCarriedDrafts({ composer })
  if (drafts === null) return { carriable: false }
  const table: Record<string, { text: string; baseMtimeMs: number }> = {}
  for (const [uri, draft] of Object.entries(sources.viewerDrafts ?? {})) table[uri] = { text: draft.text, baseMtimeMs: draft.baseMtimeMs }
  if (Object.keys(table).length === 0) return { carriable: true, drafts }
  const viewer = parseCarriedViewerDrafts(table)
  return viewer === null ? { carriable: false, blocked: 'viewer' } : { carriable: true, drafts, viewer }
}

/** Put carried drafts back without overwriting anything this window holds (a blank Composer text counts as nothing). */
export function mergeRestoredDrafts(current: { readonly drafts: Readonly<Record<string, string>> }, carried: CarriedDrafts): { readonly drafts: Record<string, string> } {
  const drafts: Record<string, string> = { ...current.drafts }
  for (const [threadId, text] of Object.entries(carried.composer)) {
    if ((drafts[threadId] ?? '').trim() === '') drafts[threadId] = text
  }
  return { drafts }
}

/** TODO 1337 item 3: put carried viewer drafts into the table without overwriting a draft this window already holds for the same URI. */
export function mergeRestoredViewerDrafts(current: DraftTable, carried: CarriedViewerDrafts): DraftTable {
  let next: Record<string, { readonly text: string; readonly baseMtimeMs: number }> | null = null
  for (const [uri, draft] of Object.entries(carried)) {
    if (uri in current) continue
    next ??= { ...current }
    next[uri] = { text: draft.text, baseMtimeMs: draft.baseMtimeMs }
  }
  return next ?? current
}

export interface CarriedDraftsApi {
  onCollectDrafts(listener: (request: CarriedDraftsRequest) => void): unknown
  submitDrafts(requestId: string, reply: CarriedDraftsReply): Promise<void>
  takeCarriedDrafts(): Promise<CarriedDrafts | null>
  takeCarriedViewerDrafts(): Promise<CarriedViewerDraftsHandout | null>
  ackCarriedViewerDrafts(token: string): Promise<void>
}

export interface CarriedDraftsDeps {
  readonly sources: () => CarriedDraftsSources
  /** Write the merged result back into the stores. */
  readonly apply: (merged: { readonly drafts: Record<string, string> }) => void
  /** TODO 1337 item 3: write the merged viewer draft table back. If omitted, the viewer's carried drafts are not taken. */
  readonly applyViewer?: (table: DraftTable) => void
}

/** Resolves once the viewer's carried drafts are in the table (or there were none / it failed). Resolved from the start if nothing is installed. */
let viewerRestored: Promise<void> = Promise.resolve()

/** TODO 1337 item 3: a viewer that opens a file waits for this before it overlays the table's draft (see the module comment). */
export function whenCarriedDraftsRestored(): Promise<void> {
  return viewerRestored
}

/** Wire both directions. A missing entry point (an old preload / a test fake) does nothing. */
export function installCarriedDrafts(api: Partial<CarriedDraftsApi> | undefined, deps: CarriedDraftsDeps): void {
  if (api === undefined) return
  const { onCollectDrafts, submitDrafts, takeCarriedDrafts, takeCarriedViewerDrafts, ackCarriedViewerDrafts } = api
  if (typeof onCollectDrafts === 'function' && typeof submitDrafts === 'function') {
    onCollectDrafts.call(api, (request) => {
      let reply: CarriedDraftsReply
      try {
        reply = collectCarriedDrafts(deps.sources())
      } catch {
        reply = { carriable: false }
      }
      void submitDrafts.call(api, request.id, reply).catch(() => undefined)
    })
  }
  if (typeof takeCarriedDrafts === 'function') {
    void takeCarriedDrafts
      .call(api)
      .then((carried) => {
        if (carried === null) return
        deps.apply(mergeRestoredDrafts(deps.sources(), carried))
      })
      .catch(() => undefined)
  }
  const applyViewer = deps.applyViewer
  if (typeof takeCarriedViewerDrafts === 'function' && applyViewer !== undefined) {
    viewerRestored = takeCarriedViewerDrafts
      .call(api)
      .then((handout) => {
        if (handout === null) return
        // Narrowed again (main sent it, but nothing unchecked goes into the table). Not acknowledged if it does not read: the copy stays for a later launch.
        const drafts = parseCarriedViewerDrafts(handout.drafts)
        if (drafts === null) return
        applyViewer(mergeRestoredViewerDrafts(deps.sources().viewerDrafts ?? {}, drafts))
        if (typeof ackCarriedViewerDrafts === 'function') void ackCarriedViewerDrafts.call(api, handout.token).catch(() => undefined)
      })
      .catch(() => undefined)
  }
}
