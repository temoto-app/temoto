// @vitest-environment jsdom
/**
 * TODO 1576: the band of shortcut folders above the Files tree (jsdom). The virtual list is a fake that draws all rows and
 * records `scrollToIndex`. Uses neither the model nor Electron.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FileEntry, FolderShortcut } from '../src/shared/types.js'

const scrolled: { index: number; align: string | undefined }[] = []
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; estimateSize: (index: number) => number }) => ({
    getTotalSize: () => options.count * 24,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        start: index * 24,
        size: options.estimateSize(index),
        key: index
      })),
    scrollToIndex: (index: number, opts?: { align?: string }) => void scrolled.push({ index, align: opts?.align })
  })
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function entry(uri: string, parentUri: string | null, shortcut?: FolderShortcut): FileEntry {
  const name = uri.slice(uri.lastIndexOf('/') + 1)
  return { uri, parentUri, name, isDirectory: true, size: 0, mtimeMs: 0, ext: '', ...(shortcut ? { shortcut } : {}) }
}
const downloads = entry('file:///w/Downloads', null, 'downloads')
const tmp = entry('file:///private/tmp', null, 'tmp')
const home = entry('file:///w', null)
const inDownloads = entry('file:///w/Downloads/d', downloads.uri)

let reactRoot: Root
let host: HTMLDivElement
let expandCalls: string[]

beforeEach(async () => {
  const { useFiler } = await import('../src/renderer/src/filerHistory.js')
  useFiler.setState({ histories: {} })
  scrolled.length = 0
  expandCalls = []
  ;(window as unknown as { aios: unknown }).aios = {
    editor: { reveal: vi.fn() },
    app: { onMenuCommand: () => () => undefined }
  }
  const { useStore } = await import('../src/renderer/src/store.js')
  useStore.setState({
    roots: [downloads, tmp, home],
    children: {},
    expanded: new Set(),
    loading: new Set(),
    results: null,
    selectedUri: null,
    revealedUri: null,
    revealTick: 0,
    revealTarget: null,
    setQuery: () => undefined,
    expand: async (uri: string) => {
      expandCalls.push(uri)
      useStore.setState((state) => ({
        expanded: new Set(state.expanded).add(uri),
        children: { ...state.children, [uri]: uri === downloads.uri ? [inDownloads] : [] }
      }))
    }
  })
  host = document.createElement('div')
  document.body.append(host)
  reactRoot = createRoot(host)
  const { FileMode } = await import('../src/renderer/src/components/Sidebar.js')
  act(() => reactRoot.render(createElement(FileMode)))
})

afterEach(() => {
  act(() => reactRoot.unmount())
  host.remove()
})

const buttons = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('.files-shortcut')]
const rowNames = (): (string | null)[] => [...host.querySelectorAll('.file-tree .row-name')].map((el) => el.textContent)

describe('the shortcut band of Files (TODO 1576)', () => {
  it('has one button per shortcut root, outside the scrolling tree, and keeps the rows in the tree', () => {
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual(['Downloads', 'tmp'])
    expect(host.querySelector('.file-tree .files-shortcut')).toBeNull()
    expect(rowNames()).toEqual(['Downloads', 'tmp', 'w'])
  })

  it('a press opens the folder, selects its row and brings it to the top', async () => {
    await act(async () => buttons()[1]!.click())
    expect(expandCalls).toEqual([tmp.uri])
    expect(scrolled.at(-1)).toEqual({ index: 1, align: 'start' })
    const tree = host.querySelector('.file-tree')!
    const active = document.getElementById(tree.getAttribute('aria-activedescendant') ?? '')
    expect(active?.querySelector('.row-name')?.textContent).toBe('tmp')
    expect(active?.getAttribute('aria-selected')).toBe('true')
  })

  it('pressing an already open folder does not close it', async () => {
    await act(async () => buttons()[0]!.click())
    await act(async () => buttons()[0]!.click())
    expect(expandCalls).toEqual([downloads.uri])
    expect(rowNames()).toEqual(['Downloads', 'd', 'tmp', 'w'])
    expect(scrolled.at(-1)).toEqual({ index: 0, align: 'start' })
  })
})
