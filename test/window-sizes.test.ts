// @vitest-environment jsdom
/**
 * TODO 1344 (4): the pane ratio and the sidebar width are per window (main's `WindowLayouts`), like the hide flags.
 *
 * - The value from the renderer is re-validated field by field (a broken size does not take the flags down).
 * - Windows are independent; a new window starts with the sizes of the window it was opened from, and both panes shown.
 * - The quit record carries the sizes; an old record (no sizes) is read as before.
 * - The renderer: main's value wins, a window with none takes the old shared `localStorage` value, then the default; a commit is
 *   reported once; the old keys are not removed.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_WINDOW_LAYOUT, parseWindowLayout } from '../src/shared/window-layout.js'
import { WindowLayouts, openerViewId, planRestore, snapshotSession } from '../src/main/windows.js'
import { WINDOW_BOUNDS } from '../src/common/settings-keys.js'
import {
  applyWindowLayout,
  commitPaneRatio,
  commitSidebarWidth,
  installWindowLayoutReport,
  setViewerFits,
  setViewerHidden,
  useWindowSizes
} from '../src/renderer/src/windowLayout.js'
import { PANE_RATIO_KEY } from '../src/renderer/src/paneRatio.js'
import { SIDEBAR_WIDTH_KEY } from '../src/renderer/src/sidebarWidth.js'
import { useThreads } from '../src/renderer/src/threadStore.js'

const OK = { x: 100, y: 80, width: 1200, height: 800 }
const B = { x: 140, y: 120, width: 1000, height: 700 }
const ONE_DISPLAY = [{ x: 0, y: 0, width: 1600, height: 1000 }]
const FLAGS = { sidebarHidden: false, viewerHidden: false }

describe('parseWindowLayout sizes (the value from the renderer)', () => {
  it('keeps valid sizes, rounds them, and ignores unknown fields', () => {
    expect(parseWindowLayout({ ...FLAGS, paneRatio: 0.123456, sidebarWidth: 300.4, extra: 1 })).toEqual({
      ...FLAGS,
      paneRatio: 0.1235,
      sidebarWidth: 300
    })
  })

  it('drops a broken size on its own and keeps the flags and the other size', () => {
    for (const bad of [0, 1, -0.2, 1.5, Number.NaN, Infinity, '0.5', null, {}]) {
      expect(parseWindowLayout({ sidebarHidden: true, viewerHidden: true, paneRatio: bad, sidebarWidth: 250 })).toEqual({
        sidebarHidden: true,
        viewerHidden: true,
        sidebarWidth: 250
      })
    }
    for (const bad of [179, 641, Number.NaN, -Infinity, '300', true]) {
      expect(parseWindowLayout({ ...FLAGS, viewerHidden: true, paneRatio: 0.4, sidebarWidth: bad })).toEqual({
        sidebarHidden: false,
        viewerHidden: true,
        paneRatio: 0.4
      })
    }
  })

  it('an old shape (flags only) is still read, with no sizes', () => {
    expect(parseWindowLayout(FLAGS)).toEqual(FLAGS)
  })
})

describe('WindowLayouts sizes (per window in main)', () => {
  it('a change in one window does not move another window', () => {
    const layouts = new WindowLayouts()
    layouts.set(1, { ...FLAGS, paneRatio: 0.3, sidebarWidth: 200 })
    layouts.set(2, { ...FLAGS, paneRatio: 0.7 })
    expect(layouts.get(1)).toEqual({ ...FLAGS, paneRatio: 0.3, sidebarWidth: 200 })
    expect(layouts.get(2)).toEqual({ ...FLAGS, paneRatio: 0.7 })
    layouts.set(1, { ...FLAGS, paneRatio: 0.4, sidebarWidth: 200 })
    expect(layouts.get(2)).toEqual({ ...FLAGS, paneRatio: 0.7 })
    layouts.forget(1)
    expect(layouts.get(2)).toEqual({ ...FLAGS, paneRatio: 0.7 })
  })

  it('a new window copies the sizes (not the hidden flags) of the window it was opened from, then is independent', () => {
    const layouts = new WindowLayouts()
    layouts.set(1, { sidebarHidden: true, viewerHidden: true, paneRatio: 0.3, sidebarWidth: 250 })
    layouts.inheritSizes(2, 1)
    expect(layouts.get(2)).toEqual({ ...FLAGS, paneRatio: 0.3, sidebarWidth: 250 })
    layouts.set(2, { ...FLAGS, paneRatio: 0.6, sidebarWidth: 250 })
    layouts.set(1, { sidebarHidden: true, viewerHidden: true, paneRatio: 0.2, sidebarWidth: 300 })
    expect(layouts.get(2)).toEqual({ ...FLAGS, paneRatio: 0.6, sidebarWidth: 250 })
  })

  it('with no opener, or an opener with no sizes, the new window has none (the renderer then falls back)', () => {
    const layouts = new WindowLayouts()
    layouts.inheritSizes(2, null)
    expect(layouts.get(2)).toEqual(DEFAULT_WINDOW_LAYOUT)
    layouts.set(1, { sidebarHidden: true, viewerHidden: false })
    layouts.inheritSizes(3, 1)
    expect(layouts.get(3)).toEqual(DEFAULT_WINDOW_LAYOUT)
    layouts.inheritSizes(4, 99)
    expect(layouts.get(4)).toEqual(DEFAULT_WINDOW_LAYOUT)
    layouts.inheritSizes(1, 1)
    expect(layouts.get(1)).toEqual({ sidebarHidden: true, viewerHidden: false })
  })
})

describe('quit record and restore with sizes', () => {
  it('a round trip brings each window back with its own sizes; closed positions carry none', () => {
    const snapshot = snapshotSession(
      [],
      [
        { bounds: OK, threadId: 't1', focused: false, maximized: false, layout: { ...FLAGS, viewerHidden: true, paneRatio: 0.3, sidebarWidth: 220 } },
        { bounds: B, threadId: 't2', focused: true, maximized: false, layout: { ...FLAGS, paneRatio: 0.65 } }
      ]
    )
    for (const closed of snapshot.filter((state) => state.restore !== true)) {
      expect(Object.keys(closed).sort()).toEqual(['height', 'width', 'x', 'y'])
    }
    const saved = WINDOW_BOUNDS.parse(WINDOW_BOUNDS.serialize(snapshot))
    expect(planRestore({ saved, displays: ONE_DISPLAY, threadExists: () => true })).toEqual([
      { bounds: OK, threadId: 't1', maximized: false, layout: { ...FLAGS, viewerHidden: true, paneRatio: 0.3, sidebarWidth: 220 } },
      { bounds: B, threadId: 't2', maximized: false, layout: { ...FLAGS, paneRatio: 0.65 } }
    ])
  })

  it('an old record (no sizes) restores as before, and a broken stored size is dropped without the flags', () => {
    const old = WINDOW_BOUNDS.parse(JSON.stringify([{ ...OK, restore: true, threadId: 't1', sidebarHidden: true }]))
    expect(planRestore({ saved: old, displays: ONE_DISPLAY, threadExists: () => true })).toEqual([
      { bounds: OK, threadId: 't1', maximized: false, layout: { sidebarHidden: true, viewerHidden: false } }
    ])
    const broken = WINDOW_BOUNDS.parse(
      JSON.stringify([{ ...OK, restore: true, viewerHidden: true, paneRatio: 7, sidebarWidth: 'wide' }, { ...B, restore: true, paneRatio: 0.4 }])
    )
    expect(broken).toEqual([{ ...OK, restore: true, viewerHidden: true }, { ...B, restore: true, paneRatio: 0.4 }])
    expect(planRestore({ saved: [], displays: ONE_DISPLAY, threadExists: () => true })).toEqual([])
  })
})

describe('the renderer side (sizes in windowLayout.ts)', () => {
  beforeEach(() => {
    localStorage.clear()
    useThreads.setState({ sidebarCollapsed: false } as never)
    setViewerHidden(false)
    setViewerFits(true)
    useWindowSizes.setState({ paneRatio: 0.5, sidebarWidth: 320 })
  })

  it("main's value wins over the old shared localStorage value", () => {
    localStorage.setItem(PANE_RATIO_KEY, '0.8')
    localStorage.setItem(SIDEBAR_WIDTH_KEY, '500')
    applyWindowLayout({ ...FLAGS, paneRatio: 0.3, sidebarWidth: 200 })
    expect(useWindowSizes.getState()).toEqual({ paneRatio: 0.3, sidebarWidth: 200 })
  })

  it('a window main has no size for takes the old localStorage value (each size on its own), then the default', () => {
    localStorage.setItem(PANE_RATIO_KEY, '0.8')
    applyWindowLayout(FLAGS)
    expect(useWindowSizes.getState()).toEqual({ paneRatio: 0.8, sidebarWidth: 320 })
    localStorage.setItem(PANE_RATIO_KEY, 'garbage')
    localStorage.setItem(SIDEBAR_WIDTH_KEY, '9999')
    applyWindowLayout(FLAGS)
    expect(useWindowSizes.getState()).toEqual({ paneRatio: 0.5, sidebarWidth: 320 })
  })

  it('the layout carries the sizes, a commit is reported once, and the sizes survive hiding the panes', () => {
    applyWindowLayout({ ...FLAGS, paneRatio: 0.3, sidebarWidth: 200 })
    const sent: unknown[] = []
    const stop = installWindowLayoutReport((layout) => sent.push(layout))
    sent.length = 0
    commitPaneRatio(0.42)
    expect(sent).toEqual([{ ...FLAGS, paneRatio: 0.42, sidebarWidth: 200, rolesCollapsed: [] }])
    commitPaneRatio(0.42)
    expect(sent).toHaveLength(1)
    commitSidebarWidth(260)
    setViewerHidden(true)
    useThreads.getState().toggleSidebar()
    expect(sent.at(-1)).toEqual({ sidebarHidden: true, viewerHidden: true, paneRatio: 0.42, sidebarWidth: 260, rolesCollapsed: [] })
    stop()
  })

  it('a commit keeps writing the old keys (never removes them), and ignores a value that cannot be a size', () => {
    localStorage.setItem(PANE_RATIO_KEY, '0.8')
    commitPaneRatio(0.25)
    commitSidebarWidth(400)
    expect(localStorage.getItem(PANE_RATIO_KEY)).toBe('0.2500')
    expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe('400')
    commitPaneRatio(Number.NaN)
    commitPaneRatio(1)
    commitSidebarWidth(Number.NaN)
    expect(useWindowSizes.getState()).toEqual({ paneRatio: 0.25, sidebarWidth: 400 })
  })
})

describe('review fixes (wave 110 Y)', () => {
  beforeEach(() => {
    localStorage.clear()
    useThreads.setState({ sidebarCollapsed: false } as never)
    setViewerHidden(false)
    setViewerFits(true)
    useWindowSizes.setState({ paneRatio: 0.5, sidebarWidth: 320 })
  })

  it('Y1: the first report carries the values taken from localStorage, not main\'s layout without sizes', () => {
    localStorage.setItem(PANE_RATIO_KEY, '0.8')
    localStorage.setItem(SIDEBAR_WIDTH_KEY, '500')
    const fromMain = FLAGS
    applyWindowLayout(fromMain)
    const sent: unknown[] = []
    const stop = installWindowLayoutReport((layout) => sent.push(layout))
    expect(sent).toEqual([{ ...FLAGS, paneRatio: 0.8, sidebarWidth: 500, rolesCollapsed: [] }])
    stop()
  })

  it('Y2: the opener is the focused window only when it is one of ours, else the latest', () => {
    expect(openerViewId(5, [3, 5, 7])).toBe(5)
    expect(openerViewId(99, [3, 5, 7])).toBe(7)
    expect(openerViewId(null, [3, 5, 7])).toBe(7)
    expect(openerViewId(null, [])).toBeNull()
    expect(openerViewId(99, [])).toBeNull()
  })

  it('Y3: a report whose size field is missing keeps the size main already had', () => {
    const layouts = new WindowLayouts()
    layouts.set(1, { ...FLAGS, paneRatio: 0.3, sidebarWidth: 250 })
    const broken = parseWindowLayout({ sidebarHidden: true, viewerHidden: false, paneRatio: 0.4, sidebarWidth: 9999 })
    expect(broken).not.toBeNull()
    layouts.report(1, broken as NonNullable<typeof broken>)
    expect(layouts.get(1)).toEqual({ sidebarHidden: true, viewerHidden: false, paneRatio: 0.4, sidebarWidth: 250 })
    layouts.report(2, { ...FLAGS })
    expect(layouts.get(2)).toEqual(DEFAULT_WINDOW_LAYOUT)
  })

  it('Y3: a commit outside the range never reaches the store', () => {
    commitSidebarWidth(9999)
    commitSidebarWidth(10)
    commitPaneRatio(0)
    commitPaneRatio(1.2)
    expect(useWindowSizes.getState()).toEqual({ paneRatio: 0.5, sidebarWidth: 320 })
    commitSidebarWidth(300.4)
    expect(useWindowSizes.getState().sidebarWidth).toBe(300)
  })
})
