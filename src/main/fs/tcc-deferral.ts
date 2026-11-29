/**
 * TODO 1352 (the first half of TODO 890): the protected-folder deferral (TODO 805, ARCHITECTURE 4.4.1) also covers the default reference scope
 * handed to the agent at launch.
 *
 * A thread's `allowedDirs` still records the full default scope (`FsAccess.defaultReferenceDirs`: the folders directly under home and the
 * iCloud Drive root). **Only the launch** drops the entries that are a deferred place itself (`tccDeferredPaths`: Desktop / Documents /
 * Downloads / Music / Movies / Pictures / the iCloud Drive root) while the deferral is in effect, so a thread created during the first 3 days
 * gets them back at the first launch after the deferral ends (deadline or "bring forward"). A running process keeps the scope it was started with.
 *
 * What is never dropped: an entry the working folder is inside (the user chose a folder there), and anything that is not exactly one of
 * the deferred places (a sub-folder can only come from the user adding it).
 *
 * **Bringing it forward.** The four user actions that end the deferral in the index process also call `noteRelease` here, with the path
 * main has just checked, so this gate follows at once - even while the index process is down or has not decided the deadline yet:
 * "Include now" and adding to a reference scope (`src/main/ipc/handlers.ts`), opening in the Files tree (`listDirectoryGuarded`), and a
 * working folder (`SessionManager.requestCwdScan`, the same request that makes the index process release). What this gate remembers lasts
 * for this run of the app; the lasting record is the deadline the index process writes.
 *
 * **The closing side.** The deadline (`fs.tccDeferUntil`) is owned by the index process; main only reads it from `app_settings` (one key,
 * not an index table - constraint 8.1 is about the index's SQL). When it cannot be read, or has not been decided yet (a fresh DB whose
 * index process has not started; every DB that has run since TODO 805 holds a value), the gate treats the places as deferred: leaving
 * them out costs an approval prompt inside the agent at worst, while passing them in can raise the macOS prompt this item exists to avoid.
 */
import { log, errorFields } from '../../common/logger.js'
import { isUnderTccDeferred, tccDeferredPaths } from '../../common/exclusions.js'
import { foldPath, isSameOrUnderPath } from '../../common/uri.js'

export interface TccDeferralGateDeps {
  readonly home: string
  /** Reads `fs.tccDeferUntil` (owner index; main never writes it). null = not decided yet. */
  readonly readUntil: () => number | null
  readonly now?: () => number
}

export class TccDeferralGate {
  /** The user brought the deferral forward in this run of the app (any of the four actions above). The index process records it in the DB. */
  private released = false

  constructor(private readonly deps: TccDeferralGateDeps) {}

  /** Whether the deferred places are left out of the launch scope right now. Unknown falls to "deferred" (see the closing side above). */
  deferred(): boolean {
    if (this.released) return false
    let until: number | null
    try {
      until = this.deps.readUntil()
    } catch (err) {
      log.warn('fs.tcc.gate.unreadable', errorFields(err))
      return true
    }
    if (until === null) return true
    return until > (this.deps.now ?? Date.now)()
  }

  /**
   * The user brought the deferral forward: "Include now" (no path), or opened / chose as working folder / added to a reference scope `path`
   * (only inside a deferred place counts, the same check as the index process's `releaseTccDeferral`).
   */
  noteRelease(path?: string): void {
    if (path !== undefined && !isUnderTccDeferred(path, this.deps.home)) return
    this.released = true
  }

  /**
   * The reference scope to pass at launch. `cwds` are the thread's working folder and the folder the process actually starts in (a worktree).
   * Returns `dirs` itself when nothing is dropped.
   */
  launchDirs(dirs: readonly string[], cwds: readonly string[]): readonly string[] {
    if (dirs.length === 0 || !this.deferred()) return dirs
    const places = new Set(tccDeferredPaths(this.deps.home).map((dir) => foldPath(dir)))
    const kept = dirs.filter(
      (dir) => !places.has(foldPath(dir.replace(/\/+$/, ''))) || cwds.some((cwd) => isSameOrUnderPath(cwd, dir))
    )
    if (kept.length === dirs.length) return dirs
    log.info('session.referenceDirs.deferred', { dropped: dirs.length - kept.length })
    return kept
  }
}
