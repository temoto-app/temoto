/**
 * A distributed build ignores the Chromium remote-debugging switches (TODO 1407 item 13, ARCHITECTURE 8.4.2).
 *
 * Why: `Temoto.app --remote-debugging-port=N` hands anything that can reach the port the renderer, and with it every `window.aios` IPC.
 * Owner decision (2026-12-11): only the distributed build drops these switches and carries on; `npm run dev`, the dogfood shell
 * (`~/Applications/aios.app`) and `npm run smoke` (which drives the app over CDP) are untouched.
 *
 * When: the switches are read by Chromium's browser process after `ready` (measured with Electron 44: with
 * `--remote-debugging-port=N` the port is closed while main's first statement runs and opens after `ready`), so removing the switch from
 * `app.commandLine` at the top of main is early enough. This module has no electron import: the entry passes the command line in.
 */
/** Chromium switches (without the dashes) that expose or steer a DevTools endpoint. */
export const DEBUG_SWITCHES: readonly string[] = [
  'remote-debugging-port',
  'remote-debugging-pipe',
  'remote-debugging-address',
  'remote-debugging-socket-name',
  'remote-allow-origins'
]

/** Env var that makes a non-packaged run behave as a distributed one. It can only tighten (used by the launch test), never loosen. */
export const FORCE_DISTRIBUTED_ENV = 'AIOS_TEST_DISTRIBUTED'

export interface DistributionFacts {
  /** `app.isPackaged`. */
  readonly isPackaged: boolean
  /** Whether `app.getAppPath()` is a symlink (the dogfood shell's Resources/app points into the repo). null = unreadable. */
  readonly appPathIsSymlink: boolean | null
  readonly forced: boolean
}

/**
 * Close to the judgment `detectInstall` (update/layout.ts) makes before it looks at the install location, with one deliberate difference:
 * a packaged app whose app path is not a symlink (an unreadable path counts as distributed). **`ELECTRON_RENDERER_URL` is not asked**:
 * it is an environment variable, so anyone who can start the app can set it, and it would turn a distributed build into "dev" (update
 * detection may treat it so, because that only disables updates). The install manifest and the default userData are not asked either:
 * a distributed build started with `--user-data-dir` must refuse the switch too.
 */
export function isDistributedBuild(facts: DistributionFacts): boolean {
  if (facts.forced) return true
  if (!facts.isPackaged) return false
  return facts.appPathIsSymlink !== true
}

/** Switch names found in `argv` (before a bare `--`, after which Chromium reads no switches). Case-insensitive, one or two dashes, any value form. */
export function debugSwitchesIn(argv: readonly string[]): string[] {
  const found: string[] = []
  for (const arg of argv) {
    if (arg === '--') break
    const m = /^--?([A-Za-z-]+)(=|$)/.exec(arg)
    const name = m?.[1]?.toLowerCase()
    if (name !== undefined && DEBUG_SWITCHES.includes(name) && !found.includes(name)) found.push(name)
  }
  return found
}

export interface CommandLineLike {
  hasSwitch(name: string): boolean
  removeSwitch(name: string): void
}

export interface GuardResult {
  /** Names that were present (from argv or `app.commandLine`) and removed. Values are never reported. */
  readonly removed: readonly string[]
}

/** Remove every debugging switch from the command line when this is a distributed build. */
export function dropDebugSwitches(
  facts: DistributionFacts,
  argv: readonly string[],
  commandLine: CommandLineLike
): GuardResult {
  if (!isDistributedBuild(facts)) return { removed: [] }
  const removed: string[] = []
  for (const name of DEBUG_SWITCHES) {
    const present = commandLine.hasSwitch(name) || debugSwitchesIn(argv).includes(name)
    if (!present) continue
    commandLine.removeSwitch(name)
    removed.push(name)
  }
  return { removed }
}
