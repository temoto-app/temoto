/**
 * Replacements for OS-touching actions, for the smoke test only (TODO 1391 / 1549). `npm run smoke:full` must not move a folder into the
 * real `~/.Trash` (uninstalling an extension) or open the real Terminal (the expired-login badge), so with `AIOS_SMOKE_MENU=1` on a
 * disposable userData these two go to files inside that userData instead:
 *
 * - trash: the path is moved into `<userData>/smoke-trash/` (and can be looked at or put back);
 * - terminal: the launch script is copied to `<userData>/smoke-terminal/<n>.command` and is **not** run;
 * - window full screen of the Web view (TODO 1549-1): only remembered, so that no real macOS Space is made on the owner's screen.
 *
 * Same gate as `smoke-menu.ts` (`smokeMenuEnabled`): the real instance never installs them.
 */
import { copyFileSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

export interface SmokeSeams {
  readonly trashItem: (path: string) => Promise<void>
  readonly openInTerminal: (scriptPath: string) => Promise<void>
  readonly fullScreen: { is(windowId: number): boolean; set(windowId: number, on: boolean): void }
}

let installed: SmokeSeams | null = null

/** The seams, or null (the normal case). */
export function getSmokeSeams(): SmokeSeams | null {
  return installed
}

export function installSmokeSeams(userData: string): SmokeSeams {
  const trashDir = join(userData, 'smoke-trash')
  const terminalDir = join(userData, 'smoke-terminal')
  const fullScreen = new Set<number>()
  installed = {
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
