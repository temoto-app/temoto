/**
 * OS layer (TODO 986, ARCHITECTURE 3.4): the POSIX facts of one file system entry — who owns it, its mode bits (the sticky bit), its device and
 * whether this process may write it — and the uid of this process (TODO 1397: whether the install location of an update can be swapped by this user).
 *
 * Every call fails soft: whatever cannot be read is null, so the caller can tell "denied" from "could not tell". Nothing is written.
 * Does not import electron.
 */
import { accessSync, constants as fsConstants, lstatSync, statSync } from 'node:fs'

export interface FsEntryFacts {
  /** What is at the path (`lstat` when `follow` is false). null when it is missing or could not be read. */
  readonly kind: 'symlink' | 'directory' | 'other' | null
  /** Whether it exists. null when that could not be told (an error other than ENOENT). */
  readonly exists: boolean | null
  readonly uid: number | null
  readonly mode: number | null
  readonly dev: number | null
  /** `access(W_OK)`: null when writable, else the errno code (`EACCES`, `ENOENT`, ...; `UNKNOWN` when the error carried no code). */
  readonly access: string | null
}

function errnoOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' ? code : 'UNKNOWN'
}

/** The facts of `path`. With `follow`, a symlink is followed (used for a folder); without, the entry itself is described. */
export function fsEntryFacts(path: string, follow: boolean): FsEntryFacts {
  let kind: FsEntryFacts['kind'] = null
  let exists: boolean | null = null
  let uid: number | null = null
  let mode: number | null = null
  let dev: number | null = null
  try {
    const stat = follow ? statSync(path) : lstatSync(path)
    exists = true
    kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'other'
    uid = stat.uid
    mode = stat.mode
    dev = stat.dev
  } catch (err) {
    exists = errnoOf(err) === 'ENOENT' ? false : null
  }
  let access: string | null = null
  try {
    accessSync(path, fsConstants.W_OK)
  } catch (err) {
    access = errnoOf(err)
  }
  return { kind, exists, uid, mode, dev, access }
}

/** The uid of this process, or null where there is none (`process.getuid` exists only on POSIX). */
export function currentUid(): number | null {
  try {
    return typeof process.getuid === 'function' ? process.getuid() : null
  } catch {
    return null
  }
}
