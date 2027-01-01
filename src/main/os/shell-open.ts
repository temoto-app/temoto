/**
 * OS layer (TODO 1552): hand a URL or a file to the app the OS picks for it. The only place that calls `shell.openExternal` and
 * `shell.openPath` (`test/smoke-seams.test.ts` checks that). A smoke run records the request instead (`smoke-seams.ts`); the
 * caller has already checked the URL or the path.
 */
import { shell } from 'electron'
import type { ExternalOpener } from '../open-external.js'
import { getSmokeSeams } from '../smoke-seams.js'

export const openUrlWithOs: ExternalOpener = (url) => {
  const seams = getSmokeSeams()
  return seams !== null ? seams.openExternal(url) : shell.openExternal(url)
}

/** As `shell.openPath`: `''` on success, otherwise the reason. */
export function openPathWithOs(path: string): Promise<string> {
  const seams = getSmokeSeams()
  return seams !== null ? seams.openPath(path) : shell.openPath(path)
}
