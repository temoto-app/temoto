/**
 * Validation of a document's view position (TODO 1146, ARCHITECTURE 5.3 "viewer back / forward"). Both values reported by the viewer (a plugin, an untrusted iframe) and
 * values read back from the JSON kept in main are used only after passing through here. It depends on neither the DOM nor electron, so
 * the renderer, main and the plugins (bridge) import the same thing in three places.
 *
 * - The type is `ViewerScrollPosition` (`{ kind, value }`) of `shared/plugin.ts`.
 * - `line` / `page` are safe integers of 1 or more; `offset` is a finite number of 0 or more rounded to an integer; `time` is a finite number of
 *   0 or more (seconds, rounded to 0.1 s, at most `MAX_POSITION_TIME`). Anything else is null (discarded).
 * - The optional parts (TODO 1427 item 10): `x` like `offset`, `zoom` a finite number within `MIN_POSITION_ZOOM`..`MAX_POSITION_ZOOM`, `part` a
 *   safe integer within 1..`MAX_POSITION_PART`. An unreadable optional part is dropped on its own (the rest of the position stays).
 * - The position table (`ViewerPositionTable`) maps URI to position. Keys are limited to URIs of history steps (`prunePositions`).
 */
import type { ViewerScrollPosition, ViewerScrollPositionKind } from './plugin.js'

export const VIEWER_POSITION_KINDS: readonly ViewerScrollPositionKind[] = ['line', 'page', 'offset', 'time']

/** Upper bound of a `time` position (seconds; 1,000 hours). */
export const MAX_POSITION_TIME = 3_600_000
/** Bounds of the `zoom` part (the image viewer's own range is 0.05..64, `plugins/_shared/zoom.ts`). */
export const MIN_POSITION_ZOOM = 0.01
export const MAX_POSITION_ZOOM = 100
/** Upper bound of the `part` part (a sheet index). */
export const MAX_POSITION_PART = 10_000

/** URI -> view position. The keys are only URIs of history steps (others are dropped by `prunePositions`). */
export type ViewerPositionTable = Readonly<Record<string, ViewerScrollPosition>>

function isKind(value: unknown): value is ViewerScrollPositionKind {
  return typeof value === 'string' && (VIEWER_POSITION_KINDS as readonly string[]).includes(value)
}

function acceptOffset(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return rounded >= 0 && Number.isSafeInteger(rounded) ? rounded : null
}

/** The optional parts of a position (TODO 1427 item 10). Each unreadable one is dropped by itself. */
function acceptParts(raw: { x?: unknown; zoom?: unknown; part?: unknown }): { x?: number; zoom?: number; part?: number } {
  const out: { x?: number; zoom?: number; part?: number } = {}
  const x = raw.x === undefined ? null : acceptOffset(raw.x)
  if (x !== null) out.x = x
  const zoom = raw.zoom
  if (typeof zoom === 'number' && Number.isFinite(zoom) && zoom >= MIN_POSITION_ZOOM && zoom <= MAX_POSITION_ZOOM) {
    out.zoom = Math.round(zoom * 10_000) / 10_000
  }
  const part = raw.part
  if (typeof part === 'number' && Number.isSafeInteger(part) && part >= 1 && part <= MAX_POSITION_PART) out.part = part
  return out
}

/** Validate a view position. null if unreadable. */
export function acceptViewerPosition(raw: unknown): ViewerScrollPosition | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { kind, value } = raw as { kind?: unknown; value?: unknown }
  if (!isKind(kind) || typeof value !== 'number' || !Number.isFinite(value)) return null
  let accepted: number | null
  if (kind === 'offset') accepted = acceptOffset(value)
  else if (kind === 'time') {
    const tenths = Math.round(value * 10) / 10
    accepted = tenths >= 0 && tenths <= MAX_POSITION_TIME ? tenths : null
  } else accepted = Number.isSafeInteger(value) && value >= 1 ? value : null
  if (accepted === null) return null
  return { kind, value: accepted, ...acceptParts(raw as { x?: unknown; zoom?: unknown; part?: unknown }) }
}

export function samePosition(a: ViewerScrollPosition | undefined, b: ViewerScrollPosition | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.kind === b.kind &&
    a.value === b.value &&
    a.x === b.x &&
    a.zoom === b.zoom &&
    a.part === b.part
  )
}

/** Look up the URI's position in the table (own keys only; inherited keys such as `__proto__` are ignored). */
export function positionOf(table: ViewerPositionTable | undefined, uri: string): ViewerScrollPosition | undefined {
  if (table === undefined || !Object.prototype.hasOwnProperty.call(table, uri)) return undefined
  return table[uri]
}

/**
 * Narrow the table down to `uris` (URIs of history steps) and re-validate the values. undefined if no position remains
 * (an empty `positions` is not written into the saved form).
 */
export function prunePositions(
  table: unknown,
  uris: readonly string[]
): ViewerPositionTable | undefined {
  if (typeof table !== 'object' || table === null || Array.isArray(table)) return undefined
  // Keys are URIs (untrusted values can arrive). Write into a table with no prototype so that even `__proto__` becomes an own key.
  const out = Object.create(null) as Record<string, ViewerScrollPosition>
  let count = 0
  for (const uri of new Set(uris)) {
    if (!Object.prototype.hasOwnProperty.call(table, uri)) continue
    const position = acceptViewerPosition((table as Record<string, unknown>)[uri])
    if (position === null) continue
    out[uri] = position
    count += 1
  }
  return count === 0 ? undefined : out
}
