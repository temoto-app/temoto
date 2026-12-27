/**
 * What a repository points at, judged **before git starts** (TODO 1475 2, ARCHITECTURE 5.3.1 / 7.4.14).
 *
 * `inspectRepository` asks git where the repository is and checks the answer, but by then git (and `runGit`'s look at the config files) has followed every
 * pointer the folder contains: a `.git` file's `gitdir:`, `commondir`, a symlinked `objects`, `include.path`, `core.worktree`... Any of them may lead to
 * a stopped network volume (git hangs until its timeout, and a synchronous `realpath` hangs main) or to a TCC place (a dialog). So this finds the git dir
 * the way git does (upwards from the folder) and judges each pointer by string, link by link (`walkByString` + the caller's `refusedPlace`), reading only what
 * lies in places that may be touched. It does not decide whether the repository is a sound one: whatever is odd but harmless is left to git.
 *
 * **What it holds to**: git and `runGit` follow no path that did not go through `follow` here, and what this cannot read or tell apart is refused, not skipped.
 * So a `.git` is judged whole whether or not its `HEAD` is a good one, the search upwards ends only where git is sure to end it, and the pointer files are
 * read by the same code as in `runGit` (`git/git-pointer.ts`). A path is judged both as the kernel walks it and with its `..` folded, in case a git folds it.
 * Where versions of git differ, every reading is judged.
 *
 * This stops an accident and the ordinary trick; it is not a copy of everything git may read.
 *
 * Not covered (git finds these by itself later, and listing them would mean walking the work tree): the `.git` file of a repository nested in the work
 * tree, the user's own global config, and a ref name that runs through a symlinked folder of the git dir. A swap between this check and git's own look is
 * not covered either (the same limit as every check in front of an outside process).
 */
import { constants } from 'node:fs'
import { access, lstat, readdir, readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { USERS_DIR, classifyAccess, everydayPath, type ExclusionRules } from '../../common/exclusions.js'
import { DATA_VOLUME_DIR } from '../../common/os/macos-paths.js'
import { openNoFollow } from '../../common/os/open-flags.js'
import { isSameOrUnderPath } from '../../common/uri.js'
import { walkByString } from '../fs/safe-real-path.js'
import { MAX_POINTER_BYTES, readCommonDir, readGitFile, type GitPointer } from '../git/git-pointer.js'

export interface RepositoryPlacesDeps {
  readonly rules: ExclusionRules
  /** A place that is never touched, by string (`FsAccess.refusedPlace`). */
  readonly refusedPlace: (step: string) => boolean
  /** The `CONFIG_PATH_KEYS` of one config file as `[key, value]`, without following its includes. Throws if git cannot read the file. */
  readonly configPaths: (file: string) => Promise<readonly (readonly [string, string])[]>
}

/** Thrown when a pointer leads into a refused place. `pointer`: where the repository is said to be; `data`: a part of the git dir is a link out of it. */
export class RefusedRepositoryPlace extends Error {
  constructor(readonly kind: 'pointer' | 'data') {
    super(kind)
    this.name = 'RefusedRepositoryPlace'
  }
}

/** The config keys whose value is a path that the read operations open (a pattern for `git config --get-regexp`, which matches lower-cased keys). */
export const CONFIG_PATH_KEYS = '^(include\\.path|includeif\\..*\\.path|core\\.(worktree|excludesfile|attributesfile)|mailmap\\.file|diff\\.orderfile)$'
/** Whether a config file can hold one of them at all. A key cannot be escaped or broken over lines, so the raw text tells; most files need no git run. */
const CONFIG_PATH_HINT = /\[\s*include|\b(?:worktree|excludesfile|attributesfile|orderfile|file)\s*=/i

/** The files and folders directly in a git dir that the read operations open. Not here: `hooks` (off), `lfs` / `annex` (filters are off), `modules`, `logs`. */
const OPENED_NAMES: readonly string[] = [
  'objects',
  'refs',
  'reftable',
  'index',
  'packed-refs',
  'shallow',
  'info',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'BISECT_START',
  'rebase-merge',
  'rebase-apply',
  'sequencer'
]
/** Folders of the git dir whose entries are opened by name too. `objects` and `refs` are listed whole before git reads them (`repositoryDataIsOwn`). */
const OPENED_FOLDERS: readonly string[] = ['info', 'rebase-merge', 'rebase-apply', 'sequencer']

/** What git reads of a `HEAD` to tell a git dir. */
const HEAD_BYTES = 255
const MAX_CONFIG_BYTES = 8 * 1024 * 1024
/** Config files looked at (includes followed). git itself stops at a depth of 10. */
const MAX_CONFIG_FILES = 64

/**
 * `refusedPlace` for the paths of a repository: one written with the data volume's name (`/System/Volumes/Data/...`) is judged by its everyday name instead
 * of being refused for that spelling, which git resolves like any other. The other mounts under `/System/Volumes` stay refused.
 */
export function byEverydayName(refusedPlace: (step: string) => boolean): (step: string) => boolean {
  return (step) => !isSameOrUnderPath(DATA_VOLUME_DIR, step) && refusedPlace(everydayPath(step))
}

/** A regular file of a judged place, or null (missing, larger than `max`, a FIFO ...). `path` is a real path, so no link is followed. */
async function readBytes(path: string, max: number): Promise<Buffer | null> {
  try {
    const handle = await openNoFollow(path, constants.O_RDONLY)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > max) return null
      return await handle.readFile()
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

class PlaceCheck {
  private readonly refusedPlace: (step: string) => boolean

  constructor(private readonly deps: RepositoryPlacesDeps) {
    this.refusedPlace = byEverydayName(deps.refusedPlace)
  }

  /** The real path of `path`, or null if it is missing or cannot be resolved. Throws when it leads into a refused place. */
  private async follow(path: string, kind: 'pointer' | 'data', refusedPlace = this.refusedPlace): Promise<string | null> {
    const { refused, real } = await walkByString(path, refusedPlace)
    const folded = resolve(path)
    if (refused || (folded !== path && (await walkByString(folded, refusedPlace)).refused)) throw new RefusedRepositoryPlace(kind)
    return real
  }

  /** `follow` for a path the repository names as its git dir: a credentials folder on the way, or an excluded place at the end, is refused as well. */
  private async followGitDir(pointer: GitPointer): Promise<string | null> {
    if (pointer.kind !== 'path') throw new RefusedRepositoryPlace('data')
    const verdict = (path: string): ReturnType<typeof classifyAccess> => classifyAccess(path, basename(path), true, this.deps.rules, 'read')
    const real = await this.follow(pointer.path, 'pointer', (step) => this.refusedPlace(step) || verdict(step).reason === 'credentials')
    // Judged by where it leads, not as it is written: `/Volumes/Macintosh HD/...` is a link to the startup disk (as in `FsAccess`).
    if (real !== null && verdict(everydayPath(real)).excluded) throw new RefusedRepositoryPlace('pointer')
    return real
  }

  /** An entry of a folder whose own path is real and judged: only a symlink needs the walk. */
  private async entry(dir: string, name: string, kind: 'pointer' | 'data' = 'data'): Promise<string | null> {
    const path = join(dir, name)
    try {
      if (!(await lstat(path)).isSymbolicLink()) return path
    } catch {
      return null
    }
    return this.follow(path, kind)
  }

  /** Finds the repository of `folder` (a real path) like git and judges it. */
  async repository(folder: string): Promise<void> {
    for (let dir = folder; ; dir = dirname(dir)) {
      const dotGit = await this.entry(dir, '.git', 'pointer')
      if (dotGit !== null) {
        if (await lstat(dotGit).then((st) => st.isFile(), () => false)) {
          const bytes = await readBytes(dotGit, MAX_POINTER_BYTES)
          if (bytes === null) throw new RefusedRepositoryPlace('data')
          const pointer = readGitFile(bytes, dir)
          // git ends its search at a `.git` file, whatever is in it.
          if (pointer.kind === 'none') return
          const gitDir = await this.followGitDir(pointer)
          if (gitDir !== null) await this.gitDir(gitDir, dir)
          return
        }
        if (await this.gitDir(dotGit, dir)) return
      }
      // The folder may itself be (inside) a git dir. An ordinary one has no `HEAD`, so the names in it mean nothing.
      if ((await this.head(dir)) && (await this.gitDir(dir, dir))) return
      if (dirname(dir) === dir) return
    }
  }

  /** Judges everything a git dir points at. True only when git is sure to take it for one (else it looks further up). `top` = the work tree beside it. */
  private async gitDir(gitDir: string, top: string): Promise<boolean> {
    const head = await this.head(gitDir)
    let common: string | null = gitDir
    const commonFile = await this.entry(gitDir, 'commondir')
    if (commonFile !== null) {
      const bytes = await readBytes(commonFile, MAX_POINTER_BYTES)
      if (bytes === null) throw new RefusedRepositoryPlace('data')
      common = await this.followGitDir(readCommonDir(bytes, gitDir))
    }
    const dirs = [...new Set(common === null ? [gitDir] : [gitDir, common])]
    for (const dir of dirs) await this.opened(dir)
    await this.configs(dirs.flatMap((dir) => [join(dir, 'config'), join(dir, 'config.worktree')]), gitDir, top)
    return head && common !== null && (await this.enterable(common, 'objects')) && (await this.enterable(common, 'refs'))
  }

  /** git's own test of `objects` and `refs`: `access(X_OK)`. Being there is not enough: without it git looks further up. */
  private async enterable(dir: string, name: string): Promise<boolean> {
    const real = await this.entry(dir, name)
    return real !== null && (await access(real, constants.X_OK).then(() => true, () => false))
  }

  /**
   * git's own test of a `HEAD`, to the byte: a link whose text begins with `refs/` (never followed), or a file whose first 255 bytes begin with a ref or a
   * commit id. A FIFO or a device, on which git would wait, is refused.
   */
  private async head(gitDir: string): Promise<boolean> {
    const path = join(gitDir, 'HEAD')
    const target = await readlink(path).catch(() => null)
    if (target !== null) return target.startsWith('refs/')
    const stat = await lstat(path).catch(() => null)
    if (stat === null || stat.isDirectory()) return false
    if (!stat.isFile()) throw new RefusedRepositoryPlace('data')
    let handle
    try {
      handle = await openNoFollow(path, constants.O_RDONLY)
    } catch {
      // git, running as the same user, cannot open it either.
      return false
    }
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0)
      return /^(?:ref:[ \t\n\r]*refs\/|[0-9a-fA-F]{40})/.test(buffer.toString('latin1', 0, bytesRead))
    } finally {
      await handle.close()
    }
  }

  private async opened(gitDir: string): Promise<void> {
    for (const name of OPENED_NAMES) await this.entry(gitDir, name)
    for (const name of await readdir(gitDir).catch(() => [])) if (name.startsWith('sharedindex.')) await this.entry(gitDir, name)
    for (const folder of OPENED_FOLDERS) {
      const real = await this.entry(gitDir, folder)
      if (real === null) continue
      for (const name of await readdir(real).catch(() => [])) await this.entry(real, name)
    }
  }

  /** The paths in the config files, includes followed whether or not their condition holds (deciding that is git's business). */
  private async configs(files: readonly string[], gitDir: string, top: string): Promise<void> {
    const queue: { readonly file: string; readonly kind: 'pointer' | 'data' }[] = files.map((file) => ({ file, kind: 'data' }))
    // By the real file **and** the folder it was named from: an include in it is relative to the latter, so one file read through two links is two.
    const seen = new Set<string>()
    const listed = new Map<string, readonly (readonly [string, string])[]>()
    /** Where a relative path of the other keys starts: git moves to the top of the work tree, which `core.worktree` may set. */
    const tops = [top]
    const others: string[] = []
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const { file, kind } = next
      const real = await this.follow(file, kind)
      const key = `${real ?? ''}\0${dirname(file)}`
      if (real === null || seen.has(key)) continue
      if (seen.size >= MAX_CONFIG_FILES) throw new RefusedRepositoryPlace('data')
      seen.add(key)
      let values = listed.get(real)
      if (values === undefined) {
        const bytes = await readBytes(real, MAX_CONFIG_BYTES)
        if (bytes === null) throw new RefusedRepositoryPlace('data')
        // As bytes: the text need not be UTF-8 (an old user name), the paths in it must be.
        values = CONFIG_PATH_HINT.test(bytes.toString('latin1')) ? await this.deps.configPaths(real) : []
        listed.set(real, values)
      }
      for (const [name, value] of values) {
        if (value === '') continue
        if (value.includes('\uFFFD')) throw new RefusedRepositoryPlace('data')
        if (name === 'core.worktree') {
          // Taken as it is: `~` and the like mean nothing here.
          const worktree = from(value, gitDir)
          await this.follow(worktree, 'pointer')
          tops.push(worktree)
        } else if (name.startsWith('include')) {
          for (const path of expand(value)) queue.push({ file: from(path, dirname(file)), kind: 'pointer' })
        } else others.push(...expand(value))
      }
    }
    for (const value of new Set(others)) for (const base of tops) await this.follow(from(value, base), 'pointer')
  }
}

function from(path: string, base: string): string {
  return isAbsolute(path) ? path : `${base}/${path}`
}

/**
 * The paths a value may mean to git. `:(optional)` in front ("a missing file is fine") is taken off by newer versions only, and in git 2.54 for the other
 * keys but not for an include, where it is part of the name: both readings are given. `%(prefix)/` is git's own install folder, which is not known here
 * (and `%(prefix)/../..` leads anywhere): refused, since a repository's own config has no use for it.
 */
function expand(value: string): string[] {
  const bare = value.replace(/^:\(optional\)/, '')
  return bare === value ? [expandHome(value)] : [value, expandHome(bare)]
}

function expandHome(path: string): string {
  if (path.startsWith('%(prefix)/')) throw new RefusedRepositoryPlace('pointer')
  if (path === '~' || path.startsWith('~/')) return `${homedir()}${path.slice(1)}`
  return path.startsWith('~') ? `${USERS_DIR}/${path.slice(1)}` : path
}

/** Judges what the repository of `folder` (its real path) points at. Throws `RefusedRepositoryPlace`, or what `configPaths` throws. */
export async function assertRepositoryPlaces(folder: string, deps: RepositoryPlacesDeps): Promise<void> {
  await new PlaceCheck(deps).repository(folder)
}
