import type { JsonValue } from '../shared/agent.js'
import { PRE_REDACT_CHARS, redactHead, redactJson } from './redact.js'

/** Storage limit for one argument string. Write's content etc. are cut here (ARCHITECTURE 4.3.1). */
export const MAX_ARG_CHARS = 1000
/** Storage limit for one array (item count). */
export const MAX_ARG_ITEMS = 50

/** Whether it is a non-array object (shared with parse.ts). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reduces a value to something passable as JSON. Long strings and arrays are truncated (a mark is left in `truncated.hit`),
 * and cycles are not carried over. The `tool_use` arguments (parse.ts) and the `permission_request` input
 * (ThreadStore.toPersistable, migration 29) use the same rule (TODO 838).
 */
export function toJsonValue(value: unknown, truncated: { hit: boolean }): JsonValue {
  if (typeof value === 'string') {
    if (value.length > MAX_ARG_CHARS) {
      truncated.hit = true
      return `${value.slice(0, MAX_ARG_CHARS)}… (${value.length} chars)`
    }
    return value
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'boolean') return value
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) {
    if (value.length > MAX_ARG_ITEMS) truncated.hit = true
    return value.slice(0, MAX_ARG_ITEMS).map((item) => toJsonValue(item, truncated))
  }
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(value)) out[key] = toJsonValue(child, truncated)
    return out
  }
  return String(value)
}

/**
 * A pre-clip so that the redaction regexes do not run over a multi-MB `content` or an array of 10,000 elements (TODO 844), shared by the adapter
 * and `storedToolInput` (TODO 1571). It clips with room to spare, so the cut point has no effect on the final 1,000 characters / `maxItems` items
 * (a long string comes back masked, because only then is it known how much of it was needed: `redactHead`, TODO 1530). One character over the
 * limit is asked for, so that the cut that follows still sees a string that is too long.
 */
export function preClip(value: unknown, maxItems: number, depth = 0): unknown {
  if (typeof value === 'string') return value.length > PRE_REDACT_CHARS ? redactHead(value, MAX_ARG_CHARS + 1, PRE_REDACT_CHARS) : value
  if (depth > 32) return null
  if (Array.isArray(value)) return value.slice(0, maxItems).map((v) => preClip(v, maxItems, depth + 1))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) out[key] = preClip(child, maxItems, depth + 1)
    return out
  }
  return value
}

/** Puts the length of the original into the cut note of a string that `preClip` had shortened before the note was written. */
function noteOriginalLengths(original: unknown, cut: JsonValue): JsonValue {
  if (typeof original === 'string') {
    if (original.length <= PRE_REDACT_CHARS || typeof cut !== 'string' || cut.length <= MAX_ARG_CHARS) return cut
    return cut.replace(/\(\d+ chars\)$/, `(${original.length} chars)`)
  }
  if (Array.isArray(original) && Array.isArray(cut)) return cut.map((item, i) => noteOriginalLengths(original[i], item))
  if (isRecord(original) && isRecord(cut)) {
    const out: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(cut)) out[key] = noteOriginalLengths(original[key], child as JsonValue)
    return out
  }
  return cut
}

/**
 * The stored form of a `tool_use`'s arguments, shared by ThreadStore.toPersistable and migration 56: redacted first, then cut. Arguments the
 * adapter already cut (`alreadyCut`) are only redacted: cutting the length note again would change it (TODO 1531 / 1571).
 */
export function storedToolInput(input: JsonValue, alreadyCut: boolean): { input: JsonValue; truncated: boolean } {
  if (alreadyCut) return { input: redactJson(input).value, truncated: true }
  const clipped = { hit: false }
  // One item over the limit is kept, so that the cut still marks a longer array.
  const cut = toJsonValue(redactJson(preClip(input, MAX_ARG_ITEMS + 1)).value, clipped)
  return { input: noteOriginalLengths(input, cut), truncated: clipped.hit }
}

/** Whether the storage limits would cut something out of this value. */
export function exceedsStoredLimits(value: unknown): boolean {
  const clipped = { hit: false }
  toJsonValue(value, clipped)
  return clipped.hit
}

/** Clips an approval request's input for storage. The `truncated` mark is not used on approval rows, so it is discarded. */
export function clipPermissionInput(input: JsonValue): JsonValue {
  return toJsonValue(input, { hit: false })
}
