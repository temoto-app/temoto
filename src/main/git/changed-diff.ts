/**
 * The two sides of a diff read by main (ARCHITECTURE.md 5.2 / 7.6.2). `readDiffText` is the one reader of a working copy for both
 * the gateway's `openDiff` (TODO 826) and the start screen's changed files (`readChangedDiff`, TODO 1485).
 * Nothing is stored and no path or text is logged (constraints 9 / 10).
 */
import { constants, lstatSync, realpathSync, statSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { GitChangedDiff } from '@shared/git.js'
import { openNoFollow } from '../../common/os/open-flags.js'
import { pathToUri } from '../../common/uri.js'
import type { FsAccess } from '../fs/access.js'
import { readFileAtRevision } from './show.js'

/**
 * The per-side limit (bytes) of a diff. Anything over it is refused without being read. Even above `MAX_DIFF_BYTES` (the viewer's limit
 * for a character diff) the viewer lays the two side by side, so this only stops an unbounded read.
 */
export const MAX_OPEN_DIFF_BYTES = 2 * 1024 * 1024

/** As text, or null if it looks binary (a NUL near the start, git's rule). */
export function decodeText(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8000).includes(0)) return null
  return bytes.toString('utf8')
}

type DiffGate = Pick<FsAccess, 'assertAllowed'>

export type DiffTextFailure = 'denied' | 'not-found' | 'directory' | 'not-regular' | 'too-large' | 'binary'

export type DiffTextResult =
  | { readonly ok: true; readonly path: string; readonly text: string }
  | { readonly ok: false; readonly reason: DiffTextFailure }

/** One side's file as text. Choke point -> regular file -> limit -> string. `path` in the result is the logical path. Does not throw. */
export async function readDiffText(uri: string, gate: DiffGate): Promise<DiffTextResult> {
  let allowed: string
  try {
    allowed = gate.assertAllowed(uri, false, 'read')
  } catch {
    return { ok: false, reason: 'denied' }
  }
  // The same manner as ViewerBroker / protocol.ts: normalize with realpath -> pass the normalized path through the choke point again ->
  // open with O_NOFOLLOW (and O_NONBLOCK: a FIFO must not block the open), fstat the opened fd -> read from that fd (leaving no
  // check-then-use gap).
  let real: string
  try {
    real = realpathSync.native(allowed)
  } catch {
    return { ok: false, reason: 'not-found' }
  }
  try {
    gate.assertAllowed(pathToUri(real), false, 'read')
  } catch {
    return { ok: false, reason: 'denied' }
  }
  let handle: FileHandle | null = null
  try {
    handle = await openNoFollow(real, constants.O_RDONLY)
    const stats = await handle.stat()
    if (stats.isDirectory()) return { ok: false, reason: 'directory' }
    if (!stats.isFile()) return { ok: false, reason: 'not-regular' }
    if (stats.size > MAX_OPEN_DIFF_BYTES) return { ok: false, reason: 'too-large' }
    const text = decodeText(await handle.readFile())
    return text === null ? { ok: false, reason: 'binary' } : { ok: true, path: allowed, text }
  } catch {
    return { ok: false, reason: 'not-found' }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true
const isRepositoryTop = (dir: string): boolean => lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) !== undefined

/** The folder itself or one above it is the top of a repository. */
function insideRepository(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (isRepositoryTop(at)) return true
    if (at === dirname(at)) return false
  }
}

/**
 * The folder git runs in to read `path` (which passed the gate) at `HEAD`: the nearest one that exists, as a deleted file may have taken its
 * folder with it. Null if it is in no repository. Throws if the place must not be used.
 *
 * - The gate lets a path under a missing folder pass without following the links above it, so each folder passes the gate itself **before it
 *   is touched** (TODO 1475). It is asked as "this file, directly in that folder": a folder asked by its own name would be refused for
 *   being called `build`, whose files may be shown.
 * - A link between the top of the repository and the file is refused: git does not track what is behind a link, so it would answer from
 *   another place. That includes a link to another repository put where a tracked folder was. Links above the top do not matter.
 */
function folderForGit(path: string, gate: DiffGate): string | null {
  const refuse = (): never => {
    throw new Error('link inside the repository')
  }
  if (isLink(path)) refuse()
  let folder = dirname(path)
  for (; ; folder = dirname(folder)) {
    gate.assertAllowed(pathToUri(join(folder, basename(path))), false, 'read')
    if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true) break
    if (isLink(folder)) refuse()
    if (folder === dirname(folder)) return null
  }
  for (let at = folder; ; at = dirname(at)) {
    if (isRepositoryTop(at)) return isLink(at) && insideRepository(dirname(at)) ? refuse() : folder
    if (at === dirname(at)) return null
    if (isLink(at)) refuse()
  }
}

/**
 * TODO 1485: a changed file's `HEAD` version against the working copy. The request comes from the renderer, so its shape and both URIs are
 * checked here. A side that does not exist (a deleted file, a file `HEAD` does not have) is empty; both missing is `gone`.
 */
export async function readChangedDiff(request: unknown, gate: DiffGate): Promise<GitChangedDiff> {
  if (typeof request !== 'object' || request === null) return { ok: false, reason: 'denied' }
  const { uri, oldUri } = request as { uri?: unknown; oldUri?: unknown }
  if (typeof uri !== 'string' || (oldUri !== undefined && typeof oldUri !== 'string')) return { ok: false, reason: 'denied' }
  let path: string
  let oldPath: string
  let cwd: string | null
  try {
    path = gate.assertAllowed(uri, false, 'read')
    oldPath = oldUri === undefined ? path : gate.assertAllowed(oldUri, false, 'read')
    cwd = folderForGit(oldPath, gate)
    if (oldPath !== path) folderForGit(path, gate)
  } catch {
    return { ok: false, reason: 'denied' }
  }
  if (cwd === null) return { ok: false, reason: 'error' }
  const after = await readDiffText(uri, gate)
  if (!after.ok && after.reason !== 'not-found') {
    const { reason } = after
    return { ok: false, reason: reason === 'denied' || reason === 'binary' || reason === 'too-large' ? reason : 'error' }
  }
  const head = await readFileAtRevision(oldPath, 'HEAD', { maxBytes: MAX_OPEN_DIFF_BYTES, cwd })
  if (!head.ok && head.reason !== 'not-found') return { ok: false, reason: head.reason === 'too-large' ? 'too-large' : 'error' }
  if (!head.ok && !after.ok) return { ok: false, reason: 'gone' }
  const before = head.ok ? decodeText(head.bytes) : ''
  if (before === null) return { ok: false, reason: 'binary' }
  return {
    ok: true,
    diff: {
      kind: 'diff',
      // The end of the name stays the file name, so the viewer can tell the language from it.
      before: { name: `HEAD:${basename(oldPath)}`, text: before, language: null },
      after: { name: basename(path), text: after.ok ? after.text : '', language: null }
    }
  }
}
