/**
 * The `viewerFind` command (TODO 1354): main caught Cmd+F inside a viewer's nested document (the `aios.html` Preview frame). The pane whose
 * viewer iframe holds the focus (the page's active element is that iframe while focus is anywhere inside it) forwards `find` to its viewer.
 * Other panes of the window ignore it.
 */
import type { ViewerHostMessage } from '@shared/plugin.js'

export function viewerFindMessageFor(
  active: Element | null,
  frame: HTMLIFrameElement | null,
  drawn: string | null
): Extract<ViewerHostMessage, { type: 'find' }> | null {
  if (frame === null || drawn === null || active !== frame) return null
  return { type: 'find', uri: drawn }
}
