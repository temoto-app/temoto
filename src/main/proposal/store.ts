/**
 * The table of write proposals (TODO 1392 stage 3a, migration 53, ARCHITECTURE 6.2.6.1). **Written only by main's `ProposalService`.**
 *
 * One row per proposal. `payload` is the frozen content (canonical JSON): the one copy of the AI's text until the row reaches a final state, in the encrypted DB
 * (constraint 11). A final state (`done` / `declined` / `expired` / `withdrawn` / `invalidated` / `superseded`) sets it to NULL and keeps only `body_len`
 * (constraint 9: no second copy of text that is not needed). `failed` and `unknown` keep it so a person can run it again. Nothing here is logged.
 * The row is never rewritten while it is `pending`: a change of content is a new proposal.
 */
import type { Database, Statement } from 'better-sqlite3-multiple-ciphers'
import type { ProposalFailure, ProposalState } from '@shared/proposal.js'

export interface ProposalRow {
  readonly id: number
  readonly threadId: string
  readonly pluginId: string
  readonly triggerId: string
  readonly tool: string
  readonly toolFingerprint: string
  readonly identity: string
  readonly eventHash: string
  readonly hash: string
  readonly state: ProposalState
  readonly irreversible: boolean
  /** The frozen content as canonical JSON, or null in a final state. */
  readonly payload: string | null
  readonly bodyLen: number
  readonly failure: ProposalFailure | null
  readonly createdAt: number
  readonly expiresAt: number
  readonly updatedAt: number
}

interface RawRow {
  id: number
  thread_id: string
  plugin_id: string
  trigger_id: string
  tool: string
  tool_fp: string
  identity: string
  event_hash: string
  hash: string
  state: string
  irreversible: number
  payload: string | null
  body_len: number
  failure: string | null
  created_at: number
  expires_at: number
  updated_at: number
}

const STATES: ReadonlySet<string> = new Set<ProposalState>([
  'pending',
  'executing',
  'done',
  'failed',
  'unknown',
  'declined',
  'expired',
  'withdrawn',
  'invalidated',
  'superseded'
])

/** States that hold no content any more. */
export const FINAL_PROPOSAL_STATES: ReadonlySet<ProposalState> = new Set(['done', 'declined', 'expired', 'withdrawn', 'invalidated', 'superseded'])

/** Rows in a final state are kept this long (the "declined: do not propose again" memory and the history), then deleted. Same as the trigger events'. */
export const PROPOSAL_RETENTION_MS = 180 * 24 * 60 * 60_000

function toRow(raw: RawRow): ProposalRow {
  return {
    id: raw.id,
    threadId: raw.thread_id,
    pluginId: raw.plugin_id,
    triggerId: raw.trigger_id,
    tool: raw.tool,
    toolFingerprint: raw.tool_fp,
    identity: raw.identity,
    eventHash: raw.event_hash,
    hash: raw.hash,
    // An unreadable state (hand-edited) is the one that does nothing.
    state: STATES.has(raw.state) ? (raw.state as ProposalState) : 'invalidated',
    irreversible: raw.irreversible === 1,
    payload: raw.payload,
    bodyLen: raw.body_len,
    failure: raw.failure as ProposalFailure | null,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
    updatedAt: raw.updated_at
  }
}

export interface NewProposal {
  readonly threadId: string
  readonly pluginId: string
  readonly triggerId: string
  readonly tool: string
  readonly toolFingerprint: string
  readonly identity: string
  readonly eventHash: string
  readonly hash: string
  readonly irreversible: boolean
  readonly payload: string
  readonly bodyLen: number
  readonly createdAt: number
  readonly expiresAt: number
}

export class ProposalStore {
  private readonly insert: Statement
  private readonly selectOne: Statement
  private readonly selectLive: Statement
  private readonly selectSameEvent: Statement
  private readonly countPendingThread: Statement
  private readonly countPendingTotal: Statement
  private readonly claim: Statement
  private readonly finish: Statement

  constructor(private readonly db: Database) {
    this.insert = db.prepare(`
      INSERT INTO write_proposals (thread_id, plugin_id, trigger_id, tool, tool_fp, identity, event_hash, hash, state, irreversible, payload, body_len,
        failure, created_at, expires_at, updated_at)
      VALUES (@thread_id, @plugin_id, @trigger_id, @tool, @tool_fp, @identity, @event_hash, @hash, 'pending', @irreversible, @payload, @body_len,
        NULL, @created_at, @expires_at, @created_at)
    `)
    this.selectOne = db.prepare(`SELECT * FROM write_proposals WHERE id = ?`)
    this.selectLive = db.prepare(`SELECT * FROM write_proposals WHERE state IN ('pending', 'executing', 'failed', 'unknown') ORDER BY created_at, id`)
    this.selectSameEvent = db.prepare(`SELECT * FROM write_proposals WHERE plugin_id = ? AND tool = ? AND event_hash = ? ORDER BY id`)
    this.countPendingThread = db.prepare(`SELECT COUNT(*) AS n FROM write_proposals WHERE thread_id = ? AND state IN ('pending', 'executing')`)
    this.countPendingTotal = db.prepare(`SELECT COUNT(*) AS n FROM write_proposals WHERE state IN ('pending', 'executing')`)
    // The one compare-and-set that lets exactly one caller start an execution (a double approval cannot run it twice).
    this.claim = db.prepare(
      `UPDATE write_proposals SET state = 'executing', failure = NULL, updated_at = @now WHERE id = @id AND hash = @hash AND state = @from`
    )
    // A result / a final state: the payload is dropped for a final state (`@keep` = 0), kept for `failed` / `unknown` so it can be run again.
    this.finish = db.prepare(`
      UPDATE write_proposals SET state = @state, failure = @failure, updated_at = @now,
        payload = CASE WHEN @keep = 1 THEN payload ELSE NULL END
      WHERE id = @id AND state = @from
    `)
  }

  /** Run several writes as one step (all or nothing). */
  transaction(work: () => void): void {
    this.db.transaction(work)()
  }

  add(input: NewProposal): number {
    const result = this.insert.run({
      thread_id: input.threadId,
      plugin_id: input.pluginId,
      trigger_id: input.triggerId,
      tool: input.tool,
      tool_fp: input.toolFingerprint,
      identity: input.identity,
      event_hash: input.eventHash,
      hash: input.hash,
      irreversible: input.irreversible ? 1 : 0,
      payload: input.payload,
      body_len: input.bodyLen,
      created_at: input.createdAt,
      expires_at: input.expiresAt
    })
    return Number(result.lastInsertRowid)
  }

  get(id: number): ProposalRow | null {
    const raw = this.selectOne.get(id) as RawRow | undefined
    return raw === undefined ? null : toRow(raw)
  }

  /** Rows a person can still act on or that are running (`pending` / `executing` / `failed` / `unknown`), oldest first. */
  live(): readonly ProposalRow[] {
    return (this.selectLive.all() as RawRow[]).map(toRow)
  }

  /** Every row of one event (plugin, tool, event hash) in any state, oldest first. */
  sameEvent(pluginId: string, tool: string, eventHash: string): readonly ProposalRow[] {
    return (this.selectSameEvent.all(pluginId, tool, eventHash) as RawRow[]).map(toRow)
  }

  pendingOfThread(threadId: string): number {
    return (this.countPendingThread.get(threadId) as { n: number }).n
  }

  pendingTotal(): number {
    return (this.countPendingTotal.get() as { n: number }).n
  }

  /**
   * Start an execution: `from` -> `executing`, only if the row still has this version (`hash`) and this state. Returns false if somebody else got there first
   * (a second approval, a decline, an expiry). **Run inside one transaction with nothing else**: the caller executes only on true.
   */
  claimExecution(id: number, hash: string, from: ProposalState, now: number): boolean {
    return this.claim.run({ id, hash, from, now }).changes === 1
  }

  /** Move `from` -> `state`. `keepPayload` for the states a person can run again. False if the row was not in `from`. */
  settle(id: number, from: ProposalState, state: ProposalState, now: number, options: { failure?: ProposalFailure | null; keepPayload?: boolean } = {}): boolean {
    return (
      this.finish.run({ id, from, state, now, failure: options.failure ?? null, keep: options.keepPayload === true ? 1 : 0 }).changes === 1
    )
  }

  /**
   * Rows left `executing` by a quit or a crash: the answer was lost, so they become `unknown` (never run again automatically). The payload stays so a reversible one can
   * be run again by a person; an irreversible one drops it (the same rule as an answer lost while running). Returns the rows changed.
   */
  markInterruptedUnknown(now: number): readonly ProposalRow[] {
    return this.db.transaction(() => {
      const rows = (this.db.prepare(`SELECT * FROM write_proposals WHERE state = 'executing'`).all() as RawRow[]).map(toRow)
      for (const row of rows) this.settle(row.id, 'executing', 'unknown', now, { failure: 'crashed', keepPayload: !row.irreversible })
      return rows
    })()
  }

  /** Delete final rows older than the retention. */
  sweepOld(now: number): number {
    return this.db
      .prepare(`DELETE FROM write_proposals WHERE state IN ('done', 'declined', 'expired', 'withdrawn', 'invalidated', 'superseded') AND updated_at < ?`)
      .run(now - PROPOSAL_RETENTION_MS).changes
  }
}
