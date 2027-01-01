/**
 * Replacements for OS-touching actions, for the smoke test only (TODO 1391 / 1549). `npm run smoke:full` must not move a folder into the
 * real `~/.Trash` (uninstalling an extension), open the real Terminal (the expired-login badge) or start an editor or Finder, so with
 * `AIOS_SMOKE_MENU=1` on a disposable userData these go to files inside that userData instead:
 *
 * - trash: the path is moved into `<userData>/smoke-trash/` (and can be looked at or put back);
 * - terminal: the launch script is copied to `<userData>/smoke-terminal/<n>.command` and is **not** run;
 * - window full screen of the Web view (TODO 1549-1): only remembered, so that no real macOS Space is made on the owner's screen;
 * - another app (TODO 1549, 13): "Open in editor" (`execFile` of `code` / `open -a`) and "Show in Finder" start nothing; what would
 *   have been started is appended to `<userData>/smoke-external.jsonl`, one JSON object per line, and reported as success.
 * - everything else handed to the OS (TODO 1569-14, 1552): a URL (`shell.openExternal`: links, downloads, `mailto:`, sign-in pages,
 *   system settings) and "Open in default app" (`shell.openPath`) are recorded in the same file and open nothing (`os/shell-open.ts`);
 * - screen capture (TODO 1552): `screencapture` is not started (the capture reads as cancelled) and no window is hidden for it;
 * - the `!` of the Composer (TODO 1552): zsh reads no startup files (`-f`, not a login shell), so the narrowed `PATH` of the smoke
 *   run is not rebuilt by the OS's or the owner's profile.
 *
 * Same gate as `smoke-menu.ts` (`smokeMenuEnabled`): the real instance never installs them.
 */
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import type { ExecFileLike } from './editor/launcher.js'
import type { ScreenCaptureDeps } from './paste/screen-capture.js'
import { makeShellRunner, type ShellRunner } from './session/shell-run.js'

export interface SmokeSeams {
  readonly trashItem: (path: string) => Promise<void>
  readonly openInTerminal: (scriptPath: string) => Promise<void>
  /** The `execFile` of the external editor: records the command and answers success without starting it. */
  readonly runExternalApp: ExecFileLike
  /** Stands in for Finder's "show this file": records the path. */
  readonly revealInFileManager: (path: string) => void
  /** Stands in for `shell.openExternal`: records the URL. */
  readonly openExternal: (url: string) => Promise<'recorded'>
  /** Stands in for `shell.openPath`: records the path and answers success (`''`). */
  readonly openPath: (path: string) => Promise<string>
  /** Stands in for `screencapture`: records the request and writes no picture. */
  readonly runScreencapture: ScreenCaptureDeps['run']
  /** Stands in for hiding the app's windows around a capture: showing them again would take the owner's focus. */
  readonly hideWindows: ScreenCaptureDeps['hideWindows']
  /** Runs the Composer's `!` with the app's own `PATH` (no shell startup files). */
  readonly runShell: ShellRunner
  readonly fullScreen: { is(windowId: number): boolean; set(windowId: number, on: boolean): void }
}

/** What would have been started outside the app, one JSON object per line, inside the disposable userData. */
export const SMOKE_EXTERNAL_FILE = 'smoke-external.jsonl'

let installed: SmokeSeams | null = null

/** The seams, or null (the normal case). */
export function getSmokeSeams(): SmokeSeams | null {
  return installed
}

export function installSmokeSeams(userData: string): SmokeSeams {
  const trashDir = join(userData, 'smoke-trash')
  const terminalDir = join(userData, 'smoke-terminal')
  const fullScreen = new Set<number>()
  const record = (entry: Record<string, unknown>): void => {
    appendFileSync(join(userData, SMOKE_EXTERNAL_FILE), `${JSON.stringify(entry)}\n`)
  }
  installed = {
    runExternalApp(file, args, _options, callback) {
      record({ via: 'exec', file, args })
      callback(null)
    },
    revealInFileManager(path) {
      record({ via: 'reveal', path })
    },
    async openExternal(url) {
      record({ via: 'url', url })
      return 'recorded'
    },
    async openPath(path) {
      record({ via: 'openPath', path })
      return ''
    },
    async runScreencapture(file) {
      record({ via: 'capture', file })
      return { spawnFailed: false }
    },
    hideWindows: () => () => undefined,
    runShell: makeShellRunner(['-f', '-c']),
    fullScreen: {
      is: (windowId) => fullScreen.has(windowId),
      set(windowId, on) {
        if (on) fullScreen.add(windowId)
        else fullScreen.delete(windowId)
      }
    },
    async trashItem(path) {
      mkdirSync(trashDir, { recursive: true })
      renameSync(path, join(trashDir, `${Date.now().toString(36)}-${basename(path)}`))
    },
    async openInTerminal(scriptPath) {
      mkdirSync(terminalDir, { recursive: true })
      copyFileSync(scriptPath, join(terminalDir, `${readdirSync(terminalDir).length + 1}.command`))
      // The app wrote the script into its own temporary directory; nothing runs it, so remove it as the script would have.
      rmSync(dirname(scriptPath), { recursive: true, force: true })
    }
  }
  return installed
}

export const SMOKE_INDEX_ROOT_ENV = 'AIOS_SMOKE_INDEX_ROOT'

/**
 * The one folder the index process scans in a smoke run, or null. The disposable work folder lives under `/tmp`, which the exclusion
 * rules keep out of the index, so a smoke run would never find its own files by name. Using the folder as the index process's `home`
 * (an `own-home` include is longer than the `/tmp` exclusion, and the longest prefix wins) and as its only scan root makes the file
 * name search see exactly that folder - and not the owner's real home. Called only after `smokeMenuEnabled`; the folder must sit
 * next to the disposable userData (in the same parent), so it cannot name a real folder.
 */
export function smokeIndexRoot(env: Readonly<Record<string, string | undefined>>, userData: string): string | null {
  const wanted = env[SMOKE_INDEX_ROOT_ENV]
  if (wanted === undefined || wanted === '') return null
  try {
    const root = realpathSync(wanted)
    const parent = realpathSync(dirname(userData))
    return root.startsWith(parent + sep) && root !== parent ? root : null
  } catch {
    return null
  }
}
