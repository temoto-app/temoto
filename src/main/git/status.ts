/**
 * GitStatusReader - the **read-only entry point** that stays in main and reads the BottomBar's git information
 * (ARCHITECTURE.md chapter 3 / 5.6, TODO 51). It has the same standing as `FsAccess` and does not touch the DB.
 *
 * - It calls the real `git` through `runGit` in `run.ts` (no library that reads `.git` directly is added). The fixed safe
 *   flags and environment and the stopping of filters are attached by `runGit` (TODO 836).
 *   One run of `git --no-optional-locks status --porcelain=v2 -z --branch` gives
 *   branch / ahead / behind / the change count / the changed files (TODO 1485). `--no-optional-locks` is there so the 15-second
 *   polling does not rewrite the index (`index.lock`) and conflict with an in-progress CLI or IDE.
 * - A URI from the renderer **must** go through `allowedInTime` (FsAccess's gate, without waiting on the disk in main).
 * - Every "cannot show" reason falls to `null`: no `git` / timeout / not under git /
 *   no cwd / a refused URI. Exceptions are **not thrown** to the caller.
 * - The log never contains the command's output or arguments (or paths). Only reason codes.
 * - If `git` is missing (ENOENT), or macOS's `/usr/bin/git` complained about `xcode-select` because the
 *   Command Line Tools are absent, it is **never called again in this session** -
 *   the latter shows an OS dialog every time it is called.
 * - After `dispose()` it does not run (12.9). A running child process is aborted.
 */
import type { ExecFileException } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { GIT_CHANGED_FILES_MAX, type GitChangedFile, type GitFileChange, type GitStatus } from '@shared/git.js'
import { log } from '../../common/logger.js'
import { pathToUri } from '../../common/uri.js'
import type { FsAccess } from '../fs/access.js'
import { runGit } from './run.js'

/** Time allowed for one `git status`. If exceeded, it is hidden this time (such as the first run in a large repository). */
export const GIT_STATUS_TIMEOUT_MS = 3000
/** Cap on porcelain output. Even with hundreds of thousands of untracked files, main is not inflated. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

export type GitFailure = 'missing' | 'timeout' | 'not-a-repo' | 'denied' | 'error' | 'disposed'

/** One changed entry as git printed it. Paths are relative to the repository's top folder. */
export interface PorcelainEntry {
  readonly path: string
  readonly change: GitFileChange
  readonly isDirectory: boolean
  readonly oldPath?: string
}

export interface PorcelainStatus extends Omit<GitStatus, 'files' | 'moreFiles'> {
  readonly entries: readonly PorcelainEntry[]
}

/** The text after the `count`-th space (git's last field, which may itself contain spaces). null if there are fewer fields. */
function afterFields(record: string, count: number): string | null {
  let at = -1
  for (let i = 0; i < count; i++) {
    at = record.indexOf(' ', at + 1)
    if (at < 0) return null
  }
  return record.slice(at + 1)
}

/** `XY` (staged / working copy) as one word. A file gone from the working copy or the index is `deleted`, whatever else happened to it. */
function changeOf(xy: string): GitFileChange {
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('R')) return 'renamed'
  if (xy.includes('A') || xy.includes('C')) return 'added'
  return 'modified'
}

/**
 * Reads the output of `git status --porcelain=v2 -z --branch` (a pure function). Records end with NUL and paths are never quoted.
 *
 * ```
 * # branch.oid <commit> | (initial)
 * # branch.head <name> | (detached)
 * # branch.upstream <name>          (only when there is an upstream)
 * # branch.ab +<ahead> -<behind>    (only when there is an upstream)
 * 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>                 changed (ordinary)
 * 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <score> <path>\0<old>  rename / copy
 * u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>       unmerged
 * ? <path>   untracked (a folder ends with `/`)
 * ! <path>   ignored (not shown by default)
 * ```
 */
export function parsePorcelainV2(text: string): PorcelainStatus {
  let oid = ''
  let head = ''
  let hasUpstream = false
  let ahead = 0
  let behind = 0
  let changed = 0
  let untracked = 0
  const entries: PorcelainEntry[] = []
  const records = text.split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i] as string
    if (record === '') continue
    if (record.startsWith('# ')) {
      const rest = record.slice(2)
      if (rest.startsWith('branch.oid ')) oid = rest.slice('branch.oid '.length)
      else if (rest.startsWith('branch.head ')) head = rest.slice('branch.head '.length)
      else if (rest.startsWith('branch.upstream ')) hasUpstream = true
      else if (rest.startsWith('branch.ab ')) {
        const m = /^branch\.ab \+(\d+) -(\d+)$/.exec(rest)
        if (m !== null) {
          ahead = Number(m[1])
          behind = Number(m[2])
        }
      }
      continue
    }
    const tag = record.slice(0, 2)
    if (tag === '? ') {
      untracked += 1
      const path = record.slice(2)
      const isDirectory = path.endsWith('/')
      entries.push({ path: isDirectory ? path.slice(0, -1) : path, change: 'untracked', isDirectory })
      continue
    }
    if (tag !== '1 ' && tag !== '2 ' && tag !== 'u ') continue
    changed += 1
    // The old name of a rename / copy is a record of its own.
    const oldPath = tag === '2 ' ? records[++i] : undefined
    const path = afterFields(record, tag === '1 ' ? 8 : tag === '2 ' ? 9 : 10)
    // A submodule has no file contents to compare.
    if (path === null || path === '' || record[5] === 'S') continue
    const change = tag === 'u ' ? 'conflict' : changeOf(record.slice(2, 4))
    entries.push({
      path,
      change,
      isDirectory: false,
      ...(change === 'renamed' && oldPath !== undefined && oldPath !== '' ? { oldPath } : {})
    })
  }
  const detached = head === '(detached)'
  const branch = detached ? (oid === '(initial)' ? 'HEAD' : oid.slice(0, 7)) : head
  return { branch, detached, hasUpstream, ahead, behind, changed, untracked, entries }
}

/** How many entries are looked at to fill the list (a repository full of excluded files does not cost a walk of all of them). */
const MAX_ENTRIES_CHECKED = 3 * GIT_CHANGED_FILES_MAX

/**
 * The top folder of the repository `cwd` is in, spelled the way `cwd` is (a cwd reached through a symlink keeps its spelling, so the URIs
 * match the ones of the Files tree). null if there is no `.git` above it.
 */
async function repositoryRoot(cwd: string): Promise<string | null> {
  try {
    const real = await realpath(cwd)
    let root = real
    while (!(await isThere(join(root, '.git')))) {
      const parent = dirname(root)
      if (parent === root) return null
      root = parent
    }
    const inside = relative(root, real)
    if (inside === '') return cwd
    if (!cwd.endsWith(sep + inside)) return root
    const spelled = cwd.slice(0, -(inside.length + 1))
    return spelled !== '' && (await realpath(spelled)) === root ? spelled : root
  } catch {
    return null
  }
}

export interface GitStatusReaderDeps {
  /**
   * The gate, `FsAccess.allowedInTime`: read every 15 seconds, this must not make main wait for the disk. For the cwd from the renderer
   * (refused: `null`), and for every changed file before it is listed (refused: left out).
   */
  readonly fs: Pick<FsAccess, 'allowedInTime'>
  /** The command to call. The default is `git` on PATH (`src/main/path-env.ts` widens it even for a GUI launch). */
  readonly gitCommand?: string
  readonly timeoutMs?: number
}

interface RunResult {
  readonly ok: true
  readonly stdout: string
}

interface RunFailure {
  readonly ok: false
  readonly reason: GitFailure
}

export class GitStatusReader {
  private disposed = false
  /** Once `git` is found unusable, it is not called again (avoids a flood of dialogs and ENOENT). */
  private unavailable = false
  private readonly inflight = new Set<AbortController>()
  private readonly gitCommand: string
  private readonly timeoutMs: number

  constructor(private readonly deps: GitStatusReaderDeps) {
    this.gitCommand = deps.gitCommand ?? 'git'
    this.timeoutMs = deps.timeoutMs ?? GIT_STATUS_TIMEOUT_MS
  }

  /**
   * The git summary of the URI's cwd. **Does not throw**. Every reason it cannot be shown is `null`.
   * It does not even trust the type, so it takes `unknown` (it is called directly from IPC).
   * `withFiles`: also list the changed files (TODO 1485). Each one is checked on disk, so only a window that shows them asks.
   */
  async read(cwdUri: unknown, withFiles = false): Promise<GitStatus | null> {
    if (this.disposed || this.unavailable) return null
    if (typeof cwdUri !== 'string' || cwdUri === '') return null
    const place = await this.deps.fs.allowedInTime(cwdUri, true, 'write', this.timeoutMs)
    if (place === null) {
      log.debug('git.status.skipped', { reason: 'denied' })
      return null
    }
    // A spawn failure when the cwd does not exist is the same ENOENT as when `git` is missing and cannot be told apart, and
    // left alone, a single deleted scratch area (T19) would set `unavailable`. Check this first.
    if (place.kind !== 'directory') return null
    const cwd = place.path
    const result = await this.run(cwd)
    if (!result.ok) {
      if (result.reason === 'missing') {
        // Warn only once. Do not call afterwards (`unavailable`).
        this.unavailable = true
        log.warn('git.status.unavailable', { reason: result.reason })
      } else if (result.reason !== 'not-a-repo' && result.reason !== 'disposed') {
        log.debug('git.status.failed', { reason: result.reason })
      }
      return null
    }
    try {
      const { entries, ...summary } = parsePorcelainV2(result.stdout)
      return { ...summary, ...(await this.listFiles(cwd, withFiles ? entries : [])) }
    } catch {
      return null
    }
  }

  /** The changed files as URIs (TODO 1485). No git runs here: it is the same one `git status` the summary came from. */
  private async listFiles(cwd: string, entries: readonly PorcelainEntry[]): Promise<Pick<GitStatus, 'files' | 'moreFiles'>> {
    const root = entries.length === 0 ? null : await repositoryRoot(cwd)
    if (root === null) return { files: [], moreFiles: 0 }
    const files: GitChangedFile[] = []
    let checked = 0
    while (checked < entries.length && checked < MAX_ENTRIES_CHECKED && files.length < GIT_CHANGED_FILES_MAX) {
      const entry = entries[checked++] as PorcelainEntry
      const uri = await this.allowedUri(root, entry.path, entry.isDirectory)
      if (uri === null) continue
      const oldUri = entry.oldPath === undefined ? null : await this.allowedUri(root, entry.oldPath, false)
      const { path, isDirectory } = entry
      // A rename out of a place that is not shown is a new file here: the old name is not mentioned.
      const change = entry.change === 'renamed' && oldUri === null ? 'added' : entry.change
      files.push({ uri, path, change, isDirectory, ...(oldUri === null ? {} : { oldUri }) })
    }
    return { files, moreFiles: entries.length - checked }
  }

  private async allowedUri(root: string, path: string, isDirectory: boolean): Promise<string | null> {
    const uri = pathToUri(join(root, path))
    return (await this.deps.fs.allowedInTime(uri, isDirectory)) === null ? null : uri
  }

  /** Shutdown (12.9). After this `read` returns `null`, and a running child process is stopped. */
  dispose(): void {
    this.disposed = true
    for (const controller of this.inflight) controller.abort()
    this.inflight.clear()
  }

  private run(cwd: string): Promise<RunResult | RunFailure> {
    if (this.disposed) return Promise.resolve({ ok: false, reason: 'disposed' })
    const controller = new AbortController()
    this.inflight.add(controller)
    // The fixed flags and environment and the stopping of filters are in `run.ts` (TODO 836). Do not descend into submodules - descending could run
    // the filters in the child repository's config (submodule changes are not counted in the BottomBar's count).
    return runGit(['status', '--porcelain=v2', '-z', '--branch', '--ignore-submodules=all'], {
      cwd,
      gitCommand: this.gitCommand,
      timeoutMs: this.timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      signal: controller.signal
    }).then(({ error, stdout, stderr }): RunResult | RunFailure => {
      this.inflight.delete(controller)
      if (error === null) return { ok: true, stdout: stdout.toString('utf8') }
      return { ok: false, reason: classifyError(error, stderr, controller.signal.aborted) }
    })
  }
}

function isThere(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false
  )
}

/**
 * Maps an execFile failure to a reason code. **The error's message contains the command line and stderr,
 * so it is not passed beyond here** (so that no paths appear in the log).
 */
function classifyError(error: ExecFileException, stderr: string, aborted: boolean): GitFailure {
  if (aborted) return 'disposed'
  if (error.code === 'ENOENT') return 'missing'
  // macOS: without the Command Line Tools, /usr/bin/git is a shim and shows the xcode-select dialog.
  if (/xcode-select/i.test(stderr)) return 'missing'
  if (error.killed === true || error.code === 'ETIMEDOUT' || error.signal === 'SIGTERM') {
    return 'timeout'
  }
  // Outside git is exit 128 with "fatal: not a git repository".
  if (error.code === 128) return 'not-a-repo'
  return 'error'
}
