/**
 * What was opened recently in a working folder, for the viewer's start screen (TODO 1485, ARCHITECTURE.md 5.2).
 *
 * There is no reporting channel of its own: the renderer already sends each conversation's back / forward list (`viewer-history.ts`), which
 * holds everything a person or the AI showed. `recentChange` reads from two successive lists what was opened. The rows are kept apart from
 * that list because closing a view removes its steps, and what was closed is just what the start screen is for.
 *
 * What is listed is checked when it is read: an excluded, deleted or unreachable file does not appear, and its row stays (a volume that is
 * not mounted now comes back).
 */
import { basename, dirname, relative } from 'node:path'
import { START_PAGE_URI, type ViewerHistorySnapshot } from '@shared/viewer-history.js'
import { VIEWER_RECENTS_MAX, type ViewerRecent } from '@shared/viewer-recents.js'
import { webHostOf } from '@shared/web-view.js'
import { isSameOrUnderPath, uriToPath } from '../../common/uri.js'
import type { FsAccess } from '../fs/access.js'
import type { ThreadStore } from './store.js'

/** Rows kept per conversation. */
export const RECENTS_PER_THREAD = 20
/** Views noted from one save: the AI may show several files within the 300 ms the renderer coalesces. */
const MAX_OPENED_AT_ONCE = 10
/** Rows looked at for one list, so that a few gone files do not leave it short. */
const MAX_CANDIDATES = 40

export interface RecentChange {
  /** Opened, oldest first. */
  readonly opened: readonly string[]
  /** Its place in the list was taken over (a redirect, or a run of arrow keys in the tree), so it was not really opened. */
  readonly replaced: string | null
}

/** What was opened between two saved lists of one conversation. A scroll report or a close opens nothing. */
export function recentChange(previous: ViewerHistorySnapshot | null, next: ViewerHistorySnapshot): RecentChange {
  const before = previous?.entries.map((entry) => entry.uri) ?? []
  const after = next.entries.map((entry) => entry.uri)
  const current = after[next.index]
  const wasCurrent = previous === null ? undefined : before[previous.index]
  const known = new Set(before)
  const opened = [...new Set(after)].filter((uri) => !known.has(uri) && uri !== current)
  if (current !== undefined && current !== wasCurrent) {
    // Falling back to an older view because the one in front was closed is not opening it.
    const closed = known.has(current) && wasCurrent !== undefined && !after.includes(wasCurrent)
    if (!closed) opened.push(current)
  }
  const tookOver =
    wasCurrent !== undefined &&
    current !== undefined &&
    !known.has(current) &&
    !after.includes(wasCurrent) &&
    before.length === after.length &&
    previous?.index === next.index &&
    after.every((uri, i) => i === next.index || uri === before[i])
  // The start page (TODO 1521) is nothing that was opened.
  return { opened: opened.filter((uri) => uri !== START_PAGE_URI).slice(-MAX_OPENED_AT_ONCE), replaced: tookOver ? wasCurrent : null }
}

export interface ViewerRecentsDeps {
  readonly store: Pick<ThreadStore, 'getThread' | 'viewerRecentsOf'>
  readonly fs: Pick<FsAccess, 'allowedInTime'>
  readonly home: string
}

export class ViewerRecents {
  constructor(private readonly deps: ViewerRecentsDeps) {}

  /** What the conversations in this one's working folder showed, newest first. Opens nothing. */
  async list(threadId: string): Promise<readonly ViewerRecent[]> {
    const thread = this.deps.store.getThread(threadId)
    if (thread === null) return []
    const cwd = uriToPath(thread.cwdUri)
    const out: ViewerRecent[] = []
    for (const { uri, title } of this.deps.store.viewerRecentsOf(cwd, MAX_CANDIDATES)) {
      if (out.length >= VIEWER_RECENTS_MAX) break
      if (!uri.startsWith('file:')) {
        const host = webHostOf(uri) ?? ''
        out.push({ uri, name: title === null || title === '' ? uri : title, detail: host })
        continue
      }
      const found = await this.deps.fs.allowedInTime(uri, false, 'read')
      if (found?.kind === 'file') out.push({ uri, name: basename(found.path), detail: this.folderLabel(dirname(found.path), cwd) })
    }
    return out
  }

  private folderLabel(folder: string, cwd: string): string {
    if (isSameOrUnderPath(folder, cwd)) return relative(cwd, folder)
    return isSameOrUnderPath(folder, this.deps.home) ? `~/${relative(this.deps.home, folder)}` : folder
  }
}
