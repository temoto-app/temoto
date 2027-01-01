/**
 * The HTML files each conversation's AI wrote, with the fingerprint of what it wrote (TODO 1575, ARCHITECTURE 5.2.1 "local HTML"), for the one
 * question "may this page's scripts run without a press". Memory only: after a restart nothing is known and such a file opens in Preview.
 *
 * What counts is narrow on purpose: a write tool of the backend that gave the **whole content** of the file (the Adapter's `writePreview`,
 * `overwrite`) and whose result was a success. The record is the sha256 of the file when the result arrived, and whoever uses it compares the
 * bytes it is about to run, so a file changed afterwards by a shell, a build or another conversation is not the AI's any more.
 *
 * An edit of a part never makes a file the AI's (a downloaded page stays a downloaded page). On a recorded file it moves the record along, but
 * only if the content was still the recorded one when the edit was called; otherwise the record is dropped until the next whole write.
 *
 * The reads are synchronous (bounded by `AGENT_HTML_MAX_BYTES`): the record must be there when the `openFile` after the result arrives, and the
 * content before an edit must be read before the tool runs. That is certain only for a call that asks main first (`approve`: main reads before
 * it answers). A call the user's own permission rules let through does not ask, and is seen only in the output stream, perhaps after it ran: then
 * the record is dropped and the file opens in Preview.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants as fsConstants, fstatSync, readSync } from 'node:fs'
import { openNoFollowSync } from '../../common/os/open-flags.js'

const MAX_PENDING = 200
const MAX_FILES = 1_000

/** The largest HTML file the AI's own page may be. Written through one tool call, so far below the 64 MB of the button's pages. */
export const AGENT_HTML_MAX_BYTES = 8 * 1024 * 1024

export function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The sha256 of a regular file, without following a final symlink. Null if it cannot be read or is too large. */
export function fingerprintOfFile(realPath: string, max: number = AGENT_HTML_MAX_BYTES): string | null {
  let fd: number | null = null
  try {
    fd = openNoFollowSync(realPath, fsConstants.O_RDONLY)
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > max) return null
    // One byte more than the size: a file that grows while it is read is not taken.
    const buffer = Buffer.alloc(stats.size + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length)
      if (read === 0) break
      length += read
    }
    return length === stats.size ? sha256Of(buffer.subarray(0, length)) : null
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** A call waiting for its result. `editOf` is the real path of the recorded file a partial edit works on (null: a whole write). */
interface Pending {
  readonly path: string
  readonly editOf: string | null
}

interface Entry {
  readonly pending: Map<string, Pending>
  /** Real path -> sha256. */
  readonly files: Map<string, string>
}

export interface WrittenHtmlDeps {
  /** The choke point and the symlinks (null if refused or missing). */
  realPathOf(path: string): string | null
  /** `fingerprintOfFile`. */
  fingerprintOf(realPath: string): string | null
}

/** Drops the oldest entries over `max`. */
function trim(items: { readonly size: number; keys(): IterableIterator<string>; delete(key: string): boolean }, max: number): void {
  while (items.size > max) {
    const oldest = items.keys().next().value
    if (oldest === undefined) return
    items.delete(oldest)
  }
}

export class WrittenHtmlTracker {
  private readonly threads = new Map<string, Entry>()

  constructor(private readonly deps: WrittenHtmlDeps) {}

  /** A whole-content write of an HTML file was called. `path` is absolute. */
  noteWrite(threadId: string, toolUseId: string, path: string): void {
    let entry = this.threads.get(threadId)
    if (entry === undefined) {
      entry = { pending: new Map(), files: new Map() }
      this.threads.set(threadId, entry)
    }
    this.wait(entry, toolUseId, { path, editOf: null })
  }

  /**
   * An edit of a part of an HTML file was called. Matters only for a file already recorded. The same call may be told twice (`approve` and the
   * output stream); the first one saw the file earlier, so the second changes nothing.
   */
  noteEdit(threadId: string, toolUseId: string, path: string): void {
    const entry = this.threads.get(threadId)
    if (entry === undefined || entry.files.size === 0 || entry.pending.has(toolUseId)) return
    const real = this.deps.realPathOf(path)
    if (real === null || !entry.files.has(real)) return
    if (this.keepIfUnchanged(entry, real)) this.wait(entry, toolUseId, { path, editOf: real })
  }

  /** The result of any tool call. */
  noteResult(threadId: string, toolUseId: string, ok: boolean): void {
    const entry = this.threads.get(threadId)
    const call = entry?.pending.get(toolUseId)
    if (entry === undefined || call === undefined) return
    entry.pending.delete(toolUseId)
    if (call.editOf !== null && !entry.files.has(call.editOf)) return
    if (!ok) {
      if (call.editOf !== null) this.keepIfUnchanged(entry, call.editOf)
      return
    }
    const real = this.deps.realPathOf(call.path)
    // The edited name leads to another file now: what the edit changed is not known.
    if (call.editOf !== null && real !== call.editOf) {
      entry.files.delete(call.editOf)
      return
    }
    if (real === null) return
    const fingerprint = this.deps.fingerprintOf(real)
    entry.files.delete(real)
    if (fingerprint === null) return
    entry.files.set(real, fingerprint)
    trim(entry.files, MAX_FILES)
  }

  /** The sha256 of what `threadId`'s AI last wrote at this real path, or null if it did not write it. */
  fingerprint(threadId: string, realPath: string): string | null {
    return this.threads.get(threadId)?.files.get(realPath) ?? null
  }

  forget(threadId: string): void {
    this.threads.delete(threadId)
  }

  private wait(entry: Entry, toolUseId: string, call: Pending): void {
    entry.pending.set(toolUseId, call)
    trim(entry.pending, MAX_PENDING)
  }

  /** Drops the record of `real` unless the file still is what was recorded. */
  private keepIfUnchanged(entry: Entry, real: string): boolean {
    if (this.deps.fingerprintOf(real) === entry.files.get(real)) return true
    entry.files.delete(real)
    return false
  }
}
