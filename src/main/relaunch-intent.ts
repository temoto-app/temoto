/**
 * "The next quit is a restart" (TODO 1337 item 5, ARCHITECTURE 8.5). The only place that registers a relaunch with electron.
 *
 * Electron's `app.relaunch()` cannot be taken back: it starts a relauncher process at once, and that process starts the app again whenever the current
 * process ends, however it ends (a later Cmd+Q, `app.exit`, even SIGKILL; measured with Electron 44, docs/notes/wave110.md). Calling it twice starts two
 * instances. So the callers never call it: they leave an intent here and quit, and the shutdown registers it **once**, at a point where the quit can no
 * longer be called off (`commit`, a shutdown step right before the update swap). Every route that calls the quit off drops the intent (`cancel`).
 *
 * Failure direction: a missed registration only quits without coming back, which is the safe side; a second registration would start two instances
 * that fight over `SingletonLock` and the encrypted DB. When in doubt this drops the intent and logs one line. It lives in memory only: a crash forgets it.
 * Independent of electron (`register` is injected).
 */
import { log } from '../common/logger.js'

/** What to start again. Omitted fields mean electron's default (the same executable and command line). */
export interface RelaunchSpec {
  readonly execPath?: string
  readonly args?: readonly string[]
}

/** Who asked for the restart (only for the log). */
export type RelaunchSource = 'update' | 'permission' | 'backup-restore'

/** What a requester hears when its restart does not happen. */
export interface RelaunchHooks {
  /** The quit was called off: the app keeps running (the update service ticks again, a restore is unscheduled). `reason` is the one given to `cancel`. */
  readonly onCancel?: (reason: string) => void
  /**
   * Wave 110 fix X2: the app quits without coming back — the shutdown ran out of time (`shutdown-timeout`), the OS is logging out (`system-shutdown`), or
   * electron refused the registration (`register-failed`). Called right before `app.exit` on a timeout, so it must stay light and must not throw for long.
   */
  readonly onNotRegistered?: (reason: string) => void
}

export interface RelaunchIntentDeps {
  /** `app.relaunch(spec)`. Called at most once per process. */
  readonly register: (spec: RelaunchSpec) => void
}

interface Pending {
  readonly source: RelaunchSource
  readonly spec: RelaunchSpec
  /** Every requester's hooks (a later request replaces the spec, not the earlier requester's right to hear the outcome). */
  readonly hooks: readonly RelaunchHooks[]
}

export class RelaunchIntent {
  private pending: Pending | null = null
  /** The quit is decided (shutdown has begun): nothing new is accepted. */
  private sealed = false
  /** `register` was called. Never twice. */
  private done = false

  constructor(private readonly deps: RelaunchIntentDeps) {}

  /** The source of the restart waiting for the quit, or null. */
  get source(): RelaunchSource | null {
    return this.pending?.source ?? null
  }

  /**
   * The caller is about to quit and wants the app back afterwards. A later request replaces the spec of an earlier one (the latest decision wins); every
   * requester is still told if the restart does not happen. Refused (false) once the quit has been decided without one: the caller then cleans up
   * itself (no hook is called for a refused request).
   */
  request(source: RelaunchSource, spec: RelaunchSpec = {}, hooks: RelaunchHooks = {}): boolean {
    if (this.sealed || this.done) {
      log.info('app.relaunch.refused', { source, reason: 'quit-decided' })
      return false
    }
    const previous = this.pending
    this.pending = { source, spec, hooks: [...(previous?.hooks ?? []), hooks] }
    log.info('app.relaunch.requested', { source, ...(previous === null ? {} : { replaced: previous.source }) })
    return true
  }

  /** The quit was called off (or the restart lost its reason): forget the intent and tell the requesters. True if there was one. */
  cancel(reason: string): boolean {
    const pending = this.pending
    if (pending === null) return false
    this.pending = null
    log.info('app.relaunch.cancelled', { source: pending.source, reason })
    tell(pending, (hooks) => hooks.onCancel?.(reason))
    return true
  }

  /** The quit can no longer be called off (`before-quit` let it through to the shutdown). Later requests are refused. */
  seal(): void {
    this.sealed = true
  }

  /**
   * Register the restart with electron, once. Called by the shutdown after the quit is decided. `skip` (the OS is logging out, for instance) drops it
   * instead. Returns what happened.
   */
  commit(skip: string | null = null): 'registered' | 'none' | 'dropped' | 'failed' {
    const pending = this.pending
    this.pending = null
    if (pending === null || this.done) return 'none'
    if (skip !== null) {
      log.info('app.relaunch.dropped', { source: pending.source, reason: skip })
      tell(pending, (hooks) => hooks.onNotRegistered?.(skip))
      return 'dropped'
    }
    this.done = true
    try {
      this.deps.register(pending.spec)
    } catch (err) {
      log.warn('app.relaunch.failed', { source: pending.source, error: err instanceof Error ? err.message : String(err) })
      tell(pending, (hooks) => hooks.onNotRegistered?.('register-failed'))
      return 'failed'
    }
    // TODO 1374: the executable that will be started (a path), so a restart that came back on the old version can be traced.
    log.info('app.relaunch.registered', { source: pending.source, execPath: pending.spec.execPath ?? null })
    return 'registered'
  }

  /** The app quits without reaching `commit` (the shutdown ran out of time, or the OS ends it first): it does not come back. */
  drop(reason: string): void {
    const pending = this.pending
    if (pending === null) return
    this.pending = null
    log.info('app.relaunch.dropped', { source: pending.source, reason })
    tell(pending, (hooks) => hooks.onNotRegistered?.(reason))
  }
}

/** Run one hook of every requester; one that throws does not stop the others. */
function tell(pending: Pending, call: (hooks: RelaunchHooks) => void): void {
  for (const hooks of pending.hooks) {
    try {
      call(hooks)
    } catch (err) {
      log.warn('app.relaunch.hookFailed', { source: pending.source, error: err instanceof Error ? err.message : String(err) })
    }
  }
}
