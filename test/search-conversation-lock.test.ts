// @vitest-environment jsdom
/**
 * TODO 1199: while the conversation search (⌘K) has a word, the fields for full-text search (⌘⇧F) and file-name search (⌘P) are gray (disabled) and cannot take input.
 * The contents are kept, and when emptied they become enabled again as before. TODO 1363 (owner decision 2026-11-30 / 12-01): the keys and routes clear the conversation term and release the lock.
 * The reverse (a word in files does not gray out conversation) is not done.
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

beforeEach(async () => {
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
    fileQuery: '',
    nameQuery: '',
    conversationQuery: '',
    setFileQuery: () => undefined,
    setNameQuery: () => undefined,
    setConversationQuery: () => undefined,
    refreshForCwd: () => undefined
  })
  useThreads.setState({ mode: 'files', sidebarCollapsed: false })
  host = document.createElement('div')
  document.body.append(host)
  reactRoot = createRoot(host)
  const { SearchMode } = await import('../src/renderer/src/components/SearchMode.js')
  await act(async () => {
    reactRoot.render(createElement(SearchMode))
  })
})

afterEach(() => {
  act(() => reactRoot.unmount())
  host.remove()
})

type Three = [HTMLInputElement, HTMLInputElement, HTMLInputElement]

function inputs(): Three {
  return [...host.querySelectorAll<HTMLInputElement>('input.search-input:not([data-plugin-search])')] as Three
}
function type(el: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('conversation search term greys out body search and file name search (TODO 1199)', () => {
  it('with a term, the 2 fields are disabled with contents kept and the reason in the tooltip. When empty, they return to enabled with their original contents', () => {
    const [files, names, conv] = inputs()
    type(files, 'alpha')
    type(names, 'beta')
    expect(files.disabled).toBe(false)
    type(conv, 'x')
    expect(files.disabled).toBe(true)
    expect(names.disabled).toBe(true)
    expect(conv.disabled).toBe(false)
    expect(files.value).toBe('alpha')
    expect(names.value).toBe('beta')
    expect(files.title).toBe('Clear the conversation search to search files')
    type(conv, '')
    expect(files.disabled).toBe(false)
    expect(names.disabled).toBe(false)
    expect(files.value).toBe('alpha')
    expect(names.value).toBe('beta')
  })

  it('the reverse does not grey out (conversation stays enabled even when files has a term)', () => {
    const [files, , conv] = inputs()
    type(files, 'alpha')
    expect(conv.disabled).toBe(false)
  })

  it('while greyed out, Cmd+Shift+F / Cmd+P clear the conversation term, release the lock and focus their field (TODO 1363). Cmd+K passes', async () => {
    const { useSearch, isConversationLocked } = await import('../src/renderer/src/searchStore.js')
    const { useThreads } = await import('../src/renderer/src/threadStore.js')
    const { openSearch } = await import('../src/renderer/src/shortcut-actions.js')
    act(() => useSearch.setState({ setConversationQuery: (query: string) => useSearch.setState({ conversationQuery: query }) }))
    const [files, names, conv] = inputs()
    type(files, 'alpha')
    type(names, 'beta')
    type(conv, 'x')
    act(() => useSearch.setState({ conversationQuery: 'x' }))
    expect(isConversationLocked(useSearch.getState())).toBe(true)
    // Cmd+P: the field shown for the conversation search is emptied too (the local React draft), and the other fields keep their terms.
    act(() => openSearch('names'))
    expect(useSearch.getState().conversationQuery).toBe('')
    expect(useSearch.getState().conversationDraft).toBe('')
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    expect(conv.value).toBe('')
    expect(names.disabled).toBe(false)
    expect(names.value).toBe('beta')
    expect(files.value).toBe('alpha')
    expect(useSearch.getState().focusRequest?.target).toBe('names')
    expect(useThreads.getState().mode).toBe('search')
    expect(document.activeElement).toBe(names)
    // Cmd+Shift+F, the same.
    type(conv, 'y')
    act(() => useSearch.setState({ conversationQuery: 'y' }))
    useThreads.setState({ mode: 'files' })
    act(() => openSearch('files'))
    expect(conv.value).toBe('')
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    expect(useSearch.getState().focusRequest?.target).toBe('files')
    expect(document.activeElement).toBe(files)
    // The pending debounce does not bring the term back.
    expect(conv.value).toBe('')
    // Cmd+K passes and keeps the term.
    type(conv, 'z')
    act(() => openSearch('conversation'))
    expect(useSearch.getState().focusRequest?.target).toBe('conversation')
    expect(conv.value).toBe('z')
  })

  it('without a conversation term, the keys do not touch the conversation field or the clear counter', async () => {
    const { useSearch } = await import('../src/renderer/src/searchStore.js')
    const { openSearch } = await import('../src/renderer/src/shortcut-actions.js')
    const before = useSearch.getState().conversationClearSeq
    act(() => openSearch('names'))
    expect(useSearch.getState().conversationClearSeq).toBe(before)
  })

  it('a later mount does not wipe a new conversation term because of an earlier clear', async () => {
    const { useSearch } = await import('../src/renderer/src/searchStore.js')
    const { openSearch } = await import('../src/renderer/src/shortcut-actions.js')
    act(() => useSearch.setState({ setConversationQuery: (query: string) => useSearch.setState({ conversationQuery: query }) }))
    const [, , conv] = inputs()
    type(conv, 'x')
    act(() => useSearch.setState({ conversationQuery: 'x' }))
    act(() => openSearch('names'))
    act(() => useSearch.setState({ conversationQuery: 'later' }))
    act(() => reactRoot.unmount())
    reactRoot = createRoot(host)
    const { SearchMode } = await import('../src/renderer/src/components/SearchMode.js')
    await act(async () => {
      reactRoot.render(createElement(SearchMode))
    })
    expect(inputs()[2]?.value).toBe('later')
  })

  it('"search file names" from the unopenable-link strip clears the term and runs (TODO 1363)', async () => {
    const { useSearch, isConversationLocked } = await import('../src/renderer/src/searchStore.js')
    const { searchFileName } = await import('../src/renderer/src/shortcut-actions.js')
    act(() => useSearch.setState({ setConversationQuery: (query: string) => useSearch.setState({ conversationQuery: query }) }))
    const [, names, conv] = inputs()
    type(conv, 'x')
    act(() => useSearch.setState({ conversationQuery: 'x' }))
    act(() => searchFileName('n'))
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    expect(conv.value).toBe('')
    expect(names.value).toBe('n')
  })

  it('right-click body / file name search on a selection clears the conversation search term and runs (owner decision 2026-11-16)', async () => {
    const { useSearch, isConversationLocked } = await import('../src/renderer/src/searchStore.js')
    const { useThreads } = await import('../src/renderer/src/threadStore.js')
    const { searchSelection } = await import('../src/renderer/src/shortcut-actions.js')
    act(() => useSearch.setState({ setConversationQuery: (query: string) => useSearch.setState({ conversationQuery: query }) }))
    const [files, names, conv] = inputs()
    type(conv, 'x')
    act(() => useSearch.setState({ conversationQuery: 'x' }))
    useThreads.setState({ mode: 'threads' })
    expect(isConversationLocked(useSearch.getState())).toBe(true)
    act(() => searchSelection('J-PlatPat', 'files'))
    expect(useSearch.getState().conversationQuery).toBe('')
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    expect(conv.value).toBe('')
    expect(files.disabled).toBe(false)
    expect(files.value).toBe('J-PlatPat')
    expect(useThreads.getState().mode).toBe('search')
    type(conv, 'y')
    act(() => useSearch.setState({ conversationQuery: 'y' }))
    act(() => searchSelection('aios', 'names'))
    expect(conv.value).toBe('')
    expect(names.disabled).toBe(false)
    expect(names.value).toBe('aios')
  })

  it('the lock does not remain if unmounted within the debounce (conversationQuery stays empty)', async () => {
    const { useSearch, isConversationLocked } = await import('../src/renderer/src/searchStore.js')
    const [, , conv] = inputs()
    type(conv, 'x')
    expect(useSearch.getState().conversationQuery).toBe('')
    expect(isConversationLocked(useSearch.getState())).toBe(true)
    act(() => reactRoot.unmount())
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    // Recreated for the unmount in afterEach
    reactRoot = createRoot(host)
  })

  it('the lock works even when conversationQuery is set directly. A key clears it (TODO 1363)', async () => {
    const { useSearch, isConversationLocked } = await import('../src/renderer/src/searchStore.js')
    const { openSearch } = await import('../src/renderer/src/shortcut-actions.js')
    act(() => useSearch.setState({ conversationQuery: 'hello', setConversationQuery: (query: string) => useSearch.setState({ conversationQuery: query }) }))
    expect(isConversationLocked(useSearch.getState())).toBe(true)
    act(() => openSearch('files'))
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    expect(useSearch.getState().focusRequest?.target).toBe('files')
  })

  it('"search in this folder" while greyed out clears the term, sets the scope and focuses body search (TODO 1363)', async () => {
    const { useSearch, isConversationLocked } = await import('../src/renderer/src/searchStore.js')
    const { openSearchInFolder } = await import('../src/renderer/src/shortcut-actions.js')
    const setRange = vi.fn()
    useSearch.setState({
      conversationQuery: 'hello',
      setRange,
      setConversationQuery: (query: string) => useSearch.setState({ conversationQuery: query })
    })
    act(() => openSearchInFolder('file:///tmp/x'))
    expect(isConversationLocked(useSearch.getState())).toBe(false)
    expect(setRange).toHaveBeenCalledWith('file:///tmp/x')
    expect(useSearch.getState().focusRequest?.target).toBe('files')
  })
})
