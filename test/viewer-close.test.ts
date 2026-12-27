/**
 * TODO 1297 / 1326: closing the view in front works like closing a browser tab (`viewer-close.ts`). One rule for a file (⌘W)
 * and a Web tab (⌘W, the Sidebar's tab close): an earlier step still open, else a later one, else the empty state.
 * Pure functions (and the store wiring); neither the model nor main is used.
 */
import { describe, expect, it } from 'vitest'
import { dropClosedTabSteps, planViewerClose } from '../src/renderer/src/viewer-close.js'
import type { HistoryEntry, ViewerHistory } from '../src/renderer/src/viewer-history.js'
import { EMPTY_WEB_TABS, WEB_BLANK_URL, type WebTabsState } from '../src/shared/web-tabs.js'

function entry(uri: string, highlight: string | null = null): HistoryEntry {
  return { uri, highlight, at: 0, byKeys: false }
}

function history(uris: readonly string[], index = uris.length - 1): ViewerHistory {
  return { entries: uris.map((uri) => entry(uri)), index }
}

const A = 'file:///p/a.md'
const B = 'file:///p/b.md'
const C = 'file:///p/c.md'
const WEB = 'https://example.com/'

function tabs(...urls: string[]): WebTabsState {
  return {
    tabs: urls.map((url, i) => ({ id: `t${i}`, url, title: '', favicon: null })),
    activeId: urls.length === 0 ? null : 't0'
  }
}

describe('planViewerClose', () => {
  it('moves to the view seen just before and drops the closed one from the history', () => {
    const plan = planViewerClose(history([A, B, C]), C, EMPTY_WEB_TABS)
    expect(plan.target).toEqual({ kind: 'file', uri: B, highlight: null, position: null })
    expect(plan.history.entries.map((e) => e.uri)).toEqual([A, B])
    expect(plan.history.index).toBe(1)
  })

  it('drops every step of the closed view, so closing again never returns to it', () => {
    const first = planViewerClose(history([A, B, A, C]), C, EMPTY_WEB_TABS)
    expect(first.target).toMatchObject({ kind: 'file', uri: A })
    const second = planViewerClose(first.history, A, EMPTY_WEB_TABS)
    expect(second.target).toMatchObject({ kind: 'file', uri: B })
    expect(second.history.entries.map((e) => e.uri)).toEqual([B])
    const third = planViewerClose(second.history, B, EMPTY_WEB_TABS)
    expect(third.target).toEqual({ kind: 'empty' })
    expect(third.history.entries).toEqual([])
    expect(third.history.index).toBe(-1)
  })

  it('goes to a later step when nothing earlier is left (closing at a position reached by going back)', () => {
    const plan = planViewerClose(history([A, B, C], 0), A, EMPTY_WEB_TABS)
    expect(plan.target).toMatchObject({ kind: 'file', uri: B })
    expect(plan.history.entries.map((e) => e.uri)).toEqual([B, C])
    expect(plan.history.index).toBe(0)
  })

  it('keeps the search term and the position seen in the destination', () => {
    const base: ViewerHistory = {
      entries: [entry(A, 'needle'), entry(B)],
      index: 1,
      positions: { [A]: { kind: 'line', value: 40 }, [B]: { kind: 'line', value: 3 } }
    }
    const plan = planViewerClose(base, B, EMPTY_WEB_TABS)
    expect(plan.target).toEqual({ kind: 'file', uri: A, highlight: 'needle', position: { kind: 'line', value: 40 } })
    expect({ ...plan.history.positions }).toEqual({ [A]: { kind: 'line', value: 40 } })
  })

  it('goes to a Web step only while its tab is still open, and never to a blank tab', () => {
    const open = planViewerClose(history([WEB, WEB_BLANK_URL, A]), A, tabs(WEB))
    expect(open.target).toMatchObject({ kind: 'tab', tab: { url: WEB } })
    const closed = planViewerClose(history([B, WEB, WEB_BLANK_URL, A]), A, EMPTY_WEB_TABS)
    expect(closed.target).toMatchObject({ kind: 'file', uri: B })
  })

  it('shows the empty state when there is nothing to go back to', () => {
    expect(planViewerClose(undefined, A, EMPTY_WEB_TABS).target).toEqual({ kind: 'empty' })
    expect(planViewerClose(history([A]), A, EMPTY_WEB_TABS).target).toEqual({ kind: 'empty' })
  })

  it('does not skip the step in front when the history is out of step with the view', () => {
    // The shown view (C) is not the current step (B): B is the view seen just before.
    const plan = planViewerClose(history([A, B]), C, EMPTY_WEB_TABS)
    expect(plan.target).toMatchObject({ kind: 'file', uri: B })
    expect(plan.history.entries.map((e) => e.uri)).toEqual([A, B])
  })
})

describe('planViewerClose: closing a Web tab (TODO 1326)', () => {
  const P = 'https://p.example/'
  const Q = 'https://q.example/'
  const R = 'https://r.example/'

  it('goes to an earlier step whose tab is still open, skipping steps whose tabs are gone', () => {
    // The tabs after the close: P is closed, Q is gone too, R is open.
    const plan = planViewerClose(history([R, Q, A, P]), P, tabs(R))
    expect(plan.target).toMatchObject({ kind: 'file', uri: A })
    const webOnly = planViewerClose(history([R, Q, P]), P, tabs(R))
    expect(webOnly.target).toMatchObject({ kind: 'tab', tab: { url: R } })
    expect(webOnly.history.entries.map((e) => e.uri)).toEqual([R, Q])
    expect(webOnly.history.index).toBe(0)
  })

  it('goes to a later step when nothing earlier is open (closing at a position reached by going back)', () => {
    const plan = planViewerClose(history([Q, P, R], 1), P, tabs(R))
    expect(plan.target).toMatchObject({ kind: 'tab', tab: { url: R } })
  })

  it("shows the empty state rather than an open tab that is not in this conversation's history", () => {
    // Q is open in the window (another conversation opened it) but this conversation never looked at it.
    const plan = planViewerClose(history([P]), P, tabs(Q))
    expect(plan.target).toEqual({ kind: 'empty' })
    expect(planViewerClose(undefined, P, tabs(Q)).target).toEqual({ kind: 'empty' })
  })

  it('closing a blank tab goes back to the page seen before it', () => {
    const plan = planViewerClose(history([A, Q, WEB_BLANK_URL]), WEB_BLANK_URL, tabs(Q))
    expect(plan.target).toMatchObject({ kind: 'tab', tab: { url: Q } })
  })

  it('review Y2: blank steps go with the close when no blank tab is left, and stay while one is open', () => {
    // + then a URL typed into the blank tab gives [A, blank, P]; closing that tab (now P) leaves no blank tab.
    const typed = planViewerClose(history([A, WEB_BLANK_URL, P]), P, tabs(Q))
    expect(typed.target).toMatchObject({ kind: 'file', uri: A })
    expect(typed.history.entries.map((e) => e.uri)).toEqual([A])
    // Merges what dropping the blank step leaves adjacent ([A, blank, A, P] -> [A]).
    expect(planViewerClose(history([A, WEB_BLANK_URL, A, P]), P, tabs(Q)).history.entries.map((e) => e.uri)).toEqual([A])
    // Another blank tab is still open: its step stays (it is still never a destination).
    const kept = planViewerClose(history([A, WEB_BLANK_URL, P]), P, tabs(Q, WEB_BLANK_URL))
    expect(kept.target).toMatchObject({ kind: 'file', uri: A })
    expect(kept.history.entries.map((e) => e.uri)).toEqual([A, WEB_BLANK_URL])
  })
})

describe('planViewerClose: adjacent steps of one URI (TODO 1297 review)', () => {
  it('merges the two A steps left behind when B is dropped from [A, B, A], so forward has nowhere to go', () => {
    const plan = planViewerClose(history([A, B, A], 1), B, EMPTY_WEB_TABS)
    expect(plan.target).toMatchObject({ kind: 'file', uri: A })
    expect(plan.history.entries.map((e) => e.uri)).toEqual([A])
    expect(plan.history.index).toBe(0)
  })

  it('points the index at the merged step that holds the destination, and keeps its search term', () => {
    const base: ViewerHistory = {
      entries: [entry(C), entry(A, 'old'), entry(B), entry(A, 'new'), entry(B), entry(C)],
      index: 4
    }
    const plan = planViewerClose(base, B, EMPTY_WEB_TABS)
    // Nearest earlier step is the second A (index 3): its search term is the one the viewer goes back to.
    expect(plan.target).toEqual({ kind: 'file', uri: A, highlight: 'new', position: null })
    expect(plan.history.entries.map((e) => [e.uri, e.highlight])).toEqual([
      [C, null],
      [A, 'new'],
      [C, null]
    ])
    expect(plan.history.index).toBe(1)
  })

  it('merges in the history left for the empty state too', () => {
    const plan = planViewerClose(history([WEB, A, WEB], 1), A, EMPTY_WEB_TABS)
    expect(plan.target).toEqual({ kind: 'empty' })
    expect(plan.history.entries.map((e) => e.uri)).toEqual([WEB])
    // The start page at the bottom is what is on screen (TODO 1521).
    expect(plan.history.index).toBe(-1)
  })
})

describe('closeShownView (wiring)', () => {
  it('moves the viewer to the previous view, then to the empty state', async () => {
    const { useStore } = await import('../src/renderer/src/store.js')
    const { useThreads } = await import('../src/renderer/src/threadStore.js')
    const { closeShownView } = await import('../src/renderer/src/viewerHistory.js')
    useThreads.setState({ activeThreadId: 't1' })
    useStore.setState({ selectedUri: B, viewerHistories: { t1: history([A, B]) } })
    closeShownView()
    expect(useStore.getState().selectedUri).toBe(A)
    expect(useStore.getState().viewerHistories.t1?.entries.map((e) => e.uri)).toEqual([A])
    closeShownView()
    expect(useStore.getState().selectedUri).toBeNull()
    expect(useStore.getState().viewerHistories.t1?.entries).toEqual([])
  })
})

describe('TODO 1329 (3): a tab that was not in front is closed', () => {
  const OTHER = 'https://other.example/'

  it('takes the closed page out of the history and keeps what is shown', () => {
    const h = history([A, OTHER, B, A].slice(0, 3), 2)
    const next = dropClosedTabSteps(h, OTHER, tabs(WEB))
    expect(next.entries.map((e) => e.uri)).toEqual([A, B])
    expect(next.index).toBe(1)
  })

  it('merges the neighbors a dropped step leaves side by side', () => {
    const next = dropClosedTabSteps(history([A, OTHER, A], 2), OTHER, tabs(WEB))
    expect(next.entries.map((e) => e.uri)).toEqual([A])
    expect(next.index).toBe(0)
  })

  it('leaves the history alone while another tab still shows the page', () => {
    const h = history([A, WEB, B], 2)
    expect(dropClosedTabSteps(h, WEB, tabs(WEB))).toBe(h)
  })

  it('drops the blank steps when no blank tab is left', () => {
    const next = dropClosedTabSteps(history([A, WEB_BLANK_URL, B], 2), WEB_BLANK_URL, tabs(WEB))
    expect(next.entries.map((e) => e.uri)).toEqual([A, B])
    expect(next.index).toBe(1)
  })
})

describe('TODO 1329 (4): two tabs on one URL', () => {
  it('keeps the page step when the other tab is still open', () => {
    const plan = planViewerClose(history([A, WEB], 1), WEB, tabs(WEB))
    expect(plan.history.entries.map((e) => e.uri)).toContain(WEB)
  })

  it('drops the page step when the last tab on it is closed', () => {
    const plan = planViewerClose(history([A, WEB], 1), WEB, tabs())
    expect(plan.history.entries.map((e) => e.uri)).toEqual([A])
    expect(plan.target).toMatchObject({ kind: 'file', uri: A })
  })
})
