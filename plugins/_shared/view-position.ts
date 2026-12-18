/**
 * The display position of the viewers that gained one in TODO 1427 item 10 (ARCHITECTURE 5.3.2): what each viewer reports with
 * `reportScrollPosition` and how it reads back what the host returns with `onRestorePosition`. The upper half is pure (tested by
 * `test/viewer-position-kinds.test.ts`); the lower half wires a scrolling element and a "restore when ready" slot.
 *
 * | viewer | position |
 * |---|---|
 * | `aios.image` | `offset` = the frame's vertical scroll, `x` = its horizontal scroll, `zoom` = the scale |
 * | `aios.video` (video and audio) | `time` = the playback time in seconds (restored paused: never plays by itself) |
 * | `aios.office` docx | `offset` = the document's vertical scroll |
 * | `aios.office` xlsx | `offset` / `x` = the sheet's scroll, `part` = the sheet (1-based) |
 * | `aios.zip` | `offset` = the list's vertical scroll |
 * | `aios.diff` (a `.diff` / `.patch` file) | `offset` = the patch's vertical scroll |
 *
 * A position of another unit (e.g. a `line` remembered while the file was shown by another viewer) is ignored: the viewer opens at its start.
 */
import type { ViewerScrollPosition } from '@shared/plugin.js'
import { acceptViewerPosition } from '@shared/viewer-position.js'
import type { ViewerBridge } from './bridge.js'

/** A scroll position (CSS px). */
export interface ScrollPoint {
  readonly top: number
  readonly left: number
}

/** The position of a scrolling element. `withX` adds the horizontal scroll (an image, a sheet). */
export function scrollPositionOf(point: ScrollPoint, withX = false): ViewerScrollPosition {
  const top = Math.max(0, Math.round(point.top))
  const left = Math.max(0, Math.round(point.left))
  return withX && left > 0 ? { kind: 'offset', value: top, x: left } : { kind: 'offset', value: top }
}

/** The scroll to restore from a position, or null if it is not a scroll position. A missing `x` is the left edge. */
export function scrollPointOf(raw: unknown): ScrollPoint | null {
  const position = acceptViewerPosition(raw)
  if (position === null || position.kind !== 'offset') return null
  return { top: position.value, left: position.x ?? 0 }
}

/** The image viewer's view: the scale and the frame's scroll. */
export interface ImageView extends ScrollPoint {
  readonly scale: number
}

export function imagePositionOf(view: ImageView): ViewerScrollPosition {
  return { ...scrollPositionOf(view, true), zoom: view.scale }
}

/** The image view to restore, or null. A position without `zoom` (e.g. a plain scroll) is not the image's and is ignored. */
export function imageViewOf(raw: unknown): ImageView | null {
  const position = acceptViewerPosition(raw)
  if (position === null || position.kind !== 'offset' || position.zoom === undefined) return null
  return { top: position.value, left: position.x ?? 0, scale: position.zoom }
}

export function timePositionOf(seconds: number): ViewerScrollPosition | null {
  return acceptViewerPosition({ kind: 'time', value: seconds })
}

/**
 * The playback time to restore, clamped to the media's duration (an unknown / infinite duration is not clamped). null if it is not a
 * time. A time at the very end goes back to 0 (nothing would be left to play).
 */
export function mediaTimeOf(raw: unknown, duration: number): number | null {
  const position = acceptViewerPosition(raw)
  if (position === null || position.kind !== 'time') return null
  if (!Number.isFinite(duration) || duration <= 0) return position.value
  return position.value >= duration ? 0 : position.value
}

/**
 * While playing, the time is reported only every this many seconds (a pause, a seek and the end report at once). Playback fires
 * `timeupdate` about 4 times a second; reporting each would write the history to main continuously (review R5: 30 s, each report is a
 * write to the encrypted DB).
 */
export const MEDIA_REPORT_STEP_S = 30

/** Whether a `timeupdate` at `now` should be reported, given the time last reported. */
export function shouldReportPlayback(lastReported: number | null, now: number): boolean {
  return lastReported === null || Math.abs(now - lastReported) >= MEDIA_REPORT_STEP_S
}

/** The workbook's view: the sheet (0-based here) and its scroll. */
export interface SheetView extends ScrollPoint {
  readonly sheet: number
}

export function sheetPositionOf(view: SheetView): ViewerScrollPosition {
  return { ...scrollPositionOf(view, true), part: view.sheet + 1 }
}

/**
 * The sheet view to restore, or null if it is not a sheet position. A sheet that no longer exists (the workbook lost sheets) goes to
 * the first sheet at the top.
 */
export function sheetViewOf(raw: unknown, sheetCount: number): SheetView | null {
  const position = acceptViewerPosition(raw)
  if (position === null || position.kind !== 'offset' || position.part === undefined) return null
  const sheet = position.part - 1
  if (sheet >= sheetCount) return { sheet: 0, top: 0, left: 0 }
  return { sheet, top: position.value, left: position.x ?? 0 }
}

// ---- DOM ----

/**
 * Reports `element`'s scroll for `uri` on every scroll (the bridge throttles). Returns the function that removes the listener.
 * Only the person's (or a restore's) scrolls are reported; a fresh element at the top reports nothing until it moves.
 */
export function reportScrollOf(
  bridge: Pick<ViewerBridge, 'reportScrollPosition'>,
  uri: () => string,
  element: HTMLElement,
  withX = false
): () => void {
  const onScroll = (): void => {
    const current = uri()
    if (current === '') return
    bridge.reportScrollPosition(current, scrollPositionOf({ top: element.scrollTop, left: element.scrollLeft }, withX))
  }
  element.addEventListener('scroll', onScroll, { passive: true })
  return () => element.removeEventListener('scroll', onScroll)
}

/**
 * A position from the host waiting for the contents to be ready (the restore arrives right after `resource`, before an async load has
 * drawn anything). `take` hands it over only for the same URI, once.
 */
export interface RestoreSlot {
  set(uri: string, position: ViewerScrollPosition): void
  take(uri: string): ViewerScrollPosition | null
  clear(): void
}

export function createRestoreSlot(): RestoreSlot {
  let held: { uri: string; position: ViewerScrollPosition } | null = null
  return {
    set(uri, position) {
      held = { uri, position }
    },
    take(uri) {
      const next = held
      held = null
      return next !== null && next.uri === uri ? next.position : null
    },
    clear() {
      held = null
    }
  }
}
