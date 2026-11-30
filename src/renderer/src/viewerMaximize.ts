/**
 * TODO 1359 (ARCHITECTURE 5.5.1.2): what puts a maximized viewer back. The state itself is `useViewerLayout.viewerMaximized`
 * (`windowLayout.ts`), a temporary state over the window layout; this module only decides when it ends.
 *
 * - **A person is needed in the conversation shown** (owner decision 2026-12-01): an approval, a multiple-choice question or a plan
 *   for this window's conversation arrives while ThreadPane is hidden. The source is the store's `approvals` (the same list the
 *   Composer's place shows, `ApprovalOrComposer`), so nothing new is counted. Only a new item counts: one that was already waiting
 *   when the viewer was maximized was in front of the user then. A switch to a conversation that has one waiting counts too.
 * - **Something asks for a hidden part** (VS Code's maximized group gives way the same way): the sidebar's mode, the sidebar
 *   collapse, a request for the prompt box's focus, a thread selected, a search field asked for, or settings / a scheduled run / an
 *   extension's detail opened in ThreadPane's place.
 * - **Esc** (`maximizeEscapeLeaves`), when nothing of this document used it. **Decided after the whole dispatch** (a task later), so
 *   a band or a popup that closes on a window-level Esc (`LinkNotice`, a dialog) keeps its Esc whichever listener ran first: those
 *   parts mark the key (`claimEscape`, or `preventDefault` / `stopPropagation` where they already did). Inside a viewer (a sandboxed iframe, OOPIF) and in
 *   a Web page (`WebContentsView`) the key never reaches this document, so Esc is theirs there; the same toggle (Cmd+Shift+M, a menu
 *   accelerator) and the title bar button work from anywhere.
 */
import { useThreads } from './threadStore.js'
import { useSearch } from './searchStore.js'
import { useSettingsEditor } from './settingsEditorStore.js'
import { useSchedule } from './scheduleStore.js'
import { useExtensionPane } from './mainPanel.js'
import { installMaximizeFocusMemory, isViewerMaximized, restoreViewerLayout, useViewerLayout } from './windowLayout.js'
import { escapeUsed } from './escape-claim.js'
import type { ApprovalItem } from '@shared/thread.js'

/** Whether `next` has an item for `threadId` that `before` did not have (by id). */
export function newApprovalFor(
  threadId: string | null,
  before: readonly ApprovalItem[],
  next: readonly ApprovalItem[]
): boolean {
  if (threadId === null) return false
  const seen = new Set(before.map((item) => item.id))
  return next.some((item) => item.threadId === threadId && !seen.has(item.id))
}

/** Where Esc belongs to the element that has it: text fields, and the open popups (a menu, a list of suggestions, a dialog). */
const OWN_ESCAPE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"], [role="combobox"]'

/**
 * Whether this Esc should put a maximized viewer back: a bare Esc (no modifier, not in an IME composition) that no handler of this
 * document took (`defaultPrevented`), pressed outside a text field or an open popup (they close or revert with Esc first).
 */
export function maximizeEscapeLeaves(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return false
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
  const target = event.target
  if (target instanceof Element && target.closest(OWN_ESCAPE_SELECTOR) !== null) return false
  return true
}

/**
 * Installs every way a maximized viewer gives way (see the top of this file), and the memory of the focus the restore gives back
 * (`installMaximizeFocusMemory`). Returns the uninstall. `App.tsx` calls it once.
 * The Esc is not acted on inside the dispatch: the decision waits for a new task, when every listener (any phase, any order of
 * registration) has run, and gives way to a key one of them used (`escapeUsed`).
 */
export function installViewerMaximizeExits(target: Window = window): () => void {
  const leave = (): void => {
    if (isViewerMaximized()) restoreViewerLayout(target.document)
  }
  const stopThreads = useThreads.subscribe((state, previous) => {
    if (!isViewerMaximized()) return
    const switched = state.activeThreadId !== previous.activeThreadId
    if (newApprovalFor(state.activeThreadId, switched ? [] : previous.approvals, state.approvals)) return leave()
    if (
      state.mode !== previous.mode ||
      state.sidebarCollapsed !== previous.sidebarCollapsed ||
      state.selectionSeq !== previous.selectionSeq ||
      (state.composerFocus !== null && state.composerFocus !== previous.composerFocus)
    ) {
      leave()
    }
  })
  const stopSearch = useSearch.subscribe((state, previous) => {
    if (state.focusRequest !== null && state.focusRequest.seq !== previous.focusRequest?.seq) leave()
  })
  const stopSettings = useSettingsEditor.subscribe((state, previous) => {
    if (state.open && !previous.open) leave()
  })
  const stopSchedule = useSchedule.subscribe((state, previous) => {
    if (state.editing !== null && previous.editing === null) leave()
  })
  const stopExtension = useExtensionPane.subscribe((state, previous) => {
    if (state.view !== null && previous.view === null) leave()
  })
  const pending = new Set<number>()
  const onKey = (event: KeyboardEvent): void => {
    if (!isViewerMaximized() || !maximizeEscapeLeaves(event)) return
    const timer = target.setTimeout(() => {
      pending.delete(timer)
      if (!escapeUsed(event)) leave()
    }, 0)
    pending.add(timer)
  }
  target.addEventListener('keydown', onKey)
  const stopFocus = installMaximizeFocusMemory(target.document)
  return () => {
    for (const timer of pending) target.clearTimeout(timer)
    pending.clear()
    stopFocus()
    stopThreads()
    stopSearch()
    stopSettings()
    stopSchedule()
    stopExtension()
    target.removeEventListener('keydown', onKey)
  }
}

/** For the title bar and the panes: whether this window's viewer is maximized now. */
export function useViewerMaximized(): boolean {
  return useViewerLayout((state) => state.viewerMaximized)
}
