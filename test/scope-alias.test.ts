import { mkdtempSync, mkdirSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { realScopeUri, remapScopedResult } from '../src/main/fs/scope-alias.js'
import { pathToUri } from '../src/common/uri.js'
import type { FileEntry, FileSearchResult } from '../src/shared/types.js'

const entry = (uri: string, parentUri: string | null): FileEntry =>
  ({ uri, parentUri, name: 'a.txt', isDirectory: false, size: 0, mtimeMs: 0, ext: 'txt' }) as FileEntry

describe('scope alias (TODO 1420)', () => {
  it('maps a symlinked scope to its real form and back', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'scope-')))
    mkdirSync(join(base, 'real', 'sub'), { recursive: true })
    symlinkSync(join(base, 'real'), join(base, 'link'))
    const given = pathToUri(join(base, 'link'))
    const real = await realScopeUri(given)
    expect(real).toBe(pathToUri(join(base, 'real')))
    const result = {
      entries: [entry(`${real}/sub/a.txt`, `${real}/sub`), entry('file:///elsewhere/b.txt', 'file:///elsewhere')],
      total: 2,
      truncated: false,
      scanTruncated: false,
      cwd: null
    } as unknown as FileSearchResult
    const mapped = remapScopedResult(result, real!, given)
    expect(mapped.entries[0]!.uri).toBe(`${given}/sub/a.txt`)
    expect(mapped.entries[0]!.parentUri).toBe(`${given}/sub`)
    expect(mapped.entries[1]!.uri).toBe('file:///elsewhere/b.txt')
  })
  it('is null for a plain folder and for one that does not exist', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'scope-')))
    expect(await realScopeUri(pathToUri(base))).toBeNull()
    expect(await realScopeUri(pathToUri(join(base, 'nope')))).toBeNull()
  })
})
