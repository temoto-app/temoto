/**
 * Write proposals (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1). **Independent of electron.**
 *
 * An unattended trigger conversation does not write anywhere: when it calls a side-effect tool of a bundled extension that its rule lets it *propose*, the gateway
 * hands the call to `propose`, which freezes it into a row (`write_proposals`) and tells the AI "queued, not executed". A person approves or declines it in the approval
 * frame (`decide`); **only an approval runs the extension**, and it runs with the frozen values - never with anything the renderer sends back (it sends an id, the
 * version hash and the choice).
 *
 * Why this is not an approval of the broker (`ApprovalBroker`): the broker's wait is memory tied to a running gateway call and every automatic path (default allow-all,
 * Always allowed, role tables, "do not ask in this conversation", full delegation) can settle it. This service has none of them: nothing in this file imports the broker,
 * and `decide` is reachable from one IPC handler (`registerProposalHandlers`) that only a window's `window.aios` can call.
 *
 * What is guaranteed (design 6.2.6.1 and the owner's safety order of 2026-12-09):
 *  1. Making a proposal sends nothing anywhere. The extension's `preview` is read-only.
 *  2. The approved content is the frozen content: the hash covers the AI's arguments, the extension's preview and the material it executes with. The text in the frame is built here
 *     from the frozen row; nothing the AI wrote is used as a heading.
 *  3. The rule's permission goes through the same owner / fingerprint judgment as 1227 (`allowsProposal`), at making time and again at approval time: a rule that is gone / disabled /
 *     changed owner, or an extension that was updated / disabled / removed, leaves the proposal unexecutable (`invalidated`).
 *  4. Every end of the road has a defined state (see the table in 6.2.6.1 section 6) and a test.
 *  5. The text is only in the encrypted row, dropped at a final state; nothing here is logged (only ids, states and codes).
 */
import { createHash } from 'node:crypto'
import {
  ACTIONABLE_PROPOSAL_STATES,
  MAX_PENDING_PROPOSALS_PER_THREAD,
  MAX_PENDING_PROPOSALS_TOTAL,
  PROPOSAL_LIMITS,
  PROPOSAL_TTL_MS,
  sanitizeDisplay,
  sanitizeLine,
  type ProposalDecideInput,
  type ProposalDecideResult,
  type ProposalFailure,
  type ProposalField,
  type ProposalRefusal,
  type ProposalState,
  type ProposalView
} from '@shared/proposal.js'
import type { PluginToolProposal } from '@shared/plugin.js'
import { errorFields, log } from '../../common/logger.js'
import { redactText } from '../../common/redact.js'
import { canonical } from '../plugin/tool-fingerprint.js'
import type { ProposalCallResult, ResolvedPluginTool } from '../plugin/tools.js'
import { hashTriggerKey } from '../trigger/store.js'
import type { ProposalStore, ProposalRow } from './store.js'

/** What the service needs of the plugin tool relay (`PluginToolRelay` satisfies it). */
export interface ProposalRelay {
  lookup(exposedName: string): ResolvedPluginTool | null
  previewProposal(tool: ResolvedPluginTool, args: Record<string, unknown>): Promise<ProposalCallResult>
  executeProposal(tool: ResolvedPluginTool, args: Record<string, unknown>, material: unknown): Promise<ProposalCallResult>
}

/** What the timeline gets when a proposal ends (a line in the conversation; nothing else is written there). */
export interface ProposalTimelineNote {
  readonly kind: 'executed' | 'failed' | 'unknown' | 'declined' | 'expired' | 'withdrawn' | 'invalidated'
  readonly operation: string
  readonly failure: ProposalFailure | null
}

export interface ProposalDeps {
  readonly store: ProposalStore
  readonly relay: ProposalRelay
  /** The conversation (a live, non-deleted row). */
  readonly threadAlive: (threadId: string) => boolean
  /** The trigger that started the conversation (null for any other conversation). */
  readonly originOf: (threadId: string) => { readonly pluginId: string; readonly triggerId: string } | null
  /** Whether the conversation read a secret (1043). Such a conversation makes no proposal. */
  readonly hasReadSecret: (threadId: string) => boolean
  /** Whether the conversation is the trigger's unattended read-only one right now (no person has spoken). */
  readonly isUnattendedReadOnly: (threadId: string) => boolean
  /**
   * The rule of the trigger permits this tool to be proposed: enabled, and the grant matches the **currently loaded** declaration (name + fingerprint, which includes
   * the extension's identity) - the same judgment as 1227.
   */
  readonly ruleAllowsProposal: (pluginId: string, triggerId: string, tool: string, fingerprint: string) => boolean
  /** Whether this event key's hash is one of the events that started this conversation. */
  readonly eventStartedThread: (pluginId: string, triggerId: string, keyHash: string, threadId: string) => boolean
  readonly triggerName: (pluginId: string, triggerId: string) => string
  /**
   * Whether the extensions' list is complete (identities computed). Until then a tool that is not in the list is not read as "removed" (the same care as `ownersReady`
   * in 6.2.6); omitted counts as ready.
   */
  readonly extensionsReady?: () => boolean
  /** Put one line in the conversation's timeline. */
  readonly note: (threadId: string, note: ProposalTimelineNote) => void
  /** The set of waiting proposals changed (the windows reload their list). */
  readonly onChanged?: () => void
  readonly now?: () => number
}

export type ProposeResult =
  | { readonly kind: 'created'; readonly id: number }
  | { readonly kind: 'duplicate'; readonly id: number }
  | { readonly kind: 'refused'; readonly reason: ProposalRefusal }

/** The frozen content of one proposal (what the hash covers). */
interface Frozen {
  readonly v: 1
  readonly pluginId: string
  readonly tool: string
  readonly fingerprint: string
  readonly identity: string
  /** SHA-256 of the event key (never the key). */
  readonly eventHash: string
  readonly triggerName: string
  readonly operation: string
  readonly bodyArg: string
  readonly irreversible: boolean
  /** The AI's arguments, as validated by the manifest's schema. */
  readonly args: Record<string, unknown>
  /** What the extension itself says it will do, from its own data. */
  readonly shown: { readonly heading: string; readonly fields: readonly ProposalField[] }
  /** What the extension executes with (frozen at preview time). */
  readonly material: unknown
}

/** The exposed gateway name of a tool (the same as `pluginToolExposedName`, kept local so this file does not import the manifest module). */
function exposedName(pluginId: string, tool: string): string {
  return `${pluginId.replace(/\./g, '_')}__${tool}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Every string anywhere inside a JSON value (for the redaction check). */
function* stringsOf(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) for (const item of value) yield* stringsOf(item)
  else if (isPlainRecord(value)) for (const item of Object.values(value)) yield* stringsOf(item)
}

/** The preview an extension returned, validated and bounded. Null if anything is off (the proposal is then not made). */
export function checkPreview(value: unknown): { heading: string; fields: ProposalField[]; material: unknown } | null {
  if (!isPlainRecord(value)) return null
  const { heading, fields, material } = value
  if (typeof heading !== 'string' || !Array.isArray(fields) || fields.length > PROPOSAL_LIMITS.fields) return null
  const out: ProposalField[] = []
  for (const field of fields as unknown[]) {
    if (!isPlainRecord(field) || typeof field['label'] !== 'string' || typeof field['value'] !== 'string') return null
    if (field['label'].length > PROPOSAL_LIMITS.label || field['value'].length > PROPOSAL_LIMITS.value) return null
    out.push({ label: field['label'], value: field['value'] })
  }
  if (heading.length > PROPOSAL_LIMITS.heading) return null
  let roundTripped: unknown
  try {
    const text = JSON.stringify(material ?? null)
    if (text === undefined || text.length > PROPOSAL_LIMITS.material) return null
    roundTripped = JSON.parse(text)
  } catch {
    return null
  }
  return { heading, fields: out, material: roundTripped }
}

function parseFrozen(row: ProposalRow): Frozen | null {
  if (row.payload === null) return null
  try {
    const value: unknown = JSON.parse(row.payload)
    return isPlainRecord(value) && value['v'] === 1 ? (value as unknown as Frozen) : null
  } catch {
    return null
  }
}

export class ProposalService {
  private stopped = false
  private readonly inflight = new Set<Promise<unknown>>()
  /** Proposals made during a turn, per conversation, for the one notification at the end of it. */
  private readonly madeSinceNotice = new Map<string, number>()

  constructor(private readonly deps: ProposalDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private changed(): void {
    if (this.stopped) return
    // Inside a sweep the notices are folded into one (`onChanged` re-lists, which sweeps again).
    if (this.sweeping) {
      this.dirty = true
      return
    }
    this.deps.onChanged?.()
  }

  private sweeping = false
  private dirty = false
  /** False until `start()`: a press before the launch-time settling is told to wait. */
  private started = false

  /**
   * Synchronous, once, **before any window can press anything** (before the IPC is registered): an `executing` row left by a quit or a crash means the answer is lost
   * (`unknown`, never run again automatically). Nothing this process started can be in that state yet, so a run begun later is never touched.
   */
  recoverInterrupted(): void {
    try {
      for (const row of this.deps.store.markInterruptedUnknown(this.now())) {
        log.warn('proposal.interrupted', { id: row.id })
      }
    } catch (err) {
      log.error('proposal.recover.failed', errorFields(err))
    }
  }

  /** After the extensions' identities are known: old final rows are deleted, and what already expired / lost its conversation is settled. Presses are accepted from here. */
  start(): void {
    try {
      this.deps.store.sweepOld(this.now())
    } catch (err) {
      log.error('proposal.start.failed', errorFields(err))
    }
    this.started = true
    this.sweep()
  }

  /** Shutdown (12.9): accept nothing afterwards, and wait for the executions that are running (nothing writes to the DB after it is closed). */
  async stop(): Promise<void> {
    this.stopped = true
    await Promise.allSettled([...this.inflight])
  }

  /**
   * The gates that need no I/O, used by the approval stage (`unattendedAllows`) to let a proposal call through to the tool stage and by `propose`:
   * the conversation is the trigger's unattended read-only one, the tool is a bundled extension's side-effect tool with a `proposal` declaration, and the rule permits it.
   */
  canPropose(threadId: string, tool: ResolvedPluginTool): boolean {
    if (this.stopped) return false
    const decl = tool.declaration.proposal
    if (decl === undefined || !tool.sideEffect || !tool.bundled || tool.fingerprint === '' || (tool.identity ?? null) === null) return false
    if (tool.pendingConsent.length > 0) return false
    if (!this.deps.isUnattendedReadOnly(threadId)) return false
    const origin = this.deps.originOf(threadId)
    // The tool must be the event's own extension's (a rule of one extension never proposes another's tool).
    if (origin === null || origin.pluginId !== tool.pluginId) return false
    return this.deps.ruleAllowsProposal(origin.pluginId, origin.triggerId, tool.declaration.name, tool.fingerprint)
  }

  /**
   * Make a proposal from an unattended call. Nothing is sent anywhere. The refusals are the "lines no approval can move" of 6.2.6.1 (secret read, secret-shaped text, an event
   * of another conversation, too many, an event already proposed or declined): the caller answers the AI with a fixed sentence and leaves a refusal in the timeline.
   */
  async propose(threadId: string, tool: ResolvedPluginTool, args: Record<string, unknown>): Promise<ProposeResult> {
    const refuse = (reason: ProposalRefusal): ProposeResult => {
      log.info('proposal.refused', { threadId, tool: tool.declaration.name, reason })
      return { kind: 'refused', reason }
    }
    if (this.stopped) return refuse('unavailable')
    if (!this.canPropose(threadId, tool)) return refuse('not-allowed')
    const decl = tool.declaration.proposal as PluginToolProposal
    const origin = this.deps.originOf(threadId)
    if (origin === null) return refuse('not-allowed')
    // A conversation that read a secret makes no proposal: the AI may be carrying it out (threat T1).
    if (this.deps.hasReadSecret(threadId)) return refuse('secret-read')
    const eventKey = args[decl.eventKeyArg]
    const body = args[decl.bodyArg]
    if (typeof eventKey !== 'string' || eventKey === '' || eventKey.length > 256) return refuse('bad-arguments')
    if (typeof body !== 'string' || body.trim() === '' || body.length > PROPOSAL_LIMITS.body) return refuse('bad-arguments')
    // The text that would be sent is not redacted (that would change what is sent). If redaction *would* change anything, no proposal is made.
    for (const text of stringsOf(args)) {
      if (redactText(text).text !== text) return refuse('secret-in-body')
    }
    // The event: the key's hash must be an event that started THIS conversation (matched by main from its own rows; the AI's word is not used).
    const eventHash = hashTriggerKey(eventKey)
    if (!this.deps.eventStartedThread(origin.pluginId, origin.triggerId, eventHash, threadId)) return refuse('event-mismatch')

    const preview = await this.deps.relay.previewProposal(tool, args)
    if (this.stopped) return refuse('unavailable')
    if (!preview.ok) return refuse('preview-failed')
    const checked = checkPreview(preview.value)
    if (checked === null) return refuse('preview-failed')

    // From here to the insert there is no await: the checks and the write are one synchronous step (nothing can slip in between).
    // The world may have changed while the preview ran, so the gates that depend on it are looked at again.
    const current = this.deps.relay.lookup(exposedName(tool.pluginId, tool.declaration.name))
    if (current === null || current.fingerprint !== tool.fingerprint || !this.canPropose(threadId, current)) return refuse('not-allowed')
    if (this.deps.hasReadSecret(threadId)) return refuse('secret-read')
    const frozen: Frozen = {
      v: 1,
      pluginId: tool.pluginId,
      tool: tool.declaration.name,
      fingerprint: tool.fingerprint,
      identity: tool.identity as string,
      eventHash,
      triggerName: this.deps.triggerName(origin.pluginId, origin.triggerId),
      operation: tool.declaration.title ?? tool.declaration.name,
      bodyArg: decl.bodyArg,
      irreversible: decl.irreversible === true,
      args,
      shown: { heading: checked.heading, fields: checked.fields },
      material: checked.material
    }
    const payload = canonical(frozen)
    const hash = createHash('sha256').update(payload, 'utf8').digest('hex')
    const now = this.now()

    const { store } = this.deps
    const sameEvent = store.sameEvent(tool.pluginId, tool.declaration.name, eventHash)
    // A person declined this event: the AI does not get to rephrase and ask again (whatever the conversation).
    if (sameEvent.some((row) => row.state === 'declined')) return refuse('declined-before')
    for (const row of sameEvent) {
      if (row.state === 'pending' && row.threadId === threadId && row.hash === hash) {
        // The AI called twice with the same content (a retry): one frame, the same id.
        return { kind: 'duplicate', id: row.id }
      }
    }
    // Anything else already proposed for this event blocks a new one: another conversation's live / done proposal, or this conversation's done / running / failed one
    // (a retry is the person's button, not a second proposal).
    const blocking = sameEvent.some(
      (row) =>
        row.state === 'executing' ||
        row.state === 'done' ||
        row.state === 'failed' ||
        row.state === 'unknown' ||
        (row.state === 'pending' && row.threadId !== threadId)
    )
    if (blocking) return refuse('already-proposed')
    if (store.pendingOfThread(threadId) >= MAX_PENDING_PROPOSALS_PER_THREAD || store.pendingTotal() >= MAX_PENDING_PROPOSALS_TOTAL) {
      return refuse('too-many')
    }
    let id = 0
    store.transaction(() => {
      // A different content for the same event in this conversation replaces the older pending one (the person sees one frame).
      for (const row of sameEvent) {
        if (row.state === 'pending' && row.threadId === threadId) store.settle(row.id, 'pending', 'superseded', now)
      }
      id = store.add({
        threadId,
        pluginId: tool.pluginId,
        triggerId: origin.triggerId,
        tool: tool.declaration.name,
        toolFingerprint: tool.fingerprint,
        identity: tool.identity as string,
        eventHash,
        hash,
        irreversible: decl.irreversible === true,
        payload,
        bodyLen: body.length,
        createdAt: now,
        expiresAt: now + PROPOSAL_TTL_MS
      })
    })
    this.madeSinceNotice.set(threadId, (this.madeSinceNotice.get(threadId) ?? 0) + 1)
    log.info('proposal.created', { id, threadId, tool: tool.declaration.name })
    this.changed()
    return { kind: 'created', id }
  }

  /** The number of proposals this conversation made since the last call (the one notification at the end of the turn), and reset. */
  takeMadeCount(threadId: string): number {
    const n = this.madeSinceNotice.get(threadId) ?? 0
    this.madeSinceNotice.delete(threadId)
    return n
  }

  /** The count waiting on a person in this conversation. */
  pendingCountOf(threadId: string): number {
    return this.list().filter((view) => view.threadId === threadId && ACTIONABLE_PROPOSAL_STATES.has(view.state)).length
  }

  /**
   * What the windows show: the live proposals (waiting, running, failed, unknown), oldest first. Expired ones and ones whose conversation is gone are settled first
   * (so the list never offers something that can no longer be run).
   */
  list(): readonly ProposalView[] {
    if (this.stopped) return []
    this.sweep()
    const rows = this.deps.store.live()
    return rows.flatMap((row, index) => {
      const view = this.viewOf(row, rows.slice(0, index))
      return view === null ? [] : [view]
    })
  }

  private viewOf(row: ProposalRow, earlier: readonly ProposalRow[]): ProposalView | null {
    const frozen = parseFrozen(row)
    // A live row whose content cannot be read is not offered (nothing can be run from it).
    if (frozen === null) return null
    const body = frozen.args[frozen.bodyArg]
    return {
      id: row.id,
      threadId: row.threadId,
      hash: row.hash,
      state: row.state,
      triggerName: sanitizeLine(frozen.triggerName),
      operation: sanitizeLine(frozen.operation),
      eventHeading: sanitizeLine(frozen.shown.heading),
      fields: frozen.shown.fields.map((field) => ({ label: sanitizeLine(field.label), value: sanitizeLine(field.value) })),
      body: typeof body === 'string' ? sanitizeDisplay(body) : null,
      irreversible: row.irreversible,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      failure: row.failure,
      sameEventPending: earlier.some((other) => other.threadId === row.threadId && other.state === 'pending')
    }
  }

  /**
   * A person's decision. **Content never comes from the caller**: it names a proposal and the version it saw, and main runs the frozen row.
   *  - `decline`: the proposal ends (`declined`, content dropped, remembered so the same event is not proposed again).
   *  - `execute`: expiry, the conversation, the tool's fingerprint / identity and the rule's permission are checked against **now**; then the row is claimed
   *    (`pending|failed|unknown` -> `executing`, one compare-and-set, so a double press runs it once) and the extension runs with the frozen values.
   */
  decide(input: ProposalDecideInput): Promise<ProposalDecideResult> {
    const work = this.decideNow(input)
    this.inflight.add(work)
    void work.finally(() => this.inflight.delete(work)).catch(() => undefined)
    return work
  }

  private async decideNow(input: ProposalDecideInput): Promise<ProposalDecideResult> {
    if (this.stopped) return { ok: false, reason: 'shutting-down' }
    if (!this.started) return { ok: false, reason: 'busy' }
    const { store } = this.deps
    const row = store.get(input.id)
    if (row === null) return { ok: false, reason: 'not-found' }
    if (row.hash !== input.hash) return { ok: false, reason: 'hash-mismatch' }
    if (row.state === 'executing') return { ok: false, reason: 'busy' }
    if (!ACTIONABLE_PROPOSAL_STATES.has(row.state)) return { ok: false, reason: 'not-actionable' }
    const frozen = parseFrozen(row)
    const now = this.now()
    const operation = frozen?.operation ?? row.tool

    if (input.decision === 'decline') {
      if (!store.settle(row.id, row.state, 'declined', now)) return { ok: false, reason: 'busy' }
      this.deps.note(row.threadId, { kind: 'declined', operation, failure: null })
      log.info('proposal.declined', { id: row.id })
      this.changed()
      return { ok: true, state: 'declined', failure: null }
    }

    // ---- execute: look at the world as it is now ----
    if (now >= row.expiresAt) {
      this.finishWithout(row, 'expired', operation)
      return { ok: false, reason: 'expired' }
    }
    if (!this.deps.threadAlive(row.threadId)) {
      this.finishWithout(row, 'withdrawn', operation)
      return { ok: false, reason: 'withdrawn' }
    }
    // A reversible operation (a draft) may be run again after `failed` / `unknown`; an irreversible one whose answer was lost is for the person to check at the service.
    if (row.state === 'unknown' && row.irreversible) return { ok: false, reason: 'not-actionable' }
    if (frozen === null) {
      this.finishWithout(row, 'invalidated', operation)
      return { ok: false, reason: 'invalidated' }
    }
    const tool = this.deps.relay.lookup(exposedName(row.pluginId, row.tool))
    const stillOk =
      tool !== null &&
      tool.bundled &&
      tool.sideEffect &&
      tool.declaration.proposal !== undefined &&
      tool.fingerprint === row.toolFingerprint &&
      tool.fingerprint === frozen.fingerprint &&
      tool.identity === row.identity &&
      this.deps.ruleAllowsProposal(row.pluginId, row.triggerId, row.tool, tool.fingerprint)
    if (!stillOk || tool === null) {
      this.finishWithout(row, 'invalidated', operation)
      return { ok: false, reason: 'invalidated' }
    }

    // The one moment the state changes to `executing`. If this write fails, nothing runs.
    let claimed = false
    try {
      claimed = store.claimExecution(row.id, row.hash, row.state, now)
    } catch (err) {
      log.error('proposal.claim.failed', { id: row.id, ...errorFields(err) })
      return { ok: false, reason: 'busy' }
    }
    if (!claimed) return { ok: false, reason: 'busy' }
    this.changed()

    const result = await this.deps.relay.executeProposal(tool, frozen.args, frozen.material)
    // The DB is still open here: `stop()` waits for this call before the shutdown step that closes it.
    const done = this.now()
    if (result.ok) {
      if (!this.settleRan(row, 'done', done)) return { ok: false, reason: 'busy' }
      this.deps.note(row.threadId, { kind: 'executed', operation, failure: null })
      log.info('proposal.executed', { id: row.id })
      this.changed()
      return { ok: true, state: 'done', failure: null }
    }
    if (result.answerLost) {
      // It may or may not have happened. Never run again automatically; a reversible one can be run again by a person, an irreversible one is for the person to check.
      if (!this.settleRan(row, 'unknown', done, { failure: result.failure, keepPayload: !row.irreversible })) return { ok: false, reason: 'busy' }
      this.deps.note(row.threadId, { kind: 'unknown', operation, failure: result.failure })
      log.warn('proposal.unknown', { id: row.id, failure: result.failure })
      this.changed()
      return { ok: true, state: 'unknown', failure: result.failure }
    }
    if (!this.settleRan(row, 'failed', done, { failure: result.failure, keepPayload: true })) return { ok: false, reason: 'busy' }
    this.deps.note(row.threadId, { kind: 'failed', operation, failure: result.failure })
    log.warn('proposal.failed', { id: row.id, failure: result.failure })
    this.changed()
    return { ok: true, state: 'failed', failure: result.failure }
  }

  /**
   * Record the outcome of a run this process started. If the row is no longer `executing` (something else changed it) the outcome must not be hidden: the mismatch is
   * logged and the caller reports `busy` instead of a state the DB does not hold.
   */
  private settleRan(row: ProposalRow, state: ProposalState, now: number, options: { failure?: ProposalFailure | null; keepPayload?: boolean } = {}): boolean {
    let ok = false
    try {
      ok = this.deps.store.settle(row.id, 'executing', state, now, options)
    } catch (err) {
      log.error('proposal.settle.failed', { id: row.id, ...errorFields(err) })
    }
    if (!ok) {
      log.error('proposal.settle.mismatch', { id: row.id, wanted: state })
      this.changed()
    }
    return ok
  }

  /** End a proposal without running it (the content is dropped). */
  private finishWithout(row: ProposalRow, state: Extract<ProposalState, 'expired' | 'withdrawn' | 'invalidated'>, operation: string): void {
    if (this.deps.store.settle(row.id, row.state, state, this.now())) {
      this.deps.note(row.threadId, { kind: state, operation, failure: null })
      log.info('proposal.ended', { id: row.id, state })
      this.changed()
    }
  }

  /**
   * Settle what can no longer be run: past its time (`expired`), its conversation was deleted (`withdrawn`), the extension was updated / disabled / removed or the rule
   * no longer permits it (`invalidated`). Called by `list` and at launch, so the same judgment as `decide`'s applies without a press.
   */
  sweep(): void {
    if (this.stopped || this.sweeping) return
    this.sweeping = true
    this.dirty = false
    try {
      this.sweepRows()
    } finally {
      this.sweeping = false
    }
    if (this.dirty) {
      this.dirty = false
      this.changed()
    }
  }

  private sweepRows(): void {
    const now = this.now()
    for (const row of this.deps.store.live()) {
      if (row.state === 'executing') continue
      const frozen = parseFrozen(row)
      const operation = frozen?.operation ?? row.tool
      try {
        if (now >= row.expiresAt) this.finishWithout(row, 'expired', operation)
        else if (!this.deps.threadAlive(row.threadId)) this.finishWithout(row, 'withdrawn', operation)
        else if (frozen === null) this.finishWithout(row, 'invalidated', operation)
        else {
          const tool = this.deps.relay.lookup(exposedName(row.pluginId, row.tool))
          const ok =
            tool !== null &&
            tool.bundled &&
            tool.declaration.proposal !== undefined &&
            tool.fingerprint === row.toolFingerprint &&
            tool.identity === row.identity &&
            this.deps.ruleAllowsProposal(row.pluginId, row.triggerId, row.tool, tool.fingerprint)
          // Extensions load a moment after launch: until the list is complete a missing tool is not read as "removed" (the same care as `ownersReady` in 6.2.6).
          if (!ok && (tool !== null || this.deps.extensionsReady?.() !== false)) this.finishWithout(row, 'invalidated', operation)
        }
      } catch (err) {
        log.error('proposal.sweep.failed', { id: row.id, ...errorFields(err) })
      }
    }
  }
}
