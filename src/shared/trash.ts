/**
 * Moving rows of the Files tree to the OS Trash (TODO 1394, ARCHITECTURE 5.3 / 12.7). Types shared by main and the renderer.
 *
 * **Main does not throw.** Every requested URI gets its own outcome: `ok` (moved, or covered by a folder moved in the same request) or a reason
 * code. Nothing here ever deletes for good: a place with no Trash is refused with `trash-failed`, there is no fallback.
 */
import type { ReasonParams } from './reason.js'

/** The most URIs one request may carry (the tree has one selection today; this only bounds a hostile caller). */
export const TRASH_MAX_ITEMS = 200

export interface TrashOutcome {
  /** The URI exactly as requested (the renderer correlates by it). */
  readonly uri: string
  readonly ok: boolean
  /** A reason code when `ok` is false (`isReasonCode`), else null. */
  readonly reason: string | null
  readonly params?: ReasonParams
}

export interface TrashEntriesResult {
  readonly outcomes: readonly TrashOutcome[]
}
