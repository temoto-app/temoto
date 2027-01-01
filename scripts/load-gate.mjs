/**
 * TODO 1499 item 23: `npm run check` / `npm run smoke:full` do not start on a heavily loaded machine. Two parallel `check` runs plus
 * app launches made the Mac log the user out (WindowServer `userspace_watchdog_timeout`, 2026-12-24).
 *
 * Waits until the 1-minute load average is under the limit, and gives up (the caller exits non-zero) after the longest wait:
 * starting anyway would risk exactly what the gate is there to prevent. On Windows `loadavg` is always 0, so it passes at once.
 *
 *   AIOS_LOAD_LIMIT         the limit (default 30). `0` turns the gate off
 *   AIOS_LOAD_WAIT_MINUTES  the longest wait (default 30). `0` does not wait at all
 */
import { loadavg as osLoadavg } from 'node:os'

export const LOAD_LIMIT = 30
export const LOAD_WAIT_MINUTES = 30
export const LOAD_POLL_MS = 15_000
/** What is left for the load after a long wait for the mark. The 1-minute average of the check that has just ended falls well within it. */
export const LOAD_WAIT_AFTER_LOCK_MINUTES = 5

/** A number of 0 or more from the environment, else the default (an unset, empty or unreadable value never turns the gate off). */
export function setting(value, fallback) {
  const n = value === undefined || value.trim() === '' ? NaN : Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * The longest wait (minutes) for the load once the mark of `check-lock.mjs` is taken: what the wait for the mark left of the shared limit, but
 * at least LOAD_WAIT_AFTER_LOCK_MINUTES, or a run whose turn came late would give up on the load its predecessor left behind. A limit set
 * lower than that stays the limit (`0` still does not wait).
 */
export function loadWaitAfterLock(waitedMs, env = process.env) {
  const minutes = setting(env.AIOS_LOAD_WAIT_MINUTES, LOAD_WAIT_MINUTES)
  return Math.max(Math.ceil(minutes - waitedMs / 60_000), Math.min(minutes, LOAD_WAIT_AFTER_LOCK_MINUTES))
}

/**
 * @returns {Promise<boolean>} true = go ahead, false = the load stayed high for the longest wait
 */
export async function waitForLowLoad({
  label,
  env = process.env,
  loadavg = osLoadavg,
  sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
  now = Date.now,
  log = console.log
}) {
  const limit = setting(env.AIOS_LOAD_LIMIT, LOAD_LIMIT)
  if (limit === 0) return true
  const minutes = setting(env.AIOS_LOAD_WAIT_MINUTES, LOAD_WAIT_MINUTES)
  const deadline = now() + minutes * 60_000
  for (;;) {
    const load = loadavg()[0]
    if (load < limit) return true
    const left = deadline - now()
    if (left <= 0) {
      log(
        `${label}: not started: the 1-minute load average is ${load.toFixed(1)} (limit ${limit}) after waiting up to ${minutes} min. ` +
          'Run it again later, or set AIOS_LOAD_LIMIT (0 = no gate) / AIOS_LOAD_WAIT_MINUTES.'
      )
      return false
    }
    log(`${label}: waiting for the load to drop: 1-minute load average ${load.toFixed(1)}, limit ${limit} (gives up in ${Math.ceil(left / 60_000)} min)`)
    await sleep(Math.min(LOAD_POLL_MS, left))
  }
}
