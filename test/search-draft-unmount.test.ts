// @vitest-environment jsdom
/**
 * TODO 1572-7: the file-body and file-name boxes commit their last edit when Search is left within the 150 ms debounce.
 * Uses neither the model nor Electron.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; estimateSize: (index: number) => number }) => ({
    getTotalSize: () => options.count * 40,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({ index, start: index * 40, size: options.estimateSize(index), key: index })),
    scrollToIndex: () => undefined,
    measureElement: () => undefined
  })
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let reactRoot: Root
let host: HTMLDivElement
let calls: [string, string][]
let mounted: boolean

beforeEach(async () => {
  calls = []
  ;(window as unknown as { aios: unknown }).aios = {
    editor: { reveal: vi.fn() },
    plugins: { list: async () => [], onChanged: () => () => undefined }
  }
  window.focus = () => undefined
  const { useSearch } = await import('../src/renderer/src/searchStore.js')
  const { useThreads } = await import('../src/renderer/src/threadStore.js')
  useSearch.setState({
    focusRequest: null,
    conversationDraft: '',
    conversationQuery: '',
    fileQuery: '',
    nameQuery: '',
    setFileQuery: (query: string) => {
      calls.push(['file', query])
      useSearch.setState({ fileQuery: query })
    },
    setNameQuery: (query: string) => {
      calls.push(['name', query])
      useSearch.setState({ nameQuery: query })
    },
    setConversationQuery: () => undefined,
    refreshForCwd: () => undefined
  })
  useThreads.setState({ mode: 'search', sidebarCollapsed: false })
  host = document.createElement('div')
  document.body.append(host)
  reactRoot = createRoot(host)
  const { SearchMode } = await import('../src/renderer/src/components/SearchMode.js')
  await act(async () => {
    reactRoot.render(createElement(SearchMode))
  })
  mounted = true
  vi.useFakeTimers()
})

afterEach(() => {
  leave()
  host.remove()
  vi.useRealTimers()
})

function leave(): void {
  if (!mounted) return
  mounted = false
  act(() => reactRoot.unmount())
}

function type(index: 0 | 1, value: string): void {
  const el = host.querySelectorAll<HTMLInputElement>('input.search-input:not([data-plugin-search])')[index]!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const settle = (): void => act(() => void vi.advanceTimersByTime(200))

describe('leaving Search within the debounce (TODO 1572-7)', () => {
  it.each([
    [0, 'file'],
    [1, 'name']
  ] as const)('box %i: an emptied box does not leave the previous term in the store', async (index, kind) => {
    const { useSearch } = await import('../src/renderer/src/searchStore.js')
    type(index, 'alpha')
    settle()
    type(index, '')
    leave()
    expect(useSearch.getState()[kind === 'file' ? 'fileQuery' : 'nameQuery']).toBe('')
  })

  it.each([
    [0, 'file'],
    [1, 'name']
  ] as const)('box %i: a term typed just before leaving reaches the store', async (index, kind) => {
    type(index, 'beta')
    leave()
    expect(calls.filter(([k, q]) => k === kind && q === 'beta')).toHaveLength(1)
  })

  it('does not search again when nothing changed since the last commit', () => {
    type(0, 'alpha')
    settle()
    calls = []
    leave()
    expect(calls).toEqual([])
  })
})
