/** What was opened recently in a working folder (TODO 1485, ARCHITECTURE.md 5.2). */

/** Rows of the start screen's "recent" section. */
export const VIEWER_RECENTS_MAX = 10

export interface ViewerRecent {
  /** A file or an http(s) page. */
  readonly uri: string
  /** The file name, or the page title (the URL when it has none). */
  readonly name: string
  /** The folder (relative inside the working folder, empty for the folder itself), or the page's host. */
  readonly detail: string
}
