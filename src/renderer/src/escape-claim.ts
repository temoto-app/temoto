/**
 * TODO 1359 review: marks an Esc keydown as used by a part of the window (a band, a popup, a dialog) without changing what the key
 * does otherwise. `preventDefault` would also cancel the browser's own default (an `<input type="search">` clearing itself) for a
 * listener that never meant to, so the parts that close on a window-level Esc claim it here instead. The maximized viewer's Esc
 * (`viewerMaximize.ts`) decides after the whole dispatch and gives way to a claimed or prevented key, whatever order the listeners ran in.
 */
const claimed = new WeakSet<Event>()

export function claimEscape(event: Event): void {
  claimed.add(event)
}

/** Whether a part of the window already used this key: prevented, or claimed with `claimEscape`. */
export function escapeUsed(event: Event): boolean {
  return event.defaultPrevented || claimed.has(event)
}
