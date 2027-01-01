/**
 * The upper bound of a search term (TODO 1569). Applies to every search of the index: body, conversation, in-thread and file name, from the
 * screen and from the gateway. The index process applies it at the entry of each search; main applies it again to what the renderer and the
 * model sent. A longer term is cut, searched, and the result says so (`queryClipped`).
 *
 * Why: the word segmentation of Japanese grows with the square of the length (katakana: 1,000 characters 40 ms, 4,000 2 s, 8,000 29 s),
 * and every different word of a query costs one more look through its postings. In 200,000 chunks of this repository's text, 1,000 pasted
 * characters or 128 different common words took 0.2 s or less.
 */

import { isFilterWord } from './query-filter.js'

/** Characters: code points, counted after NFKC of each one (one character can become 18). A pasted paragraph of a few hundred characters passes. */
export const MAX_SEARCH_QUERY_CHARS = 1_000
/** Words separated by white space (Japanese without spaces is one word). An English sentence of several hundred characters passes. */
export const MAX_SEARCH_QUERY_WORDS = 128
/** The file filters (`ext:` / `name:` / `*.md`) have limits of their own, apart from the words to look for. */
export const MAX_SEARCH_FILTER_WORDS = 32
export const MAX_SEARCH_FILTER_CHARS = 500

/** Where a text without spaces can be cut without leaving half a word (the segmentation breaks there anyway). */
const BREAK = /[\s。、，．.,!?！？「」()（）]/u
/** How far back from the limit such a place is looked for. */
const BREAK_LOOKBACK = 200
const SPACE = /\s/u
const ASCII_ALNUM = /[A-Za-z0-9]/
const WORD = /[\p{L}\p{N}]/u

export interface ClippedQuery {
  readonly query: string
  readonly clipped: boolean
}

/**
 * Cuts `raw` to the limits above. A term within them comes back as typed. A longer one is put together again: the words to look for, cut,
 * and then the file filters, wherever they stood (losing `ext:md` from the end of a long term would bring back files that were ruled out).
 * A filter is kept whole or left out, never cut: half of one is another filter. Anything left out is said by `clipped`. Cutting the result
 * again changes nothing. The result is blank only for a blank term, or when there is nothing but filters too long to keep.
 */
export function clipSearchQuery(raw: string): ClippedQuery {
  const whole = clipText(raw)
  if (!whole.clipped) return whole
  const words: string[] = []
  let chars = -1
  const filters: string[] = []
  let filterChars = 0
  let dropped = false
  for (const [word] of raw.matchAll(/\S+/g)) {
    if (isFilterWord(word)) {
      const size = width(word, MAX_SEARCH_FILTER_CHARS - filterChars)
      if (filters.length < MAX_SEARCH_FILTER_WORDS && filterChars + size <= MAX_SEARCH_FILTER_CHARS) {
        filters.push(word)
        filterChars += size
      } else {
        dropped = true
      }
    } else if (chars <= MAX_SEARCH_QUERY_CHARS && words.length <= MAX_SEARCH_QUERY_WORDS) {
      // Collected until `clipText` is sure to see that it is over; after that only the filters matter.
      words.push(word)
      chars += 1 + width(word, MAX_SEARCH_QUERY_CHARS)
    }
  }
  const text = clipText(words.join(' '))
  // A cut can leave `*.md` out of `*.md)...`, which was a word to look for: it stays one (`.md`), not a filter.
  const kept = text.query.split(/(\s+)/).map((part) => (text.clipped && isFilterWord(part) ? part.slice(1) : part))
  return {
    query: [kept.join(''), ...filters].filter((part) => part !== '').join(' '),
    clipped: text.clipped || dropped
  }
}

/** The code points one character makes under NFKC. */
function folded(char: string): string {
  return char.charCodeAt(0) < 0x80 ? char : char.normalize('NFKC')
}

/** The size of `text` as the limits count it. Stops once it is past `max`. */
function width(text: string, max: number): number {
  let size = 0
  for (const char of text) {
    size += char.charCodeAt(0) < 0x80 ? 1 : Array.from(folded(char)).length
    if (size > max) break
  }
  return size
}

/** The limits of the words to look for. Takes time proportional to the limit, not to the length of `raw`. */
function clipText(raw: string): ClippedQuery {
  let chars = 0
  let words = 0
  let inWord = false
  let end = 0
  for (const char of raw) {
    for (const piece of folded(char)) {
      const space = SPACE.test(piece)
      if (!space && !inWord) words += 1
      inWord = !space
      chars += 1
    }
    if (words > MAX_SEARCH_QUERY_WORDS) return { query: raw.slice(0, end).trimEnd(), clipped: true }
    if (chars > MAX_SEARCH_QUERY_CHARS) return { query: trimHalfWord(raw.slice(0, end), char), clipped: true }
    end += char.length
  }
  return { query: raw, clipped: false }
}

/**
 * Drops the word that the cut went through: a half word is looked up as a whole one when there is no prefix match (the gateway) and finds
 * nothing. Text without any place to break (long Japanese without punctuation) is kept as it is.
 */
function trimHalfWord(head: string, next: string): string {
  if (BREAK.test(next)) return head.trimEnd()
  for (let i = head.length - 1; i > 0 && i >= head.length - BREAK_LOOKBACK; i -= 1) {
    if (!BREAK.test(head[i] as string)) continue
    const cut = head.slice(0, i).trimEnd()
    // Punctuation alone is not a term: nothing would be looked up.
    if (WORD.test(cut)) return cut
    break
  }
  if (!ASCII_ALNUM.test(next)) return head.trimEnd()
  let start = head.length
  while (start > 0 && ASCII_ALNUM.test(head[start - 1] as string)) start -= 1
  const cut = head.slice(0, start).trimEnd()
  return WORD.test(cut) ? cut : head
}
