/**
 * TODO 1427 item 10 (ARCHITECTURE 5.3.2): the display position of a Web page in the ViewerPane = its scroll. Pure on purpose (the host runs
 * the scripts in its isolated world, tests check the parts here).
 *
 * - **Read** after the person's own input in the page settles (`WEB_POSITION_REPORT_MS`), and at once before the page is left (another
 *   tab, the pane hidden, a navigation). The script returns `[location.href, scrollX, scrollY]`, and the result counts only when its URL is
 *   the page main last saw committed in that view: a position never goes to another page.
 * - **Restored** only on the same URL (owner decision 2026-12-18): the host scrolls when the view's committed URL equals the URL of the
 *   restore, after that page has finished loading, then once more after `WEB_RESTORE_RETRY_MS` for a page that lays out late, unless
 *   the person touched the page in between. Another URL is never scrolled (it opens at its top, as the page itself decides).
 * - Nothing the page provides is executed or kept; the only values taken from the page are two numbers and its own URL for the check.
 */
import type { ViewerScrollPosition } from '@shared/plugin.js'
import { acceptViewerPosition } from '@shared/viewer-position.js'

/** The wait after the person's last input in the page before its scroll is read (the bridge's plugins wait 200 ms + the host's 300 ms). */
export const WEB_POSITION_REPORT_MS = 400
/** How long a restore waits for its page to be committed and loaded. */
export const WEB_RESTORE_WAIT_MS = 15_000
/** The second application of a restore (a page whose height grows after `did-stop-loading`). */
export const WEB_RESTORE_RETRY_MS = 800

/** Fixed JS run in the app's isolated world (the DOM and the scroll are shared with the page; the page's script is not). */
export const PAGE_POSITION_SCRIPT = '[String(location.href), Math.round(scrollX), Math.round(scrollY)]'

/** The script that scrolls the page to `position` (validated integers only, so nothing from outside reaches the code). */
export function pageScrollScript(position: ViewerScrollPosition): string | null {
  const accepted = acceptViewerPosition(position)
  if (accepted === null || accepted.kind !== 'offset') return null
  return `void scrollTo(${accepted.x ?? 0}, ${accepted.value})`
}

/** The result of `PAGE_POSITION_SCRIPT`: the page's URL and its position, or null if unreadable. */
export function parsePagePosition(result: unknown): { readonly url: string; readonly position: ViewerScrollPosition } | null {
  if (!Array.isArray(result) || result.length !== 3) return null
  const [url, x, y] = result as unknown[]
  if (typeof url !== 'string' || url.length === 0 || typeof x !== 'number' || typeof y !== 'number') return null
  // Review R4: an elastic (rubber-band) scroll past the top reads as a negative amount; it is the top, not an unreadable position.
  const position = acceptViewerPosition({ kind: 'offset', value: Math.max(0, y), x: Math.max(0, x) })
  if (position === null) return null
  // A page at its left edge reports no `x` (the same shape the viewers use).
  return { url, position: position.x === 0 ? { kind: 'offset', value: position.value } : position }
}

/** Input events that do not move the page (pointer motion fires constantly and scrolls nothing). */
const NON_SCROLLING_INPUTS: ReadonlySet<string> = new Set(['mouseMove', 'mouseEnter', 'mouseLeave'])

/** Whether a person's `input-event` may have moved the page (a wheel, a key, a press on the scroll bar, a touch gesture). */
export function mayScrollPage(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  const type = (input as { type?: unknown }).type
  return typeof type === 'string' && !NON_SCROLLING_INPUTS.has(type)
}
