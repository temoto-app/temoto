/**
 * Write proposals (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1). Types shared by main and the renderer.
 *
 * An unattended trigger conversation cannot write anywhere. When it calls an extension's side-effect tool that the rule lets it *propose*, aios does not run it:
 * main freezes what was asked (the AI's arguments, what the extension itself says it would do) into a row, and a person approves or declines it in the approval
 * frame. Only that approval runs the extension - with the frozen values, never with anything the renderer sends back.
 * Everything the renderer sees is built by main from the frozen row (no AI-written summary is trusted for the heading).
 */

import { showBlanks } from './display-text.js'

/** How long a proposal can be approved after it was made (owner decision 2026-12-09, Q2: 7 days, fixed for the whole app). */
export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60_000
/** Proposals waiting per conversation / in the whole app (flooding guard, threat T4). */
export const MAX_PENDING_PROPOSALS_PER_THREAD = 10
export const MAX_PENDING_PROPOSALS_TOTAL = 100
/** Limits on what an extension's preview may return (main re-checks them; nothing from the extension is trusted for size). */
export const PROPOSAL_LIMITS = {
  fields: 12,
  label: 40,
  value: 2_000,
  heading: 200,
  body: 20_000,
  material: 16_384
} as const

/**
 * `pending` waits for a person. `executing` is the one moment the extension runs. `done` / `failed` (retryable) / `unknown` (the answer was lost:
 * a person checks the service) are the results. The rest are ways a proposal ended without running.
 */
export type ProposalState =
  | 'pending'
  | 'executing'
  | 'done'
  | 'failed'
  | 'unknown'
  | 'declined'
  | 'expired'
  | 'withdrawn'
  | 'invalidated'
  | 'superseded'

/** States the person can still act on (the frame shows them). */
export const ACTIONABLE_PROPOSAL_STATES: ReadonlySet<ProposalState> = new Set(['pending', 'failed', 'unknown'])

/** Why a proposal was refused before it was made (returned to the AI as a fixed English sentence, never shown as the frame). */
export type ProposalRefusal =
  | 'not-allowed'
  | 'secret-read'
  | 'secret-in-body'
  | 'event-mismatch'
  | 'bad-arguments'
  | 'too-many'
  | 'already-proposed'
  | 'declined-before'
  | 'preview-failed'
  | 'unavailable'

/** Why a decision was not carried out (returned to the renderer). */
export type ProposalDecideRefusal =
  | 'not-found'
  | 'hash-mismatch'
  | 'not-actionable'
  | 'busy'
  | 'expired'
  | 'withdrawn'
  | 'invalidated'
  | 'shutting-down'

/** Why an approved execution did not finish as done. */
export type ProposalFailure = 'not-signed-in' | 'rate-limited' | 'transient' | 'not-found' | 'no-target' | 'rejected' | 'error' | 'timeout' | 'crashed'

export interface ProposalField {
  readonly label: string
  readonly value: string
}

/** One proposal as the renderer sees it. Built by main from the frozen row; every text is already cleaned for display (`sanitizeDisplay`). */
export interface ProposalView {
  readonly id: number
  readonly threadId: string
  /** SHA-256 of the frozen content (the "version"). A decision must carry it back. */
  readonly hash: string
  readonly state: ProposalState
  /** Written by aios: the trigger's name and the operation's name. */
  readonly triggerName: string
  readonly operation: string
  /** Written by the extension from its own data (the original mail's subject, ...). */
  readonly eventHeading: string
  /** The extension's own account of what it will do (To / Subject ...). */
  readonly fields: readonly ProposalField[]
  /** The AI-written text, shown whole in a labelled box. Null once the proposal reached a final state. */
  readonly body: string | null
  readonly irreversible: boolean
  readonly createdAt: number
  readonly expiresAt: number
  /** The failure code of the last execution (`failed` / `unknown`). */
  readonly failure: ProposalFailure | null
  /** Another proposal of this conversation is waiting behind this one (the frame says "n more"). Filled by the list. */
  readonly sameEventPending: boolean
}

export type ProposalDecision = 'execute' | 'decline'

/** What the renderer sends. Only the id, the version and the choice: **never content** (main uses the frozen row). */
export interface ProposalDecideInput {
  readonly id: number
  readonly hash: string
  readonly decision: ProposalDecision
}

export type ProposalDecideResult =
  | { readonly ok: true; readonly state: ProposalState; readonly failure: ProposalFailure | null }
  | { readonly ok: false; readonly reason: ProposalDecideRefusal }

/** Validates a value that came back from the renderer (12.7). Null if the shape is wrong. */
export function checkProposalDecideInput(raw: unknown): ProposalDecideInput | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const { id, hash, decision } = record
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null
  if (decision !== 'execute' && decision !== 'decline') return null
  return { id, hash, decision }
}

/**
 * Text that came from outside (the AI, a mail) is shown as plain text with nothing invisible in it (threat T3): each control / bidirectional /
 * zero-width character becomes a visible `‹U+XXXX›`, so an override cannot reorder the text around it, and a long blank run or a run of blank-looking lines is
 * shortened, so it cannot push what follows away. The same judgment as for a command in the approval frame (`display-text.ts`, TODO 1512).
 */
export function sanitizeDisplay(text: string): string {
  return showBlanks(text, { prose: true })
}

/** A single line for a heading-like field (newlines become spaces). */
export function sanitizeLine(text: string): string {
  return sanitizeDisplay(text).replace(/\s*\n\s*/g, ' ').trim()
}
