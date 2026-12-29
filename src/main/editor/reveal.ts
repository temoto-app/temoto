/**
 * Main's entry point for showing a file in Finder / Explorer (TODO 289).
 *
 * A URI from the renderer must go through `assertAllowed` (`FsAccess`, 12.7). If it does not pass
 * (a location under an exclusion, non-`file:`, a relative path), nothing is called. **Does not throw**: the answer carries the
 * reason code, so no caller can fail silently (TODO 1500). `shell.showItemInFolder` returns nothing and does nothing for a path
 * that is not there, so that case is looked for here (asynchronously) before calling it.
 * The OS call (`showInFileManager` in `src/main/os/`) is injected as `show` (tests use a fake).
 */
import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'
import { formatReason, type ReasonCode } from '@shared/reason.js'
import type { RevealResult } from '@shared/editor.js'
import { uriBasename } from '@shared/uri.js'
import { log, errorFields } from '../../common/logger.js'
import { PathDenied, type DenyReason, type PathAccess } from '../../common/fs-policy.js'

/**
 * The gate "try the `first` gate, and if refused, the gate `'handoff'` that only hands out" (TODO 808). Used only by show in Finder (`first = 'read'`) and by
 * "open in external editor" in the band of a link that could not be opened (`editor.openHandoff`, `first = 'write'`). **Not used for the ordinary
 * `editor.open`** - a location under an exclusion could be handed to the external editor from any entry point (a fix from wave 44's code-review).
 * **Also not used for the entry point that opens with the OS's default app (`shell.openPath`)** - it would make an app that interprets the contents open a location under an exclusion,
 * widening the "only hands out" purpose (TODO 1214's code-review. The default app is only for what passed the `'write'` gate).
 */
export function withHandoffFallback(
  assertAllowed: (uri: string, asDirectory: boolean, access: PathAccess) => string,
  first: PathAccess
): (uri: string, asDirectory: boolean) => string {
  return (uri, asDirectory) => {
    try {
      return assertAllowed(uri, asDirectory, first)
    } catch {
      return assertAllowed(uri, asDirectory, 'handoff')
    }
  }
}

export interface RevealDeps {
  readonly assertAllowed: (uri: string, asDirectory: boolean) => string
  /** Whether nothing is at the path any more (`isPathMissing`). Must not block main's thread. */
  readonly isMissing: (path: string) => Promise<boolean>
  readonly show: (path: string) => void
}

/** How long to wait for the disk to say whether the entry is there. A volume that has hung never answers. */
const ASK_LIMIT_MS = 3000

/**
 * True only when the OS says there is no such entry. A symlink counts as present, and so does a path that may not be asked about.
 * Throws when there is no answer in time (`look` is replaced by tests only).
 */
export async function isPathMissing(path: string, limitMs = ASK_LIMIT_MS, look: (path: string) => Promise<unknown> = lstat): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const asked = look(path).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT' || err.code === 'ENOTDIR'
  )
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from the disk in ${limitMs} ms`)), limitMs)
  })
  try {
    return await Promise.race([asked, late])
  } finally {
    clearTimeout(timer)
  }
}

function denialCode(reason: DenyReason | null): ReasonCode {
  if (reason === 'volume-away') return 'reveal-volume-away'
  if (reason === 'volume-unchecked') return 'reveal-volume-unchecked'
  if (reason === 'symlink-escape') return 'reveal-symlink'
  if (reason === 'not-a-file-uri') return 'reveal-not-a-file'
  return 'reveal-denied'
}

/** What the log may say about the refused URI: a `file:` URI is a path; of anything else only the scheme (it may carry contents). */
function loggable(uri: string): string {
  return uri.startsWith('file:') ? uri : uri.slice(0, uri.indexOf(':') + 1)
}

/** The name shown in the band, readable (`%E3…` decoded). A URI with a broken escape must not make this throw. */
function shownName(uri: string): string {
  try {
    return uriBasename(uri)
  } catch {
    return uri.slice(uri.lastIndexOf('/') + 1)
  }
}

export async function revealInFolder(deps: RevealDeps, uri: unknown, asDirectory: boolean): Promise<RevealResult> {
  const refused = (code: ReasonCode, name: string): RevealResult => ({ ok: false, reason: formatReason(code, { name }) })
  if (typeof uri !== 'string' || uri === '') {
    log.info('reveal.denied', { why: 'no-uri' })
    return refused('reveal-not-a-file', '')
  }
  let path: string
  try {
    path = deps.assertAllowed(uri, asDirectory)
  } catch (err) {
    const why = err instanceof PathDenied ? err.reason : null
    log.info('reveal.denied', { path: loggable(uri), why })
    return refused(denialCode(why), shownName(uri))
  }
  if (path.includes('\0')) {
    log.info('reveal.denied', { why: 'nul' })
    return refused('reveal-not-a-file', '')
  }
  try {
    if (await deps.isMissing(path)) {
      log.info('reveal.missing', { path })
      return refused('reveal-missing', basename(path))
    }
    deps.show(path)
  } catch (err) {
    log.warn('reveal.failed', { path, ...errorFields(err) })
    return refused('reveal-failed', basename(path))
  }
  // The OS call reports nothing, so this line means "asked", not "shown".
  log.info('reveal.asked', { path })
  return { ok: true }
}

/**
 * Selects and shows the log file currently being written in Finder (TODO 376, "About" in settings).
 * The path was decided by main (nothing comes from the renderer), so `assertAllowed` is not applied -
 * `~/Library` is an excluded location, so applying it would always refuse. `false` if there is nothing to show: no file was
 * created, or it is gone since (TODO 1542 - the OS call does nothing for a path that is not there, so it is looked for first).
 */
export async function revealLogFile(deps: {
  readonly path: string | null
  readonly isMissing: (path: string) => Promise<boolean>
  readonly show: (path: string) => void
}): Promise<boolean> {
  if (deps.path === null) return false
  try {
    if (await deps.isMissing(deps.path)) {
      log.info('reveal.logs.missing', { path: deps.path })
      return false
    }
    deps.show(deps.path)
    return true
  } catch (err) {
    log.warn('reveal.logs.failed', { path: deps.path, ...errorFields(err) })
    return false
  }
}
