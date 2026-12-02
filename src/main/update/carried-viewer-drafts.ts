/**
 * TODO 1337 item 3: keep the viewer's unsaved drafts across a restart for an update (ARCHITECTURE 8.5). The collecting is `CarriedDraftsService`'s round trip
 * (the same one as the Composer text); this is where the viewer's part is kept and handed back.
 *
 * Why this is not a second canonical copy of a body (constraint 9): a draft is not a copy of the file, it is the user's edit that is saved nowhere yet and
 * lives only in a window's memory. It is **moved** into the encrypted DB for the restart and removed as soon as a window of the next launch says it is in its
 * table, it is never indexed or read by search, it is not exported, and a copy nobody takes is dropped after `CARRIED_VIEWER_DRAFTS_MAX_AGE_MS`. No
 * redaction: it is the user's own file text, and masking it would corrupt the file when the restored draft is saved.
 *
 * - **Write** (`carry`, right before the quit of an update restart): the windows' merged tables, plus what the previous launch left and no window has
 *   acknowledged yet, plus the values this build cannot read (`unread`, kept whole). Over the limits, or a file whose untaken draft differs from a window's,
 *   nothing is written (false). Each `carry` replaces the previous one of this run.
 * - **Hand back** (`take`): to the first window that asks, once. The stored copy stays until that window acknowledges (`ack`) - "removed after it is back".
 *   If that window goes away first (`windowGone`), the next window that asks gets it.
 * - **Call off** (`discard`): a restart that does not happen removes what was written for it; an unacknowledged copy and `unread` stay.
 *
 * Review of 1337 item 3: the stored key holds either the previous launch's copy (no `carry` in this run, or it was discarded) or this run's restart copy
 * (`wrote`). `ack` and `discard` rewrite it only in the first case - a late `ack` after `carry` would otherwise remove the restart copy. The orders of
 * take / ack / carry / discard and what is stored after each are in `docs/notes/wave114.md` (bundle F).
 *
 * Only the key `update.carriedViewerDrafts` (encrypted DB). Logs carry counts only. Independent of electron.
 */
import { randomUUID } from 'node:crypto'
import { log } from '../../common/logger.js'
import { foldPath } from '../../common/uri.js'
import { UPDATE_CARRIED_VIEWER_DRAFTS, type SettingKey } from '../../common/settings-keys.js'
import {
  CARRIED_VIEWER_DRAFTS_MAX_BYTES,
  parseCarriedViewerDrafts,
  type CarriedViewerDrafts,
  type CarriedViewerDraftsHandout
} from '@shared/update.js'

/** A copy nobody took is dropped this long after it was written (constraint 9: file text does not pile up in the DB). */
export const CARRIED_VIEWER_DRAFTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** The stored format this build writes and reads. */
const FORMAT = 1

export interface CarriedViewerDraftsSettings {
  readTyped<T>(def: SettingKey<T>): T
  writeTyped<T>(def: SettingKey<T>, value: T): void
}

export interface CarriedViewerDraftsDeps {
  readonly settings: CarriedViewerDraftsSettings
  readonly now?: () => number
  readonly newToken?: () => string
}

/** The part `CarriedDraftsService` uses while collecting. */
export interface CarriedViewerDraftsSink {
  /** Write the windows' merged drafts for the restart. false = nothing written, the restart must wait. Never throws. */
  carry(files: CarriedViewerDrafts): boolean
  /** The restart did not happen: remove what `carry` wrote. */
  discard(): void
}

interface Waiting {
  readonly files: CarriedViewerDrafts
  readonly savedAt: number
}

export class CarriedViewerDraftsStore implements CarriedViewerDraftsSink {
  private readonly now: () => number
  /** Read at launch and not yet acknowledged by a window. Its stored copy stays in the DB until then. */
  private waiting: Waiting | null = null
  /** The window the waiting copy was handed to (cleared by `ack`, or by `windowGone` so the next window can take it). */
  private handedTo: { readonly viewId: number; readonly token: string } | null = null
  /** Stored values this build cannot read (a later build wrote them), kept whole and written along. */
  private unread: unknown[] = []
  /** `carry` wrote a copy in this run that has not been discarded. */
  private wrote = false
  /** The stored value is not what this run should leave (a write failed): fixed at the next write or at `stop`. */
  private dirty = false
  private stopped = false

  constructor(private readonly deps: CarriedViewerDraftsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** At launch: read what the previous run left. Expired copies are dropped (counted in the log); values this build cannot read are kept. */
  start(): void {
    let stored
    try {
      stored = this.deps.settings.readTyped(UPDATE_CARRIED_VIEWER_DRAFTS)
    } catch {
      return
    }
    if (stored === null) return
    const now = this.now()
    // The outer value is a value of its own unless the store only holds `unread` (the fallback shape of an unreadable raw value).
    const outerEmpty = stored.v === undefined && stored.savedAt === undefined && stored.files === undefined
    const candidates: unknown[] = [
      ...(outerEmpty ? [] : [{ v: stored.v, savedAt: stored.savedAt, files: stored.files }]),
      ...(stored.unread ?? [])
    ]
    const readable: Waiting[] = []
    const unread: unknown[] = []
    let expired = 0
    let changed = false
    for (const candidate of candidates) {
      const value = readValue(candidate)
      const savedAt = savedAtOf(candidate)
      if (savedAt !== null && now - savedAt > CARRIED_VIEWER_DRAFTS_MAX_AGE_MS) {
        expired += value === null ? 1 : Object.keys(value.files).length
        changed = true
        continue
      }
      if (value === null) unread.push(candidate)
      else if (Object.keys(value.files).length > 0) readable.push(value)
    }
    const kept = withinUnreadLimit(unread)
    this.unread = kept.kept
    if (kept.droppedBytes > 0) {
      changed = true
      log.info('update.viewerDrafts.dropped', { bytes: kept.droppedBytes })
    }
    if (expired > 0) log.info('update.viewerDrafts.expired', { files: expired })
    if (readable.length > 0) {
      this.waiting = mergeWaiting(readable)
      // Merging two readable values (an `unread` one became readable) changes the stored shape.
      if (readable.length > 1) changed = true
    }
    if (this.unread.length > 0) log.info('update.viewerDrafts.unread', { values: this.unread.length })
    if (changed && !this.writeWaiting()) this.dirty = true
  }

  /** A window asks for the drafts of the previous run. Only one window gets them (two copies would split into two drafts of the same file). */
  take(viewId: number): CarriedViewerDraftsHandout | null {
    const waiting = this.waiting
    if (this.stopped || waiting === null || this.handedTo !== null) return null
    const token = (this.deps.newToken ?? randomUUID)()
    this.handedTo = { viewId, token }
    log.info('update.viewerDrafts.restored', { files: Object.keys(waiting.files).length })
    return { token, drafts: waiting.files }
  }

  /**
   * The window put the drafts into its table: the stored copy goes. If that write fails, the copy comes back at the next launch (never twice in a table).
   * After a `carry` of this run the key is the restart's copy, which already holds them (in the window's reply, or carried along while unacknowledged): it is
   * left as it is.
   */
  ack(viewId: number, token: unknown): void {
    const handed = this.handedTo
    if (this.stopped || handed === null || handed.viewId !== viewId || handed.token !== token) return
    this.handedTo = null
    this.waiting = null
    if (this.wrote) return
    if (!this.writeWaiting()) this.dirty = true
  }

  /** The window the drafts were handed to closed or reloaded before acknowledging: the next window that asks gets them. */
  windowGone(viewId: number): void {
    if (this.handedTo?.viewId === viewId) this.handedTo = null
  }

  carry(files: CarriedViewerDrafts): boolean {
    if (this.stopped) return false
    // The copy of the previous launch is carried along until a window acknowledges it. Untaken, it is in no window (a different draft of the same file in a
    // window blocks). Handed but not acknowledged, the window may not have put it into its table yet: its files are added, and a file the window answered
    // for is the window's (the restore never overwrites a draft the window holds).
    const pending = this.waiting === null ? {} : this.handedTo === null ? this.waiting.files : withoutFiles(this.waiting.files, files)
    const merged = mergeFiles([files, pending])
    if (merged === null) {
      log.info('update.viewerDrafts.blocked', { why: 'conflict' })
      return false
    }
    if (parseCarriedViewerDrafts(merged) === null) {
      log.info('update.viewerDrafts.blocked', { why: 'limits' })
      return false
    }
    const count = Object.keys(merged).length
    if (count === 0 && !this.wrote && !this.dirty) return true
    // Only the untaken copy (no window holds a draft): it keeps its own time, so carrying it again does not extend its life.
    const savedAt = Object.keys(files).length === 0 && this.waiting !== null ? this.waiting.savedAt : this.now()
    if (!this.write(merged, savedAt)) {
      log.info('update.viewerDrafts.blocked', { why: 'write-failed' })
      return false
    }
    // An empty restart copy leaves the key as `writeWaiting` would (nothing waiting); with the untaken copy carried, `wrote` keeps `ack` from removing it.
    this.wrote = count > 0
    this.dirty = false
    if (count > 0) log.info('update.viewerDrafts.carried', { files: count, unread: this.unread.length })
    return true
  }

  discard(): void {
    if (this.stopped || !this.wrote) return
    this.wrote = false
    if (!this.writeWaiting()) this.dirty = true
  }

  /** Shutdown, before the DB closes (12.9): retry a rewrite that failed. A copy written for the restart stays. Nothing is written afterwards. */
  stop(): void {
    if (this.stopped) return
    if (this.dirty && !this.wrote && this.writeWaiting()) this.dirty = false
    this.stopped = true
  }

  /** Write what should stay when no restart copy is out: the unacknowledged copy of the previous launch and `unread`. */
  private writeWaiting(): boolean {
    const waiting = this.waiting
    return waiting === null ? this.write({}, this.now()) : this.write(waiting.files, waiting.savedAt)
  }

  /** false if the write failed; never throws. With nothing at all the key is removed. */
  private write(files: CarriedViewerDrafts, savedAt: number): boolean {
    const empty = Object.keys(files).length === 0 && this.unread.length === 0
    try {
      this.deps.settings.writeTyped(
        UPDATE_CARRIED_VIEWER_DRAFTS,
        empty ? null : { v: FORMAT, savedAt, files, ...(this.unread.length === 0 ? {} : { unread: this.unread }) }
      )
      return true
    } catch {
      return false
    }
  }
}

/** `files` without the URIs (folded) that `answered` holds. */
function withoutFiles(files: CarriedViewerDrafts, answered: CarriedViewerDrafts): CarriedViewerDrafts {
  const taken = new Set(Object.keys(answered).map((uri) => foldPath(uri)))
  return Object.fromEntries(Object.entries(files).filter(([uri]) => !taken.has(foldPath(uri))))
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** A stored value this build reads (format 1, a time, a table within the limits), or null. */
function readValue(value: unknown): Waiting | null {
  const record = asRecord(value)
  if (record === null || record['v'] !== FORMAT) return null
  const savedAt = record['savedAt']
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt)) return null
  const files = parseCarriedViewerDrafts(record['files'])
  return files === null ? null : { files, savedAt }
}

/** The time a value was written, if it can be read (the one part every format keeps); null otherwise. */
function savedAtOf(value: unknown): number | null {
  const savedAt = asRecord(value)?.['savedAt']
  return typeof savedAt === 'number' && Number.isFinite(savedAt) ? savedAt : null
}

/** Several readable values as one (the newest time; for the same file the first value wins - they are written newest first). */
function mergeWaiting(values: readonly Waiting[]): Waiting {
  const files: Record<string, CarriedViewerDrafts[string]> = {}
  const seen = new Set<string>()
  let savedAt = 0
  for (const value of values) {
    savedAt = Math.max(savedAt, value.savedAt)
    for (const [uri, draft] of Object.entries(value.files)) {
      const folded = foldPath(uri)
      if (seen.has(folded)) continue
      seen.add(folded)
      files[uri] = draft
    }
  }
  return { files, savedAt }
}

/**
 * The tables as one, compared after `foldPath`. The same file with the same draft is kept once; the same file with a different draft (text or base) is
 * null - one of them would be dropped silently.
 */
export function mergeFiles(tables: readonly CarriedViewerDrafts[]): CarriedViewerDrafts | null {
  const out: Record<string, CarriedViewerDrafts[string]> = {}
  const byFolded = new Map<string, CarriedViewerDrafts[string]>()
  for (const table of tables) {
    for (const [uri, draft] of Object.entries(table)) {
      const folded = foldPath(uri)
      const known = byFolded.get(folded)
      if (known !== undefined) {
        if (known.text !== draft.text || known.baseMtimeMs !== draft.baseMtimeMs) return null
        continue
      }
      byFolded.set(folded, draft)
      out[uri] = { text: draft.text, baseMtimeMs: draft.baseMtimeMs }
    }
  }
  return out
}

/** Unread values are kept in order up to `CARRIED_VIEWER_DRAFTS_MAX_BYTES` of JSON in all; the rest is dropped (only its size is logged). */
function withinUnreadLimit(values: readonly unknown[]): { readonly kept: unknown[]; readonly droppedBytes: number } {
  const kept: unknown[] = []
  let total = 0
  let droppedBytes = 0
  for (const value of values) {
    const bytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
    if (total + bytes > CARRIED_VIEWER_DRAFTS_MAX_BYTES) {
      droppedBytes += bytes
      continue
    }
    total += bytes
    kept.push(value)
  }
  return { kept, droppedBytes }
}
