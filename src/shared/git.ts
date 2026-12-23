/**
 * The git summary shown in the BottomBar (ARCHITECTURE.md 5.6, TODO 51), and the changed files the viewer's start screen
 * lists (5.2, TODO 1485).
 *
 * main's `GitStatusReader` builds both from one `git status --porcelain=v2 -z --branch`.
 * Files are given as URIs; the only path text is the one relative to the repository's top folder, for display.
 * The cases that "should be hidden" (not under git, no `git`, timeout, no cwd) arrive as
 * `null` rather than this type. The renderer does not distinguish the reasons.
 */
import type { DiffPayload } from './plugin.js'

export interface GitStatus {
  /** The branch name. If detached, a short commit id (7 digits). */
  readonly branch: string
  /** `HEAD` does not point to a branch (detached HEAD). */
  readonly detached: boolean
  /** Whether there is an upstream (`branch.upstream`). If not, ahead / behind stay 0. */
  readonly hasUpstream: boolean
  readonly ahead: number
  readonly behind: number
  /** Tracked entries with changes (the sum of ordinary / renamed / unmerged). */
  readonly changed: number
  /** Untracked entries. */
  readonly untracked: number
  /** The first `GIT_CHANGED_FILES_MAX` changed files (tracked ones first, then untracked). What an exclusion rule covers is left out.
   * Empty unless asked for. */
  readonly files: readonly GitChangedFile[]
  /** Changed entries after the last one looked at for `files` (the "N more" line). */
  readonly moreFiles: number
}

/** How many changed files the summary carries. */
export const GIT_CHANGED_FILES_MAX = 10

export type GitFileChange = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict'

/** One changed file of the working folder's repository (TODO 1485). */
export interface GitChangedFile {
  readonly uri: string
  /** Relative to the repository's top folder, `/` separated, without a trailing `/`. For display only. */
  readonly path: string
  readonly change: GitFileChange
  /** An untracked folder: git reports it as one entry without looking inside. */
  readonly isDirectory: boolean
  /** Where a renamed file was in `HEAD`. */
  readonly oldUri?: string
}

/** What the renderer asks to compare: a changed file's `HEAD` version against the working copy. main re-validates both URIs. */
export interface GitDiffRequest {
  readonly uri: string
  readonly oldUri?: string
}

export type GitDiffFailure = 'denied' | 'gone' | 'binary' | 'too-large' | 'error'

export type GitChangedDiff =
  | { readonly ok: true; readonly diff: DiffPayload }
  | { readonly ok: false; readonly reason: GitDiffFailure }
