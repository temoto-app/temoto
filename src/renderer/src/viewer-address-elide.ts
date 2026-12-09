/**
 * Display-only shortening of a long path in the viewer's address bar (TODO 1402). When the path does not fit the field, the
 * file name at the end is what must stay readable, so the start is dropped and replaced by `…` (the owner's decision).
 * What is typed or selected is never touched: the caller shows the full text while the field has focus.
 */

/** The mark that stands for the dropped start. */
export const ADDRESS_ELLIPSIS = '…'

/** Splits into user-perceived characters (a ZWJ emoji or a base + combining mark stays whole); falls back to code points. */
function graphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment)
  }
  return Array.from(text)
}

/**
 * `text` as it is when `fits` accepts it; otherwise `…` + the longest tail of `text` that still fits (at least one character,
 * even if that one does not fit). `fits` must be monotonic (a shorter tail never fits worse). Counts by grapheme, so a
 * surrogate pair, a ZWJ emoji sequence or a combining mark is never cut apart; full-width characters are the caller's `fits` business (it measures).
 */
export function elideAddressHead(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text
  const chars = graphemes(text)
  const tail = (keep: number): string => ADDRESS_ELLIPSIS + chars.slice(chars.length - keep).join('')
  let lo = 1
  let hi = chars.length - 1
  // Invariant: `lo` is the answer when nothing larger fits (the minimum is kept without a check).
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(tail(mid))) lo = mid
    else hi = mid - 1
  }
  return chars.length <= 1 ? text : tail(lo)
}
