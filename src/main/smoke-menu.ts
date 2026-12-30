/**
 * A menu command for the smoke test (TODO 1391). A menu accelerator such as Cmd+W is handled by electron's menu, so a key event sent
 * through CDP never reaches it, and the renderer has no way to send a menu command (it only receives them). `npm run smoke:full`
 * therefore writes the command name into a file in its disposable userData, and this module turns the file into the same
 * `dispatchMenuCommand` the real menu item calls.
 *
 * **Honoured only off the default userData and only when `AIOS_SMOKE_MENU=1`** (the same rule as `AIOS_SHOW_INACTIVE`): the real
 * instance never looks for the file. Only the commands in `SMOKE_MENU_COMMANDS` are accepted, and the file is removed as it is read.
 */
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { MenuCommand } from '../shared/ipc.js'

export const SMOKE_MENU_ENV = 'AIOS_SMOKE_MENU'
export const SMOKE_MENU_FILE = 'smoke-menu-command'
/** The only menu commands the smoke test may send (add one here when a check needs it). */
export const SMOKE_MENU_COMMANDS: readonly MenuCommand[] = ['closeTabOrWindow', 'toggleViewerMaximized', 'openSettings']
/** The one app-level action besides them: File > New Window (it is not a menu command, so it has its own name). */
export const SMOKE_NEW_WINDOW = 'newWindow'

export type SmokeAction = { readonly kind: 'menu'; readonly command: MenuCommand } | { readonly kind: 'newWindow' }
const POLL_MS = 150

export function smokeMenuEnabled(env: Readonly<Record<string, string | undefined>>, defaultUserData: boolean): boolean {
  return !defaultUserData && env[SMOKE_MENU_ENV] === '1'
}

/** The command a file's text names, or null when it is not one of the allowed names. */
export function parseSmokeMenuCommand(text: string): MenuCommand | null {
  const name = text.trim()
  return SMOKE_MENU_COMMANDS.find((command) => command === name) ?? null
}

/** The action a file's text names (a menu command or the new window), or null. */
export function parseSmokeAction(text: string): SmokeAction | null {
  if (text.trim() === SMOKE_NEW_WINDOW) return { kind: 'newWindow' }
  const command = parseSmokeMenuCommand(text)
  return command === null ? null : { kind: 'menu', command }
}

/** Poll for the command file. Returns a function that stops the polling. */
export function watchSmokeMenuCommands(userData: string, run: (action: SmokeAction) => void): () => void {
  const file = join(userData, SMOKE_MENU_FILE)
  const timer = setInterval(() => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return
    }
    rmSync(file, { force: true })
    const action = parseSmokeAction(text)
    if (action !== null) run(action)
  }, POLL_MS)
  timer.unref()
  return () => clearInterval(timer)
}
