// @vitest-environment jsdom
/**
 * The scope toggle of the three search boxes (owner decision 2026-12-31): "this working folder only" by default, one value per box,
 * remembered per conversation. The table's rules are pure; the DOM part draws `SearchMode` with every row (no virtual list).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SearchHit } from '../src/shared/search.js'
import { SEARCH_SCOPE_KEY, parseScopes, scopeOf, toggledScopes } from '../src/renderer/src/searchScopeStore.js'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; estimateSize: (index: number) => number }) => ({
    getTotalSize: () => options.count * 40,
    getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, start: index * 40, size: options.estimateSize(index), key: index })),
    scrollToIndex: () => undefined,
    measureElement: () => undefined
  })
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('the scope table', () => {
  it('is local by default, and global without a conversation', () => {
    expect(scopeOf({}, 't1', 'files')).toBe('local')
    expect(scopeOf({}, null, 'files')).toBe('global')
  })

  it('flips one box of one conversation and leaves the others', () => {
    const once = toggledScopes({}, 't1', 'names')
    expect(scopeOf(once, 't1', 'names')).toBe('global')
    expect(scopeOf(once, 't1', 'files')).toBe('local')
    expect(scopeOf(once, 't2', 'names')).toBe('local')
    expect(toggledScopes(once, 't1', 'names')).toEqual({})
  })

  it('forgets the conversation written longest ago beyond the limit', () => {
    let table = toggledScopes({}, 'a', 'files', 2)
    table = toggledScopes(table, 'b', 'files', 2)
    table = toggledScopes(table, 'a', 'names', 2)
    table = toggledScopes(table, 'c', 'files', 2)
    expect(Object.keys(table)).toEqual(['a', 'c'])
  })

  it('drops what is not the stored shape', () => {
    expect(parseScopes('not json')).toEqual({})
    expect(parseScopes('[1]')).toEqual({})
    expect(parseScopes(JSON.stringify({ t1: { files: 'global', names: 'local', other: 'global' }, t2: 3, t3: {} }))).toEqual({ t1: { files: 'global' } })
  })
})

function hit(id: string, source: string): SearchHit {
  return {
    id,
    uri: source === 'fs' ? `file:///w/${id}` : `thread://t/${id}`,
    title: id,
    source,
    kind: source === 'fs' ? 'file' : 'message',
    updatedAt: 0,
    score: 0,
    snippet: '',
    threadId: source === 'fs' ? null : 't1',
    eventId: source === 'fs' ? null : `e-${id}`,
    context: '',
    contextCode: null
  }
}

describe('the scope toggle in the Search view', () => {
  let root: Root
  let host: HTMLDivElement

  beforeEach(async () => {
    localStorage.clear()
    ;(window as unknown as { aios: unknown }).aios = {
      editor: { reveal: vi.fn() },
      plugins: { list: async () => [], onChanged: () => () => undefined }
    }
    const { useSearch } = await import('../src/renderer/src/searchStore.js')
    const { useThreads } = await import('../src/renderer/src/threadStore.js')
    const { useSearchScope } = await import('../src/renderer/src/searchScopeStore.js')
    useSearchScope.setState({ table: {} })
    useSearch.setState({
      nameQuery: 'n',
      nameHits: [hit('far', 'fs')],
      nameOutcome: { total: 1, truncated: false, scanTruncated: false },
      nameCwd: { uri: 'file:///w', hits: [hit('near', 'fs')], total: 1, truncated: false, scanTruncated: false },
      fileHits: [hit('body-far', 'fs')],
      fileCwd: { uri: 'file:///w', hits: [], total: 0, truncated: false },
      fileTruncated: false,
      fileQueryClipped: false,
      focusRequest: null,
      setFileQuery: () => undefined,
      setNameQuery: () => undefined,
      setConversationQuery: () => undefined,
      refreshForCwd: () => undefined
    })
    useThreads.setState({
      activeThreadId: 't1',
      threadsById: { t1: { thread: { id: 't1', cwdUri: 'file:///w' } } }
    } as never)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    const { SearchMode } = await import('../src/renderer/src/components/SearchMode.js')
    await act(async () => root.render(createElement(SearchMode)))
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  const names = (): string[] => [...host.querySelectorAll('.search-hit-name-only')].map((e) => e.id === '' ? '' : (e.textContent ?? ''))
  const toggle = (n: number): HTMLButtonElement => host.querySelectorAll<HTMLButtonElement>('.search-scope-toggle')[n]!

  it('shows only the working folder by default, and everywhere after the box is switched', async () => {
    expect(host.querySelectorAll('.search-scope-toggle')).toHaveLength(3)
    expect(names().some((text) => text.includes('near'))).toBe(true)
    expect(names().some((text) => text.includes('far'))).toBe(false)
    // The contents box: nothing in the folder, one hit elsewhere -> one line says so instead of the hit.
    expect(host.querySelector('.search-region-note')?.textContent).toContain('1 elsewhere')
    expect(host.textContent).not.toContain('body-far')

    await act(async () => toggle(1).click())
    expect(toggle(1).getAttribute('aria-pressed')).toBe('true')
    expect(names().some((text) => text.includes('far'))).toBe(true)
    // The other boxes keep their own value.
    expect(toggle(0).getAttribute('aria-pressed')).toBe('false')
    expect(host.textContent).not.toContain('body-far')
    expect(JSON.parse(localStorage.getItem(SEARCH_SCOPE_KEY) ?? '{}')).toEqual({ t1: { names: 'global' } })
  })

  it('says that the contents results are only a part, following the scope of the box (TODO 1569)', async () => {
    const { useSearch } = await import('../src/renderer/src/searchStore.js')
    const partial = (): boolean => host.textContent?.includes('Only some of the results are shown') === true
    expect(partial()).toBe(false)
    // Only the part outside the folder was cut short: nothing to say while the box looks at the folder alone.
    await act(async () => useSearch.setState({ fileTruncated: true }))
    expect(partial()).toBe(false)
    await act(async () => toggle(0).click())
    expect(partial()).toBe(true)
    await act(async () => toggle(0).click())
    await act(async () => useSearch.setState({ fileTruncated: false, fileCwd: { uri: 'file:///w', hits: [], total: 0, truncated: true } }))
    expect(partial()).toBe(true)
    // No hit anywhere, and still not "nothing".
    await act(async () => useSearch.setState({ fileHits: [] }))
    expect(partial()).toBe(true)
    await act(async () => useSearch.setState({ fileCwd: null }))
    expect(partial()).toBe(false)
    await act(async () => useSearch.setState({ fileQueryClipped: true }))
    expect(partial()).toBe(true)
  })

  it('remembers the value per conversation', async () => {
    await act(async () => toggle(1).click())
    const { useThreads } = await import('../src/renderer/src/threadStore.js')
    await act(async () =>
      useThreads.setState({
        activeThreadId: 't2',
        threadsById: { t1: { thread: { id: 't1', cwdUri: 'file:///w' } }, t2: { thread: { id: 't2', cwdUri: 'file:///w' } } }
      } as never)
    )
    expect(toggle(1).getAttribute('aria-pressed')).toBe('false')
    await act(async () => useThreads.setState({ activeThreadId: 't1' }))
    expect(toggle(1).getAttribute('aria-pressed')).toBe('true')
  })
})
