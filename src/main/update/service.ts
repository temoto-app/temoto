/**
 * Auto-update (TODO 103 stage 1, wave 28 bundle G, ARCHITECTURE.md 8.5). The core, independent of electron
 * (`ipc.ts` connects it to ipcMain and the restart intent, `RelaunchIntent`).
 *
 * Owner decisions (do not change):
 * - **Update without asking the user** (no "Update now?" prompt). A setting `update.auto` turns it off; the default is ON.
 * - The layout is the **real `~/Applications/Temoto.app` + directories of set-aside versions** (`layout.ts`, TODO 1050. The Dock remembers the real path, so
 *   the latest always opens). Fetching, verifying, and placing happen in the background, and **the swap (rename) happens at the next quit** (`applyAtQuit`, at the
 *   end of `before-quit`). In addition, when **idle** (no reply in progress, nothing awaiting approval, no queued messages, no running background children, and the user has not touched the machine for a while)
 *   it restarts. Windows and threads come back through the restore of item 36. **The running version's .app is never moved**: in the real-copy form, even on a restart
 *   the swap happens inside the shutdown (`applyAtQuit`), and `relaunch` is set up beforehand (`deferSwap`).
 * - No downgrades (newer versions only. `DatabaseTooNewError` is the safety net on the old version's side). The CLI is not updated (constraint 1).
 * - It does not run in a development shell, under `npm run dev`, or in a duplicate (`detectInstall` returns `unsupported`).
 */
import { log } from '../../common/logger.js'
import {
  UPDATE_AUTO,
  UPDATE_IDLE_RESTART_FAILED,
  UPDATE_LAST_RUN_VERSION,
  UPDATE_RESTART_REQUESTED,
  UPDATE_STAGED_AT,
  type SettingKey
} from '../../common/settings-keys.js'
import { parseReason, reasonError, type ReasonCode } from '@shared/reason.js'
import {
  isNewerVersion,
  normalizeVersion,
  type UpdatePhase,
  type UpdateRestartRequest,
  type UpdateRestartUnchanged,
  UPDATE_VIEWER_DRAFTS_SHOWN,
  type UpdateStatus,
  type UpdateUnsupportedReason,
  type UpdateViewerDrafts
} from '@shared/update.js'
import type { NetworkHold } from '@shared/network-hold.js'
import type { InstallDetection } from './layout.js'
import type { InstallLocationVerdict } from './location.js'
import type { RestartTrigger } from './relaunch-args.js'
import type { RestartTimeout } from './restart-timeout.js'

/** From launch to the first query (so it does not overlap with the scan and indexing right after launch). */
export const FIRST_CHECK_DELAY_MS = 2 * 60_000
/** Interval between queries (every few hours, like Chrome / VS Code). Also the cap on retries when failures continue. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60_000
/**
 * TODO 751: the retry interval when check failures (thrown by `latestTag()`) continue. For "no `gh`" and "login required"
 * (which do not change until the user fixes them) it is a fixed `CHECK_INTERVAL_MS`; for timeouts and being offline it
 * starts here and doubles, stopping at `CHECK_INTERVAL_MS` — so `gh` is not called every minute (`TICK_MS`).
 */
export const CHECK_RETRY_BASE_MS = 15 * 60_000
/**
 * TODO 1416: when the signers could not be read (`keychainPromptExpected` answered null), they are compared again on a tick: after a minute, then doubling up
 * to an hour (`codesign` on two local bundles).
 */
export const KEYCHAIN_RETRY_BASE_MS = 60_000
export const KEYCHAIN_RETRY_MAX_MS = 60 * 60_000
/** The tick of the decision loop (it looks at the time for a query and for an idle restart). */
export const TICK_MS = 60_000
/** Seconds of "the user has not touched the machine" required for an idle restart (`powerMonitor.getSystemIdleTime()`). */
export const IDLE_RESTART_SECONDS = 10 * 60
/**
 * TODO 1333 (owner decision 2026-11-26): once the installed version is this old, background shells no longer hold the idle restart (they would be killed by it).
 * A response in progress, an approval, a subagent, a running `!` and the reservations that would be lost (a queue that moves by itself, or a stopped one
 * that cannot be carried) still do, however long it has been. Stopped reservations that can be carried never hold it (TODO 1337).
 */
export const BACKGROUND_SHELL_GRACE_MS = 60 * 60_000

export interface UpdateSettings {
  readTyped<T>(def: SettingKey<T>): T
  writeTyped<T>(def: SettingKey<T>, value: T): void
}

export interface UpdateServiceDeps {
  readonly settings: UpdateSettings
  /** The running version (`app.getVersion()`, the same as the badge of 316). */
  readonly currentVersion: string
  readonly detection: InstallDetection
  /** The tag of the latest Release (`v0.29.0`). A failure is an exception with a reason code. */
  readonly latestTag: () => Promise<string>
  /** Place the tagged version in a version directory (does not re-point the link). A failure is an exception with a reason code. */
  readonly stage: (tag: string, version: string) => Promise<{ readonly reused: boolean }>
  /** The version `~/Applications/Temoto.app` currently points at / is. */
  readonly linkedVersion: () => string | null
  /** The hold ceiling (`hold` in install.json: versions at or below this are not installed). Null if absent. If omitted, nothing is held. */
  readonly heldVersion?: () => string | null
  /** Swap `~/Applications/Temoto.app` to version `version` (rename). */
  readonly swapLink: (version: string) => void
  /**
   * TODO 1277: called after a swap succeeded (the new version is now at the install location). The caller re-registers the login item here. A failure is
   * logged and does not fail the update. Only meaningful in the real-copy form (`deferSwap`), where the running bundle's path is the install location.
   */
  readonly afterSwap?: (version: string) => void
  /**
   * If true (`~/Applications/Temoto.app` is the real copy and is the running version itself), do not swap before the restart — call `relaunch` first
   * and leave the swap to `applyAtQuit` inside the shutdown. If omitted, false (the symlink form does not move the running version, so it swaps first).
   */
  readonly deferSwap?: () => boolean
  /**
   * TODO 1374: whether the renames of the swap can succeed (`swapPreflight` in `stage.ts`). Asked before a restart whose swap is left to the shutdown
   * (`deferSwap`): a swap that fails there only logs, and the old version comes back. A reason code stops the restart (like a failed swap). If omitted, not asked.
   */
  readonly swapPreflight?: (version: string) => ReasonCode | null
  /**
   * TODO 1397: whether this user can swap the install location at all (`judgeInstallLocation` in `location.ts`). Asked at launch, at every check and right
   * before a download; a `blocked` verdict means no download (phase `blocked`) and the reason stays in `UpdateStatus.locationBlocked`. `unknown`, `ok` and
   * a thrown exception all go on as before. If omitted, not asked.
   */
  readonly checkLocation?: () => InstallLocationVerdict
  /**
   * TODO 1535: whether the connection is one an automatic download must not use (`networkHoldReader` in `src/main/os/network-cost.ts`; null = ordinary, or
   * could not tell). Asked once right before an automatic download, never for "install". If omitted (or it rejects), downloads go on as before.
   */
  readonly networkHold?: () => Promise<NetworkHold | null>
  /**
   * TODO 1374: where this copy runs and what the install location is (paths, a kind and versions only), for the log line of a restart that came back on
   * the old version. If omitted, nothing is added.
   */
  readonly describeInstall?: () => Readonly<Record<string, string | null>>
  /**
   * TODO 1416: whether the previous launch's shutdown for a restart ran out of time (`takeRestartTimeout`; read once and removed). If omitted, never.
   */
  readonly takeRestartTimeout?: () => RestartTimeout | null
  /** Delete old versions (always keep `keep`). Returns the versions deleted. */
  readonly prune: (keep: readonly string[]) => readonly string[]
  /**
   * What blocks an idle restart (`IdleRestartGuard.blocker`, TODO 1416: SessionManager's `restartBlocker` - a conversation / reservation / `!`; **not drafts**,
   * TODO 1333; not stopped reservations that can be carried, TODO 1337 - then playback, a call, an export, an install, a run about to start). Null if nothing.
   * `ignoreBackgroundShells` is true once the installed version is `BACKGROUND_SHELL_GRACE_MS` old.
   */
  readonly restartBlocker: (options: { readonly ignoreBackgroundShells: boolean }) => string | null
  /**
   * TODO 1416: the counts behind a held idle restart, added to the `update.restart.held` line (numbers and state names only; the caller must not put
   * a thread id or any text in it). If omitted or null, the line has only the reason.
   */
  readonly restartBlockerDetail?: (options: { readonly ignoreBackgroundShells: boolean }) => Readonly<Record<string, string | number>> | null
  /**
   * TODO 1333: carry the windows' unsaved drafts over the idle restart right before it (`CarriedDraftsService.carryBeforeRestart`). Resolves true if nothing
   * needs carrying or everything was stored; false if something cannot be carried (the restart then waits), `'viewer'` when that is the viewer's unsaved
   * drafts (TODO 1337 item 3). Also run once more by the quit of an update restart (`carryDraftsAtQuit`). If omitted, drafts are not looked at.
   */
  readonly carryDrafts?: () => Promise<boolean | 'viewer'>
  /** TODO 1333: whether any window still holds a draft (so a stale "cannot carry" is not shown after the drafts are gone). If omitted, assumed true. */
  readonly hasDrafts?: () => boolean
  /**
   * TODO 1361: the files with unsaved viewer drafts over all windows (`SessionManager.viewerDraftUris`), named on the settings screen while a version
   * waits. Display only: whether they hold the restart is `restartBlocker`'s `viewer-draft`. If omitted, none are named.
   */
  readonly viewerDrafts?: () => readonly string[]
  /**
   * TODO 1337: write the stopped send reservations right before the idle restart (`CarriedReservationsService.carry`). Called synchronously right after the last
   * `restartBlocker` check (after the drafts were carried). false = the restart must not happen (`discardCarried` then removes the drafts too). **Required**
   * (wave 106 review Z2): `restartBlocker` no longer counts carriable stopped reservations, so a restart without this would lose them silently.
   */
  readonly carryReservations: () => boolean
  /**
   * The idle restart is about to quit the app: the caller marks that quit as already decided (no 1004 confirmation), valid only while nothing real is running.
   * `disarmIdleRestart` takes the mark back (the swap failed). `cancelRestart()` is for a quit abandoned later.
   */
  readonly armIdleRestart?: () => void
  readonly disarmIdleRestart?: () => void
  /** TODO 1333 / 1337: the carried drafts (and reservations) were stored but the restart did not happen: remove them. */
  readonly discardCarried?: () => void
  /** Seconds since the user last touched the machine. */
  readonly systemIdleSeconds: () => number
  /** Whether shutdown has begun (nothing is started afterwards, 12.9). */
  readonly closing: () => boolean
  /**
   * Start again on version `version`: leave the restart intent and `app.quit()` (TODO 1337 item 5: `RelaunchIntent` registers `app.relaunch` only once the
   * quit can no longer be called off; a quit called off calls `cancelRestart`). `trigger` tells the next launch whether anybody asked for it (TODO 1416).
   */
  readonly relaunch: (version: string, trigger: RestartTrigger) => void
  /**
   * Confirmation before "restart and update" (TODO 606: finish writing / ask about the viewer's unsaved drafts). If false, abort — neither the re-point nor
   * the restart happens. If omitted, no confirmation.
   */
  readonly confirmRestart?: () => Promise<boolean>
  /**
   * TODO 1090: whether updating to `version` may bring up a keychain prompt on the first launch after the restart (the signer changes or is ad-hoc).
   * If omitted, false. Null (or an exception) = a signer could not be read: treated as "may", and asked again later (`KEYCHAIN_RETRY_BASE_MS`). TODO 1416: an idle restart waits for the answer and does not happen unless it is false (nobody is
   * there to answer the prompt, and the app would sit behind it without its data); the button and the swap at quit do not look at it.
   */
  readonly keychainPromptExpected?: (version: string) => Promise<boolean | null>
  /**
   * The re-point failed after `confirmRestart` passed and no restart happened, or (wave 110 fix X4) the quit of "restart and update" / a relaunch was called
   * off: reset the confirmation's "done" and the drafts' approval.
   */
  readonly restartAborted?: () => void
  readonly onChanged: (status: UpdateStatus) => void
  /**
   * TODO 1144 stage 1: the latest tag was / was not resolved (rides the extension version table on the same check, 8.5.1). If omitted, nothing happens.
   */
  readonly onReleaseChecked?: (result: { readonly tag: string } | { readonly failure: ReasonCode }) => void
  readonly now?: () => number
  /** The tick timer. Stopped with the return value. */
  readonly schedule?: (fn: () => void, ms: number) => () => void
}

function defaultSchedule(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** Turn an exception into a reason code. `fallback` if it is not a code. */
function failureOf(err: unknown, fallback: ReasonCode): ReasonCode {
  return parseReason(err instanceof Error ? err.message : String(err))?.code ?? fallback
}

export class UpdateService {
  private readonly now: () => number
  private readonly schedule: (fn: () => void, ms: number) => () => void
  private readonly startedAt: number
  private readonly unsupportedReason: UpdateUnsupportedReason | null
  private auto: boolean
  private phase: UpdatePhase = 'idle'
  private latest: string | null = null
  /** The tag that `latest` was resolved from (`v0.29.0`). Used when placing from `available` via "install". */
  private latestTagName: string | null = null
  private staged: string | null = null
  private checkedAt: number | null = null
  /** TODO 751: the time a check was last **attempted** (success or failure). The retry interval after a failure is counted from here. */
  private lastAttemptAt: number | null = null
  /** The number of consecutive failures of the check (`latestTag()`). Resets to 0 on success. */
  private checkFailureStreak = 0
  /** The reason for the most recent check failure. "No `gh`" and "login required" use a fixed 6 hours; anything else retries with doubling. */
  private lastCheckFailureCode: ReasonCode | null = null
  private failure: ReasonCode | null = null
  private justUpdated: { from: string; to: string } | null = null
  private held: string | null = null
  /** TODO 1090: whether updating to `staged` may bring up a keychain prompt. `pending` until the signers were compared (up to 15 seconds), `unknown` if one could not be read. */
  private keychainPrompt: 'pending' | 'expected' | 'unknown' | 'none' = 'none'
  /** TODO 1416: how often in a row the signers of `staged` could not be read, and when to compare them again (null = not needed, or being compared now). */
  private keychainUnread = 0
  private keychainRetryAt: number | null = null
  private busy: Promise<void> | null = null
  private cancelTick: (() => void) | null = null
  private stopped = false
  private restarting = false
  /** Which restart `restarting` is (TODO 1337 item 5: `cancelRestart` drops carried drafts only for an idle one). */
  private restartTrigger: RestartTrigger | null = null
  /** The last "what blocked the restart" written to the log (so the same reason is not written every minute). */
  private lastBlocker: string | null = null
  /** TODO 1333: when `staged` was installed (persisted in `update.stagedAt`, so a restart of the app does not count again). */
  private stagedAt: number | null = null
  /** TODO 1333: why the installed version is not taking over yet (`UpdateStatus.waiting`). */
  private waiting: ReasonCode | null = null
  /** TODO 1333: the carrying of drafts is in progress (an async step between the decision and the restart). */
  private carrying = false
  /**
   * TODO 1333: the last attempt to carry the drafts said "cannot" (shown as the waiting reason; cleared when there is nothing to carry). TODO 1337 item 3:
   * which part could not be carried (`viewer` = the viewer's unsaved drafts).
   */
  private carryFailed: 'draft' | 'viewer' | null = null
  /** TODO 1337 item 3: the quit of the current restart has run its draft-carrying step (`carryDraftsAtQuit`, once per restart). */
  private quitCarryTried = false
  /**
   * TODO 1361: the viewer drafts last sent to the windows (only to tell whether they changed). `status()` reads them afresh, so a value cached while
   * auto-update was off or before a version was installed is never shown (review 1).
   */
  private viewerDrafts: UpdateViewerDrafts | null = null
  /**
   * TODO 1361 (review 2): the last idle restart could not write the stopped reservations (`carryReservations` said no). Part of the waiting reason, so the
   * reason stays `update-wait-queue-uncarriable` instead of "nothing" and back every minute. Dropped when the reservations change, when the writing
   * succeeds (the next idle tick tries again), or when another version is installed.
   */
  private reservationsCarryFailed = false
  /** TODO 1374: the last "Restart to Update" of this launch was called off (`UpdateStatus.restartCancelled`). */
  private restartCancelled: ReasonCode | null = null
  /** TODO 1374: the restart asked for by the previous launch came back on an older version (`UpdateStatus.restartUnchanged`). */
  private restartUnchanged: UpdateRestartUnchanged | null = null
  /** TODO 1397: the install location cannot be swapped by this user (`UpdateStatus.locationBlocked`). */
  private locationBlocked: ReasonCode | null = null
  /** TODO 1397: the last verdict logged (`kind` + code), so the log gets a line when it changes, not at every check. */
  private locationLogged: string | null = null
  /** TODO 1535: why the last check did not download by itself (`UpdateStatus.networkHold`). Separate from `locationBlocked`: it goes away with the connection. */
  private networkHold: NetworkHold | null = null
  /** TODO 1535: the last put-off download logged (version + reason), so the log gets a line when it changes, not at every check. */
  private networkLogged: string | null = null

  constructor(private readonly deps: UpdateServiceDeps) {
    this.now = deps.now ?? Date.now
    this.schedule = deps.schedule ?? defaultSchedule
    this.startedAt = this.now()
    this.unsupportedReason = deps.detection.kind === 'unsupported' ? deps.detection.reason : null
    this.auto = deps.settings.readTyped(UPDATE_AUTO)
  }

  /** Once at startup. Look at the previous version to decide "updated", pick up a new version already placed, and start the tick. */
  start(): void {
    const current = this.deps.currentVersion
    const previous = this.deps.settings.readTyped(UPDATE_LAST_RUN_VERSION)
    if (this.supported && previous !== null && isNewerVersion(current, previous)) {
      this.justUpdated = { from: previous, to: current }
      log.info('update.updated', { from: previous, to: current })
    }
    if (normalizeVersion(current) !== null && previous !== current) {
      this.deps.settings.writeTyped(UPDATE_LAST_RUN_VERSION, normalizeVersion(current))
    }
    this.checkRestartLanded()
    if (!this.supported) {
      log.info('update.unsupported', { reason: this.unsupportedReason })
      return
    }
    this.loadIdleRestartFailed()
    this.held = this.readHeld()
    // TODO 1397: say at once (not only after the first check) when this user cannot swap the install location.
    this.refreshLocation()
    // If a version was placed at the previous launch and not yet re-pointed (crashed or force-quit), or the target someone else (install-aios.sh)
    // re-pointed to is newer than the current one, treat it as "installed".
    const linked = this.deps.linkedVersion()
    if (linked !== null && isNewerVersion(linked, current)) {
      this.staged = linked
      this.phase = 'staged'
      this.stagedAt = this.stagedAtFor(linked)
      this.resetKeychain()
      void this.evaluateKeychain(linked)
      // TODO 1361 (review 1): a version found installed at launch says why it waits at once, not at the first tick.
      this.refreshWaiting()
    }
    this.cancelTick = this.schedule(() => this.tick(), TICK_MS)
  }

  /** Shutdown. Afterwards it does not tick and does not start queries. */
  stop(): void {
    this.stopped = true
    this.cancelTick?.()
    this.cancelTick = null
  }

  get supported(): boolean {
    return this.unsupportedReason === null
  }

  status(): UpdateStatus {
    return {
      supported: this.supported,
      unsupportedReason: this.unsupportedReason,
      auto: this.auto,
      current: this.deps.currentVersion,
      latest: this.latest,
      staged: this.staged,
      phase: this.phase,
      checkedAt: this.checkedAt,
      failure: this.failure,
      held: this.held,
      justUpdated: this.justUpdated,
      keychainPromptExpected: this.staged !== null && (this.keychainPrompt === 'expected' || this.keychainPrompt === 'unknown'),
      stagedAt: this.staged === null ? null : this.stagedAt,
      // TODO 1397 review: while the location cannot be swapped, nothing takes over whatever else holds it, so no waiting reason is shown.
      waiting: this.staged === null || !this.auto || this.locationBlocked !== null ? null : this.waiting,
      viewerDrafts: this.staged === null || !this.auto ? null : this.viewerDraftsNow(),
      restartCancelled: this.restartCancelled,
      restartUnchanged: this.restartUnchanged,
      locationBlocked: this.supported ? this.locationBlocked : null,
      networkHold: this.auto && this.phase === 'available' ? this.networkHold : null
    }
  }

  /** Turn auto-update ON / OFF. When turned ON, check right away if it has not been checked yet. */
  setAuto(next: boolean): UpdateStatus {
    if (next !== this.auto) {
      this.auto = next
      this.deps.settings.writeTyped(UPDATE_AUTO, next)
      log.info('update.auto', { on: next })
      if (next && this.supported && this.checkedAt === null && !this.stopped) void this.check()
      // TODO 1361 (review 1): nothing is worked out while it is off, so forget the reason then and work it out again when it is turned on (not at the next tick).
      if (!next) {
        this.waiting = null
        this.viewerDrafts = null
      } else {
        this.refreshWaiting()
      }
    }
    this.emit()
    return this.status()
  }

  /** Dismiss the "updated to version X" notice (all windows). */
  dismissNotice(): UpdateStatus {
    if (this.justUpdated !== null) {
      this.justUpdated = null
      this.emit()
    }
    return this.status()
  }

  /**
   * Check for the latest version ("check for updates" and the periodic query). If there is a newer version and auto-update is ON (or `install`),
   * fetch and place it. If OFF it stops at `available`. If one is already running, it waits for the same job.
   * TODO 1535: it also stops at `available` on a tethered / metered connection, unless `install` ("check for updates" is not a request to download).
   */
  check(options: { readonly install?: boolean } = {}): Promise<void> {
    if (!this.supported) return Promise.reject(reasonError('update-unsupported'))
    if (this.busy !== null) return this.busy
    const job = this.runCheck(options.install === true).finally(() => {
      this.busy = null
    })
    this.busy = job
    return job
  }

  /**
   * Install the new version ("install" when auto-update is OFF). If a check is running, wait for it, and if the result is
   * `available`, go on to place it (just returning the running `busy` would silently drop `install: true`. code-review).
   */
  async install(): Promise<void> {
    if (!this.supported) throw reasonError('update-unsupported')
    if (this.busy === null) return this.check({ install: true })
    while (this.busy !== null) await this.busy.catch(() => undefined)
    if (this.stopped || this.phase !== 'available') return
    const tag = this.latestTagName
    const version = this.latest
    if (tag === null || version === null) return this.check({ install: true })
    const job = this.runStage(tag, version).finally(() => {
      this.busy = null
    })
    this.busy = job
    return job
  }

  /**
   * Restart on the installed version ("restart and update", pressed by the user). The idle condition is not checked — as with Cmd+Q, shutdown
   * stops the sessions. If no version is installed, nothing happens.
   */
  async restartNow(): Promise<void> {
    if (!this.supported || this.staged === null || this.stopped || this.restarting) return
    this.setRestartCancelled(null)
    // TODO 1397 review: a location this user cannot swap fails at once, before the confirmations (no dialog for a restart that cannot happen).
    if (this.refuseBlockedLocation()) return
    if (this.deps.confirmRestart !== undefined) {
      if (!(await this.deps.confirmRestart())) {
        // TODO 1374: any "no" of the confirmation (a running conversation, unsaved viewer edits, or another window still asking): until 1374 the log
        // said `viewer-draft` for all of them, and nothing was shown on the screen.
        log.info('update.restart.cancelled', { reason: 'not-confirmed', trigger: 'manual' })
        this.setRestartCancelled('update-restart-cancelled')
        return
      }
      // If it stopped during the confirmation (while the user was looking at the dialog), or was restarted some other way, do nothing.
      if (this.staged === null || this.stopped || this.restarting) {
        this.deps.restartAborted?.()
        return
      }
    }
    if (!this.restartInto(this.staged, 'manual')) this.deps.restartAborted?.()
  }

  /**
   * A restart for a reason other than an update (e.g. after the screen-recording permission of TODO 967). The caller has already confirmed the drafts.
   * If a version is installed, restart on that version through the same `restartInto` as "restart and update" and return `true`. If none is installed or
   * the swap failed, return `false` — the caller restarts on the current version (with a plain restart intent, even if `applyAtQuit`
   * re-points the symlink at quit, what launches is `process.execPath` = the old version's executable).
   */
  relaunchIntoStaged(): boolean {
    if (!this.supported || this.staged === null || this.stopped || this.restarting) return false
    return this.restartInto(this.staged, 'relaunch')
  }

  /**
   * Called at the end of shutdown (`before-quit`). If a version is installed, re-point the symlink — the next launch is on the new version.
   * A failure does not stop the quit (the next launch of the old version picks up the placed version again).
   */
  applyAtQuit(): void {
    this.stop()
    if (!this.supported || this.staged === null) return
    // TODO 1397 review: not attempted at every quit when this user cannot swap the location (it would only fail and log). Looked at afresh: it may have been fixed.
    const blocked = this.refreshLocation()
    if (blocked !== null) {
      log.info('update.apply.skipped', { version: this.staged, reason: blocked })
      return
    }
    this.applyLink(this.staged)
  }

  /** The tick. Looks at the time for a query and for an idle restart. */
  tick(): void {
    if (this.stopped || !this.supported || this.deps.closing()) return
    const now = this.now()
    if (this.auto && this.busy === null) {
      const due =
        this.lastAttemptAt === null
          ? now - this.startedAt >= FIRST_CHECK_DELAY_MS
          : now - this.lastAttemptAt >= this.nextCheckDelayMs()
      if (due) void this.check().catch(() => undefined)
    }
    if (this.staged !== null && this.keychainRetryAt !== null && now >= this.keychainRetryAt) void this.evaluateKeychain(this.staged)
    this.maybeRestart()
  }

  /**
   * TODO 751: the interval until the next check. If checks are not failing consecutively (the last one succeeded, or none was ever tried),
   * the normal interval. "No `gh`", "login required", and "Release not found" (does not exist yet / repo not visible, TODO 1213) do not change until the user fixes them, so a fixed 6 hours. Anything else
   * (timeouts, offline) starts at 15 minutes and doubles, stopping at 6 hours.
   */
  private nextCheckDelayMs(): number {
    if (this.checkFailureStreak === 0) return CHECK_INTERVAL_MS
    if (
      this.lastCheckFailureCode === 'update-gh-missing' ||
      this.lastCheckFailureCode === 'update-gh-auth' ||
      this.lastCheckFailureCode === 'update-no-release'
    ) {
      return CHECK_INTERVAL_MS
    }
    const exponent = Math.min(this.checkFailureStreak - 1, 10)
    return Math.min(CHECK_RETRY_BASE_MS * 2 ** exponent, CHECK_INTERVAL_MS)
  }

  private async runCheck(install: boolean): Promise<void> {
    this.phase = 'checking'
    this.failure = null
    // TODO 1535 review: it says what this check found, so an earlier reason never outlives it (a check with auto-update OFF does not ask).
    this.networkHold = null
    // TODO 1397: looked at again on every check, so the note goes away once the location was fixed (or the app reinstalled elsewhere).
    this.refreshLocation()
    this.emit()
    let tag: string
    try {
      tag = await this.deps.latestTag()
    } catch (err) {
      // TODO 751: `checkedAt` is not written here (it keeps meaning "the last successful check", the value shown on the settings screen).
      // Only `lastAttemptAt` advances, and the interval to the next tick is decided by the kind of failure (`nextCheckDelayMs`) — so `gh`
      // is not called every minute (`TICK_MS`).
      this.lastAttemptAt = this.now()
      this.checkFailureStreak += 1
      this.lastCheckFailureCode = failureOf(err, 'update-check-failed')
      this.fail('check', this.lastCheckFailureCode)
      this.deps.onReleaseChecked?.({ failure: this.lastCheckFailureCode })
      return
    }
    // `gh` answered, including the reason code = the check itself works. From now on, return to the normal interval.
    this.checkFailureStreak = 0
    this.lastCheckFailureCode = null
    if (this.stopped) return
    const latest = normalizeVersion(tag)
    this.checkedAt = this.now()
    this.lastAttemptAt = this.checkedAt
    if (latest === null) {
      this.fail('check', 'update-check-failed')
      return
    }
    this.latest = latest
    this.latestTagName = tag
    this.deps.onReleaseChecked?.({ tag })
    const current = this.deps.currentVersion
    log.info('update.check', { current, latest, staged: this.staged })
    if (!isNewerVersion(latest, current)) {
      this.phase = this.staged === null ? 'up-to-date' : 'staged'
      this.emit()
      return
    }
    // Rolled back with `--version` of install-aios.sh: versions at or below the pre-rollback one (hold) are not installed. Resume with a newer version.
    this.held = this.readHeld()
    if (this.held !== null && !isNewerVersion(latest, this.held)) {
      log.info('update.held', { latest, held: this.held })
      this.phase = this.staged === null ? 'held' : 'staged'
      this.emit()
      return
    }
    if (this.staged === latest) {
      this.phase = 'staged'
      this.emit()
      return
    }
    // TODO 1397: with auto-update OFF too — an "Install" button that can never work is not offered (`runStage` refuses the same way).
    // Review fix: a version already installed stays shown as installed (`staged`); `locationBlocked` says next to it that it cannot be swapped in here.
    if (this.locationBlocked !== null) {
      this.phase = this.staged === null ? 'blocked' : 'staged'
      this.emit()
      return
    }
    if (!this.auto && !install) {
      this.phase = 'available'
      this.emit()
      return
    }
    if (!install && (await this.heldByNetwork(latest))) return
    await this.runStage(tag, latest)
  }

  /**
   * TODO 1535: whether the automatic download of `version` is put off because of the connection. true = the check ends at `available` ("Install" works, and an
   * `install()` waiting for this check goes on to download). Also true when auto-update was turned off or the app began to quit while asking.
   */
  private async heldByNetwork(version: string): Promise<boolean> {
    if (this.deps.networkHold === undefined) return false
    // Before the question: whatever ends the check here leaves a version that can be installed, not a stuck `checking`.
    this.phase = 'available'
    const hold = await this.deps.networkHold().catch(() => null)
    if (this.stopped) return true
    this.networkHold = hold
    if (hold === null) {
      this.networkLogged = null
      if (this.auto) return false
    } else {
      const key = `${version}:${hold}`
      if (key !== this.networkLogged) log.info('update.download.deferred', { version, reason: hold })
      this.networkLogged = key
    }
    this.emit()
    return true
  }

  private async runStage(tag: string, version: string): Promise<void> {
    // TODO 1397: a version this user could never swap in is not downloaded. `locationBlocked` already says why and how to reinstall.
    const blocked = this.refreshLocation()
    if (blocked !== null) {
      log.info('update.stage.skipped', { version, code: blocked })
      this.phase = this.staged === null ? 'blocked' : 'staged'
      this.emit()
      return
    }
    this.phase = 'downloading'
    this.emit()
    const started = this.now()
    let reused = false
    try {
      reused = (await this.deps.stage(tag, version)).reused
    } catch (err) {
      this.fail('stage', failureOf(err, 'update-download-failed'))
      return
    }
    if (this.stopped) return
    this.staged = version
    this.phase = 'staged'
    this.resetKeychain()
    this.stagedAt = this.stagedAtFor(version)
    // TODO 1361 (review 2): the reservations of an earlier attempt say nothing about this version's restart.
    this.reservationsCarryFailed = false
    this.restartCancelled = null
    log.info('update.staged', { version, reused, ms: this.now() - started })
    try {
      const linked = this.deps.linkedVersion()
      const keep = [this.deps.currentVersion, version, ...(linked === null ? [] : [linked])]
      const removed = this.deps.prune(keep)
      if (removed.length > 0) log.info('update.pruned', { versions: removed.join(',') })
    } catch (err) {
      // A cleanup failure does not stop the update itself.
      log.warn('update.prune.failed', { code: failureOf(err, 'update-install-failed') })
    }
    // TODO 1361 (review 1): say why it waits (and which viewer drafts hold it) at once, not at the next tick. Emits itself when that changed.
    this.refreshWaiting()
    this.emit()
    // Publish staged first without waiting for codesign (up to 15 seconds). If the result changes, evaluateKeychain notifies by itself.
    void this.evaluateKeychain(version)
  }

  /** The state before `evaluateKeychain` has an answer for the version just installed. */
  private resetKeychain(): void {
    this.keychainPrompt = this.deps.keychainPromptExpected === undefined ? 'none' : 'pending'
    this.keychainUnread = 0
    this.keychainRetryAt = null
  }

  /** TODO 1090: whether the update changes the signer. If a signer cannot be read, it is compared again later (`tick`). Notify if the result changes. */
  private async evaluateKeychain(version: string): Promise<void> {
    const probe = this.deps.keychainPromptExpected
    if (probe === undefined) return
    this.keychainRetryAt = null
    let expected: boolean | null
    try {
      expected = await probe(version)
    } catch {
      expected = null
    }
    if (this.staged !== version) return
    // Kept also while a restart is under way (`stopped`): if that quit is called off, the idle restart would otherwise wait for this answer forever.
    const shown = this.keychainPrompt === 'expected' || this.keychainPrompt === 'unknown'
    this.keychainPrompt = expected === null ? 'unknown' : expected ? 'expected' : 'none'
    if (expected === null) {
      this.keychainRetryAt = this.now() + Math.min(KEYCHAIN_RETRY_BASE_MS * 2 ** Math.min(this.keychainUnread, 10), KEYCHAIN_RETRY_MAX_MS)
      this.keychainUnread += 1
    }
    if (this.stopped) return
    log.info('update.keychain', { version, expected, unread: this.keychainUnread })
    this.refreshWaiting()
    if (shown !== (expected !== false)) this.emit()
  }

  /**
   * The version an idle restart is not tried for. Set when the swap failed before quitting (TODO 1133, this launch only), or when a restart into it came back
   * on the old version (TODO 1416, persisted in `update.idleRestartFailed`): the machine's idle time does not go back to 0 over a restart, so trying again
   * would restart the app every few minutes for as long as nobody is there. "Restart to Update" and the swap at quit are still tried.
   */
  private idleRestartFailed: string | null = null

  /** TODO 1416: read what earlier launches found; forget it once that version (or a newer one) runs. */
  private loadIdleRestartFailed(): void {
    let failed: string | null
    try {
      failed = this.deps.settings.readTyped(UPDATE_IDLE_RESTART_FAILED)
    } catch {
      return
    }
    if (failed === null) return
    if (isNewerVersion(failed, this.deps.currentVersion)) {
      this.idleRestartFailed ??= failed
      return
    }
    try {
      this.deps.settings.writeTyped(UPDATE_IDLE_RESTART_FAILED, null)
    } catch {
      // Harmless: this version is not offered again.
    }
  }

  /**
   * TODO 1333: when `version` was installed. The persisted time is kept if it is for the same version (a restart of the app, or a re-check that reused the
   * placed copy); otherwise now, and it is persisted.
   */
  private stagedAtFor(version: string): number {
    try {
      const stored = this.deps.settings.readTyped(UPDATE_STAGED_AT)
      if (stored !== null && stored.version === version) return stored.at
    } catch {
      // Fall through: count from now.
    }
    const at = this.now()
    try {
      this.deps.settings.writeTyped(UPDATE_STAGED_AT, { version, at })
    } catch {
      // Not persisted: counted again after a restart of the app.
    }
    return at
  }

  /** TODO 1416: the counts behind the blocker for the log. A failure here must not stop the idle check. */
  private blockerDetail(ignoreBackgroundShells: boolean): Readonly<Record<string, string | number>> {
    try {
      return this.deps.restartBlockerDetail?.({ ignoreBackgroundShells }) ?? {}
    } catch {
      return {}
    }
  }

  /** TODO 1333: the reason code shown for a blocker kind of `restartBlocker`. */
  private waitCodeOf(blocker: string): ReasonCode {
    if (blocker === 'queue') return 'update-wait-queue'
    if (blocker === 'queue-uncarriable') return 'update-wait-queue-uncarriable'
    if (blocker === 'viewer-draft') return 'update-wait-viewer-draft'
    if (blocker === 'shell') return 'update-wait-shell'
    if (blocker === 'media') return 'update-wait-media'
    if (blocker === 'call') return 'update-wait-call'
    if (blocker === 'export') return 'update-wait-export'
    if (blocker === 'install') return 'update-wait-install'
    if (blocker === 'starting-run') return 'update-wait-starting-run'
    if (blocker === 'keychain') return 'update-wait-keychain'
    if (blocker === 'keychain-unknown') return 'update-wait-keychain-unknown'
    return 'update-wait-session'
  }

  /** TODO 1333: record the waiting reason and tell the windows when it changed (this runs every tick, so the settings screen follows). */
  private setWaiting(next: ReasonCode | null): void {
    if (next === this.waiting) return
    this.logWaiting(next, this.deps.systemIdleSeconds())
    this.waiting = next
    this.emit()
  }

  /** TODO 1361: one line per change of the reason (not per tick), so the log shows how long each reason held the installed version. Codes and counts only. */
  private logWaiting(next: ReasonCode | null, idle: number): void {
    log.info('update.waiting', {
      version: this.staged,
      reason: next,
      idleSeconds: Math.floor(idle),
      ...(next === 'update-wait-viewer-draft' ? { files: this.viewerDraftsNow()?.total ?? 0 } : {})
    })
  }

  /** TODO 1361: the named viewer drafts now (null if none, or no source). */
  private viewerDraftsNow(): UpdateViewerDrafts | null {
    let uris: readonly string[]
    try {
      uris = this.deps.viewerDrafts?.() ?? []
    } catch {
      uris = []
    }
    if (uris.length === 0) return null
    return { total: uris.length, uris: uris.slice(0, UPDATE_VIEWER_DRAFTS_SHOWN) }
  }

  /** TODO 1361: record the named viewer drafts; true if they changed (the caller emits). */
  private updateViewerDrafts(): boolean {
    const next = this.viewerDraftsNow()
    const same =
      next === null
        ? this.viewerDrafts === null
        : this.viewerDrafts !== null &&
          next.total === this.viewerDrafts.total &&
          next.uris.length === this.viewerDrafts.uris.length &&
          next.uris.every((uri, i) => this.viewerDrafts?.uris[i] === uri)
    if (same) return false
    this.viewerDrafts = next
    return true
  }

  /**
   * TODO 1333 / 1361: work out why the installed version is waiting (`waiting`) and which viewer drafts to name, and tell the windows once if either changed.
   * Runs before any early return of `maybeRestart` (wave 105 review), so it never goes stale while a check or the carrying is in progress.
   * A version whose re-point failed is not restarted automatically (TODO 1133 / 1416, `idleRestartFailed`): `update-wait-apply-failed` says so.
   */
  private evaluateWaiting(): { readonly blocker: string | null; readonly failedHere: boolean; readonly idle: number; readonly ignoreBackgroundShells: boolean } {
    const ignoreBackgroundShells = this.backgroundShellsIgnorable()
    const idle = this.deps.systemIdleSeconds()
    const failedHere = this.idleRestartFailed === this.staged
    const blocker = failedHere ? null : this.restartHeldBy()
    let next: ReasonCode | null
    if (failedHere) next = 'update-wait-apply-failed'
    // The comparison of the signers takes seconds: not worth a reason on the screen (the restart is held all the same).
    else if (blocker !== null && blocker !== 'keychain-pending') next = this.waitCodeOf(blocker)
    else if (this.carryFailed !== null && (this.deps.hasDrafts?.() ?? true)) {
      next = this.carryFailed === 'viewer' ? 'update-wait-viewer-draft' : 'update-wait-draft'
    }
    else if (this.reservationsCarryFailed) next = 'update-wait-queue-uncarriable'
    else if (idle < IDLE_RESTART_SECONDS) next = 'update-wait-input'
    else next = null
    const draftsChanged = this.updateViewerDrafts()
    if (next !== this.waiting) this.logWaiting(next, idle)
    if (next !== this.waiting || draftsChanged) {
      this.waiting = next
      this.emit()
    }
    return { blocker, failedHere, idle, ignoreBackgroundShells }
  }

  /**
   * TODO 1416: what holds the idle restart whatever the idle time is. A keychain prompt at the next launch comes first: it does not go away by itself, so
   * the screen says what to do instead of naming what happens to run now.
   */
  private restartHeldBy(): string | null {
    if (this.keychainPrompt === 'expected') return 'keychain'
    const held = this.deps.restartBlocker({ ignoreBackgroundShells: this.backgroundShellsIgnorable() })
    if (held !== null) return held
    if (this.keychainPrompt === 'unknown') return 'keychain-unknown'
    return this.keychainPrompt === 'pending' ? 'keychain-pending' : null
  }

  /**
   * TODO 1416: whether an idle restart that was decided must be called off after all: the person is back, or something began. Asked after the drafts were
   * carried and once more at `before-quit` (`QuitConfirm.idleRestartStillOk`). null = go ahead.
   */
  idleRestartHeld(): string | null {
    return this.deps.systemIdleSeconds() < IDLE_RESTART_SECONDS ? 'input' : this.restartHeldBy()
  }

  /**
   * TODO 1361: a window reported its viewer drafts (or closed): refresh the waiting reason and the named files now instead of at the next tick, so the
   * settings screen follows a save or a discard at once. It never restarts by itself: the user just touched the machine, so the next idle tick decides.
   */
  refreshWaiting(): void {
    if (this.stopped || !this.supported || this.deps.closing()) return
    if (!this.auto || this.staged === null || this.restarting) return
    this.evaluateWaiting()
  }

  /**
   * TODO 1361 (review 2): the send reservations changed (`SessionManager.onReservationsChanged`). Whether the last ones could be written says nothing about
   * these, so drop that reason and work the waiting reason out again (the next idle tick tries to write them again anyway).
   */
  reservationsChanged(): void {
    if (!this.reservationsCarryFailed) return
    this.reservationsCarryFailed = false
    this.refreshWaiting()
  }

  /** If idle, re-point and restart. */
  private maybeRestart(): void {
    if (!this.auto || this.staged === null || this.restarting) return
    // TODO 1397 review: the swap would be refused (a sticky folder is not even caught by `swapPreflight`, so the app would quit and come back on the old
    // version at every launch). Nothing is carried or restarted; `locationBlocked` says why. The next check looks again.
    if (this.locationBlocked !== null) return
    const { blocker, failedHere, idle, ignoreBackgroundShells } = this.evaluateWaiting()
    // TODO 1133 / 1416: for a version whose re-point failed, do not try an idle restart (do not repeat the failure and the notice every 60 seconds, or the restart every few minutes). It is still left to `applyAtQuit` at quit.
    if (failedHere || this.busy !== null || this.carrying) return
    if (idle < IDLE_RESTART_SECONDS) {
      // TODO 1361: the user is back, so the next idle stretch logs its own reason again (before, one reason was logged once per launch, and the log
      // could not tell how many idle stretches a reason had held).
      this.lastBlocker = null
      return
    }
    if (blocker !== null) {
      if (blocker !== this.lastBlocker) {
        log.info('update.restart.held', {
          reason: blocker,
          idleSeconds: Math.floor(idle),
          ...(blocker === 'viewer-draft' ? { files: this.viewerDrafts?.total ?? 0 } : {}),
          ...this.blockerDetail(ignoreBackgroundShells)
        })
      }
      this.lastBlocker = blocker
      return
    }
    // TODO 1361 (review 2): `lastBlocker` is not reset here: a carry that keeps failing ('drafts' / 'reservations') would log its held line every tick.
    // It is reset when the user comes back (above) and when the restart goes ahead.
    const version = this.staged
    const carry = this.deps.carryDrafts
    if (carry === undefined) {
      this.carryReservationsAndRestart(version, idle, ignoreBackgroundShells)
      return
    }
    // TODO 1333: drafts are carried over the restart. This is the only async step: after it everything is decided again, since the user (or a conversation) may have come back.
    this.carrying = true
    void carry()
      .catch(() => false)
      .then((carried) => {
        this.carrying = false
        if (this.stopped || this.restarting || this.staged !== version || !this.auto) {
          this.deps.discardCarried?.()
          return
        }
        this.carryFailed = carried === true ? null : carried === 'viewer' ? 'viewer' : 'draft'
        if (carried !== true) {
          // Whatever part of this attempt was written goes (the viewer's part is written first).
          this.deps.discardCarried?.()
          const held = carried === 'viewer' ? 'viewer-drafts' : 'drafts'
          if (this.lastBlocker !== held) log.info('update.restart.held', { reason: held })
          this.lastBlocker = held
          this.setWaiting(carried === 'viewer' ? 'update-wait-viewer-draft' : 'update-wait-draft')
          return
        }
        if (this.deps.closing() || this.idleRestartHeld() !== null) {
          this.deps.discardCarried?.()
          return
        }
        this.carryReservationsAndRestart(version, this.deps.systemIdleSeconds(), ignoreBackgroundShells)
      })
  }

  /**
   * TODO 1337: the last step before the restart, in the same synchronous step as the last `restartBlocker` check: write the stopped reservations, then restart.
   * If they cannot be written, nothing is restarted and whatever was written for this restart (the drafts too) is removed - never half of it.
   */
  private carryReservationsAndRestart(version: string, idle: number, ignoredShells: boolean): void {
    if (!this.deps.carryReservations()) {
      this.deps.discardCarried?.()
      if (this.lastBlocker !== 'reservations') log.info('update.restart.held', { reason: 'reservations' })
      this.lastBlocker = 'reservations'
      this.reservationsCarryFailed = true
      this.setWaiting('update-wait-queue-uncarriable')
      return
    }
    this.reservationsCarryFailed = false
    this.lastBlocker = null
    this.idleRestart(version, idle, ignoredShells)
  }

  private idleRestart(version: string, idle: number, ignoredShells: boolean): void {
    // The restart was just decided by `restartBlocker` (with background shells ignored once they may be): the quit confirmation of a running conversation (1004)
    // must not stop it on a machine nobody is at. The caller's mark is checked again at `before-quit` and dropped if anything real is running by then.
    this.deps.armIdleRestart?.()
    if (!this.restartInto(version, 'idle', idle, ignoredShells)) {
      this.idleRestartFailed = version
      this.deps.disarmIdleRestart?.()
      this.deps.discardCarried?.()
    }
  }

  /**
   * TODO 1337 item 3: whether the quit under way is an update restart (idle or "restart and update", not 967's relaunch) whose drafts are to be carried
   * instead of asked about (606), and that step has not run yet for it. The quit gate asks this before its "save?" settling.
   */
  carriesDraftsAtQuit(): boolean {
    return (
      this.restarting &&
      (this.restartTrigger === 'idle' || this.restartTrigger === 'manual') &&
      !this.quitCarryTried &&
      this.deps.carryDrafts !== undefined
    )
  }

  /**
   * TODO 1337 item 3: carry the windows' drafts for the quit of this restart (once per restart; collected again, so it holds what the windows have now).
   * true = everything is stored and the quit may skip the "save?" sheet; false = it may not (an idle restart's quit is then called off, "restart and update"
   * asks as for Cmd+Q). Never throws.
   */
  async carryDraftsAtQuit(): Promise<boolean> {
    const carry = this.deps.carryDrafts
    if (!this.carriesDraftsAtQuit() || carry === undefined) return false
    this.quitCarryTried = true
    const trigger = this.restartTrigger
    const outcome = await carry().catch(() => false as const)
    if (outcome === true) return true
    // Nothing half-written stays: after a "save?" sheet a stored draft the user discarded would come back at the next launch.
    this.deps.discardCarried?.()
    this.carryFailed = outcome === 'viewer' ? 'viewer' : 'draft'
    log.info('update.restart.held', { reason: outcome === 'viewer' ? 'viewer-drafts' : 'drafts', atQuit: true, trigger })
    return false
  }

  /** Whether background shells may be ignored now (the installed version is `BACKGROUND_SHELL_GRACE_MS` old). */
  private backgroundShellsIgnorable(): boolean {
    return this.stagedAt !== null && this.now() - this.stagedAt >= BACKGROUND_SHELL_GRACE_MS
  }

  /**
   * The quit that a restart started (idle, "restart and update", or a relaunch into the installed version) was called off by a `before-quit` route (a
   * settling sheet, a reload in progress, a declined confirmation, or a conversation that became active during an idle restart). The restart intent is
   * gone too (TODO 1337 item 5: `RelaunchIntent.cancel` calls this). Make the service live again: it ticks, and a later tick (or the button) may try again.
   * The idle restart stored carried drafts / reservations, and (TODO 1337 item 3) the quit of an idle or "restart and update" restart may have carried the
   * drafts again: what was stored is dropped.
   */
  cancelRestart(cause?: string): void {
    if (!this.restarting) return
    const trigger = this.restartTrigger
    const carriedAtQuit = this.quitCarryTried
    // TODO 1374: the restart will not happen, so the next launch must not read it as asked for.
    this.writeRestartRequest(null)
    this.restarting = false
    this.restartTrigger = null
    this.quitCarryTried = false
    this.stopped = false
    this.lastBlocker = null
    this.cancelTick ??= this.schedule(() => this.tick(), TICK_MS)
    if (trigger === 'idle' || carriedAtQuit) this.deps.discardCarried?.()
    // Wave 110 fix X4: a restart a person asked for settled the drafts and confirmed the running conversation for that quit; take both back, so a draft
    // made afterwards is asked about at the next Cmd+Q (the same clean-up as a failed swap). TODO 1337 item 3: the same once the quit carried the drafts
    // (that counted them as settled for the quit), also for an idle restart.
    if (trigger !== 'idle' || carriedAtQuit) this.deps.restartAborted?.()
    log.info('update.restart.cancelled', { reason: 'quit-abandoned', trigger, cause: cause ?? null })
    // TODO 1374: a person pressed the button, so the screen says that the quit was called off (an idle restart just tries again later).
    if (trigger === 'manual') this.setRestartCancelled('update-restart-cancelled-quit')
  }

  /**
   * Swap and restart. If the swap fails, false (no restart). In the real-copy form (`deferSwap`), so as not to move the running version's .app,
   * the swap is left to the shutdown (`applyAtQuit`) and only the restart is set up here.
   */
  private restartInto(
    version: string,
    trigger: RestartTrigger,
    idleSeconds?: number,
    ignoredShells?: boolean
  ): boolean {
    if (this.refuseBlockedLocation()) return false
    // TODO 1374: kept across the restart, so the next launch can tell whether it landed on `version`. TODO 1416: an idle restart that cannot be recorded does
    // not happen: if its swap failed, the next launch would not know and would restart again, and again.
    const recorded = this.writeRestartRequest({ version, from: this.deps.currentVersion, at: this.now(), trigger })
    if (trigger === 'idle' && !recorded) {
      log.warn('update.restart.held', { reason: 'not-recorded' })
      return false
    }
    // TODO 1374: with `deferSwap` the swap happens inside the shutdown, after the relaunch is registered: check beforehand that it can succeed, so the app
    // does not quit only to come back on the old version.
    if (!(this.deps.deferSwap?.() === true ? this.preflightSwap(version) : this.applyLink(version))) {
      this.writeRestartRequest(null)
      return false
    }
    this.restarting = true
    this.restartTrigger = trigger
    this.quitCarryTried = false
    log.info('update.restart', { version, trigger, idleSeconds, ignoredShells })
    this.stop()
    this.deps.relaunch(version, trigger)
    return true
  }

  /**
   * TODO 1397 review: the install location is looked at afresh; if this user cannot swap it, the restart fails like a refused swap (`phase: 'failed'`
   * with the location's reason, so Settings shows the reinstall guidance) and true is returned. Nothing is written for the restart.
   */
  private refuseBlockedLocation(): boolean {
    const blocked = this.refreshLocation()
    if (blocked === null) return false
    log.info('update.restart.refused', { version: this.staged, reason: blocked })
    this.fail('apply', blocked)
    return true
  }

  /** TODO 1374: `swapPreflight`. A refusal is a failed swap (`phase: 'failed'`, the reason code), and no restart. */
  private preflightSwap(version: string): boolean {
    let code: ReasonCode | null
    try {
      // Review fix: the same "nothing to swap" as `applyLink` (the install location already holds this version or a newer one, e.g. reinstalled by hand
      // while this process ran). The shutdown's swap is then a no-op, so there is nothing to check: the version folder may well be gone.
      if (this.linkedAtLeast(version) !== null) return true
      code = this.deps.swapPreflight?.(version) ?? null
    } catch (err) {
      code = failureOf(err, 'update-install-failed')
    }
    if (code === null) return true
    this.fail('apply', code)
    return false
  }

  /** TODO 1374: write / remove `update.restartRequested`. False if it could not be kept (the next launch then cannot check). */
  private writeRestartRequest(request: UpdateRestartRequest | null): boolean {
    try {
      if (request === null) {
        this.deps.settings.writeTyped(UPDATE_RESTART_REQUESTED, null)
        return true
      }
      // The stored value only accepts the canonical `x.y.z`: a running version that cannot be read is not kept (nothing to compare against).
      const from = normalizeVersion(request.from)
      if (from === null) return false
      this.deps.settings.writeTyped(UPDATE_RESTART_REQUESTED, { ...request, from })
      // Read back: what the next launch cannot read is as good as not kept.
      return this.readRestartRequest()?.version === request.version
    } catch {
      return false
    }
  }

  /** TODO 1374: record (and show) why "Restart to Update" was called off. */
  private setRestartCancelled(code: ReasonCode | null): void {
    if (code === this.restartCancelled) return
    this.restartCancelled = code
    this.emit()
  }

  /**
   * TODO 1374: once at launch. If the previous launch asked to restart into a version and this one still runs an older one, say so (in the Update
   * section, for this launch) and log where this copy runs and what the install location holds, so the cause can be told from the log. The record is read once.
   * TODO 1416: that version is then remembered as one an idle restart is not tried for (`idleRestartFailed`), whoever asked for the restart.
   * Not looked at in a development form (a development shell may share the data folder with the distributed build): it is left for that build.
   */
  private checkRestartLanded(): void {
    const reason = this.unsupportedReason
    if (reason !== null && reason !== 'not-installed' && reason !== 'applications-readonly') return
    const timeout = this.deps.takeRestartTimeout?.() ?? null
    const request = this.readRestartRequest()
    if (request === null) return
    const timedOut = timeout !== null && timeout.version === request.version && timeout.at >= request.at
    const running = normalizeVersion(this.deps.currentVersion)
    if (running === null || !isNewerVersion(request.version, running)) {
      this.writeRestartRequest(null)
      log.info('update.restart.landed', { version: request.version, running, trigger: request.trigger, timedOut })
      return
    }
    // TODO 1416: remembered before the request is dropped. If it cannot be written the request stays, so the next launch finds the same thing again.
    this.idleRestartFailed = request.version
    try {
      this.deps.settings.writeTyped(UPDATE_IDLE_RESTART_FAILED, request.version)
      this.writeRestartRequest(null)
    } catch {
      log.warn('update.idleRestartFailed.notKept', { version: request.version })
    }
    let linked: string | null = null
    try {
      linked = this.deps.linkedVersion()
    } catch {
      linked = null
    }
    // Not running from the install location at all (unsupported), or the location holds the target: an older copy was started. Otherwise the swap did not happen.
    // TODO 1416: a shutdown that ran out of time comes first: the app did not come back by itself, and the swap was never reached.
    const cause: ReasonCode = timedOut
      ? 'update-restart-timeout'
      : reason !== null || (linked !== null && !isNewerVersion(request.version, linked))
        ? 'update-restart-other-copy'
        : 'update-restart-not-swapped'
    this.restartUnchanged = { target: request.version, requestedAt: request.at, reason: cause }
    let install: Readonly<Record<string, string | null>> = {}
    try {
      install = this.deps.describeInstall?.() ?? {}
    } catch {
      install = {}
    }
    log.warn('update.restart.unchanged', {
      target: request.version,
      running,
      from: request.from,
      trigger: request.trigger,
      requestedAt: request.at,
      reason: cause,
      unsupported: reason,
      linkedVersion: linked,
      ...install
    })
  }

  private readRestartRequest(): UpdateRestartRequest | null {
    try {
      return this.deps.settings.readTyped(UPDATE_RESTART_REQUESTED)
    } catch {
      return null
    }
  }

  /**
   * The version at the install location when it is already `version` or newer (nothing to swap), else null. The one judgment shared by `applyLink`
   * and `preflightSwap` (TODO 1374 review), so the two never disagree. `linked` is passed when the caller already read it.
   */
  private linkedAtLeast(version: string, linked: string | null = this.deps.linkedVersion()): string | null {
    return linked !== null && !isNewerVersion(version, linked) ? linked : null
  }

  /** Swap. If `version` or newer is already installed, do nothing (do not overwrite what was rolled back or reinstalled by hand). */
  private applyLink(version: string): boolean {
    try {
      const linked = this.deps.linkedVersion()
      if (this.linkedAtLeast(version, linked) !== null) {
        // TODO 1374: nothing to swap (already this version, or a newer one was put there by hand). Logged, so a restart that "did not switch" can be told apart.
        log.info('update.apply.skipped', { version, linked })
        return linked === version
      }
      this.deps.swapLink(version)
      log.info('update.applied', { from: linked, to: version })
    } catch (err) {
      this.fail('apply', failureOf(err, 'update-install-failed'))
      return false
    }
    try {
      this.deps.afterSwap?.(version)
    } catch (err) {
      log.warn('update.afterSwapFailed', { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  /**
   * TODO 1397: ask whether this user can swap the install location, keep the reason, and log once per change. Anything but a definite `blocked`
   * (ok, could not tell, the check threw) clears it: this is guidance, and a mistaken stop would be worse than the old behaviour. Returns the reason.
   */
  private refreshLocation(): ReasonCode | null {
    const check = this.deps.checkLocation
    if (check === undefined || !this.supported) return null
    let verdict: InstallLocationVerdict
    try {
      verdict = check()
    } catch (err) {
      verdict = { kind: 'unknown', step: 'threw', errno: err instanceof Error ? err.name : null }
    }
    const next = verdict.kind === 'blocked' ? verdict.code : null
    const key = verdict.kind === 'blocked' ? `blocked:${verdict.code}:${verdict.step}` : verdict.kind
    if (key !== this.locationLogged) {
      this.locationLogged = key
      if (verdict.kind === 'blocked') {
        log.warn('update.location.blocked', {
          code: verdict.code,
          step: verdict.step,
          errno: verdict.errno,
          path: verdict.path,
          ownedByOther: verdict.ownedByOther
        })
      } else if (verdict.kind === 'unknown') {
        log.info('update.location.unknown', { step: verdict.step, errno: verdict.errno })
      } else if (this.locationBlocked !== null) {
        log.info('update.location.ok', {})
      }
    }
    if (next !== this.locationBlocked) {
      this.locationBlocked = next
      // A later check may still find a version to fetch; `blocked` only stays while the reason does.
      if (next === null && this.phase === 'blocked') this.phase = 'idle'
      this.emit()
    }
    return next
  }

  private readHeld(): string | null {
    try {
      return normalizeVersion(this.deps.heldVersion?.() ?? '')
    } catch {
      return null
    }
  }

  private fail(step: 'check' | 'stage' | 'apply', code: ReasonCode): void {
    this.phase = 'failed'
    this.failure = code
    log.warn('update.failed', { step, code })
    this.emit()
  }

  private emit(): void {
    if (this.deps.closing()) return
    this.deps.onChanged(this.status())
  }
}
