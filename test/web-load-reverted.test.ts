// @vitest-environment jsdom
/**
 * TODO 1564, the renderer's half: main says that a load ended without a page and the previous page is still shown (`reverted`). The address,
 * the selection and the position in the back / forward list go back to it without a load, and the page that did not come can be asked for
 * again. The real `WebViewerPane` runs against a fake `window.aios`. Neither the model nor electron is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WebViewerPane } from '../src/renderer/src/components/WebViewerPane.js'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { useWeb } from '../src/renderer/src/webStore.js'
import { navigateViewer, revertWebPage } from '../src/renderer/src/viewerHistory.js'
import { revertVisit, type ViewerHistory } from '../src/renderer/src/viewer-history.js'
import type { WebViewEvent } from '../src/shared/web-view.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'https://a.example/'
const B = 'https://b.example/'
const C = 'https://c.example/'

function history(uris: readonly string[], index: number): ViewerHistory {
  return { entries: uris.map((uri) => ({ uri, highlight: null, at: 0, byKeys: false })), index }
}
const shape = (value: ViewerHistory): unknown => [value.entries.map((entry) => entry.uri), value.index]

describe('revertVisit', () => {
  it('goes back to the step it came from, on either side, and keeps the step that did not open', () => {
    expect(shape(revertVisit(history([A, B], 1), B, A))).toEqual([[A, B], 0])
    expect(shape(revertVisit(history([B, A, C], 0), B, A))).toEqual([[B, A, C], 1])
  })

  it('with the page on both sides, goes back to the step last left; without a record, to the one beside it', () => {
    const list = history([A, B, A], 1)
    expect(shape(revertVisit(list, B, A, (entry) => (entry === list.entries[2] ? 5 : entry === list.entries[0] ? 1 : undefined)))).toEqual([[A, B, A], 2])
    expect(shape(revertVisit(list, B, A))).toEqual([[A, B, A], 0])
  })

  it('rewrites the step when the page has none beside it, and leaves a list that has moved on alone', () => {
    expect(shape(revertVisit(history([C, B], 1), B, A))).toEqual([[C, A], 1])
    const moved = history([A, C], 1)
    expect(revertVisit(moved, B, A)).toBe(moved)
  })

  it('keeps the display positions', () => {
    const positions = { [A]: { kind: 'offset', value: 9 } as const }
    expect(revertVisit({ ...history([A, B], 1), positions }, B, A).positions).toEqual(positions)
  })
})

/** ViewerPane's part: the pane shows the selection. */
function Shown(): React.JSX.Element | null {
  const uri = useStore((state) => state.selectedUri)
  useEffect(() => undefined, [uri])
  return uri === null ? null : createElement(WebViewerPane, { uri, nav: null })
}

describe('WebViewerPane on `reverted`', () => {
  let container: HTMLDivElement
  let root: Root
  let notify: (event: WebViewEvent) => void = () => {}
  const load = vi.fn(async () => true)
  const reload = vi.fn(async () => undefined)

  const loads = (): unknown[] => load.mock.calls.map((call) => (call as unknown[])[0])
  const say = (event: WebViewEvent): Promise<void> => act(async () => notify(event))
  const select = (uri: string): Promise<void> => act(async () => useStore.getState().select(uri))
  const field = (): string => (container.querySelector('.web-address-input') as HTMLInputElement).value

  beforeEach(async () => {
    load.mockClear()
    reload.mockClear()
    const noop = vi.fn(async () => undefined)
    vi.stubGlobal('aios', {
      web: {
        setBounds: noop,
        setVisible: vi.fn(async () => null),
        setShortcuts: noop,
        close: noop,
        load,
        reload,
        restorePosition: noop,
        localFile: vi.fn(async () => null),
        certificateStatus: noop,
        tabs: vi.fn(async () => ({ tabs: [], activeId: null })),
        setThread: vi.fn(async () => ({ tabs: [], activeId: null })),
        onTabsChanged: () => () => {},
        onEvent: (listener: (event: WebViewEvent) => void) => {
          notify = listener
          return () => {}
        }
      },
      app: { onMenuCommand: () => () => {} },
      fs: { stat: noop }
    })
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      }
    )
    useThreads.setState({ activeThreadId: 't' })
    useStore.setState({ selectedUri: A, viewerHistories: { t: history([A], 0) } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root.render(createElement(Shown)))
    await act(async () => useWeb.setState({ tabs: { tabs: [{ id: 'w1', url: A, title: '', favicon: null }], activeId: 'w1', threadId: 't' } }))
    await say({ kind: 'navigated', url: A, replace: true })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useStore.setState({ selectedUri: null, viewerHistories: {} })
    useThreads.setState({ activeThreadId: null })
    vi.unstubAllGlobals()
  })

  it('the address goes back without a load, and the same page can be asked for again', async () => {
    await select(B)
    expect(field()).toBe(B)
    await say({ kind: 'reverted', from: B, url: A, tabId: 'w1' })
    expect(useStore.getState().selectedUri).toBe(A)
    expect(field()).toBe(A)
    expect(loads()).toEqual([A, B])
    await select(B)
    expect(loads()).toEqual([A, B, B])
    expect(reload).not.toHaveBeenCalled()
  })

  it('keeps the bands that came with it: a blocked download, the failed page underneath', async () => {
    await select(B)
    await say({ kind: 'reverted', from: B, url: A, tabId: 'w1' })
    await say({ kind: 'failed', code: -102, url: A })
    await act(async () => undefined)
    expect(container.textContent).toContain('-102')
  })

  it('is ignored once the person has moved on, or shows another tab at the same address', async () => {
    await select(B)
    await select(C)
    await say({ kind: 'reverted', from: B, url: A, tabId: 'w1' })
    expect(useStore.getState().selectedUri).toBe(C)
    await say({ kind: 'reverted', from: C, url: A, tabId: 'w9' })
    expect(useStore.getState().selectedUri).toBe(C)
  })

  it('is ignored for a tab that is no longer the one in front in the tab row', async () => {
    await select(B)
    // The same address was opened in a new tab: the row is here already, its load is not.
    await act(async () => useWeb.setState({ tabs: { tabs: [{ id: 'w1', url: B, title: '', favicon: null }, { id: 'w2', url: B, title: '', favicon: null }], activeId: 'w2', threadId: 't' } }))
    load.mockClear()
    await say({ kind: 'reverted', from: B, url: A, tabId: 'w1' })
    expect(useStore.getState().selectedUri).toBe(B)
  })

  it('a temporary diff in front stays in front', async () => {
    await select(B)
    await act(async () => useStore.getState().openDiff({ name: 'x', before: 'a', after: 'b' } as never))
    const diff = useStore.getState().transient
    expect(diff).not.toBeNull()
    await say({ kind: 'reverted', from: B, url: A, tabId: 'w1' })
    expect(useStore.getState()).toMatchObject({ selectedUri: A, transient: diff })
  })

  it('back from A to B in A, B, A: the position returns to the last A', async () => {
    useStore.setState({ viewerHistories: { t: history([A, B, A], 2) } })
    await act(async () => void navigateViewer('back'))
    await say({ kind: 'reverted', from: B, url: A, tabId: 'w1' })
    expect(shape(useStore.getState().viewerHistories['t']!)).toEqual([[A, B, A], 2])
  })

  it('back / forward: the position returns to the page shown, and forward opens the other one', async () => {
    useStore.setState({ viewerHistories: { t: history([A, B], 1) } })
    revertWebPage(B, A)
    expect(shape(useStore.getState().viewerHistories['t']!)).toEqual([[A, B], 0])
    await act(async () => void navigateViewer('forward'))
    expect(useStore.getState().selectedUri).toBe(B)
  })
})
