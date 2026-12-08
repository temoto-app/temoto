// @vitest-environment jsdom
/**
 * TODO 1350 (6): the folded role ("Teammates") headings of the thread list are per window (main's `WindowLayouts`), like the pane sizes.
 *
 * - The value from the renderer is re-validated (a broken list does not take the flags down; an empty list is a real value).
 * - Windows are independent; a new window copies the list of the window it was opened from, then is independent.
 * - The quit record carries the list; an old record (no list) is read as before.
 * - The renderer: main's value wins, a window with none takes the old shared `localStorage` list, an empty list from main is not
 *   replaced by it; a fold is reported once; the old key keeps being written as a mirror.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_WINDOW_LAYOUT, parseWindowLayout, sameWindowLayout } from '../src/shared/window-layout.js'
import { WindowLayouts, planRestore, snapshotSession } from '../src/main/windows.js'
import { WINDOW_BOUNDS } from '../src/common/settings-keys.js'
import { applyWindowLayout, currentWindowLayout, installWindowLayoutReport, setViewerFits, setViewerHidden } from '../src/renderer/src/windowLayout.js'
import { ROLE_COLLAPSED_KEY, resetRolesForTest, useRoles } from '../src/renderer/src/roleStore.js'
import { useThreads } from '../src/renderer/src/threadStore.js'

const OK = { x: 100, y: 80, width: 1200, height: 800 }
const B = { x: 140, y: 120, width: 1000, height: 700 }
const ONE_DISPLAY = [{ x: 0, y: 0, width: 1600, height: 1000 }]
const FLAGS = { sidebarHidden: false, viewerHidden: false }

describe('parseWindowLayout rolesCollapsed (the value from the renderer)', () => {
  it('keeps a list sorted and without duplicates, and an empty list too', () => {
    expect(parseWindowLayout({ ...FLAGS, rolesCollapsed: ['b', 'a', 'b'] })).toEqual({ ...FLAGS, rolesCollapsed: ['a', 'b'] })
    expect(parseWindowLayout({ ...FLAGS, rolesCollapsed: [] })).toEqual({ ...FLAGS, rolesCollapsed: [] })
  })

  it('drops a broken list on its own and keeps the flags and the sizes', () => {
    const tooMany = Array.from({ length: 201 }, (_, i) => `r${i}`)
    for (const bad of ['a', 1, null, {}, [1], ['a', null], [''], ['x'.repeat(101)], tooMany]) {
      expect(parseWindowLayout({ sidebarHidden: true, viewerHidden: false, paneRatio: 0.4, rolesCollapsed: bad })).toEqual({
        sidebarHidden: true,
        viewerHidden: false,
        paneRatio: 0.4
      })
    }
  })

  it('an old shape (no list) is still read, with no list', () => {
    expect(parseWindowLayout(FLAGS)).toEqual(FLAGS)
  })

  it('compares lists by content, and an absent list differs from an empty one', () => {
    expect(sameWindowLayout({ ...FLAGS, rolesCollapsed: ['a'] }, { ...FLAGS, rolesCollapsed: ['a'] })).toBe(true)
    expect(sameWindowLayout({ ...FLAGS, rolesCollapsed: ['a'] }, { ...FLAGS, rolesCollapsed: ['b'] })).toBe(false)
    expect(sameWindowLayout({ ...FLAGS, rolesCollapsed: [] }, FLAGS)).toBe(false)
  })
})

describe('WindowLayouts rolesCollapsed (per window in main)', () => {
  it('a change in one window does not move another window', () => {
    const layouts = new WindowLayouts()
    layouts.report(1, { ...FLAGS, rolesCollapsed: ['a'] })
    layouts.report(2, { ...FLAGS, rolesCollapsed: ['b'] })
    layouts.report(2, { ...FLAGS, rolesCollapsed: [] })
    expect(layouts.get(1).rolesCollapsed).toEqual(['a'])
    expect(layouts.get(2).rolesCollapsed).toEqual([])
  })

  it('a report without a list keeps the list main had', () => {
    const layouts = new WindowLayouts()
    layouts.report(1, { ...FLAGS, rolesCollapsed: ['a'] })
    layouts.report(1, { ...FLAGS, viewerHidden: true })
    expect(layouts.get(1)).toEqual({ ...FLAGS, viewerHidden: true, rolesCollapsed: ['a'] })
  })

  it('a new window copies the list (not the hidden flags) of the window it was opened from, then is independent', () => {
    const layouts = new WindowLayouts()
    layouts.report(1, { sidebarHidden: true, viewerHidden: true, rolesCollapsed: ['a'] })
    layouts.inheritSizes(2, 1)
    expect(layouts.get(2)).toEqual({ ...FLAGS, rolesCollapsed: ['a'] })
    layouts.report(2, { ...FLAGS, rolesCollapsed: ['a', 'c'] })
    expect(layouts.get(1).rolesCollapsed).toEqual(['a'])
  })

  it('an opener with no list leaves the new window with none (the renderer then falls back)', () => {
    const layouts = new WindowLayouts()
    layouts.inheritSizes(2, 1)
    expect(layouts.get(2)).toEqual(DEFAULT_WINDOW_LAYOUT)
  })
})

describe('quit record and restore with the folded list', () => {
  it('a round trip brings each window back with its own list (an empty one too); closed positions carry none', () => {
    const snapshot = snapshotSession(
      [],
      [
        { bounds: OK, threadId: 't1', focused: false, maximized: false, layout: { ...FLAGS, rolesCollapsed: ['a', 'b'] } },
        { bounds: B, threadId: 't2', focused: true, maximized: false, layout: { ...FLAGS, rolesCollapsed: [] } }
      ]
    )
    for (const closed of snapshot.filter((state) => state.restore !== true)) {
      expect(Object.keys(closed).sort()).toEqual(['height', 'width', 'x', 'y'])
    }
    const saved = WINDOW_BOUNDS.parse(WINDOW_BOUNDS.serialize(snapshot))
    expect(planRestore({ saved, displays: ONE_DISPLAY, threadExists: () => true })).toEqual([
      { bounds: OK, threadId: 't1', maximized: false, layout: { ...FLAGS, rolesCollapsed: ['a', 'b'] } },
      { bounds: B, threadId: 't2', maximized: false, layout: { ...FLAGS, rolesCollapsed: [] } }
    ])
  })

  it('an old record restores as before, and a broken stored list is dropped without the flags', () => {
    const old = [{ ...OK, restore: true, threadId: 't1', viewerHidden: true }]
    expect(planRestore({ saved: WINDOW_BOUNDS.parse(JSON.stringify(old)), displays: ONE_DISPLAY, threadExists: () => true })).toEqual([
      { bounds: OK, threadId: 't1', maximized: false, layout: { ...FLAGS, viewerHidden: true } }
    ])
    const broken = [{ ...OK, restore: true, threadId: 't1', viewerHidden: true, rolesCollapsed: [1, 2] }]
    expect(planRestore({ saved: WINDOW_BOUNDS.parse(JSON.stringify(broken)), displays: ONE_DISPLAY, threadExists: () => true })).toEqual([
      { bounds: OK, threadId: 't1', maximized: false, layout: { ...FLAGS, viewerHidden: true } }
    ])
  })
})

describe('the renderer side (windowLayout.ts / roleStore.ts)', () => {
  beforeEach(() => {
    localStorage.clear()
    resetRolesForTest()
    useThreads.setState({ sidebarCollapsed: false } as never)
    setViewerHidden(false)
    setViewerFits(true)
  })

  it("main's list wins over the old shared localStorage list, and an empty one from main is kept", () => {
    localStorage.setItem(ROLE_COLLAPSED_KEY, JSON.stringify(['old']))
    applyWindowLayout({ ...FLAGS, rolesCollapsed: ['mine'] })
    expect([...useRoles.getState().collapsed]).toEqual(['mine'])
    applyWindowLayout({ ...FLAGS, rolesCollapsed: [] })
    expect([...useRoles.getState().collapsed]).toEqual([])
  })

  it('a window main has no list for takes the old localStorage list, then nothing folded', () => {
    localStorage.setItem(ROLE_COLLAPSED_KEY, JSON.stringify(['old']))
    applyWindowLayout(FLAGS)
    expect([...useRoles.getState().collapsed]).toEqual(['old'])
    localStorage.clear()
    applyWindowLayout(FLAGS)
    expect([...useRoles.getState().collapsed]).toEqual([])
  })

  it('the layout carries the sorted list, a fold is reported once, and the old key is still written', () => {
    applyWindowLayout({ ...FLAGS, rolesCollapsed: ['b'] })
    const sent: unknown[] = []
    const stop = installWindowLayoutReport((layout) => sent.push(layout.rolesCollapsed))
    expect(sent).toEqual([['b']])
    useRoles.getState().toggleCollapsed('a')
    expect(sent).toEqual([['b'], ['a', 'b']])
    expect(JSON.parse(localStorage.getItem(ROLE_COLLAPSED_KEY) ?? '[]')).toEqual(['b', 'a'])
    expect(currentWindowLayout().rolesCollapsed).toEqual(['a', 'b'])
    useRoles.getState().toggleCollapsed('a')
    expect(sent).toEqual([['b'], ['a', 'b'], ['b']])
    stop()
  })
})
