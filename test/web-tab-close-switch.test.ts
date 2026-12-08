// @vitest-environment jsdom
/**
 * TODO 1329 (and the regression of TODO 1326): the Web tab row is per conversation. Switching conversations shows that conversation's
 * row only; a page shown by one conversation never lands in another's row; closing a tab never brings up another conversation's tab.
 *
 * "main" here is the real `WebTabs` / `WebTabRows` of `src/main/web/tabs.ts` (they do not import electron) behind a fake `window.aios.web`
 * that answers on a later turn, like IPC. The real `useViewerMemory` runs, and `Pane` copies the load rule of `WebViewerPane` (a child,
 * so its effect runs before the restore's, as in the app). Neither the model nor electron is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { useViewerMemory } from '../src/renderer/src/viewerMemory.js'
import { closeWebTab, initWebRows, openWebUrl, resetWebForTest, useWeb } from '../src/renderer/src/webStore.js'
import type { ViewerHistory } from '../src/renderer/src/viewer-history.js'
import type { Thread, ThreadSummary } from '../src/shared/thread.js'
import { isWebPageUrl, type WebTabsState } from '../src/shared/web-tabs.js'
import { WebTabRows, WebTabs } from '../src/main/web/tabs.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const FILE = 'file:///Users/me/notes.md'
const OTHER_FILE = 'file:///Users/me/other.md'
const P = 'https://p.example/'
const Q = 'https://q.example/'

function summary(id: string, uri: string | null): ThreadSummary {
  const thread = { id, lastViewerUri: uri, lastViewerHighlight: null } as unknown as Thread
  return { thread, runtime: {} as ThreadSummary['runtime'], preview: null }
}

function history(uris: readonly string[]): ViewerHistory {
  return { entries: uris.map((uri) => ({ uri, highlight: null, at: 0, byKeys: false })), index: uris.length - 1 }
}

/** The load rule of `WebViewerPane` (the part that decides whether to call `web.load`). */
function Pane(): null {
  const uri = useStore((state) => state.selectedUri)
  const activeTabId = useWeb((state) => state.tabs.activeId)
  const viewUrl = useRef<string | null>(null)
  const viewTab = useRef<string | null>(null)
  useEffect(() => initWebRows(), [])
  useEffect(() => {
    if (uri === null || !isWebPageUrl(uri)) {
      viewUrl.current = null
      viewTab.current = null
      return
    }
    if (viewUrl.current === uri && (viewTab.current === null || viewTab.current === activeTabId)) {
      viewTab.current = activeTabId
      return
    }
    if (viewUrl.current === uri) {
      if (activeTabId === null) return
      const active = useWeb.getState().tabs.tabs.find((tab) => tab.id === activeTabId)
      if (active !== undefined && active.url !== uri) return
    }
    viewUrl.current = uri
    viewTab.current = activeTabId
    void window.aios.web.load(uri)
  }, [uri, activeTabId])
  return null
}

function Host(): React.JSX.Element {
  useViewerMemory()
  return createElement(Pane)
}

describe('the Web tab row is per conversation (TODO 1329)', () => {
  let container: HTMLDivElement
  let root: Root
  let rows: WebTabRows
  let main: WebTabs
  /** Every `web.load`, with the conversation main had for the window at that moment. */
  const loads: [string, string | null][] = []

  const later = <T,>(value: () => T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value()), 0))

  beforeEach(async () => {
    resetWebForTest()
    loads.length = 0
    rows = new WebTabRows()
    let listener: ((state: WebTabsState) => void) | null = null
    main = new WebTabs({
      rows,
      onChange: (state) => {
        const deliver = listener
        if (deliver !== null) setTimeout(() => deliver(state), 0)
      }
    })
    vi.stubGlobal('aios', {
      threads: {
        setViewerState: vi.fn(async () => undefined),
        viewerHistory: vi.fn(async () => null),
        setViewerHistory: vi.fn(async () => undefined)
      },
      viewer: {
        onCommand: () => () => {},
        replyCommand: vi.fn(async () => undefined),
        reportShown: vi.fn(async () => undefined),
        reportDraft: vi.fn(async () => undefined),
        pendingDiff: vi.fn(async () => null),
        pendingDiffShown: vi.fn(async () => undefined)
      },
      web: {
        tabs: vi.fn(() => later(() => main.current)),
        setThread: vi.fn((threadId: string | null) => {
          const state = main.setThread(threadId)
          return later(() => state)
        }),
        load: vi.fn((url: string) => {
          loads.push([url, main.thread])
          main.willLoad(url)
          return later(() => true)
        }),
        newTab: vi.fn((url: string | null) => {
          main.open(url)
          return later(() => main.current)
        }),
        activateTab: vi.fn((id: string) => {
          main.activate(id)
          return later(() => main.current)
        }),
        closeTab: vi.fn((id: string) => {
          main.close(id)
          return later(() => main.current)
        }),
        onTabsChanged: (next: (state: WebTabsState) => void) => {
          listener = next
          return () => {
            listener = null
          }
        }
      }
    })
    useStore.setState({
      selectedUri: null,
      transient: null,
      results: null,
      viewerDirty: false,
      viewerDeferred: false,
      viewerFolded: false,
      viewerHistories: {},
      reveal: vi.fn(async () => undefined)
    } as never)
    useThreads.setState({ activeThreadId: null, threadsById: {} } as never)
    useWeb.setState({ tabs: { tabs: [], activeId: null } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root.render(createElement(Host)))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    resetWebForTest()
    vi.unstubAllGlobals()
  })

  async function settle(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
  }

  async function switchTo(threadId: string | null): Promise<void> {
    await act(async () => {
      useThreads.setState({ activeThreadId: threadId })
      await Promise.resolve()
    })
    await settle()
  }

  const urlsOf = (state: WebTabsState): string[] => state.tabs.map((tab) => tab.url)

  it("each conversation lists only its own tabs, and a switch never loads the previous page into the next conversation's row", async () => {
    useThreads.setState({ threadsById: { a: summary('a', P), b: summary('b', Q) } } as never)
    await switchTo('a')
    expect(useStore.getState().selectedUri).toBe(P)
    expect(urlsOf(useWeb.getState().tabs)).toEqual([P])
    await switchTo('b')
    expect(useStore.getState().selectedUri).toBe(Q)
    expect(urlsOf(useWeb.getState().tabs)).toEqual([Q])
    expect(rows.tabs('a').map((tab) => tab.url)).toEqual([P])
    expect(rows.tabs('b').map((tab) => tab.url)).toEqual([Q])
    // Every load went to the conversation shown at that moment.
    expect(loads).toEqual([
      [P, 'a'],
      [Q, 'b']
    ])
    // Back to a: its own tab is current again (no second tab for P).
    await switchTo('a')
    expect(urlsOf(useWeb.getState().tabs)).toEqual([P])
    expect(useWeb.getState().tabs.activeId).toBe(rows.tabs('a')[0]?.id)
  })

  it('the same page remembered by two conversations: each gets its own tab (the view on screen is not taken for the other)', async () => {
    useThreads.setState({ threadsById: { c: summary('c', P), d: summary('d', P) } } as never)
    await switchTo('c')
    await switchTo('d')
    expect(useStore.getState().selectedUri).toBe(P)
    expect(rows.tabs('c').map((tab) => tab.url)).toEqual([P])
    expect(rows.tabs('d').map((tab) => tab.url)).toEqual([P])
    expect(rows.tabs('d')[0]?.id).not.toBe(rows.tabs('c')[0]?.id)
    expect(useWeb.getState().tabs.activeId).toBe(rows.tabs('d')[0]?.id)
  })

  it("TODO 1326 kept: closing the shown tab goes back in this conversation's history, never to another conversation's tab", async () => {
    useThreads.setState({ threadsById: { e: summary('e', P), f: summary('f', Q) } } as never)
    useStore.setState({ viewerHistories: { e: history([P]), f: history([FILE, Q]) } })
    await switchTo('e')
    await switchTo('f')
    const shown = useWeb.getState().tabs.activeId ?? ''
    await act(async () => closeWebTab(shown))
    await settle()
    expect(useStore.getState().selectedUri).toBe(FILE)
    expect(useWeb.getState().tabs.tabs).toEqual([])
    // Closing the last view of f leaves it empty - e's P never shows up in f.
    await act(async () => useStore.getState().select(null))
    expect(loads.filter(([, thread]) => thread === 'f').map(([url]) => url)).toEqual([Q])
    // e still has its tab and shows it on the way back.
    await switchTo('e')
    expect(useStore.getState().selectedUri).toBe(P)
    expect(urlsOf(useWeb.getState().tabs)).toEqual([P])
  })

  it('a link opened in one conversation is a tab of that conversation only', async () => {
    useThreads.setState({ threadsById: { g: summary('g', OTHER_FILE), h: summary('h', OTHER_FILE) } } as never)
    await switchTo('g')
    await act(async () => openWebUrl(P, true, true))
    await settle()
    expect(urlsOf(useWeb.getState().tabs)).toEqual([P])
    await switchTo('h')
    expect(useStore.getState().selectedUri).toBe(OTHER_FILE)
    expect(useWeb.getState().tabs.tabs).toEqual([])
    expect(rows.tabs('h')).toEqual([])
  })

  it("a window showing no conversation uses its own row, which is not any conversation's", async () => {
    await act(async () => openWebUrl(P, true, true))
    await settle()
    expect(main.thread).toBeNull()
    expect(urlsOf(useWeb.getState().tabs)).toEqual([P])
    useThreads.setState({ threadsById: { k: summary('k', null) } } as never)
    await switchTo('k')
    expect(useWeb.getState().tabs.tabs).toEqual([])
    await switchTo(null)
    expect(urlsOf(useWeb.getState().tabs)).toEqual([P])
  })
})
