/**
 * FileDescriber - the detail of one file for the Files tree's hover bubble (TODO 1393, ARCHITECTURE 5.3.1).
 *
 * The renderer sends a URI; main re-validates it (`assertAllowed`), decides **by the path string alone** whether the place may be
 * touched at all (external / network volumes, cloud provider folders: never), looks at the entry with `lstat` (a file that is
 * not materialized, e.g. an iCloud placeholder, is never opened - opening it would start a download), opens it with
 * `O_NOFOLLOW | O_NONBLOCK`, re-checks on the **open fd** that it is a regular file (so a FIFO swapped in after the check is not
 * blocked on), and only then reads the header through the budgeted parsers. No external command, no child process.
 *
 * Failure is never an error shown to the user: unreadable / broken / timed-out files return the size and dates with no detail.
 */
import { constants, type Stats } from 'node:fs'
import { lstat, readlink, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { FileDescribeResult, FileDetail } from '@shared/file-detail.js'
import { log } from '../../common/logger.js'
import { CLOUD_STORAGE_REL } from '../../common/os/macos-paths.js'
import { openNoFollow } from '../../common/os/open-flags.js'
import { isSameOrUnderPath, pathToUri } from '../../common/uri.js'
import type { FsAccess } from './access.js'
import { safeRealPath } from './safe-real-path.js'
import { describeFromReader, handleReader, type RangeReader } from './describe/index.js'

/** One file may take this long to read. After it the size and dates are returned without detail (and nothing is cached). */
export const DESCRIBE_TIMEOUT_MS = 1500
export const DESCRIBE_CONCURRENCY = 2
/** Requests waiting for a slot. More than this are answered `skipped` (a hover storm must not queue up reads). */
export const DESCRIBE_QUEUE_LIMIT = 16
export const DESCRIBE_CACHE_SIZE = 256

type Gate = Pick<FsAccess, 'assertAllowed' | 'volumesPath'>

export interface FileDescriberOptions {
  readonly home?: string
  /** For tests: replaces the clock-based timeout. */
  readonly timeoutMs?: number
  /** For tests: the reader used instead of the real file (receives the size). */
  readonly describe?: (reader: RangeReader, ext: string) => Promise<FileDetail>
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

type Entry = { readonly result: FileDescribeResult }

export class FileDescriber {
  private readonly cache = new Map<string, Entry>()
  private active = 0
  private readonly waiting: Array<() => void> = []
  private readonly home: string
  private readonly timeoutMs: number
  private readonly describeImpl: (reader: RangeReader, ext: string) => Promise<FileDetail>

  constructor(
    private readonly gate: Gate,
    options: FileDescriberOptions = {}
  ) {
    this.home = options.home ?? homedir()
    this.timeoutMs = options.timeoutMs ?? DESCRIBE_TIMEOUT_MS
    this.describeImpl = options.describe ?? describeFromReader
  }

  /** Places that are never touched (not even `lstat`): decided from the path string only. */
  private forbiddenPlace(path: string): boolean {
    // Case-folded like every other path rule (APFS is case-insensitive by default: `/volumes/NAS` is `/Volumes/NAS`).
    if (isSameOrUnderPath(path, this.gate.volumesPath)) return true
    if (isSameOrUnderPath(path, join(this.home, CLOUD_STORAGE_REL))) return true
    return false
  }

  /** Never throws. `skipped` = show the name only. */
  async describe(uri: string): Promise<FileDescribeResult> {
    let path: string
    try {
      path = this.gate.assertAllowed(uri, false)
    } catch {
      log.info('describe.skip', { reason: 'denied' })
      return { status: 'skipped' }
    }
    if (this.forbiddenPlace(path)) {
      log.debug('describe.skip', { reason: 'place', path })
      return { status: 'skipped' }
    }
    try {
      return await this.run(path)
    } catch (err) {
      log.warn('describe.error', { path, code: (err as NodeJS.ErrnoException).code ?? 'unknown' })
      return { status: 'skipped' }
    }
  }

  /**
   * Everything that touches the file system before the open is the async `fs/promises` form (a stalled mount must not block main's
   * JS thread) and is raced against the same timeout as the parse; a hung call is abandoned (the thread-pool call may linger, but
   * nothing waits for it). A link's target is judged **by the `readlink` string first** (a link to a network volume is refused
   * without `realpath` ever touching that volume), and only then resolved and judged again.
   */
  private async run(path: string): Promise<FileDescribeResult> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<'timeout'>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout('timeout'), this.timeoutMs)
    })
    let pre: { real: string; st: Stats } | null | 'timeout'
    try {
      pre = await Promise.race([this.inspect(path), deadline])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (pre === 'timeout') {
      log.info('describe.timeout', { path, stage: 'stat' })
      return { status: 'skipped' }
    }
    if (pre === null) return { status: 'skipped' }
    return await this.readChecked(pre.real, pre.st)
  }

  private async inspect(path: string): Promise<{ real: string; st: Stats } | null> {
    let real = path
    let st: Stats
    try {
      // TODO 1414 review R6: a link in a parent folder (`~/Movies/nas -> /Volumes/NAS/movies`) is judged by its target string before it is followed.
      if ((await safeRealPath(dirname(path), (p) => this.forbiddenPlace(p))) === null) return null
      st = await lstat(path)
      if (st.isSymbolicLink()) {
        const target = resolve(dirname(path), await readlink(path))
        if (this.forbiddenPlace(target)) return null
        // The link's target is checked by the same gate and the same place rules as a path typed by the renderer.
        real = await realpath(path)
        this.gate.assertAllowed(pathToUri(real), false)
        if (this.forbiddenPlace(real)) return null
        st = await lstat(real)
      }
    } catch {
      return null
    }
    return { real, st }
  }

  private async readChecked(real: string, st: Stats): Promise<FileDescribeResult> {
    if (!st.isFile()) return { status: 'skipped' }
    // A file whose data is not on this machine (an iCloud placeholder: size set, no blocks) is never opened.
    if (st.size > 0 && st.blocks === 0) {
      log.debug('describe.skip', { reason: 'not-materialized', path: real })
      return { status: 'skipped' }
    }
    const key = `${real}\u0000${st.mtimeMs}\u0000${st.size}`
    const hit = this.cache.get(key)
    if (hit !== undefined) {
      this.cache.delete(key)
      this.cache.set(key, hit)
      return hit.result
    }
    const slot = await this.acquire()
    if (slot === false) return { status: 'skipped' }
    try {
      const { result, cacheable } = await this.read(real, st)
      if (cacheable) this.remember(key, { result })
      return result
    } finally {
      this.release()
    }
  }

  private async read(real: string, lst: Stats): Promise<{ result: FileDescribeResult; cacheable: boolean }> {
    let handle: FileHandle
    try {
      // The OS gate (`O_NOFOLLOW | O_NONBLOCK`, with the lstat / fstat fallback where a flag is missing): a link or a FIFO is never followed / blocked on.
      handle = await openNoFollow(real, constants.O_RDONLY)
    } catch {
      return { result: { status: 'skipped' }, cacheable: false }
    }
    let st: Stats
    try {
      st = await handle.stat()
    } catch {
      await handle.close().catch(() => undefined)
      return { result: { status: 'skipped' }, cacheable: false }
    }
    // Same object the `lstat` described, and still a regular file: a FIFO / device put there in between is not read.
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      await handle.close().catch(() => undefined)
      return { result: { status: 'skipped' }, cacheable: false }
    }
    const base = { sizeBytes: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs > 0 && Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : null }
    let aborted = false
    const inner = handleReader(handle, st.size)
    const guarded: RangeReader = {
      size: st.size,
      read: (offset, length) => (aborted ? Promise.reject(new Error('aborted')) : inner.read(offset, length))
    }
    const parse = this.describeImpl(guarded, extOf(basename(real))).finally(() => {
      void handle.close().catch(() => undefined)
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs)
    })
    try {
      const winner = await Promise.race([parse, timeout])
      if (winner === 'timeout') {
        aborted = true
        log.info('describe.timeout', { path: real })
        return { result: { status: 'ok', ...base, detail: null }, cacheable: false }
      }
      return { result: { status: 'ok', ...base, detail: winner }, cacheable: true }
    } catch {
      aborted = true
      return { result: { status: 'ok', ...base, detail: null }, cacheable: false }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private remember(key: string, entry: Entry): void {
    this.cache.set(key, entry)
    if (this.cache.size > DESCRIBE_CACHE_SIZE) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
  }

  private acquire(): Promise<boolean> {
    if (this.active < DESCRIBE_CONCURRENCY) {
      this.active += 1
      return Promise.resolve(true)
    }
    if (this.waiting.length >= DESCRIBE_QUEUE_LIMIT) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      this.waiting.push(() => {
        this.active += 1
        resolve(true)
      })
    })
  }

  private release(): void {
    this.active -= 1
    this.waiting.shift()?.()
  }
}
