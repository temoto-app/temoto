/**
 * TODO 1333: carry unsaved drafts over an idle restart for an update (ARCHITECTURE 8.5).
 *
 * Before 1333 a Composer draft (TODO 526), held only in a renderer's memory, stopped the idle restart for good, so an
 * installed version could wait for days. Now the idle restart carries it. **TODO 1337 item 3: the viewer's unsaved drafts (item 97 / TODO 312) travel on the
 * same round trip** - collected and checked here, kept and handed back by `CarriedViewerDraftsStore` (their own key, acknowledged once back) - and the quit
 * of an update restart (idle or "Restart to Update") carries them again instead of asking "save?" (606; `QuitGate`'s update-carry step):
 *
 * 1. **Collect** (right before the restart): every window is asked for its drafts (`updateCollectDrafts`) and answers with `updateSubmitDrafts`. Each reply is checked
 *    against what main was told (`reportComposerDrafts` / `reportDraft`), so a draft the reply does not contain is never dropped silently.
 * 2. **Keep** them in the encrypted DB (`app_settings` key `update.carriedDrafts`) - never a plain file, never the log (only counts are logged).
 * 3. **Hand back** (next launch), **once**: the first window that asks (`take`) gets everything and the stored copy is deleted; no other window is given a copy
 *    (a second copy would come back as a draft of an already sent message). Main cannot tell which window showed which thread, so text typed in another window
 *    comes back in the first window - a known limit. The threads stay protected from the abandoned-thread purge for a short while (`HOLD_AFTER_TAKE_MS`), until
 *    the window has reported its own drafts.
 *
 * **A draft that cannot be carried keeps the restart waiting** (`carryBeforeRestart` returns false, or `'viewer'` when it is the viewer's part): attachments, over
 * the size limits, a window that did not answer in time, a reply that does not match what main was told, two windows holding different text for the same
 * thread or file. Losing text is worse than waiting. The idle restart waits; "Restart to Update" falls back to the 606 sheet.
 *
 * Independent of electron (the windows are passed in as `CarriedDraftsTarget`s).
 */
import { randomUUID } from 'node:crypto'
import { log } from '../../common/logger.js'
import { UPDATE_CARRIED_DRAFTS, type SettingKey } from '../../common/settings-keys.js'
import { foldPath } from '../../common/uri.js'
import {
  carriedDraftsEmpty,
  mergeCarriedDrafts,
  parseCarriedDrafts,
  parseCarriedViewerDrafts,
  type CarriedDrafts,
  type CarriedDraftsRequest,
  type CarriedViewerDrafts
} from '@shared/update.js'
import { mergeFiles, type CarriedViewerDraftsSink } from './carried-viewer-drafts.js'

/** What a carry attempt says: true = safe to restart, false = the Composer part cannot be carried, `'viewer'` = the viewer's part cannot. */
export type CarryOutcome = boolean | 'viewer'

/** How long the windows get to answer a collect request. */
export const COLLECT_TIMEOUT_MS = 3_000
/** After the drafts were handed to a window, how long their threads stay protected from the abandoned-thread purge (the window reports its own drafts within seconds). */
export const HOLD_AFTER_TAKE_MS = 60_000

export interface CarriedDraftsSettings {
  readTyped<T>(def: SettingKey<T>): T
  writeTyped<T>(def: SettingKey<T>, value: T): void
}

/** One window as seen from here. */
export interface CarriedDraftsTarget {
  /** `webContents.id`. */
  readonly id: number
  send(request: CarriedDraftsRequest): void
}

export interface CarriedDraftsDeps {
  readonly settings: CarriedDraftsSettings
  readonly targets: () => readonly CarriedDraftsTarget[]
  /** Whether any window has a Composer draft or an unsaved viewer draft (main's registry). */
  readonly hasDrafts: () => boolean
  /**
   * What main was told about window `viewId` (see `SessionManager.draftsOfView`): the threads with Composer text or attachments, and (TODO 1337 item 3) the
   * files with an unsaved viewer draft, folded with `foldPath`.
   */
  readonly inspect: (viewId: number) => { readonly composerThreads: ReadonlySet<string>; readonly viewerUris?: ReadonlySet<string> }
  /** TODO 1337 item 3: where the viewer's drafts are written for the restart. If omitted, a window holding any viewer draft cannot be carried (`'viewer'`). */
  readonly viewer?: CarriedViewerDraftsSink
  /** Protect the threads of the carried drafts from the abandoned-thread purge. Returns the release function. */
  readonly holdThreads: (threadIds: readonly string[]) => () => void
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly newId?: () => string
}

interface Pending {
  readonly id: string
  readonly waiting: Set<number>
  readonly replies: Map<number, unknown>
  readonly done: () => void
}

export class CarriedDraftsService {
  private readonly now: () => number
  private pending: Pending | null = null
  private collecting = false
  /** Read at launch from the stored copy; stays (and the stored copy stays in the DB) until the first window takes it, however long that is. */
  private waitingForTake: CarriedDrafts | null = null
  /** When the untaken copy was written (kept when it is written back, so carrying it again does not make it look newer). */
  private waitingSavedAt = 0
  private release: (() => void) | null = null
  private expiryTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * This run wrote the Composer key for a restart that was not discarded: the key holds that restart's copy (which includes the untaken copy, if any), not
   * the previous launch's. `take` then leaves the key alone and `discard` / an empty collect write the untaken copy back (review of 1337 item 3).
   */
  private wroteComposer = false
  private stopped = false

  constructor(private readonly deps: CarriedDraftsDeps) {
    this.now = deps.now ?? Date.now
  }

  /**
   * At launch: look at what the previous run stored. A readable one is held (its threads protected from the purge) until the first window takes it - **it is
   * never dropped for being old or unclaimed**; only a value that cannot be read is removed.
   */
  start(): void {
    const stored = this.deps.settings.readTyped(UPDATE_CARRIED_DRAFTS)
    if (stored === null) return
    const drafts = parseCarriedDrafts(stored.drafts)
    if (drafts === null || carriedDraftsEmpty(drafts)) {
      this.deps.settings.writeTyped(UPDATE_CARRIED_DRAFTS, null)
      log.info('update.drafts.dropped', {})
      return
    }
    this.waitingForTake = drafts
    this.waitingSavedAt = stored.savedAt
    this.release = this.deps.holdThreads(Object.keys(drafts.composer))
  }

  /** Shutdown: no timer, no write afterwards (12.9). The stored copy stays in the DB if nobody took it. */
  stop(): void {
    this.stopped = true
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    this.release?.()
    this.release = null
  }

  /**
   * A window asks for the drafts of the previous run. **Only the first call gets them**: the stored copy is deleted and nothing is kept for other windows. If the
   * stored copy cannot be deleted it is handed over anyway and comes back once more at the next launch (never lost). The protection of the threads is released
   * `HOLD_AFTER_TAKE_MS` later, by which time the window has reported its own drafts. If a restart's copy was written in the meantime it is left as it is: it
   * already holds this copy (`collect` carries the untaken copy along), and removing it would lose the windows' text of that restart.
   */
  take(): CarriedDrafts | null {
    const drafts = this.waitingForTake
    if (drafts === null || this.stopped) return null
    this.waitingForTake = null
    if (!this.wroteComposer) {
      try {
        this.deps.settings.writeTyped(UPDATE_CARRIED_DRAFTS, null)
      } catch {
        // Handed over anyway; the stored copy stays and is offered again at the next launch.
      }
    }
    this.expiryTimer = setTimeout(() => this.expire(), HOLD_AFTER_TAKE_MS)
    this.expiryTimer.unref?.()
    log.info('update.drafts.restored', { composer: Object.keys(drafts.composer).length })
    return drafts
  }

  /** Release the protection of the threads (the copy itself was handed over by `take`). */
  private expire(): void {
    this.release?.()
    this.release = null
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer)
    this.expiryTimer = null
  }

  /**
   * The restart was called off after `carryBeforeRestart` stored the drafts: remove them so they are not restored over newer text on a later launch. Only what
   * this run wrote (TODO 1337 item 3): a Composer copy the previous launch left untaken is written back (before, a called-off restart removed it too).
   */
  discard(): void {
    if (this.stopped) return
    this.deps.viewer?.discard()
    this.unwriteComposer()
  }

  /**
   * The Composer key back to what it was before this run wrote a restart's copy: the untaken copy of the previous launch, or nothing. Left in place if the
   * write fails (it would come back at the next launch, and it never overwrites what a window holds).
   */
  private unwriteComposer(): void {
    if (!this.wroteComposer) return
    const untaken = this.waitingForTake
    try {
      this.deps.settings.writeTyped(UPDATE_CARRIED_DRAFTS, untaken === null ? null : { savedAt: this.waitingSavedAt, drafts: untaken })
      this.wroteComposer = false
    } catch {
      // Stays marked: the next collect or discard tries again.
    }
  }

  /** A window's answer to a collect request (from IPC; `reply` is untrusted). */
  submit(viewId: number, requestId: unknown, reply: unknown): void {
    const pending = this.pending
    if (pending === null || requestId !== pending.id || !pending.waiting.has(viewId)) return
    pending.waiting.delete(viewId)
    pending.replies.set(viewId, reply)
    if (pending.waiting.size === 0) pending.done()
  }

  /**
   * Collect the drafts of all windows and store them. true = it is safe to restart (nothing to carry, or everything is stored); false / `'viewer'` = something
   * cannot be carried (the Composer's / the viewer's), so the restart must wait. Never throws.
   */
  async carryBeforeRestart(): Promise<CarryOutcome> {
    if (this.stopped || this.collecting) return false
    if (!this.deps.hasDrafts()) {
      // Nothing to collect: copies written earlier in this run (for this same restart) are brought in line with that - a later collect always replaces an
      // earlier one, or text sent or cleared since would come back after the restart (review of 1337 item 3).
      if (this.deps.viewer !== undefined && !this.deps.viewer.carry({})) return 'viewer'
      this.unwriteComposer()
      return !this.wroteComposer
    }
    this.collecting = true
    try {
      return await this.collect()
    } catch {
      return false
    } finally {
      this.collecting = false
      this.pending = null
    }
  }

  private async collect(): Promise<CarryOutcome> {
    const targets = this.deps.targets()
    if (targets.length === 0) return false
    const id = (this.deps.newId ?? randomUUID)()
    let finish: () => void = () => undefined
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    const pending: Pending = { id, waiting: new Set(targets.map((target) => target.id)), replies: new Map(), done: finish }
    this.pending = pending
    for (const target of targets) {
      try {
        target.send({ id })
      } catch {
        return false
      }
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.timeoutMs ?? COLLECT_TIMEOUT_MS)
      timer.unref?.()
    })
    await Promise.race([finished, timeout])
    if (timer !== null) clearTimeout(timer)
    if (pending.waiting.size > 0) {
      log.info('update.drafts.blocked', { why: 'no-reply' })
      return false
    }
    const parts: CarriedDrafts[] = []
    const viewerParts: CarriedViewerDrafts[] = []
    for (const target of targets) {
      const part = this.checkReply(target.id, pending.replies.get(target.id))
      if (part === false || part === 'viewer') return part
      parts.push(part.drafts)
      viewerParts.push(part.viewer)
    }
    // Two windows holding different text for the same thread: one would be dropped, so nothing is carried (equal text is merged).
    const seen = new Map<string, string>()
    for (const part of parts) {
      for (const [threadId, text] of Object.entries(part.composer)) {
        const other = seen.get(threadId)
        if (other !== undefined && other !== text) {
          log.info('update.drafts.blocked', { why: 'thread-conflict' })
          return false
        }
        seen.set(threadId, text)
      }
    }
    // The copy the previous launch left untaken is in no window: carried along (its own text for a thread a window also holds would be dropped on restore,
    // so a different text there blocks like two windows do).
    const untaken = this.waitingForTake
    if (untaken !== null) {
      for (const [threadId, text] of Object.entries(untaken.composer)) {
        const other = seen.get(threadId)
        if (other !== undefined && other !== text) {
          log.info('update.drafts.blocked', { why: 'thread-conflict' })
          return false
        }
      }
      parts.push(untaken)
    }
    const merged = parseCarriedDrafts(mergeCarriedDrafts(parts))
    if (merged === null) {
      log.info('update.drafts.blocked', { why: 'limits' })
      return false
    }
    // TODO 1337 item 3: the same file in two windows with different drafts would drop one of them: nothing is carried (the same draft is kept once).
    const viewer = mergeFiles(viewerParts)
    if (viewer === null) {
      log.info('update.drafts.blocked', { why: 'viewer-conflict' })
      return 'viewer'
    }
    if (this.stopped) return false
    // The viewer's part first: if it cannot be written, nothing of this attempt is (the caller discards whatever an earlier attempt wrote).
    if (this.deps.viewer !== undefined) {
      if (!this.deps.viewer.carry(viewer)) return 'viewer'
    } else if (Object.keys(viewer).length > 0) {
      log.info('update.drafts.blocked', { why: 'viewer-unsupported' })
      return 'viewer'
    }
    // A second collect for the same restart always replaces the first: with no text left, the copy written earlier goes (review of 1337 item 3).
    if (carriedDraftsEmpty(merged)) {
      this.unwriteComposer()
      return !this.wroteComposer
    }
    this.deps.settings.writeTyped(UPDATE_CARRIED_DRAFTS, { savedAt: this.now(), drafts: merged })
    this.wroteComposer = true
    log.info('update.drafts.carried', { composer: Object.keys(merged.composer).length })
    return true
  }

  /** One window's reply, or false / `'viewer'` when it cannot be carried (the reason is logged without any content). */
  private checkReply(
    viewId: number,
    reply: unknown
  ): { readonly drafts: CarriedDrafts; readonly viewer: CarriedViewerDrafts } | false | 'viewer' {
    if (typeof reply !== 'object' || reply === null || (reply as { carriable?: unknown }).carriable !== true) {
      const viewerBlocked = typeof reply === 'object' && reply !== null && (reply as { blocked?: unknown }).blocked === 'viewer'
      log.info('update.drafts.blocked', { why: viewerBlocked ? 'viewer-not-carriable' : 'not-carriable' })
      return viewerBlocked ? 'viewer' : false
    }
    const drafts = parseCarriedDrafts((reply as { drafts?: unknown }).drafts)
    if (drafts === null) {
      log.info('update.drafts.blocked', { why: 'invalid' })
      return false
    }
    const viewerRaw = (reply as { viewer?: unknown }).viewer
    const viewer = viewerRaw === undefined ? {} : parseCarriedViewerDrafts(viewerRaw)
    if (viewer === null) {
      log.info('update.drafts.blocked', { why: 'viewer-invalid' })
      return 'viewer'
    }
    const known = this.deps.inspect(viewId)
    // Every thread main knows to hold a draft (or an attachment, which is never carried) must be in the reply as text.
    for (const threadId of known.composerThreads) {
      if (!(threadId in drafts.composer)) {
        log.info('update.drafts.blocked', { why: 'composer-mismatch' })
        return false
      }
    }
    // TODO 1337 item 3: and every file main knows to hold an unsaved viewer draft in that window must be in the reply's table.
    const files = new Set(Object.keys(viewer).map((uri) => foldPath(uri)))
    for (const folded of known.viewerUris ?? []) {
      if (!files.has(folded)) {
        log.info('update.drafts.blocked', { why: 'viewer-mismatch' })
        return 'viewer'
      }
    }
    return { drafts, viewer }
  }
}
