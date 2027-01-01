// @vitest-environment jsdom
/**
 * TODO 1580: the renderer's side of coming back to an isolated local HTML page. `useViewerMemory` asks for the page the conversation last
 * showed, and when main refuses it (`web.load` is false) its file is shown in Preview instead. Main is a stub that answers on a later turn.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { applyThreadChange, indexFromList } from '../src/renderer/src/thread-index.js'
import { useViewerMemory } from '../src/renderer/src/viewerMemory.js'
import { useViewerHistory } from '../src/renderer/src/viewerHistory.js'
import { loadWebPage } from '../src/renderer/src/webStore.js'
import { replaceSteps, type ViewerHistory } from '../src/renderer/src/viewer-history.js'
import type { Thread, ThreadSummary } from '../src/shared/thread.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PAGE = `aios-local://${'a'.repeat(32)}/page.html`
const FILE = 'file:///Users/me/page.html'
const NOTES = 'file:///Users/me/notes.md'

const row = (id: string, uri: string | null, localPage?: string): ThreadSummary => ({
  thread: { id, lastViewerUri: uri, lastViewerHighlight: null } as unknown as Thread,
  runtime: {} as ThreadSummary['runtime'],
  preview: null,
  ...(localPage === undefined ? {} : { localPage })
})
const history = (uris: readonly string[], index = uris.length - 1): ViewerHistory => ({
  entries: uris.map((uri) => ({ uri, highlight: null, at: 0, byKeys: false })),
  index
})
const uris = (of: ViewerHistory | undefined): string[] => (of?.entries ?? []).map((entry) => entry.uri)

let root: Root
let answer: boolean
const setViewerState = vi.fn(async () => undefined)

beforeEach(async () => {
  answer = false
  setViewerState.mockClear()
  vi.stubGlobal('aios', {
    threads: { setViewerState, viewerHistory: async () => null, setViewerHistory: async () => undefined },
    viewer: { onCommand: () => () => undefined, pendingDiff: async () => null, reportShown: async () => undefined, reportDraft: async () => undefined },
    fs: { stat: async () => null },
    app: { onMenuCommand: () => () => undefined, onViewerNav: () => () => undefined },
    web: { load: async () => answer, localFile: async (url: string) => (url === PAGE ? FILE : null) }
  })
  useThreads.setState({ activeThreadId: 'b', threadsById: { a: row('a', FILE, PAGE), b: row('b', NOTES) } })
  useStore.setState({ selectedUri: NOTES, highlightQuery: null, transient: null, viewerHistories: { a: history([NOTES, FILE, PAGE]), b: history([NOTES]) } })
  root = createRoot(document.createElement('div'))
  await act(async () =>
    root.render(
      createElement(() => {
        useViewerMemory()
        useViewerHistory()
        return null
      })
    )
  )
})
afterEach(async () => {
  // The throttled write of the memory (300 ms) belongs to this test.
  await new Promise((resolve) => setTimeout(resolve, 350))
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

const comeBack = (): Promise<void> => act(async () => useThreads.setState({ activeThreadId: 'a' }))

it('coming back selects the page, not its file', async () => {
  await comeBack()
  expect(useStore.getState().selectedUri).toBe(PAGE)
})

it('a page main refuses shows its file, and back / forward has no step left that leads to the page', async () => {
  await comeBack()
  await act(() => loadWebPage(PAGE))
  expect(useStore.getState().selectedUri).toBe(FILE)
  expect(uris(useStore.getState().viewerHistories['a'])).toEqual([NOTES, FILE])
  expect(useStore.getState().viewerHistories['a']?.index).toBe(1)
  // The file is what the conversation shows now, so main forgets the page.
  await vi.waitFor(() => expect(setViewerState).toHaveBeenCalledWith('a', FILE, null))
})

it('a page main shows stays, and a refusal that comes after the window moved on changes nothing', async () => {
  await comeBack()
  answer = true
  await act(() => loadWebPage(PAGE))
  expect(useStore.getState().selectedUri).toBe(PAGE)
  answer = false
  const late = loadWebPage(PAGE)
  await act(async () => useThreads.setState({ activeThreadId: 'b' }))
  await act(() => late)
  expect(useStore.getState().selectedUri).toBe(NOTES)
})

it('a page main does not know at all leaves the viewer empty instead of a page that never loads', async () => {
  const unknown = `aios-local://${'b'.repeat(32)}/gone.html`
  await act(async () => useStore.getState().select(unknown))
  await act(() => loadWebPage(unknown))
  expect(useStore.getState().selectedUri).toBeNull()
})

it('a refused http(s) page is left to the pane as before', async () => {
  await act(async () => useStore.getState().select('https://example.com/'))
  await act(() => loadWebPage('https://example.com/'))
  expect(useStore.getState().selectedUri).toBe('https://example.com/')
})

it('the row in the list takes a page that is the only thing that changed', () => {
  const index = indexFromList([row('a', FILE)])
  const shown = applyThreadChange(index, row('a', FILE, PAGE))
  expect(shown.byId['a']?.localPage).toBe(PAGE)
  expect(applyThreadChange(shown, row('a', FILE)).byId['a']?.localPage).toBeUndefined()
})

it('replaceSteps keeps the current step and the order', () => {
  expect(replaceSteps(history([NOTES, PAGE, FILE, NOTES], 3), PAGE, FILE)).toMatchObject({ index: 2 })
  expect(uris(replaceSteps(history([NOTES, PAGE, FILE, NOTES], 3), PAGE, FILE))).toEqual([NOTES, FILE, NOTES])
  const same = history([NOTES])
  expect(replaceSteps(same, PAGE, FILE)).toBe(same)
})
