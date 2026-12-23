/**
 * The renderer side of English-letter input for the sidebar's search fields (TODO 463, ARCHITECTURE 4.5.11). It only tells main
 * **whether a search field in this window has focus** (`window.aios.input.asciiForSearch(focused)`). Whether to switch and
 * when to switch back (grace period, setting, whether it is macOS) is main's decision.
 *
 * - Target fields are decided by a marker (`ASCII_INPUT`, `@shared/ascii-input.js`). Instead of writing focus / blur per field, the
 *   document-wide `focusin` / `focusout` are watched in one place (`installAsciiInputTracker`, called once from `app-main.tsx`).
 * - When the window loses focus (another app / another window), it counts as having left the field. On return, the focused field is checked again.
 * - A field can vanish from the DOM while holding focus without a `focusout`, so on the next `focusin` / key / click
 *   `document.activeElement` is checked again.
 */
import { ASCII_INPUT_SELECTOR } from '@shared/ascii-input.js'

/** Whether it is a target field. */
export function isAsciiInputTarget(target: EventTarget | null): boolean {
  const element = target as { matches?: unknown } | null
  return typeof element?.matches === 'function' && (target as Element).matches(ASCII_INPUT_SELECTOR)
}

let installed = false

/**
 * Watches focus over the whole document. Call it once (later calls do nothing). The return value removes it (for tests).
 */
export function installAsciiInputTracker(
  send: (focused: boolean) => void,
  win: Window = window
): () => void {
  if (installed) return () => undefined
  installed = true
  const doc = win.document
  let reported = false
  /** Tells main only when it changed. */
  const report = (focused: boolean): void => {
    if (focused === reported) return
    reported = focused
    send(focused)
  }
  const recheck = (): void => {
    report(doc.hasFocus() && isAsciiInputTarget(doc.activeElement))
  }
  const onFocusIn = (event: FocusEvent): void => {
    report(isAsciiInputTarget(event.target))
  }
  const onFocusOut = (event: FocusEvent): void => {
    // Moving from field to field gives `focusin` right after `focusout` (main's grace period absorbs the flicker).
    if (isAsciiInputTarget(event.target)) report(false)
  }
  const onBlur = (): void => report(false)
  const onFocus = (): void => recheck()
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  doc.addEventListener('pointerdown', recheck, true)
  doc.addEventListener('keydown', recheck, true)
  win.addEventListener('blur', onBlur)
  win.addEventListener('focus', onFocus)
  return () => {
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onFocusOut, true)
    doc.removeEventListener('pointerdown', recheck, true)
    doc.removeEventListener('keydown', recheck, true)
    win.removeEventListener('blur', onBlur)
    win.removeEventListener('focus', onFocus)
    report(false)
    installed = false
  }
}
