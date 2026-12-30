/**
 * OS layer (TODO 1500): show a file in Finder / Explorer, **in front of our own window**.
 *
 * On macOS `shell.showItemInFolder` only asks Finder to make the window. macOS does not activate Finder for that, so the window is
 * ordered beneath the active application's windows, and behind a large window it looks as if nothing happened. `open -b` asks
 * LaunchServices to activate Finder, which does bring it forward (measured on macOS 26; `open -R` has the same problem as `showItemInFolder`).
 * This is the only place that calls `shell.showItemInFolder` (`npm run lint:os`).
 */
import { execFile } from 'node:child_process'
import { shell, systemPreferences } from 'electron'
import { errorFields, log } from '../../common/logger.js'
import { isMac } from '../../common/os/platform.js'
import { OS_TOOLS } from '../../common/os/tools.js'
import { getSmokeSeams } from '../smoke-seams.js'

const FINDER_BUNDLE_ID = 'com.apple.finder'

/**
 * Finder takes a moment to make the window. Activated while it has no window at all, it opens an extra one of the home folder,
 * so it is given time to make the one that was asked for.
 */
const ACTIVATE_DELAY_MS = 200

/** The app that shows files: Finder, unless the user replaced it (`NSFileViewer`, used by alternative file managers). */
function fileViewerBundleId(): string {
  const chosen: unknown = systemPreferences.getUserDefault('NSFileViewer', 'string')
  return typeof chosen === 'string' && chosen !== '' ? chosen : FINDER_BUNDLE_ID
}

function activateFileViewer(): void {
  try {
    execFile(OS_TOOLS.open, ['-b', fileViewerBundleId()], (err) => {
      if (err !== null) log.warn('reveal.activate.failed', errorFields(err))
    })
  } catch (err) {
    log.warn('reveal.activate.failed', errorFields(err))
  }
}

/** Selects `path` in the file manager and brings the file manager forward. The caller has already checked the path. */
export function showInFileManager(path: string): void {
  // TODO 1549 (13): a smoke run only records it (null in a normal launch).
  const seams = getSmokeSeams()
  if (seams !== null) {
    seams.revealInFileManager(path)
    return
  }
  shell.showItemInFolder(path)
  if (isMac()) setTimeout(activateFileViewer, ACTIVATE_DELAY_MS)
}
