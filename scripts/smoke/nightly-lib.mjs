/**
 * The pure part of `npm run smoke:nightly` and of the release guard that reads its result (no spawn, no file I/O;
 * `test/smoke-nightly.test.ts`).
 */

/** The result, relative to the main checkout. `out/check/` is the one part of `out/` that a release build keeps. */
export const NIGHTLY_RESULT = 'out/check/nightly-smoke.json'
export const NIGHTLY_LABEL = 'local.aios.nightly-smoke'
export const NIGHTLY_TIME = { hour: 4, minute: 20 }
/** launchd runs a missed job when the Mac wakes up; after this hour it is skipped, so it does not start while someone works. */
export const NIGHTLY_LATEST_HOUR = 6
export const NIGHTLY_MAX_AGE_HOURS = 48
export const IGNORE_NIGHTLY_ENV = 'AIOS_RELEASE_IGNORE_NIGHTLY'

/** Whether a scheduled start at this local hour is still "the night". */
export function inNightWindow(hour) {
  return hour >= NIGHTLY_TIME.hour && hour < NIGHTLY_LATEST_HOUR
}

/** The check ids to run once more by themselves, or null when a rerun cannot settle it (the run stopped halfway, a bad quit, a side effect). */
export function idsToRerun(results, knownIds) {
  const failed = results.filter((r) => !r.ok).map((r) => r.id)
  return failed.length > 0 && failed.every((id) => knownIds.includes(id)) ? failed : null
}

/**
 * Whether the last nightly run stops a release. Only a failure does; a missing or old result is a warning, because the Mac may have been off.
 * @param {{ result: { ok: boolean, commit: string, at: string, failed?: string[] } | null, nowMs: number, override?: boolean }} input
 * @returns {{ block: boolean, message: string }}
 */
export function nightlyVerdict({ result, nowMs, override = false }) {
  if (result === null) return { block: false, message: 'there is no nightly smoke:full result' }
  if (!result.ok) {
    const what = `the last nightly smoke:full failed (${result.at}, ${result.commit.slice(0, 12)}): ${(result.failed ?? []).join(', ') || 'see the log'}`
    if (override) return { block: false, message: `${what}; ${IGNORE_NIGHTLY_ENV}=1 was given: going on` }
    return { block: true, message: `${what}. Fix it and run npm run smoke:nightly -- --now, or set ${IGNORE_NIGHTLY_ENV}=1 to release on purpose` }
  }
  const hours = (nowMs - Date.parse(result.at)) / 3_600_000
  if (!(hours <= NIGHTLY_MAX_AGE_HOURS)) return { block: false, message: `the last nightly smoke:full is over ${NIGHTLY_MAX_AGE_HOURS} hours old (${result.at})` }
  return { block: false, message: '' }
}

const xml = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** The LaunchAgent. `path` is the PATH of the shell that installs it (node, git, ffmpeg and swiftc must be found). */
export function launchAgentPlist({ node, script, root, path, log }) {
  const strings = (items) => items.map((s) => `    <string>${xml(s)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${NIGHTLY_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings(['/usr/bin/caffeinate', '-i', '-s', node, script, '--scheduled'])}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(path)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${NIGHTLY_TIME.hour}</integer>
    <key>Minute</key>
    <integer>${NIGHTLY_TIME.minute}</integer>
  </dict>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`
}
