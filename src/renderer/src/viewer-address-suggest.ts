/**
 * The completion drop-down of the file viewer's address bar (TODO 1298, ARCHITECTURE 5.2.1). Pure functions only
 * (`test/viewer-address-suggest.test.ts`); the lookup and the drawing are in `ViewerAddressBar.tsx`.
 *
 * - Two kinds of rows: **file names inside the conversation's working folder** (the same file-name search as ⌘P, scoped
 *   to the cwd with `fs.searchFiles(…, scopeUri)`, at most 8, folders left out because the viewer opens files), and
 *   **one "Search Google for …" row** (no results are fetched; choosing it opens the search page in a Web tab).
 * - No working folder (an old row, a conversation without one): only the Google row.
 * - **A complete URL or path (`https://…`, `~/…`, `/…`, `file:`) gets no drop-down**, so Enter keeps opening it directly.
 *   Neither does a refused scheme (`javascript:` …): Enter shows the reason as before.
 * - Usually nothing is highlighted: Enter opens what was typed, as before. ↑ / ↓ pick a row (wrapping through "none").
 *   **Exception (TODO 1362): when exactly one file row is offered, that row is highlighted so Enter opens it** (it is never
 *   opened by itself). `autoAddressCursor` / `effectiveAddressCursor`: the pick is derived, not stored, so it goes away when
 *   more rows come back, and it is not made while the rows still belong to older words. Once the user has moved the cursor
 *   (↑ / ↓ / hover) the automatic pick no longer applies, until the next keystroke.
 * - Nothing typed leaves the machine while typing: the file lookup is local, and Google sees the words only when its row
 *   is chosen.
 */
import type { FileEntry } from '@shared/types.js'
import { viewerAddressTarget } from '@shared/viewer-address.js'
import { googleSearchUrl } from '@shared/web-tabs.js'

/** At most this many file rows (owner decision 2026-11-22). The Google row comes on top of these. */
export const ADDRESS_FILE_LIMIT = 8

export type AddressSuggestion =
  | {
      readonly kind: 'file'
      readonly uri: string
      readonly name: string
      /** The path relative to the working folder (the parent folder part, shown dimly). */
      readonly path: string
    }
  | { readonly kind: 'google'; readonly query: string; readonly url: string }

/** The words to complete, or null when the drop-down should not open for this input. */
export function addressSuggestQuery(input: string | null): string | null {
  if (input === null) return null
  const text = input.trim()
  if (text === '') return null
  const target = viewerAddressTarget(text)
  if (target.kind === 'web' || target.kind === 'unsupported' || target.kind === 'none') return null
  if (target.kind === 'path' && (/^file:/i.test(text) || text.startsWith('~') || text.startsWith('/'))) return null
  return text
}

function withSlash(uri: string): string {
  return uri.endsWith('/') ? uri : `${uri}/`
}

/**
 * File rows from the scoped search's entries. Only files strictly inside `cwdUri` (the index process already scopes it;
 * this is the second look), folders dropped, the order kept, at most `limit`.
 */
export function addressFileRows(
  entries: readonly FileEntry[],
  cwdUri: string,
  limit: number = ADDRESS_FILE_LIMIT
): readonly AddressSuggestion[] {
  const prefix = withSlash(cwdUri)
  const rows: AddressSuggestion[] = []
  for (const entry of entries) {
    if (rows.length >= limit) break
    if (entry.isDirectory || !entry.uri.startsWith(prefix)) continue
    const relative = decodeSafe(entry.uri.slice(prefix.length))
    const cut = relative.lastIndexOf('/')
    rows.push({ kind: 'file', uri: entry.uri, name: entry.name, path: cut < 0 ? '' : relative.slice(0, cut) })
  }
  return rows
}

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** All rows of the drop-down: the file rows, then the Google row. */
export function addressSuggestions(query: string, files: readonly AddressSuggestion[]): readonly AddressSuggestion[] {
  return [...files, { kind: 'google', query, url: googleSearchUrl(query) }]
}

/** ↑ / ↓ in the drop-down. -1 is "nothing picked" (Enter opens what was typed); it sits between the last and the first row. */
export function moveAddressCursor(cursor: number, length: number, delta: 1 | -1): number {
  if (length <= 0) return -1
  const slots = length + 1
  const current = cursor < 0 || cursor >= length ? length : cursor
  const next = (current + delta + slots) % slots
  return next === length ? -1 : next
}

/** What was typed and the file shown, needed to tell whether Enter would already open something by itself. */
export interface AddressTyping {
  readonly typed: string
  /** The URI of the file in the viewer: the base `submit()` resolves a relative path against. */
  readonly baseUri: string
}

/**
 * Whether Enter on the typed text can resolve by itself (TODO 1362 review). `viewerAddressTarget` treats every one-word input as a path
 * (relative to the shown file's folder) or a host name (`example.com`), and the renderer cannot know whether it exists, so such input is
 * "resolvable". Only text with whitespace (`todo md`) is not a host name and is practically never a real file name.
 */
function resolvesByItself(typed: string): boolean {
  return !/\s/.test(typed.trim())
}

/** The URI that `submit()` would open for a relative one-word input (the shown file's folder is the base), or null. */
function submitUri(typed: string, baseUri: string): string | null {
  try {
    return decodeSafe(new URL(typed.trim(), baseUri).href)
  } catch {
    return null
  }
}

/**
 * The automatic pick (TODO 1362): the index of the only file row, or -1. `fresh` is false while the rows are still the answer to
 * older words (a lookup is in flight), so a stale single hit is never highlighted.
 *
 * The line (review of 1362): Enter must never open a different file than the typed text means. Input with whitespace cannot resolve by
 * itself, so the lone row is picked (`todo md` -> `TODO.md`, the original request). A one-word input (`todo.md`, `example.com`, `TODO`)
 * is picked only when the row is exactly the file `submit()` would open (the shown file's folder + the typed path); otherwise the
 * typed text keeps its meaning. A relative path that does not exist is not told apart from one that does (the renderer cannot
 * see the disk), so it also falls on the safe side: not picked.
 */
export function autoAddressCursor(
  suggestions: readonly AddressSuggestion[],
  fresh: boolean,
  typing?: AddressTyping
): number {
  if (!fresh) return -1
  const files = suggestions.filter((suggestion) => suggestion.kind === 'file')
  const only = files[0]
  if (files.length !== 1 || only === undefined || only.kind !== 'file') return -1
  if (typing !== undefined && resolvesByItself(typing.typed)) {
    if (submitUri(typing.typed, typing.baseUri) !== decodeSafe(only.uri)) return -1
  }
  return suggestions.indexOf(only)
}

/** The cursor the drop-down shows: the user's once they moved it, otherwise the automatic pick. Out-of-range = -1. */
export function effectiveAddressCursor(
  state: { readonly cursor: number; readonly moved: boolean },
  suggestions: readonly AddressSuggestion[],
  fresh: boolean,
  typing?: AddressTyping
): number {
  if (!state.moved) return autoAddressCursor(suggestions, fresh, typing)
  return state.cursor >= 0 && state.cursor < suggestions.length ? state.cursor : -1
}
