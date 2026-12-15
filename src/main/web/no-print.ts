/**
 * TODO 1427 (8): registers the "no `window.print()`" preload (`src/preload/no-print.ts`) on a page session. See the preload's comment.
 * Pure on purpose: the session and the path are passed in (tests use a plain object).
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { log, errorFields } from '../../common/logger.js'

/** Only the part of `Session` that is used. */
export interface PreloadRegistrar {
  registerPreloadScript(script: { type: 'frame'; filePath: string }): string
}

/** Where the built preload is. `appPath` is `app.getAppPath()` (package.json `main` is `out/main/index.js`, so `out/` is under it). */
export function noPrintPreloadPath(appPath: string): string {
  return join(appPath, 'out', 'preload', 'no-print.cjs')
}

/** Never throws: the session is usable without it (the chrome shim is the other line). */
export function installNoPrintPreload(ses: PreloadRegistrar, appPath: string, exists: (path: string) => boolean = existsSync): boolean {
  try {
    // A missing build output (a renamed entry, an unbuilt tree) must not pass silently: registering a missing file only fails later, in the page's frame.
    if (!exists(noPrintPreloadPath(appPath))) {
      log.warn('web.no-print.missing', { path: noPrintPreloadPath(appPath) })
      return false
    }
    ses.registerPreloadScript({ type: 'frame', filePath: noPrintPreloadPath(appPath) })
    return true
  } catch (err) {
    log.warn('web.no-print.failed', errorFields(err))
    return false
  }
}
