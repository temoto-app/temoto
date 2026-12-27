// @vitest-environment jsdom
/**
 * TODO 1419: switching back to a conversation shows its file at that conversation's own last position, not at the position the
 * viewer still held from another conversation's file. The real `useViewerMemory` runs; `window.aios` is faked. No model is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { useViewerMemory } from '../src/renderer/src/viewerMemory.js'
import { resetWebForTest } from '../src/renderer/src/webStore.js'
import type { Thread, ThreadSummary } from '../src/shared/thread.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'file:///Users/me/a.md'
const B = 'file:///Users/me/b.md'

function summary(id: string, uri: string | null): ThreadSummary {
  const thread = { id, lastViewerUri: uri, lastViewerHighlight: null } as unknown as Thread
  return { thread, runtime: {} as ThreadSummary['runtime'], preview: null }
}

function Host(): null {
  useViewerMemory()
  return null
}

describe('conversation switch restores the file position (TODO 1419)', () => {
  let container: HTMLDivElement
  let root: Root
  let stored: Record<string, unknown>

  beforeEach(async () => {
    stored = {}
    resetWebForTest()
    vi.stubGlobal('aios', {
      threads: {
        setViewerState: vi.fn(async () => undefined),
        setViewerHistory: vi.fn(async () => undefined),
        viewerHistory: vi.fn(async (id: string) => stored[id] ?? null)
      },
      viewer: {
        onCommand: () => () => undefined,
        replyCommand: vi.fn(async () => undefined),
        reportShown: vi.fn(async () => undefined),
        reportDraft: vi.fn(async () => undefined),
        pendingDiff: vi.fn(async () => null),
        pendingDiffShown: vi.fn(async () => undefined)
      },
      web: { load: vi.fn(async () => true) }
    })
    useStore.setState({
      selectedUri: B,
      transient: null,
      results: null,
      viewerDirty: false,
      viewerFolded: false,
      viewerHistories: {
        tp1419: { entries: [{ uri: A, highlight: null, at: 0, byKeys: false }], index: 0, positions: { [A]: { kind: 'offset', value: 6354 } } }
      },
      reveal: vi.fn(async () => undefined)
    } as never)
    useThreads.setState({ activeThreadId: null, threadsById: { tp1419: summary('tp1419', A) } } as never)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root.render(createElement(Host)))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    resetWebForTest()
  })

  it('shows the Source Control view again on the way back to its conversation (TODO 1508)', async () => {
    const GIT = 'aios-git:///Users/me/repo'
    useThreads.setState({ threadsById: { tg1508: summary('tg1508', GIT), tp1419: summary('tp1419', A) } } as never)
    for (const [id, uri] of [['tg1508', GIT], ['tp1419', A], ['tg1508', GIT]] as const) {
      await act(async () => useThreads.setState({ activeThreadId: id } as never))
      expect(useStore.getState().selectedUri).toBe(uri)
    }
  })

  it('asks the viewer to restore the conversation own position of the remembered file', async () => {
    await act(async () => useThreads.setState({ activeThreadId: 'tp1419' } as never))
    expect(useStore.getState().selectedUri).toBe(A)
    const request = useStore.getState().viewerLine as { uri: string; position: { kind: string; value: number } } | null
    expect(request?.uri).toBe(A)
    expect(request?.position.value).toBe(6354)
  })

  it('waits for the read-back when the conversation history is not loaded yet (first open after a start)', async () => {
    stored['tq1419'] = { entries: [{ uri: A, highlight: null }], index: 0, positions: { [A]: { kind: 'offset', value: 4242 } } }
    useThreads.setState({ threadsById: { tq1419: summary('tq1419', A) } } as never)
    await act(async () => useThreads.setState({ activeThreadId: 'tq1419' } as never))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(useStore.getState().selectedUri).toBe(A)
    const request = useStore.getState().viewerLine as { uri: string; position: { value: number } } | null
    expect(request?.position.value).toBe(4242)
  })

  it('does not restore after the user moved to another conversation meanwhile', async () => {
    stored['tr1419'] = { entries: [{ uri: A, highlight: null }], index: 0, positions: { [A]: { kind: 'offset', value: 4242 } } }
    useThreads.setState({ threadsById: { tr1419: summary('tr1419', A), tp1419: summary('tp1419', B) } } as never)
    await act(async () => useThreads.setState({ activeThreadId: 'tr1419' } as never))
    await act(async () => useThreads.setState({ activeThreadId: 'tp1419' } as never))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(useStore.getState().selectedUri).toBe(B)
  })
})
