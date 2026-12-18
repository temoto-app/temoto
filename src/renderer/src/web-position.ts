/**
 * TODO 1427 item 10 (review R1 / R3, ARCHITECTURE 5.3.2): the renderer's half of a Web page's display position, kept outside the
 * `WebViewerPane` component so that a remount (the viewer folded and opened again) neither resends an old restore nor forgets whose page it was.
 *
 * - **A restore is sent once per instruction** (R1). The store's `viewerLine` stays until the next `select`, so a component-local "sent"
 *   mark resent it after a remount and scrolled a live page the person had read on. The nonces are window-wide and only grow, so the last
 *   one sent is enough.
 * - **A read belongs to the conversation the page was shown in** (R3). Main reads the scroll when a page is left (a conversation switch hides
 *   the pane), and that answer can arrive after the switch; it goes to the conversation that last showed the URL in this window, through the
 *   generation token of `recordViewerPosition` (not to whichever conversation is on screen when it arrives).
 */
import type { ViewerScrollPosition } from '@shared/plugin.js'
import type { ViewerRevealRequest } from './viewer-line.js'

let sentNonce = 0

/**
 * The restore to send to main for `uri` now, or null (no restore instruction, another URL, or already sent). Marks it sent.
 */
export function takeWebRestore(request: ViewerRevealRequest | null, uri: string): ViewerScrollPosition | null {
  if (request === null || !('position' in request) || request.uri !== uri) return null
  if (request.nonce <= sentNonce) return null
  sentNonce = request.nonce
  return request.position
}

/** URL -> the conversation that last showed it in this window (bounded, oldest dropped first). */
const shownIn = new Map<string, string>()
const SHOWN_LIMIT = 64

/** The page `url` is on screen in conversation `threadId`. */
export function noteWebShown(url: string, threadId: string): void {
  shownIn.delete(url)
  shownIn.set(url, threadId)
  if (shownIn.size > SHOWN_LIMIT) shownIn.delete(shownIn.keys().next().value as string)
}

/** The conversation whose history a position read for `url` goes to, or null when the page was never shown here. */
export function webPositionOwner(url: string): string | null {
  return shownIn.get(url) ?? null
}

/** For tests. */
export function resetWebPositionForTest(): void {
  sentNonce = 0
  shownIn.clear()
}
