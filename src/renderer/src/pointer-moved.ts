/**
 * Whether the pointer itself moved, as opposed to something appearing or scrolling under a resting one (TODO 1533).
 *
 * A row that shows up under the pointer gets `mouseenter`, and a browser may also send a move at the same coordinates.
 * Taking either as a hover moves the keyboard cursor, so Enter would press whatever row happens to lie there (on the
 * approval card: "Always allow"). Screen coordinates do not change when the content scrolls or grows, so a move counts
 * only when they differ from the last move seen anywhere in the window. The very first move seen only records the place.
 *
 * The listener runs in the capture phase on `window`, before any element's handler, and remembers its verdict per event.
 */
let last: { readonly x: number; readonly y: number } | null = null
const moved = new WeakSet<Event>()

if (typeof window !== 'undefined') {
  window.addEventListener(
    'mousemove',
    (event) => {
      if (last !== null && (last.x !== event.screenX || last.y !== event.screenY)) moved.add(event)
      last = { x: event.screenX, y: event.screenY }
    },
    true
  )
}

export function pointerReallyMoved(event: MouseEvent): boolean {
  return moved.has(event)
}
