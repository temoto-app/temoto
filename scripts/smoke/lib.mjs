/**
 * The pure parts of the smoke test (TODO 1307, `npm run smoke`): the step table, the launch arguments and environment, the
 * wait loop, the CDP target choice and the process-tree arithmetic used by the cleanup. Nothing here spawns, reads files or
 * opens sockets, so `test/smoke-lib.test.ts` checks it without starting Electron.
 *
 * The runner is `scripts/smoke/run.mjs`; the CDP client is `scripts/smoke/cdp.mjs`.
 */
import { Buffer } from 'node:buffer'
import { join } from 'node:path'

/**
 * The four things the smoke test confirms, in order (owner decision 2026-11-22: start with these four, add more only where a
 * regression shows up). `timeoutMs` bounds each step on its own; the whole run has `TOTAL_TIMEOUT_MS` on top.
 */
export const SMOKE_STEPS = Object.freeze([
  Object.freeze({ id: 'window', title: 'launches and a window appears', timeoutMs: 60_000 }),
  Object.freeze({ id: 'reply', title: 'sends one message and the reply is rendered', timeoutMs: 30_000 }),
  Object.freeze({ id: 'viewer', title: 'opens a file in the viewer', timeoutMs: 30_000 }),
  Object.freeze({ id: 'settings', title: 'opens settings', timeoutMs: 15_000 })
])

/** The hard limit for one whole run (launch, the four steps and the cleanup). Past it the runner stops everything it started. */
export const TOTAL_TIMEOUT_MS = 240_000

/**
 * How long a SIGTERM to the app gets before the process group is killed. A quit usually takes under a second; the app ends itself 30 seconds
 * into a stuck shutdown (`src/main/shutdown.ts`), so past this it is not a slow machine, the quit is stuck.
 */
export const QUIT_GRACE_MS = 40_000

/** The same while the app's log says the quit stopped to ask something (`quitQuestionIn`): nobody answers here, so waiting longer is pointless. */
export const QUIT_QUESTION_MS = 15_000

/** How long the app's helper processes get to disappear by themselves after the app has exited. */
export const QUIT_LEFTOVER_MS = 5_000

/** macOS's limit on a Unix socket path (`sun_path`, 104 bytes including the NUL). The gateway socket is `<userData>/run/gw.sock`. */
export const SOCKET_PATH_LIMIT = 104

/** The files under `out/` a run needs. If any is missing the build has not been run in this tree. */
export const REQUIRED_BUILD_FILES = Object.freeze([
  'out/main/index.js',
  'out/preload/index.cjs',
  'out/renderer/index.html',
  'out/plugins/aios.text/manifest.json',
  // TODO 1378: the MCP gateway relay the CLI starts (`npm run build:gateway`). Without it every approval in the run fails.
  'out/mcp-gateway/aios-mcp-gateway'
])

/** The build files that are missing, from an `exists(relativePath)` probe. */
export function missingBuildFiles(exists) {
  return REQUIRED_BUILD_FILES.filter((rel) => !exists(rel))
}

/**
 * Why the app directory cannot be started, or null. Electron does not exit at once for a path that is not an app (it waits for a DevTools
 * port that never comes, 30 s), so the run checks the directory and its `package.json` first. `exists(absolutePath)` is a probe.
 */
export function appDirProblem(appDir, exists) {
  if (!exists(appDir)) return `app folder not found (${appDir})`
  if (!exists(join(appDir, 'package.json'))) return `package.json not found in the app folder (${appDir})`
  return null
}

/** Whether the gateway socket under this userData fits the macOS limit (a long path fails with `listen EINVAL`). */
export function socketPathFits(userDataDir) {
  return Buffer.byteLength(join(userDataDir, 'run', 'gw.sock'), 'utf8') < SOCKET_PATH_LIMIT
}

/** The only directories of the machine on the app's `PATH` in a smoke run (git, zip, open and the like live here). */
export const SMOKE_SYSTEM_PATH = Object.freeze(['/usr/bin', '/bin', '/usr/sbin', '/sbin'])

/**
 * The environment for the app under test. Starts from the caller's environment and:
 * - drops `ELECTRON_RUN_AS_NODE` (inherited from an Electron-based terminal; Electron would run as plain Node);
 * - **replaces** `PATH` with the fake backend's directory (the app finds the CLI by `PATH` only) and the OS's own directories,
 *   so that no real backend CLI or editor installed on this machine is found (TODO 1549, 12). `node` for the fake CLI is linked into that
 *   directory by the harness. The list is not launchd's default alone, so the app does not ask a login shell to widen it;
 * - asks the windows to appear without taking focus (`AIOS_SHOW_INACTIVE`, honoured only off the default userData).
 * `HOME` is never changed (a changed `HOME` makes the keychain ask on the owner's screen; `docs/notes/parallel-work-and-verification.md`).
 */
export function smokeEnv(base, { fakeBinDir, fixturesDir, fakeLog, indexRoot }) {
  const env = { ...base }
  delete env.ELECTRON_RUN_AS_NODE
  env.PATH = [fakeBinDir, ...SMOKE_SYSTEM_PATH].join(':')
  env.AIOS_FIXTURES = fixturesDir
  env.AIOS_FAKE_LOG = fakeLog
  env.AIOS_SHOW_INACTIVE = '1'
  // TODO 1391: lets a check press a menu accelerator (Cmd+W) by writing a file in the disposable userData.
  env.AIOS_SMOKE_MENU = '1'
  // TODO 1391: the index process scans only this folder (the work folder), so the file name search can find the run's own files.
  if (indexRoot) env.AIOS_SMOKE_INDEX_ROOT = indexRoot
  return env
}

/**
 * The command line for the app under test. Always a disposable `--user-data-dir` (never the real profile), the mock keychain
 * (safeStorage gets a fixed key, so the keychain is not touched and no dialog can appear), a DevTools port on the loopback, and
 * no throttling of a window that is behind other windows (it is shown inactive, so it may be fully covered).
 */
export function electronArgs({ appDir, userDataDir, port }) {
  return [
    appDir,
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--use-mock-keychain',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding'
  ]
}

/** The port in Chromium's `DevToolsActivePort` file (first line), or null. Proves the DevTools endpoint is this run's process. */
export function devToolsPortOf(fileText) {
  const first = String(fileText).split('\n')[0]?.trim() ?? ''
  return /^\d+$/.test(first) ? Number(first) : null
}

/** The main window's page among the DevTools targets (`/json/list`): the built renderer loaded from `out/renderer/`. */
export function pageTargetOf(targets) {
  return (
    targets.find(
      (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('file://') && t.url.includes('/out/renderer/index.html')
    ) ?? null
  )
}

/** A viewer frame (an out-of-process iframe of a plugin, `aios-plugin://<id>/…`) among the targets, optionally of one plugin. */
export function viewerTargetOf(targets, pluginId = null) {
  const prefix = pluginId === null ? 'aios-plugin://' : `aios-plugin://${pluginId}/`
  return targets.find((t) => t.type === 'iframe' && typeof t.url === 'string' && t.url.startsWith(prefix)) ?? null
}

/** Rows of `ps -A -o pid=,ppid=,pgid=,command=` (pid, parent, group, command line). Lines that do not parse are skipped. */
export function parsePs(text) {
  const rows = []
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] })
  }
  return rows
}

/**
 * The processes this run owns: the root, everything below it, and everything in its process group (the app is spawned as a
 * group leader, so a child that was re-parented to launchd after its parent died is still found by the group).
 */
export function ownedProcesses(rows, rootPid) {
  const owned = new Map()
  for (const row of rows) if (row.pid === rootPid || row.pgid === rootPid) owned.set(row.pid, row)
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (!owned.has(row.pid) && owned.has(row.ppid)) {
        owned.set(row.pid, row)
        grew = true
      }
    }
  }
  return [...owned.values()]
}

/**
 * Of an earlier snapshot of owned processes, those still alive in a later `ps` and still the same process (same pid and command
 * line, so a recycled pid is never killed).
 */
export function survivors(snapshot, laterRows) {
  const later = new Map(laterRows.map((row) => [row.pid, row]))
  return snapshot.filter((row) => later.get(row.pid)?.command === row.command)
}

/** A timeout error that carries what the probe saw last (shown in the report). */
export class WaitTimeout extends Error {
  constructor(what, last) {
    super(`timed out: ${what}${last === undefined ? '' : ` (last seen: ${JSON.stringify(last)})`}`)
    this.name = 'WaitTimeout'
    this.last = last
  }
}

/** Thrown by a probe to stop `waitFor` at once (the thing waited for can no longer happen: the app died, the port is wrong). `waitFor` rethrows it as is. */
export class WaitAbort extends Error {
  constructor(message) {
    super(message)
    this.name = 'WaitAbort'
  }
}

/**
 * Call `probe` until it returns `{ ok: true, value }`, or throw `WaitTimeout` after `timeoutMs`. A probe that throws counts as
 * "not yet" (the page may be reloading), unless it is a `WaitAbort`, which ends the wait immediately and its message becomes the last observation. `sleep` / `now` are injectable for tests.
 */
export async function waitFor(what, probe, { timeoutMs, intervalMs = 250, sleep, now = Date.now }) {
  const pause = sleep ?? ((ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms)))
  const deadline = now() + timeoutMs
  let last
  for (;;) {
    try {
      const result = await probe()
      if (result.ok) return result.value
      last = result.seen
    } catch (err) {
      if (err instanceof WaitAbort) throw err
      last = String(err instanceof Error ? err.message : err)
    }
    if (now() >= deadline) throw new WaitTimeout(what, last)
    await pause(intervalMs)
  }
}

/**
 * Log events that mean the run reached outside its disposable profile (TODO 1307). Any of them in the app's log fails the run,
 * so a later change that makes a verification launch touch the owner's Mac is caught here.
 * - `thread.scratch.swept`: removed scratch directories. A non-default profile has its own root (`<userData>/scratch`, TODO 1314), so a fresh
 *   profile has nothing to sweep; any sweep here means the real `~/<data name>/scratch/` was reached.
 * - `help.sync` other than `skipped-copy`: wrote the Help copy under the real home folder.
 * - `notify.shown`: posted a desktop notification on the owner's screen.
 * - `input.helper.sent`: switched the Mac's input source (ASCII for search).
 * - `open-external.opened`: handed something to the OS opener (a browser or another app).
 */
export const SIDE_EFFECT_EVENTS = Object.freeze([
  Object.freeze({ event: 'thread.scratch.swept', why: 'swept scratch in the real home' }),
  Object.freeze({ event: 'help.sync', why: 'wrote the Help copy in the real home', unless: (row) => row.result === 'skipped-copy' }),
  Object.freeze({ event: 'tray.created', why: 'created the menu bar icon (not created for a non-default userData)' }),
  Object.freeze({ event: 'notify.shown', why: 'showed a desktop notification' }),
  Object.freeze({ event: 'input.helper.sent', why: 'switched the Mac input source' }),
  Object.freeze({ event: 'open-external.opened', why: 'handed off to the OS default app' }),
  // TODO 1306: automatic backup never runs in a non-default userData (unless AIOS_BACKUP_IN_INSTANCE=1, which smoke never sets).
  Object.freeze({ event: 'backup.saved', why: 'wrote a backup (not written for a non-default userData)' }),
  Object.freeze({ event: 'backup.passphrase.saved', why: 'sealed and saved the backup passphrase in the keychain' }),
  Object.freeze({ event: 'backup.dir.changed', why: 'changed the backup location' }),
  Object.freeze({ event: 'backup.restore.scheduled', why: 'scheduled a restore from a backup' }),
  Object.freeze({ event: 'backup.restore.applied', why: 'moved the DB aside under another name (restore from a backup)' }),
  Object.freeze({ event: 'backup.restore.abandoned', why: 'cleared the restore mark (keep using the current data)' }),
  Object.freeze({ event: 'backup.id.created', why: 'wrote the backup owner id into userData (not written for a non-default userData)' })
])

/** The side effects found in the app's log (one JSON object per line; other lines are ignored). */
export function sideEffectsIn(logText) {
  const found = []
  for (const line of String(logText).split('\n')) {
    if (!line.startsWith('{')) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const rule = SIDE_EFFECT_EVENTS.find((r) => r.event === row.event)
    if (rule !== undefined && !(rule.unless?.(row) ?? false)) found.push({ event: row.event, why: rule.why, ts: row.ts ?? null })
  }
  return found
}

/**
 * What a quit is waiting for, read from the app's log rows written since it was asked to quit (TODO 1482): the reason of the last question that has no
 * answer yet, or null. `app.quit.confirm.*` is the "a conversation is running" confirmation, `app.quit.held` / `app.quit.drafts` the unsaved drafts.
 */
export function quitQuestionIn(rows) {
  let waiting = null
  for (const row of rows) {
    if (row.event === 'app.quit.confirm.asked') waiting = `the "a conversation is running" confirmation (${row.blocker})`
    else if (row.event === 'app.quit.held') waiting = `unsaved drafts or a window being settled (${row.reason})`
    else if (row.event === 'app.quit.confirm.answered' || row.event === 'app.quit.drafts' || row.event === 'app.quit.drafts.failed' || row.event === 'app.quit') waiting = null
  }
  return waiting
}

/** Whether the app wrote `app.quit.forced-exit` (`armForcedExit` in `src/main/shutdown.ts`) at or after `sinceMs` in this text of its standard streams. */
export function selfForcedQuitIn(text, sinceMs) {
  return String(text)
    .split('\n')
    .some((line) => {
      if (!line.includes('"app.quit.forced-exit"')) return false
      const ts = /"ts":"([^"]+)"/.exec(line)
      return ts !== null && Date.parse(ts[1]) >= sinceMs
    })
}

/** Why a quit was not a clean one (a line for the report), or null. `quit` is what the harness measured; null means the app was already gone. */
export function quitProblem(quit) {
  if (quit === null) return 'the app was gone before it was asked to quit'
  if (quit.forced) {
    const why = quit.waitingFor === null ? 'the log names no question it was waiting on' : `it was waiting on ${quit.waitingFor}; a check left that state behind`
    return `the app did not exit within ${Math.round(quit.ms / 1000)} s of SIGTERM and was killed: ${why}`
  }
  if (quit.code !== 0) return `the app exited abnormally on SIGTERM (code=${quit.code}, signal=${quit.signal})`
  if (quit.selfForced) return 'the app had to end itself by force: something kept its last app.quit() from ending it (app.quit.forced-exit, TODO 1428)'
  if (quit.left.length > 0) return `the app exited, but left processes running: ${quit.left.join(' | ')}`
  return null
}

/** The text sent in the `reply` step and the line the fake backend answers with (`Short reply to: <text>`). */
export function replyProbe(nonce) {
  const text = `smoke-ping ${nonce}`
  return { text, expected: `Short reply to: ${text}` }
}

/** The text sent in the `viewer` step: the fake backend's `link` scenario answers `[link1](<path>)`. */
export function linkPrompt(filePath) {
  return `link ${filePath}`
}

/** A file name for a failure screenshot (`<step>.png`, anything odd in the id replaced). */
export function screenshotName(stepId) {
  return `${String(stepId).replace(/[^a-z0-9-]/gi, '_')}.png`
}

/** A run directory name under `out/smoke/` from a date (sortable, no colons). */
export function runDirName(date) {
  return date.toISOString().replace(/[:.]/g, '-')
}

/** Which old run directories to delete so that at most `keep` remain (names sort by time). */
export function runsToPrune(names, keep) {
  const sorted = [...names].sort()
  return sorted.slice(0, Math.max(0, sorted.length - keep))
}
