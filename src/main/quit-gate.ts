/**
 * The decision of `before-quit` (TODO 1337 item 5; before that it was inline in `index.ts`). Electron emits `before-quit` for every `app.quit()` and Cmd+Q;
 * `preventDefault` calls that quit off. This decides, in order, whether the quit waits for something (a reload's settling, a close's "save?", the
 * confirmation of a running conversation, the quit's own draft settling) or goes on to the shutdown, and it is the one place that tells the restart
 * intent (`RelaunchIntent`) that a quit was called off.
 *
 * **The idle restart's quit is nobody's request** (wave 110 fix X1): when anything would make it wait (a reload, a close's "save?", a conversation or a
 * viewer draft that appeared since the decision, drafts to settle), it is called off altogether — the app keeps running and the update service tries
 * again at a later idle. Waiting would leave a machine nobody is at either stuck on a dialog or, after a silent autosave, quit without coming back.
 * A restart a person asked for ("restart and update", 967, a restore) waits like a Cmd+Q and keeps its intent through the quit's own draft settling.
 * TODO 1337 item 3: for an update restart (idle or "restart and update") that settling is first **carrying the drafts over the restart**, with no dialog;
 * only what cannot be carried falls back to calling the quit off (idle) or to the "save?" sheet ("restart and update").
 *
 * Phases: `open` (nothing decided) -> `shutting-down` (the quit went through: the shutdown steps run, possibly for many seconds) -> `done` (the shutdown
 * finished and calls `app.quit()` one last time, which must pass). **A second Cmd+Q during the shutdown is held** (`preventDefault`): measured with
 * Electron 44, a `before-quit` that is not prevented ends the process right away, cutting the shutdown short before the DB is closed (wave 110 notes).
 * The shutdown's own time limit (`app.exit(1)` after 30 seconds) still ends a stuck quit. **The OS logging out / restarting / shutting down is not held**
 * (wave 110 fix X3): the user's logout wins over finishing the shutdown (the DB's WAL is recovered at the next launch), and no restart is registered.
 * Independent of electron (tests drive it with a fake app that has the `before-quit` -> wait -> `will-quit` steps).
 */
import { log } from '../common/logger.js'
import type { QuitConfirm } from './quit-confirm.js'
import type { RelaunchIntent } from './relaunch-intent.js'

export interface BeforeQuitEvent {
  preventDefault(): void
}

export interface QuitGateDeps {
  /** TODO 636: some windows are settling drafts for a reload. */
  readonly reloading: () => boolean
  /** Remember the quit for the windows settling for a reload (they quit when their settling ends). */
  readonly deferToReload: () => void
  /** TODO 1004 (review): a window's close-settling "save?" is showing (the Cmd+Q is dropped, nothing is stacked). */
  readonly closeSettling: () => boolean
  readonly confirm: Pick<QuitConfirm, 'check' | 'disarmIdleRestart' | 'reset' | 'idleRestartArmed'>
  /** TODO 606: some window has unsaved viewer drafts and the quit has not settled them yet. */
  readonly needsDraftSettle: () => boolean
  /** A draft settling (the quit's own, or a window close's) is already showing: do not stack another. */
  readonly draftSettleBusy: () => boolean
  /** Settle the drafts of all windows. true = go on quitting. */
  readonly settleDrafts: () => Promise<boolean>
  /**
   * TODO 1337 item 3: the quit of a restart for an update (idle or "Restart to Update") settles the drafts by **carrying them over the restart** instead of
   * asking "save?" (606). `pending`: this quit is such a restart, a window holds a draft, and the step has not run for it yet. `carry` resolves true when
   * everything is stored (the caller then counts the drafts as settled for this quit). Cmd+Q, closing a window, 967's relaunch and a backup restore never
   * get here. If omitted, every quit settles as before.
   */
  readonly updateCarry?: { pending(): boolean; carry(): Promise<boolean> }
  /** The OS is logging out / restarting / shutting down (the `powerMonitor` 'shutdown' flag kept by `index.ts`). */
  readonly systemShutdown: () => boolean
  readonly relaunch: Pick<RelaunchIntent, 'cancel' | 'seal' | 'drop'>
  /** `app.quit()`. */
  readonly quit: () => void
  /** The quit went through: run the shutdown. It ends by calling `finish()` of this gate (which calls `quit` once more). */
  readonly beginShutdown: () => void
}

export type QuitPhase = 'open' | 'shutting-down' | 'done'

export class QuitGate {
  private phase: QuitPhase = 'open'
  private heldDuringShutdown = false
  /** TODO 1337 item 3: the update restart's drafts are being carried (a quit that arrives meanwhile is dropped; the carrying quits by itself). */
  private carrying = false

  constructor(private readonly deps: QuitGateDeps) {}

  /** The shutdown has begun (or finished). Nothing new is started (the reload / close handlers look at it). */
  get quitting(): boolean {
    return this.phase !== 'open'
  }

  /** The `before-quit` handler. */
  onBeforeQuit(event: BeforeQuitEvent): void {
    if (this.phase === 'done') return
    const deps = this.deps
    if (this.phase === 'shutting-down') {
      // Wave 110 fix X3: the OS's quit goes through (it ends the process now, before the shutdown is done); no restart comes back from it.
      if (deps.systemShutdown()) {
        deps.relaunch.drop('system-shutdown')
        log.info('app.quit.systemShutdownDuringShutdown', {})
        return
      }
      // A second Cmd+Q (or any `app.quit()`) while the shutdown waits for the background services: hold it, the shutdown quits by itself.
      event.preventDefault()
      if (!this.heldDuringShutdown) log.info('app.quit.heldDuringShutdown', {})
      this.heldDuringShutdown = true
      return
    }
    // TODO 1337 item 3: the drafts of an update restart are being carried; that step quits (or calls the quit off) by itself.
    if (this.carrying) {
      event.preventDefault()
      return
    }
    // Read before `check()`, which may drop the mark.
    const unattended = deps.confirm.idleRestartArmed
    // TODO 636 (code-review fix): a reload is settling drafts: remember only the request, the reload quits when its settling ends.
    // A restart waiting for this quit is called off here (as the idle restart always was): the deferred quit is a plain quit.
    // The idle restart's quit leaves nothing behind for the reload (fix X1).
    if (deps.reloading()) {
      this.abandon('reload-settling')
      event.preventDefault()
      log.info('app.quit.held', { reason: 'reload-settling' })
      if (!unattended) deps.deferToReload()
      return
    }
    // TODO 1004 (review): a window's close-settling "save?" is showing: drop this Cmd+Q (nothing is stacked).
    if (deps.closeSettling()) {
      this.abandon('close-settling')
      event.preventDefault()
      // TODO 1482: every quit that stops here for an answer leaves a line; without one the log just ends and says nothing about why.
      log.info('app.quit.held', { reason: 'close-settling' })
      return
    }
    // TODO 1004: if a conversation is running, ask once (once done, `app.quit()` re-enters and passes). A decline is reported by `QuitConfirm`.
    // 'abandon': the idle restart's quit met something real by now (fix X1).
    const verdict = deps.confirm.check()
    if (verdict === 'abandon') {
      this.abandon('idle-restart-lost')
      event.preventDefault()
      return
    }
    if (verdict === 'hold') {
      event.preventDefault()
      return
    }
    // TODO 1337 item 3: an update restart carries the drafts (Composer text and unsaved viewer drafts) over the restart instead of asking. Collected again
    // here, so what is stored is what the windows hold now.
    const updateCarry = deps.updateCarry
    if (updateCarry !== undefined && updateCarry.pending()) {
      event.preventDefault()
      this.carrying = true
      void updateCarry
        .carry()
        .catch(() => false)
        .then((ok) => {
          this.carrying = false
          // Nobody is there to answer for an idle restart: what cannot be carried calls the quit off (fix X1). A person who pressed "Restart to Update" is
          // asked as for Cmd+Q: the re-entered quit goes on to the settling below (the step does not run twice for one restart).
          if (!ok && unattended) {
            this.abandon('drafts-uncarriable')
            return
          }
          deps.quit()
        })
      return
    }
    // TODO 606: unsaved viewer drafts are settled first. A dialog waits for the user, so this stays outside the shutdown's time limit.
    if (deps.needsDraftSettle()) {
      event.preventDefault()
      // Fix X1: nobody is there to answer, and a silent autosave must not turn the restart into a plain quit.
      if (unattended) {
        this.abandon('drafts-settling')
        return
      }
      log.info('app.quit.held', { reason: deps.draftSettleBusy() ? 'drafts-already-settling' : 'viewer-drafts' })
      if (deps.draftSettleBusy()) return
      // A restart a person asked for keeps its intent through this settling; a cancel calls it off.
      void deps.settleDrafts().then((ok) => {
        if (ok) {
          deps.quit()
          return
        }
        this.abandon('drafts-cancelled')
        deps.confirm.reset()
      })
      return
    }
    // The point of no return: from here the quit always ends the process (the shutdown's steps are each caught, and its limit exits).
    this.phase = 'shutting-down'
    deps.relaunch.seal()
    event.preventDefault()
    deps.beginShutdown()
  }

  /** The shutdown finished: the last `app.quit()` passes. */
  finish(): void {
    this.phase = 'done'
    this.deps.quit()
  }

  /** This quit is called off (or turned into a plain quit): the idle restart's mark and any restart intent go. */
  private abandon(reason: string): void {
    this.deps.confirm.disarmIdleRestart()
    this.deps.relaunch.cancel(reason)
  }
}
