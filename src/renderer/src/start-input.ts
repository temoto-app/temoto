/**
 * The start screen's one-line input (TODO 1520, ARCHITECTURE.md 5.2). Pure functions only (`test/start-input.test.ts`); the lookups are in
 * `useStartLookups.ts` and the drawing in `components/StartInput.tsx`.
 *
 * URL or words is decided by the address bars' own functions (`viewerAddressTarget` of the file viewer's, `normalizeAddress` of the Web
 * pane's); nothing about hosts or schemes is judged here a second time. Where the two differ (a name that may be a file as well), the
 * file side goes first and the URL is offered as a row.
 */
import type { SearchResponse } from '@shared/search.js'
import type { FileSearchResult } from '@shared/types.js'
import { looksLikeFileName, viewerAddressTarget } from '@shared/viewer-address.js'
import { googleSearchUrl, normalizeAddress } from '@shared/web-tabs.js'
import { addressSuggestQuery } from './viewer-address-suggest.js'

/** At most this many file-name rows (the same as the address bar's list). */
export const START_FILE_LIMIT = 8
/** At most this many rows found in the contents. */
export const START_TEXT_LIMIT = 5

export type StartIntent =
  | { readonly kind: 'none' }
  /** A scheme that is not opened, or a broken URL. */
  | { readonly kind: 'refused'; readonly query: string }
  /** These two are complete: they open as typed and nothing is looked up. */
  | { readonly kind: 'url'; readonly query: string; readonly url: string }
  | { readonly kind: 'path'; readonly query: string }
  /**
   * Looked up in the index. `url` is what the text is as a URL (null = it cannot be one). `urlFirst`: it has the shape of an address, so
   * it opens as one unless the working folder has exactly that file.
   */
  | { readonly kind: 'words'; readonly query: string; readonly url: string | null; readonly urlFirst: boolean }

export function startIntent(input: string): StartIntent {
  const query = input.trim()
  const target = viewerAddressTarget(query)
  if (target.kind === 'none') return { kind: 'none' }
  if (target.kind === 'web') return { kind: 'url', query, url: target.url }
  if (target.kind === 'hostOrPath') return { kind: 'words', query, url: target.url, urlFirst: true }
  if (target.kind === 'path' && addressSuggestQuery(query) === null) return { kind: 'path', query }
  const web = normalizeAddress(query)
  // A sentence with a colon (`TypeError: cannot read`) is refused by the file viewer's bar but is words for the Web pane's.
  if (target.kind === 'unsupported' && web === null) return { kind: 'refused', query }
  const url = web === googleSearchUrl(query) ? null : web
  // What is left as a URL is a name ending like a file (`readme.md`), which never goes to the Web by itself (TODO 995), or a one-label
  // host with a port or a path (`intranet:8080`, `intranet/wiki`).
  const [address = ''] = query.split(/[?#]/, 1)
  const urlFirst = url !== null && !(address.split('/', 1)[0] ?? '').includes('.') && !looksLikeFileName(address.slice(address.lastIndexOf('/') + 1))
  return { kind: 'words', query, url, urlFirst }
}

export interface StartFile {
  readonly uri: string
  readonly name: string
  readonly inCwd: boolean
}
export interface StartText {
  readonly uri: string
  readonly name: string
  readonly snippet: string
  /** The words it was found by: they are highlighted when it opens. */
  readonly query: string
  readonly page?: number
}

export type StartRow =
  | { readonly kind: 'file'; readonly file: StartFile }
  | { readonly kind: 'text'; readonly text: StartText }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'path'; readonly href: string }
  | { readonly kind: 'web'; readonly query: string; readonly url: string }

/** What identifies a row while the list changes around it. */
export function startRowKey(row: StartRow): string {
  if (row.kind === 'file') return `file:${row.file.uri}`
  if (row.kind === 'text') return `text:${row.text.uri}`
  return row.kind
}

/** Files of the working folder first, then the rest, each in the index's order. Folders are left out (the viewer opens files). */
export function startFiles(result: FileSearchResult): readonly StartFile[] {
  const pick = (entries: FileSearchResult['entries'], inCwd: boolean): StartFile[] =>
    entries.filter((entry) => !entry.isDirectory).map(({ uri, name }) => ({ uri, name, inCwd }))
  return [...pick(result.cwd?.entries ?? [], true), ...pick(result.entries, false)]
}

/** One row per file, the working folder's first. */
export function startTexts(result: SearchResponse, query: string): readonly StartText[] {
  const seen = new Set<string>()
  const rows: StartText[] = []
  for (const hit of [...(result.cwd?.hits ?? []), ...result.hits]) {
    if (!hit.uri.startsWith('file:') || seen.has(hit.uri)) continue
    seen.add(hit.uri)
    rows.push({
      uri: hit.uri,
      name: hit.title,
      snippet: hit.snippet.replace(/\s+/g, ' ').trim(),
      query,
      ...(hit.page === undefined ? {} : { page: hit.page })
    })
  }
  return rows
}

function fold(text: string): string {
  return text.normalize('NFC').toLowerCase()
}

/** Whether the file is what was typed, as a name or as the end of its path. */
function isTyped(file: StartFile, query: string): boolean {
  let path = file.uri
  try {
    path = decodeURIComponent(file.uri)
  } catch {
    // A malformed escape: compared as it is.
  }
  return fold(path).endsWith(`/${fold(query)}`)
}

export interface StartPlan {
  readonly rows: readonly StartRow[]
  /** The row Enter opens when the person has not moved (null = none: the text is refused, or the files could not be looked for). */
  readonly defaultKey: string | null
}

/**
 * The rows and Enter's default (owner decision 2026-12-27: the first file, else the Web search). The Web search is always the last row.
 * A match in the contents is never the default: common words are found in some file nearly always, and the Web search would be unreachable.
 * While the file-name lookup of these words has failed (`lookupFailed`) the Web search is not the default either (TODO 1525, owner decision
 * 2026-12-27): words are not sent to the Web without having looked for the file. The row stays, to be chosen by the person. Text that
 * opens as an address does not depend on the lookup.
 */
export function startPlan(intent: StartIntent, files: readonly StartFile[], texts: readonly StartText[], lookupFailed = false): StartPlan {
  if (intent.kind === 'none') return { rows: [], defaultKey: null }
  const web: StartRow = { kind: 'web', query: intent.query, url: googleSearchUrl(intent.query) }
  if (intent.kind === 'refused') return { rows: [web], defaultKey: null }
  if (intent.kind === 'url') return { rows: [{ kind: 'url', url: intent.url }, web], defaultKey: 'url' }
  if (intent.kind === 'path') return { rows: [{ kind: 'path', href: intent.query }, web], defaultKey: 'path' }

  // An address must not open a file that only contains it (`example.com` in `www.example.com.pem`), nor one from anywhere on the machine.
  const typed = intent.urlFirst ? files.find((file) => file.inCwd && isTyped(file, intent.query)) : undefined
  const ordered = typed === undefined ? files : [typed, ...files.filter((file) => file !== typed)]
  const fileRows = ordered.slice(0, START_FILE_LIMIT).map((file): StartRow => ({ kind: 'file', file }))
  const urlRows: readonly StartRow[] = intent.url === null ? [] : [{ kind: 'url', url: intent.url }]
  const urlAt = !intent.urlFirst ? fileRows.length : typed === undefined ? 0 : 1
  const shown = new Set(ordered.slice(0, START_FILE_LIMIT).map((file) => file.uri))
  const textRows = texts
    .filter((text) => !shown.has(text.uri))
    .slice(0, START_TEXT_LIMIT)
    .map((text): StartRow => ({ kind: 'text', text }))
  const rows = [...fileRows.slice(0, urlAt), ...urlRows, ...fileRows.slice(urlAt), ...textRows, web]
  const first = rows[0]
  if (first !== undefined && (first.kind === 'file' || (first.kind === 'url' && intent.urlFirst))) return { rows, defaultKey: startRowKey(first) }
  return { rows, defaultKey: lookupFailed ? null : 'web' }
}

/** ↑ / ↓ from the row `key` (null = no row), wrapping at both ends. */
export function moveStartCursor(rows: readonly StartRow[], key: string | null, delta: 1 | -1): string | null {
  const at = rows.findIndex((row) => startRowKey(row) === key)
  const next = rows[at < 0 ? (delta === 1 ? 0 : rows.length - 1) : (at + delta + rows.length) % rows.length]
  return next === undefined ? null : startRowKey(next)
}
