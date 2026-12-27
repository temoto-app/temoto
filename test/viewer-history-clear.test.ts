// @vitest-environment jsdom
/**
 * TODO 1442: "Clear Viewer History" empties one conversation's ← → list and remembered positions.
 *
 * - the arrows cannot be pressed afterwards; the file on screen stays (it is the only step);
 * - another conversation's history and the Web tab row are not touched;
 * - the cleared list is what gets stored (an empty list when nothing is shown), and a read-back that was still pending cannot bring
 *   the old steps back;
 * - a pending "return to the remembered position" instruction is dropped.
 *
 * `window.aios` is a fake. Neither the model nor main is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_HISTORY, canStep,
  stepHistory, recordVisit, setPosition, type ViewerHistory } from '../src/renderer/src/viewer-history.js'
import type { ViewerHistorySnapshot } from '../src/shared/viewer-history.js'

const A = 'file:///work/a.ts'
const B = 'file:///work/b.ts'
const C = 'file:///work/c.ts'

const visit = (history: ViewerHistory, uri: string): ViewerHistory =>
  recordVisit(history, { uri, highlight: null, now: 0, byKeys: false })

describe('clearViewerHistory', () => {
  const stored: ViewerHistorySnapshot = {
    entries: [
      { uri: A, highlight: null },
      { uri: B, highlight: null },
      { uri: C, highlight: null }
    ],
    index: 2
  }
  let viewerHistory: ReturnType<typeof vi.fn>
  let clearInMain: ReturnType<typeof vi.fn>
  let setViewerHistory: ReturnType<typeof vi.fn>
  let store: typeof import('../src/renderer/src/store.js')
  let threads: typeof import('../src/renderer/src/threadStore.js')
  let history: typeof import('../src/renderer/src/viewerHistory.js')

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers()
    viewerHistory = vi.fn(async () => stored)
    setViewerHistory = vi.fn(async () => undefined)
    clearInMain = vi.fn(async () => undefined)
    ;(window as unknown as { aios: unknown }).aios = {
      threads: { viewerHistory, setViewerHistory, clearViewerHistory: clearInMain }
    }
    store = await import('../src/renderer/src/store.js')
    threads = await import('../src/renderer/src/threadStore.js')
    history = await import('../src/renderer/src/viewerHistory.js')
    store.useStore.setState({ viewerHistories: {}, selectedUri: C, highlightQuery: null, select: vi.fn() } as never)
    threads.useThreads.setState({ activeThreadId: 'one' } as never)
    await history.hydrateViewerHistory('one')
    store.useStore.getState().setViewerHistory(
      'one',
      setPosition(store.useStore.getState().viewerHistories['one'] as ViewerHistory, A, { kind: 'line', value: 9 })
    )
    store.useStore.getState().setViewerHistory('two', visit(visit(EMPTY_HISTORY, A), B))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const of = (id: string): ViewerHistory => store.useStore.getState().viewerHistories[id] as ViewerHistory

  it('leaves only the open file over the start page, and drops the positions', async () => {
    expect(canStep(of('one'), C, 'back')).toBe(true)
    await history.clearViewerHistory('one')
    expect(of('one').entries.map((entry) => entry.uri)).toEqual([C])
    expect(of('one').positions).toBeUndefined()
    // Only the start page is left behind the file (TODO 1521).
    expect(stepHistory(of('one'), C, 'back')?.history.index).toBe(-1)
    expect(canStep(of('one'), C, 'forward')).toBe(false)
    expect(store.useStore.getState().selectedUri).toBe(C)
  })

  it('does not change another conversation', async () => {
    const other = of('two')
    await history.clearViewerHistory('one')
    expect(of('two')).toBe(other)
  })

  it('stores the cleared list (one step), and an empty list when nothing is shown', async () => {
    await history.clearViewerHistory('one')
    vi.advanceTimersByTime(400)
    const written = setViewerHistory.mock.calls.filter(([id]) => id === 'one').map(([, snapshot]) => snapshot as ViewerHistorySnapshot)
    expect(written.at(-1)?.entries.map((entry) => entry.uri)).toEqual([C])
    expect(written.at(-1)?.positions).toBeUndefined()
    expect(setViewerHistory.mock.calls.some(([id]) => id === 'two')).toBe(false)

    store.useStore.setState({ selectedUri: null })
    await history.clearViewerHistory('one')
    vi.advanceTimersByTime(400)
    expect((setViewerHistory.mock.calls.filter(([id]) => id === 'one').at(-1)?.[1] as ViewerHistorySnapshot).entries).toEqual([])
  })

  it('a read-back still pending when the user clears cannot bring the old steps back', async () => {
    let release: (value: ViewerHistorySnapshot) => void = () => undefined
    viewerHistory.mockImplementation(() => new Promise<ViewerHistorySnapshot>((resolve) => (release = resolve)))
    store.useStore.getState().setViewerHistory('late', visit(EMPTY_HISTORY, C))
    threads.useThreads.setState({ activeThreadId: 'late' } as never)
    const clearing = history.clearViewerHistory('late')
    await Promise.resolve()
    await Promise.resolve()
    release(stored)
    await clearing
    expect(of('late').entries.map((entry) => entry.uri)).toEqual([C])
  })

  it('drops a pending return-to-position instruction but keeps a line jump', async () => {
    store.useStore.setState({ viewerLine: { uri: C, position: { kind: 'line', value: 3 }, nonce: 5 } } as never)
    await history.clearViewerHistory('one')
    expect(store.useStore.getState().viewerLine).toBeNull()
    store.useStore.setState({ viewerLine: { uri: C, line: 3, nonce: 6 } } as never)
    await history.clearViewerHistory('one')
    expect(store.useStore.getState().viewerLine).not.toBeNull()
  })

  it('asks main to clear the saved row (which tells every window) before folding this window', async () => {
    await history.clearViewerHistory('one')
    expect(clearInMain).toHaveBeenCalledWith('one')
  })

  it('a second window showing the same conversation folds its older list when told, so its later scroll cannot write the old list back', async () => {
    // Window 2's memory: 3 steps with positions, already written and in sync. Another window cleared the conversation in main.
    expect(of('one').entries).toHaveLength(3)
    await history.foldClearedHistory('one')
    expect(of('one').entries.map((entry) => entry.uri)).toEqual([C])
    // A scroll report in this window after the clear, then the throttled write.
    history.recordViewerPosition(C, { kind: 'line', value: 77 })
    vi.advanceTimersByTime(400)
    const written = setViewerHistory.mock.calls.filter(([id]) => id === 'one').map(([, snapshot]) => snapshot as ViewerHistorySnapshot)
    expect(written.length).toBeGreaterThan(0)
    for (const snapshot of written) expect(snapshot.entries.map((entry) => entry.uri)).toEqual([C])
    // A conversation this window never loaded is left alone.
    await history.foldClearedHistory('never-loaded')
    expect(store.useStore.getState().viewerHistories['never-loaded']).toBeUndefined()
  })

  it('is not clearable again right after a clear just because the kept file was scrolled', async () => {
    await history.clearViewerHistory('one')
    history.recordViewerPosition(C, { kind: 'line', value: 5 })
    expect(history.hasHistoryToClear(of('one'), C)).toBe(false)
    history.recordViewerPosition(C, { kind: 'line', value: 6 })
    expect(of('one').positions?.[C]).toEqual({ kind: 'line', value: 6 })
    expect(history.hasHistoryToClear(of('one'), C)).toBe(false)
    expect(history.hasHistoryToClear(visit(of('one'), A), A)).toBe(true)
  })
})
