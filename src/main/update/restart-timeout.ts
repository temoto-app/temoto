/**
 * A restart for an update whose shutdown ran out of time (TODO 1416, ARCHITECTURE 8.5). The app then ends without coming back (what is stuck may still
 * hold the DB, `RelaunchIntent.drop('shutdown-timeout')`), so the next launch says why. The mark is a small file in the data folder, **not** a setting:
 * at that moment the DB may be closing or closed (12.9). It holds a version and a time only.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { normalizeVersion } from '@shared/update.js'
import { log } from '../../common/logger.js'
import type { RelaunchHooks } from '../relaunch-intent.js'

export const RESTART_TIMEOUT_FILE = 'update-restart-timeout.json'

export interface RestartTimeout {
  /** The version the restart was for. */
  readonly version: string
  /** When the shutdown was given up (ms). */
  readonly at: number
}

/** Runs right before `app.exit` (`RelaunchHooks.onNotRegistered`): one small synchronous write, and never throws. */
export function writeRestartTimeout(file: string, mark: RestartTimeout): void {
  try {
    writeFileSync(file, JSON.stringify(mark), { mode: 0o600 })
  } catch (err) {
    log.warn('update.restart.timeoutMarkFailed', { error: err instanceof Error ? err.message : String(err) })
  }
}

/** Read the mark once and remove it. null if there is none or it cannot be read. */
export function takeRestartTimeout(file: string): RestartTimeout | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  try {
    rmSync(file, { force: true })
  } catch {
    // Left behind: the time in it keeps it from being taken for a later restart (`UpdateService.checkRestartLanded`).
  }
  try {
    const { version, at } = JSON.parse(text) as Record<string, unknown>
    if (typeof version !== 'string' || normalizeVersion(version) !== version) return null
    return typeof at === 'number' && Number.isFinite(at) ? { version, at } : null
  } catch {
    return null
  }
}

/** What the update asks `RelaunchIntent` to tell it: the quit was called off, or the app ends without coming back. */
export function updateRelaunchHooks(file: string, version: string, cancelled: (reason: string) => void, now: () => number = Date.now): RelaunchHooks {
  return {
    onCancel: cancelled,
    onNotRegistered: (reason) => {
      if (reason === 'shutdown-timeout') writeRestartTimeout(file, { version, at: now() })
    }
  }
}
