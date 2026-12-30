/**
 * TODO 1554: which other conversations work in a worktree that is about to be cleaned up (ARCHITECTURE 4.4.1).
 *
 * `threads.cwd` counts as well as `worktree_cwd`: a conversation can be created in the worktree's folder, or in one under it, without ever
 * entering it. The comparison is `isSameOrUnderPath` (case, NFC, separator boundary), on the path as recorded and on the real path
 * (`cwdMatchKey`): a folder picked through a symlink is spelled differently from what the backend reported.
 */
import { DEFAULT_VOLUMES_DIR, isAutofsPath } from '../../common/exclusions.js'
import { foldPath, isSameOrUnderPath } from '../../common/uri.js'
import { cwdMatchKey } from './cwd-match.js'

export interface FolderUser {
  readonly threadId: string
  readonly path: string
}

/** `/Volumes/<name>` (folded) of a path on an external or network volume. null for any other path. */
function volumeOf(path: string): string | null {
  const folded = foldPath(path)
  if (!folded.startsWith(`${foldPath(DEFAULT_VOLUMES_DIR)}/`)) return null
  return folded.split('/').slice(0, 3).join('/')
}

/** One finder per cleanup: it remembers the real paths, so asking again right before the removal is quick. */
export class WorktreeUserFinder {
  private readonly real = new Map<string, string>()

  /** `list` returns the folders of the conversations that are not deleted, except the one being cleaned up. */
  constructor(private readonly list: () => readonly FolderUser[]) {}

  /**
   * All the conversations working in one of `paths` (spellings of the same worktree) or below. It does not stop at the first one: each of them
   * gets a reference to the worktree, also one whose folder is spelled differently (code-review). **The answer is computed from a list read after the
   * last await**, so a conversation created while real paths were being resolved is not missed.
   *
   * One round resolves every folder not seen yet before the list is read and compared again. Doing that after each folder made the work grow
   * with the square of the number of conversations, on main's thread (review).
   */
  async usersOf(paths: readonly string[]): Promise<readonly string[]> {
    const targets = new Set(paths)
    for (const path of paths) targets.add(await this.realOf(path))
    const volumes = new Set([...targets].map(volumeOf))
    const inside = (path: string): boolean => [...targets].some((target) => isSameOrUnderPath(path, target))
    for (;;) {
      const users = this.list()
      const unseen = new Set(users.map((user) => user.path).filter((path) => this.mustResolve(path, volumes)))
      if (unseen.size === 0) {
        const found = users.filter((user) => inside(user.path) || inside(this.real.get(user.path) ?? user.path))
        return [...new Set(found.map((user) => user.threadId))]
      }
      // One at a time: a `realpath` on a server that does not answer must not take more than one of Node's few file system threads.
      for (const path of unseen) await this.realOf(path)
    }
  }

  /** A folder on another volume or an automounted place is not touched: it cannot be inside, and asking may hang. */
  private mustResolve(path: string, volumes: ReadonlySet<string | null>): boolean {
    if (this.real.has(path) || isAutofsPath(path)) return false
    const volume = volumeOf(path)
    return volume === null || volumes.has(volume)
  }

  private async realOf(path: string): Promise<string> {
    const known = this.real.get(path)
    if (known !== undefined) return known
    const real = await cwdMatchKey(path)
    this.real.set(path, real)
    return real
  }
}
