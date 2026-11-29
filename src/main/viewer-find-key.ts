/**
 * Cmd+F inside the `aios.html` Preview frame (TODO 1354, ARCHITECTURE 7.4.3). Pure functions independent of electron; `createWindow` in
 * `index.ts` connects them to the window's `before-input-event`.
 *
 * Preview draws the HTML in a nested `<iframe sandbox="">` inside the viewer's iframe: no script runs there, so once a click puts focus inside it,
 * the keys reach no keydown of the viewer (nor the bridge's capture, nor the host). main sees every key of the window before any frame does, so it
 * looks only at the viewer's find key, and only when the focused frame is such a nested document, and turns it into the `viewerFind` command for
 * that window (`MenuCommand`). Nothing from a renderer or a plugin is read: the decision uses the key event and the frame tree main owns.
 *
 * - The key is the viewer's own find key (`isFindKey` in `plugins/_shared/dom-find.ts`, CodeMirror's `Mod-f`): Cmd+F on mac, Ctrl+F elsewhere.
 *   On mac Ctrl+F stays what it is today (the host's body search takes it in the viewer's capture phase, TODO 1110; inside the nested frame it
 *   does nothing, as before).
 * - The frame: a `srcdoc` document whose parent is the `aios.html` viewer frame (`aios-plugin://aios.html/`), itself a child of the page. Only that
 *   viewer listens for `find` (`bridge.onFind`), so a nested document of any other viewer keeps its Cmd+F instead of having it eaten with nobody
 *   to open a box (review Y 1). Other frames keep their Cmd+F too (the viewer's own keydown, CodeMirror's search, the Web view's find - a
 *   separate webContents that never comes here).
 */

/** The fields of electron's `Input` that are looked at. */
export interface FindKeyInput {
  readonly type: string
  readonly key: string
  readonly meta: boolean
  readonly control: boolean
  readonly shift: boolean
  readonly alt: boolean
}

/** The fields of `WebFrameMain` that are looked at. */
export interface FrameLike {
  readonly url: string
  readonly parent: FrameLike | null
}

/** The viewer frame whose nested Preview document is handled (the only one that registers `bridge.onFind`). */
const HTML_VIEWER_PREFIX = 'aios-plugin://aios.html/'
const SRCDOC_URL = 'about:srcdoc'

/** Cmd+F (mac) / Ctrl+F (elsewhere) without Shift or Alt, on key down. */
export function isViewerFindInput(input: FindKeyInput, mac: boolean): boolean {
  if (input.type !== 'keyDown' || input.shift || input.alt) return false
  if (input.key.toLowerCase() !== 'f') return false
  return mac ? input.meta && !input.control : input.control && !input.meta
}

/** Whether `frame` is a `srcdoc` document directly inside the `aios.html` viewer frame, which is directly inside the page (the Preview). */
export function isViewerNestedFrame(frame: FrameLike | null): boolean {
  if (frame === null) return false
  if (frame.url !== SRCDOC_URL && !frame.url.startsWith(`${SRCDOC_URL}#`)) return false
  const parent = frame.parent
  if (parent === null || !parent.url.startsWith(HTML_VIEWER_PREFIX)) return false
  const page = parent.parent
  return page !== null && page.parent === null
}

/**
 * The whole decision for one key event. `focusedFrame` is read only after the key matched (it is a getter into the browser process).
 * A frame that went away while being read counts as "not ours".
 */
export function shouldForwardViewerFind(input: FindKeyInput, mac: boolean, focusedFrame: () => FrameLike | null): boolean {
  if (!isViewerFindInput(input, mac)) return false
  try {
    return isViewerNestedFrame(focusedFrame())
  } catch {
    return false
  }
}
