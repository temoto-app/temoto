/**
 * The window layout (TODO 1327, ARCHITECTURE 5.5.1): whether this window hides its sidebar and its ViewerPane. The same two
 * toggles as VS Code's "Toggle Primary Side Bar" (Cmd+B) and "Toggle Secondary Side Bar" (Alt+Cmd+B), reached from the title bar
 * buttons (`LayoutToggles.tsx`), the View menu and the keys.
 *
 * - **No new state for the sidebar**: hiding it is the existing collapse (`useThreads.sidebarCollapsed`, T27). **The viewer's is
 *   the existing fold** (TODO 1297) moved out of `App.tsx` into this store, so the menu, the buttons and the divider share it.
 * - **Per window** (owner decision 2026-11-27). The values used to sit in `localStorage`, which every window of the profile shares
 *   (a new window inherited whatever another one saved last). Main now keeps them per window (`WindowLayouts`): `app-main.tsx` reads
 *   them before the first render (`applyWindowLayout`), and every change is reported back (`installWindowLayoutReport`).
 * - Hiding moves the keyboard focus out of the pane that goes away, to the prompt box (`moveFocusOutOf`).
 * - **Whether the viewer is on screen now** (`isViewerShown`) is a separate, unremembered value: hidden by the user, or folded to the
 *   strip because the window is too narrow (`viewerFits`, measured by `App.tsx`). The report carries it next to the layout; main mutes
 *   the window's Web pages while it is false and checks View > Viewer with it, and the title bar button shows the same.
 *
 * - **The two sizes are part of the layout too** (TODO 1344 (4)): the pane ratio and the sidebar width, per window like the hide flags.
 *   They live in `useWindowSizes`, which `App.tsx` writes **once at the end of a drag** (not per pointermove: the drag itself is local
 *   state, so it stays smooth and sends nothing). A window with no value yet in main takes the old shared `localStorage` value, then
 *   the default (`applyWindowLayout`); the old keys are still written as a mirror, see `commitPaneRatio`.
 *
 * - **The folded role headings are part of the layout too** (TODO 1350 (6), `WindowLayout.rolesCollapsed`): which "Teammates" headings
 *   of the thread list this window has folded. The owner is `roleStore.ts` (`useRoles.collapsed`); this file reports it and applies main's
 *   value, the same way as the sizes. A window main has no list for takes the old shared `localStorage` list (still written as a mirror
 *   by `roleStore.ts`), then nothing folded.
 *
 * - **Maximizing the viewer** (TODO 1359, `viewerMaximized`) is a temporary state over all of this: it changes none of the values
 *   above and is never reported as part of the layout (only next to it, for the View menu's checks). What puts it back is
 *   `viewerMaximize.ts`.
 *
 * The viewer coming back by itself when something is opened in it is `viewerUnfold.ts`.
 */
import { create } from 'zustand'
import { DEFAULT_WINDOW_LAYOUT, parsePaneRatio, parseSidebarWidth, sameWindowLayout, type WindowLayout } from '@shared/window-layout.js'
import { useThreads } from './threadStore.js'
import { viewerFolded } from './viewer-collapse.js'
import { loadCollapsedRoles, useRoles } from './roleStore.js'
import { DEFAULT_PANE_RATIO, loadPaneRatio, savePaneRatio } from './paneRatio.js'
import { DEFAULT_SIDEBAR_WIDTH, loadSidebarWidth, saveSidebarWidth } from './sidebarWidth.js'

interface ViewerLayoutState {
  /** The user hid ViewerPane (the title bar button, Alt+Cmd+B, or dragging the divider to the right edge). */
  readonly viewerHidden: boolean
  /**
   * The window has room for both panes (`viewerFits`); false folds a viewer the user did not hide to its strip. Not part of the
   * layout (never remembered): it follows the window's width. True until `App.tsx` measures.
   */
  readonly viewerFits: boolean
  /**
   * TODO 1359: ViewerPane alone fills the window (VS Code's Toggle Maximized Editor Group). **A temporary state over the layout**:
   * the sidebar, ThreadPane and the dividers are hidden with CSS (kept mounted, so their state and scroll positions stay), nothing of
   * `WindowLayout` changes, and it is never remembered (not across a reload, a relaunch or the restore). See `viewerMaximize.ts`.
   */
  readonly viewerMaximized: boolean
}

export const useViewerLayout = create<ViewerLayoutState>(() => ({
  viewerHidden: DEFAULT_WINDOW_LAYOUT.viewerHidden,
  viewerFits: true,
  viewerMaximized: false
}))

interface WindowSizesState {
  /** The ratio of ThreadPane / ViewerPane (0..1). Kept while the viewer is hidden or folded. */
  readonly paneRatio: number
  /** The sidebar's width in px. Kept while the sidebar is hidden. */
  readonly sidebarWidth: number
}

/** This window's two sizes. Only committed values are here (the end of a drag), never a value in the middle of one. */
export const useWindowSizes = create<WindowSizesState>(() => ({
  paneRatio: DEFAULT_PANE_RATIO,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH
}))

/**
 * Commits the ratio of this window (reported to main by `installWindowLayoutReport`). The old `localStorage` key is written too, as a
 * mirror: windows that main has no value for yet (a restored window from an older record, a window opened with none open) read it,
 * and an older version of the app that is run again finds the latest ratio rather than the one from the update.
 */
export function commitPaneRatio(ratio: number): void {
  savePaneRatio(ratio)
  const checked = parsePaneRatio(ratio)
  if (checked !== undefined && useWindowSizes.getState().paneRatio !== checked) useWindowSizes.setState({ paneRatio: checked })
}

/** Commits the sidebar width of this window (see `commitPaneRatio`). */
export function commitSidebarWidth(width: number): void {
  saveSidebarWidth(width)
  const checked = parseSidebarWidth(width)
  if (checked !== undefined && useWindowSizes.getState().sidebarWidth !== checked) useWindowSizes.setState({ sidebarWidth: checked })
}

export function isViewerHidden(): boolean {
  return useViewerLayout.getState().viewerHidden
}

export function setViewerHidden(hidden: boolean): void {
  if (useViewerLayout.getState().viewerHidden !== hidden) useViewerLayout.setState({ viewerHidden: hidden })
}

/** `App.tsx` reports whether the window has room for both panes. */
export function setViewerFits(fits: boolean): void {
  if (useViewerLayout.getState().viewerFits !== fits) useViewerLayout.setState({ viewerFits: fits })
}

/**
 * Whether ViewerPane is on screen now: maximized (TODO 1359, whatever the layout says), or neither hidden by the user nor folded to
 * the strip (`viewerFolded`).
 */
export function viewerShownOf(state: ViewerLayoutState): boolean {
  return state.viewerMaximized || !viewerFolded(state.viewerHidden, state.viewerFits)
}

export function isViewerMaximized(): boolean {
  return useViewerLayout.getState().viewerMaximized
}

/**
 * The element that had the focus when the viewer was maximized, inside a part that maximizing hides (the prompt box, a sidebar
 * field). It gets the focus back when the layout comes back, unless the focus went somewhere meanwhile.
 */
let focusBeforeMaximize: HTMLElement | null = null

/** The parts that stay on screen while the viewer is maximized: the viewer itself and the title bar (its restore button). */
const MAXIMIZE_KEEPS_SELECTOR = '.viewer-pane, .titlebar'

/**
 * TODO 1359: lets ViewerPane alone fill the window. A focus in a part that goes away (the prompt box, the sidebar) is taken out of it
 * and remembered, so the keys (Esc) reach this document and the restore can give it back. Nothing of the layout changes; a hidden or
 * folded viewer is shown for as long as it is maximized and goes back to hidden / folded on the restore.
 */
export function maximizeViewer(doc: Document = document): void {
  if (isViewerMaximized()) return
  const active = doc.activeElement
  focusBeforeMaximize = null
  if (active instanceof HTMLElement && active !== doc.body && active.closest(MAXIMIZE_KEEPS_SELECTOR) === null) {
    focusBeforeMaximize = active
    active.blur()
  } else if (active instanceof Element && active.closest(TITLEBAR_SELECTOR) !== null) {
    // The title bar's button took the focus as it was clicked (the layout buttons are ordinary buttons): the focus it took is the one
    // to give back, if it came straight from a part that maximizing hides (`installMaximizeFocusMemory`).
    const before = focusBeforeTitlebar
    if (before !== null && before.isConnected && before.closest(MAXIMIZE_KEEPS_SELECTOR) === null) focusBeforeMaximize = before
  }
  useViewerLayout.setState({ viewerMaximized: true })
}

const TITLEBAR_SELECTOR = '.titlebar'

/**
 * Review fix (wave 112): the element that had the focus right before the title bar took it, or null. Cleared when the focus goes
 * nowhere (a click on a blank part) or to anything else outside the title bar, so a stale element is never given back.
 */
let focusBeforeTitlebar: HTMLElement | null = null

/**
 * Follows the focus for `maximizeViewer`: when it moves into the title bar, remembers where it came from. A move to nowhere
 * (`relatedTarget` null) forgets. Returns the uninstall (`installViewerMaximizeExits` installs it with the other exits).
 */
export function installMaximizeFocusMemory(doc: Document): () => void {
  const onFocusOut = (event: FocusEvent): void => {
    const from = event.target
    const to = event.relatedTarget
    if (!(to instanceof Element) || to.closest(TITLEBAR_SELECTOR) === null) {
      if (to === null) focusBeforeTitlebar = null
      return
    }
    // Into the title bar: from outside it, remember that element; from another title bar button, keep what was remembered.
    if (from instanceof HTMLElement && from.closest(TITLEBAR_SELECTOR) === null) focusBeforeTitlebar = from
  }
  const onFocusIn = (event: FocusEvent): void => {
    const into = event.target
    if (into instanceof Element && into.closest(TITLEBAR_SELECTOR) === null) focusBeforeTitlebar = null
  }
  doc.addEventListener('focusout', onFocusOut)
  doc.addEventListener('focusin', onFocusIn)
  return () => {
    doc.removeEventListener('focusout', onFocusOut)
    doc.removeEventListener('focusin', onFocusIn)
    focusBeforeTitlebar = null
  }
}

/**
 * Puts the layout back (the same toggle, Esc, an approval or a question for the conversation shown, or anything that asks for a hidden
 * pane — `viewerMaximize.ts`). The focus remembered by `maximizeViewer` comes back once the panes are drawn again, only if the focus is
 * nowhere now or on the title bar (its restore button just pressed); a focus the user moved, or that the trigger asked for, is left alone.
 */
export function restoreViewerLayout(doc: Document = document): void {
  if (!isViewerMaximized()) return
  const back = focusBeforeMaximize
  focusBeforeMaximize = null
  useViewerLayout.setState({ viewerMaximized: false })
  if (back === null) return
  const view = doc.defaultView
  const giveBack = (): void => {
    const active = doc.activeElement
    const idle = active === null || active === doc.body || active.closest(TITLEBAR_SELECTOR) !== null
    if (back.isConnected && idle) back.focus()
  }
  if (view !== null && typeof view.requestAnimationFrame === 'function') view.requestAnimationFrame(giveBack)
  else giveBack()
}

/** Cmd+Shift+M, View > Maximize Viewer and the title bar's maximize button. */
export function toggleViewerMaximized(): void {
  if (isViewerMaximized()) restoreViewerLayout()
  else maximizeViewer()
}

export function isViewerShown(): boolean {
  return viewerShownOf(useViewerLayout.getState())
}

/** This window's layout now. */
export function currentWindowLayout(): WindowLayout {
  const { paneRatio, sidebarWidth } = useWindowSizes.getState()
  // Sorted: the canonical form `sameWindowLayout` compares (a fold and an unfold back must not look like a change).
  const rolesCollapsed = [...useRoles.getState().collapsed].sort()
  return { sidebarHidden: useThreads.getState().sidebarCollapsed, viewerHidden: isViewerHidden(), paneRatio, sidebarWidth, rolesCollapsed }
}

/** Puts main's value for this window in place (before the first render, so nothing flickers). */
export function applyWindowLayout(layout: WindowLayout): void {
  if (useThreads.getState().sidebarCollapsed !== layout.sidebarHidden) useThreads.setState({ sidebarCollapsed: layout.sidebarHidden })
  setViewerHidden(layout.viewerHidden)
  // A size main has no value for yet starts from the old shared `localStorage` value (read only), then the default.
  useWindowSizes.setState({
    paneRatio: layout.paneRatio ?? loadPaneRatio(),
    sidebarWidth: layout.sidebarWidth ?? loadSidebarWidth()
  })
  // TODO 1350 (6): the same for the folded role headings (an empty list from main is a value: nothing folded in this window).
  useRoles.setState({ collapsed: new Set(layout.rolesCollapsed ?? loadCollapsedRoles()) })
}

/**
 * Reports the layout, with whether the viewer is on screen now (`isViewerShown`), at once and then on each real change of either.
 * The first report is **this window's current layout** (`currentWindowLayout`), not what main handed over: a size main had no value
 * for was filled from `localStorage` by `applyWindowLayout`, and only this report makes it main's. It is never skipped: main may
 * still hold whether the viewer was on screen before a reload of this renderer (and mute the window's pages by it). Returns the unsubscribe.
 */
export function installWindowLayoutReport(
  send: (layout: WindowLayout, viewerShown: boolean, viewerMaximized: boolean) => void
): () => void {
  let last = currentWindowLayout()
  let lastShown = isViewerShown()
  let lastMaximized = isViewerMaximized()
  send(last, lastShown, lastMaximized)
  const report = (): void => {
    const next = currentWindowLayout()
    const shown = isViewerShown()
    const maximized = isViewerMaximized()
    if (sameWindowLayout(next, last) && shown === lastShown && maximized === lastMaximized) return
    last = next
    lastShown = shown
    lastMaximized = maximized
    send(next, shown, maximized)
  }
  const stopThreads = useThreads.subscribe(report)
  const stopViewer = useViewerLayout.subscribe(report)
  const stopSizes = useWindowSizes.subscribe(report)
  const stopRoles = useRoles.subscribe(report)
  return () => {
    stopRoles()
    stopThreads()
    stopViewer()
    stopSizes()
  }
}

/** The part of the pane each toggle hides (the icon bar stays when the sidebar is hidden). */
export const LAYOUT_PANE_SELECTOR = { sidebar: '.sidebar-panel', viewer: '.viewer-pane' } as const

/**
 * Whether hiding the pane matched by `selector` should move the keyboard focus to the prompt box: the focus is inside it (an iframe
 * viewer counts, its element is the active one), or nowhere in this document (`body`: the focus was in a Web page, a native view main
 * hands back when it hides it, or simply nothing). A focus elsewhere (the title bar button just pressed, another pane) stays.
 */
export function focusLeavesWith(selector: string, doc: Document): boolean {
  const active = doc.activeElement
  if (active === null || active === doc.body || active === doc.documentElement) return true
  return active.closest(selector) !== null
}

/** Moves the focus to the prompt box of the conversation shown, when hiding `selector` would strand it (`focusLeavesWith`). */
export function moveFocusOutOf(selector: string, doc: Document = document): void {
  if (!focusLeavesWith(selector, doc)) return
  const threads = useThreads.getState()
  const threadId = threads.activeThreadId
  if (threadId !== null) {
    // The Composer takes it (`takeComposerFocus`); clear first so the same id still counts as a new request.
    if (threads.composerFocus === threadId) useThreads.setState({ composerFocus: null })
    useThreads.setState({ composerFocus: threadId })
    return
  }
  const active = doc.activeElement
  if (active instanceof HTMLElement && active.closest(selector) !== null) active.blur()
}

/**
 * Alt+Cmd+B, View > Viewer and the title bar's viewer button, by **whether the viewer is on screen** (`fits`: the window has room
 * for both panes, as `App.tsx` measures it now). Off it — hidden by the user, or folded to the strip of a narrow window — it opens
 * as pressing the strip does (`expand`, which also collapses the sidebar to make room). On it, it hides, moving a focus inside the
 * viewer (or in a Web page) to the prompt box.
 */
export function toggleViewerLayout(fits: boolean, expand: () => void): void {
  // Maximized (TODO 1359), the viewer is on screen: the layout comes back with the viewer hidden.
  if (isViewerMaximized()) {
    restoreViewerLayout()
    moveFocusOutOf(LAYOUT_PANE_SELECTOR.viewer)
    setViewerHidden(true)
    return
  }
  if (viewerFolded(isViewerHidden(), fits)) {
    expand()
    return
  }
  moveFocusOutOf(LAYOUT_PANE_SELECTOR.viewer)
  setViewerHidden(true)
}

/** Cmd+B and the title bar's sidebar button. The collapse itself is `toggleSidebar` (T27); this adds the focus rule. */
export function toggleSidebarLayout(): void {
  // Maximized (TODO 1359), the sidebar is off the screen: the layout comes back with the sidebar shown.
  if (isViewerMaximized()) {
    restoreViewerLayout()
    if (useThreads.getState().sidebarCollapsed) useThreads.getState().toggleSidebar()
    return
  }
  const threads = useThreads.getState()
  if (!threads.sidebarCollapsed) moveFocusOutOf(LAYOUT_PANE_SELECTOR.sidebar)
  useThreads.getState().toggleSidebar()
}
