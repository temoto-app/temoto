/**
 * The right-click menu with "Clear Viewer History" (TODO 1442), shared by the heading's back / forward buttons and the start
 * screen's "recent" section (TODO 1511 item 7: with nothing open there is no heading to right-click).
 */
import { clearViewerHistory } from '../viewerHistory.js'
import { useT } from '../i18n/index.js'
import { useStore } from '../store.js'
import { useThreads } from '../threadStore.js'
import { useContextMenuState, type ContextMenuPoint } from './ContextMenu.js'
import type { ContextMenuItem } from '../path-context-menu.js'

interface MenuEvent {
  preventDefault(): void
  stopPropagation(): void
  clientX: number
  clientY: number
}

export function useClearViewerHistoryMenu(): {
  readonly point: ContextMenuPoint | null
  readonly items: readonly ContextMenuItem[]
  readonly closeMenu: () => void
  /** `hasSteps`: the back / forward list holds something to clear. Without it, main is asked about the "recent" rows. */
  readonly open: (event: MenuEvent, hasSteps: boolean) => void
} {
  const t = useT()
  const { point, items, openMenu, closeMenu } = useContextMenuState()
  const open = (event: MenuEvent, hasSteps: boolean): void => {
    event.preventDefault()
    event.stopPropagation()
    // The conversation is fixed when the menu is asked for, so a switch while it is open cannot clear another one's list.
    const threadId = useThreads.getState().activeThreadId
    const at = { clientX: event.clientX, clientY: event.clientY, preventDefault: () => undefined, stopPropagation: () => undefined }
    const show = (enabled: boolean): void =>
      openMenu(at, [
        {
          key: 'clear-viewer-history',
          label: t('viewer.clearHistory'),
          disabled: !enabled || threadId === null,
          onSelect: () => {
            if (threadId !== null) void clearViewerHistory(threadId)
          }
        }
      ])
    if (hasSteps || threadId === null) {
      show(hasSteps)
      return
    }
    // One step (or none) can still have left rows in the "recent" list (views closed since); only main knows.
    void Promise.resolve(window.aios.threads.hasViewerRecents?.(threadId, useStore.getState().selectedUri)).then(
      (has) => show(has === true),
      () => show(false)
    )
  }
  return { point, items, closeMenu, open }
}
