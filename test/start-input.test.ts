/**
 * TODO 1520: what the text in the start screen's input means, the order of its candidates and what Enter opens. Pure functions; the lookups and
 * the keys are in `start-screen-dom.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { moveStartCursor, START_FILE_LIMIT, START_TEXT_LIMIT, startFiles, startIntent, startPlan, startRowKey, startTexts, type StartFile, type StartText } from '../src/renderer/src/start-input.js'
import type { SearchResponse } from '../src/shared/search.js'
import type { FileSearchResult } from '../src/shared/types.js'
import { googleSearchUrl } from '../src/shared/web-tabs.js'

const file = (path: string, inCwd = false): StartFile => ({ uri: `file://${path}`, name: path.slice(path.lastIndexOf('/') + 1), inCwd })
const text = (path: string): StartText => ({ uri: `file://${path}`, name: path.slice(path.lastIndexOf('/') + 1), snippet: '', query: 'q' })
const plan = (input: string, files: readonly StartFile[] = [], texts: readonly StartText[] = []): { keys: string[]; enter: string | null } => {
  const { rows, defaultKey } = startPlan(startIntent(input), files, texts)
  return { keys: rows.map(startRowKey), enter: defaultKey }
}

describe('startIntent', () => {
  it('a full URL, localhost and an IP address are complete, and so are absolute paths', () => {
    expect(startIntent(' https://example.com/a ')).toMatchObject({ kind: 'url', url: 'https://example.com/a' })
    expect(startIntent('localhost:3000')).toMatchObject({ kind: 'url', url: 'http://localhost:3000' })
    expect(startIntent('192.168.1.10')).toMatchObject({ kind: 'url', url: 'https://192.168.1.10' })
    for (const path of ['~/a b.md', '/etc/hosts', 'file:///tmp/a.md']) expect(startIntent(path), path).toEqual({ kind: 'path', query: path })
  })

  it('a domain, and a one-label host with a port or a path, open as a URL first', () => {
    for (const [input, url] of [
      ['example.com', 'https://example.com'],
      ['docs.example.co.jp/guide', 'https://docs.example.co.jp/guide'],
      ['intranet:8080', 'https://intranet:8080'],
      ['intranet/wiki', 'https://intranet/wiki']
    ]) {
      expect(startIntent(input!), input).toEqual({ kind: 'words', query: input, url, urlFirst: true })
    }
  })

  it('a name that ends like a file is looked up first, and its URL is only offered', () => {
    for (const name of ['readme.md', 'src/main.ts']) expect(startIntent(name), name).toEqual({ kind: 'words', query: name, url: `https://${name}`, urlFirst: false })
  })

  it('anything else is words, also a sentence with a colon', () => {
    for (const words of ['hello', 'two words', 'TypeError: cannot read', 'std::vector', 'v1.2.3', '日本語']) {
      expect(startIntent(words), words).toEqual({ kind: 'words', query: words, url: null, urlFirst: false })
    }
  })

  it('other schemes are refused; nothing typed is nothing', () => {
    for (const bad of ['javascript:alert(1)', 'mailto:a@b.example', 'https://']) expect(startIntent(bad).kind, bad).toBe('refused')
    expect(startIntent('  ')).toEqual({ kind: 'none' })
  })
})

describe('startPlan', () => {
  it('files, then contents, then the Web search, which is always last; Enter opens the first file', () => {
    expect(plan('note', [file('/a/note.md'), file('/b/note.ts')], [text('/c/x.txt')])).toEqual({
      keys: ['file:file:///a/note.md', 'file:file:///b/note.ts', 'text:file:///c/x.txt', 'web'],
      enter: 'file:file:///a/note.md'
    })
    for (const input of ['note', 'https://a.example', '/etc/hosts', 'example.com', 'javascript:x', 'readme.md']) expect(plan(input).keys.at(-1), input).toBe('web')
  })

  it('without a file Enter searches the Web, also when something was found in the contents', () => {
    expect(plan('note')).toEqual({ keys: ['web'], enter: 'web' })
    expect(plan('note', [], [text('/c/x.txt')]).enter).toBe('web')
    expect(startPlan(startIntent('a b'), [], []).rows).toEqual([{ kind: 'web', query: 'a b', url: googleSearchUrl('a b') }])
  })

  it('after a failed file-name lookup the Web search is not the default, and an address still is (TODO 1525)', () => {
    const failed = (input: string): string | null => startPlan(startIntent(input), [], [], true).defaultKey
    expect(failed('a b')).toBeNull()
    expect(failed('readme.md')).toBeNull()
    expect(startPlan(startIntent('a b'), [], [], true).rows.map(startRowKey)).toEqual(['web'])
    expect(failed('example.com')).toBe('url')
    expect(failed('localhost:3000')).toBe('url')
  })

  it('a file-like name: the file, then the URL; without a file it is searched, never connected to', () => {
    expect(plan('readme.md', [file('/a/README.md')])).toEqual({ keys: ['file:file:///a/README.md', 'url', 'web'], enter: 'file:file:///a/README.md' })
    expect(plan('readme.md')).toEqual({ keys: ['url', 'web'], enter: 'web' })
  })

  it('a domain opens as a URL unless the working folder has exactly that file', () => {
    expect(plan('example.com')).toEqual({ keys: ['url', 'web'], enter: 'url' })
    expect(plan('example.com', [file('/r/www.example.com', true), file('/lib/example.com')]).enter).toBe('url')
    expect(plan('Example.com', [file('/r/www.example.com', true), file('/r/example.com', true)])).toEqual({
      keys: ['file:file:///r/example.com', 'url', 'file:file:///r/www.example.com', 'web'],
      enter: 'file:file:///r/example.com'
    })
    expect(plan('docs/a', [file('/r/docs/a', true)]).enter).toBe('file:file:///r/docs/a')
  })

  it('a complete URL or path is the default; refused text has none', () => {
    expect(plan('https://a.example/')).toEqual({ keys: ['url', 'web'], enter: 'url' })
    expect(plan('~/a.md')).toEqual({ keys: ['path', 'web'], enter: 'path' })
    expect(plan('javascript:x')).toEqual({ keys: ['web'], enter: null })
    expect(plan('')).toEqual({ keys: [], enter: null })
  })

  it('both kinds are capped, and a file already listed by name is not repeated', () => {
    const files = Array.from({ length: 20 }, (_, i) => file(`/a/note${i}`))
    const texts = [text('/a/note0'), ...Array.from({ length: 20 }, (_, i) => text(`/t/${i}`))]
    const { keys } = plan('note', files, texts)
    expect(keys.filter((key) => key.startsWith('file:'))).toHaveLength(START_FILE_LIMIT)
    expect(keys.filter((key) => key.startsWith('text:'))).toHaveLength(START_TEXT_LIMIT)
    expect(keys).not.toContain('text:file:///a/note0')
  })
})

describe('the answers of the index', () => {
  it('the working folder comes first; folders, other kinds of URI and repeated files are left out', () => {
    const entry = (name: string, isDirectory = false): object => ({ uri: `file:///x/${name}`, name, isDirectory })
    const names = { entries: [entry('b'), entry('dir', true)], cwd: { entries: [entry('a')] } } as unknown as FileSearchResult
    expect(startFiles(names).map((f) => [f.name, f.inCwd])).toEqual([['a', true], ['b', false]])
    const hit = (uri: string, page?: number): object => ({ uri, title: uri.slice(-1), snippet: 'x\n  y', ...(page === undefined ? {} : { page }) })
    const found = { hits: [hit('file:///a'), hit('thread://t/1'), hit('file:///b')], cwd: { hits: [hit('file:///a', 3)] } } as unknown as SearchResponse
    expect(startTexts(found, 'q')).toEqual([
      { uri: 'file:///a', name: 'a', snippet: 'x y', query: 'q', page: 3 },
      { uri: 'file:///b', name: 'b', snippet: 'x y', query: 'q' }
    ])
  })
})

describe('moveStartCursor', () => {
  it('wraps at both ends; from no row it enters at the near end', () => {
    const { rows } = startPlan(startIntent('n'), [file('/a'), file('/b')], [])
    expect(moveStartCursor(rows, 'file:file:///a', 1)).toBe('file:file:///b')
    expect(moveStartCursor(rows, 'web', 1)).toBe('file:file:///a')
    expect(moveStartCursor(rows, 'file:file:///a', -1)).toBe('web')
    expect(moveStartCursor(rows, null, 1)).toBe('file:file:///a')
    expect(moveStartCursor(rows, null, -1)).toBe('web')
    expect(moveStartCursor([], null, 1)).toBeNull()
  })
})
