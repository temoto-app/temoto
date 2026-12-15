import { realpath } from 'node:fs/promises'
import { pathToUri, uriToPath } from '../../common/uri.js'
import type { FileEntry, FileSearchResult } from '@shared/types.js'

/**
 * TODO 1420: the index answers with real paths, so a scope given through a symlink (`/tmp/x` -> `/private/tmp/x`) came back under another
 * prefix and the renderer's "inside the folder" look dropped every row. The scope's real form, or null when it is the same / unresolvable.
 */
export async function realScopeUri(scopeUri: string): Promise<string | null> {
  try {
    const real = pathToUri(await realpath(uriToPath(scopeUri)))
    return withSlash(real) === withSlash(scopeUri) ? null : real
  } catch {
    return null
  }
}

const withSlash = (uri: string): string => (uri.endsWith('/') ? uri : `${uri}/`)

/** Rewrites the entries under `realUri` to be under `givenUri` (the form the caller asked with). Everything else is kept as is. */
export function remapScopedResult(result: FileSearchResult, realUri: string, givenUri: string): FileSearchResult {
  const from = withSlash(realUri)
  const to = withSlash(givenUri)
  const swap = (uri: string): string => (uri.startsWith(from) ? to + uri.slice(from.length) : uri === realUri ? givenUri : uri)
  const remap = (entry: FileEntry): FileEntry => ({
    ...entry,
    uri: swap(entry.uri),
    parentUri: entry.parentUri === null ? null : swap(entry.parentUri)
  })
  return { ...result, entries: result.entries.map(remap) }
}
