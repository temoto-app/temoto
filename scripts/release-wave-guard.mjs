// TODO 1387 item 1: a guard that keeps the scheduled release from publishing a main that is in the middle of a wave.
// `TODO.working.md` exists in the repo root only while a wave is being run. If its last change is recent, the release stops.
// This file is the pure part (the time and the facts are passed in); scripts/release.mjs reads git / the file system and calls it.

export const WAVE_FILE = 'TODO.working.md'
export const WAVE_MAX_AGE_HOURS = 24
export const DURING_WAVE_ENV = 'AIOS_RELEASE_DURING_WAVE'
/**
 * Subjects of the commits the release routine makes by itself (`git log --grep` patterns). They do not count as work on main when the age
 * of a wave is measured: otherwise the routine's own version bump would make a forgotten TODO.working.md look fresh every morning.
 */
export const ROUTINE_COMMIT_GREPS = ['^release: v', '^docs: 作業メモと文書の整理']

/**
 * @param {{ lastChangeMs: number | null, nowMs: number, override?: boolean }} input
 *   lastChangeMs: the newest of the last change of TODO.working.md and the last commit of work on main (the routine's own commits
 *   left out), in epoch milliseconds; null when the file does not exist.
 * @returns {{ block: boolean, stale: boolean, message: string }}
 */
export function waveInProgress({ lastChangeMs, nowMs, override = false }) {
  if (lastChangeMs === null) return { block: false, stale: false, message: '' }
  const ageHours = (nowMs - lastChangeMs) / 3_600_000
  if (ageHours > WAVE_MAX_AGE_HOURS) {
    return {
      block: false,
      stale: true,
      message: `${WAVE_FILE} is ${Math.floor(ageHours)} hours old (over ${WAVE_MAX_AGE_HOURS}): treated as left behind, so the release goes on`,
    }
  }
  if (override) {
    return { block: false, stale: false, message: `${WAVE_FILE} exists (a wave is running) but ${DURING_WAVE_ENV}=1 was given: going on` }
  }
  return {
    block: true,
    stale: false,
    message:
      `${WAVE_FILE} was changed ${Math.floor(Math.max(ageHours, 0))} hour(s) ago, so a wave is running and main may be half-finished. ` +
      `Close the wave (remove ${WAVE_FILE}) and release again, or set ${DURING_WAVE_ENV}=1 to release on purpose`,
  }
}
