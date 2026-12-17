/**
 * How the shutdown of `before-quit` is arranged (TODO 566, 12.9). Only the parts independent of electron are here, and
 * `ShutdownRegistry` (`shutdown-registry.ts`, TODO 1382) passes the steps of the app's plan (tests are in `test/shutdown.test.ts`).
 *
 * - **Each step is caught individually and the next one goes on.** Previously, when one `stop()` rejected, the
 *   IIFE became an unhandled rejection, and `quitting` stayed set without reaching `db.close()` or `app.quit()`,
 *   so the next Cmd+Q also passed through and the app could not quit.
 * - `quit` is **always** called (finally).
 * - **TODO 1428: `armForcedExit`** ends a quit that passed all the steps but never finishes (a native print sheet is open), after the steps.
 * - An overall limit (owner decision, 30 seconds). When exceeded it falls back to `onTimeout` (index.ts does `app.exit(1)`).
 *   After the limit is hit, `quit` is not called (it has already finished).
 */
import { log, errorFields } from '../common/logger.js'

/** The overall limit of shutdown (TODO 566, owner decision). */
export const SHUTDOWN_TIMEOUT_MS = 30_000

export interface ShutdownStep {
  /** The name kept in the log (such as `sessions.stop`). */
  readonly name: string
  readonly run: () => unknown
}

export interface ShutdownOptions {
  readonly quit: () => void
  readonly onTimeout: () => void
  readonly timeoutMs?: number
}

/** Run the steps in order. Even if one throws (rejects), the rest are not skipped. */
export async function runShutdownSteps(steps: readonly ShutdownStep[]): Promise<void> {
  for (const step of steps) {
    try {
      await step.run()
    } catch (err) {
      log.error('app.quit.step-failed', { step: step.name, ...errorFields(err) })
    }
  }
}

/** Run the steps with a limit, and always call `quit` at the end. */
export async function shutdownWithin(steps: readonly ShutdownStep[], options: ShutdownOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    log.error('app.quit.timeout', { ms: timeoutMs })
    options.onTimeout()
  }, timeoutMs)
  try {
    await runShutdownSteps(steps)
  } finally {
    clearTimeout(timer)
    if (!timedOut) options.quit()
  }
}

/** How long after the last `app.quit()` the app may still be alive before it is ended by force (TODO 1428; measured, see wave 123 notes). */
export const FORCED_EXIT_DELAY_MS = 5_000
/** After `app.exit()` was called, how long to wait for the process to end by itself before it is killed (a native sheet blocks even `process.exit`). */
export const FORCED_KILL_GRACE_MS = 1_000

export interface ForcedExitOptions {
  /** `app.exit(0)`: emits `quit` (which is where a registered `app.relaunch` is carried out) and asks the process to end. */
  readonly exit: () => void
  /** `process.kill(process.pid, 'SIGKILL')`: the last resort when `exit` did not end the process. */
  readonly kill: () => void
  readonly delayMs?: number
  readonly graceMs?: number
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => { unref?: () => void }
}

/**
 * TODO 1428: arm the forced end of a quit that passed all the steps but does not finish. **Call it only after the shutdown steps are all done** (the DB
 * is closed, the log file is closed, the update symlink and the relaunch are registered): from then on nothing is left to do but end the process, and a
 * native sheet that is still open (a print dialog opened by a local page; measured: `before-quit` comes, the window's `close` never does) keeps `app.quit()`
 * from ending it. After `delayMs` it calls `exit`, and `graceMs` later `kill` (measured: `app.exit(0)` and even `process.exit(0)` do not end the process
 * while the sheet is open; a registered relaunch still happens). A quit that ends by itself ends the process before either timer fires.
 * There is no cancel: past `QuitGate.finish()` the `before-quit` of the gate passes everything and no step calls the quit off.
 */
export function armForcedExit(options: ForcedExitOptions): void {
  const delayMs = options.delayMs ?? FORCED_EXIT_DELAY_MS
  const graceMs = options.graceMs ?? FORCED_KILL_GRACE_MS
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const armedAt = now()
  setTimer(() => {
    log.warn('app.quit.forced-exit', { waitedMs: now() - armedAt })
    try {
      options.exit()
    } catch (err) {
      log.error('app.quit.forced-exit-failed', errorFields(err))
    }
    setTimer(() => {
      log.warn('app.quit.forced-kill', { waitedMs: now() - armedAt })
      options.kill()
    }, graceMs).unref?.()
  }, delayMs).unref?.()
}
