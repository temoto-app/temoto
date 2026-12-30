// @vitest-environment jsdom
/**
 * TODO 1549-1: a screen outside the viewer (settings, a sidebar mode) that comes up while Web content is full screen leaves full screen,
 * otherwise it opens underneath the view. The real `WebViewerPane` runs against a fake `window.aios`; main leaves full screen on
 * `setVisible(false)` (`test/web-fullscreen.test.ts`). Neither the model nor electron is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WebViewerPane } from '../src/renderer/src/components/WebViewerPane.js'
import { useSettingsEditor } from '../src/renderer/src/settingsEditorStore.js'
import { jumpToSetting } from '../src/renderer/src/settingsJump.js'
import { useSchedule } from '../src/renderer/src/scheduleStore.js'
import { leavesWebFullscreen } from '../src/renderer/src/web-cover.js'
import type { MenuCommand } from '../src/shared/ipc.js'
import type { WebViewEvent } from '../src/shared/web-view.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Web content full screen and screens outside the viewer (TODO 1549-1)', () => {
  let container: HTMLDivElement
  let root: Root
  /** Every `web.setVisible` value, in order. */
  const shown: boolean[] = []
  const menu = new Set<(command: MenuCommand) => void>()
  let notify: (event: WebViewEvent) => void = () => {}

  beforeEach(async () => {
    shown.length = 0
    menu.clear()
    const noop = vi.fn(async () => undefined)
    const web = {
      setBounds: noop,
      setVisible: vi.fn(async (visible: boolean) => {
        shown.push(visible)
        return null
      }),
      setShortcuts: noop,
      close: noop,
      load: noop,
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
    }
    vi.stubGlobal('aios', {
      web,
      app: {
        onMenuCommand: (listener: (command: MenuCommand) => void) => {
          menu.add(listener)
          return () => menu.delete(listener)
        }
      }
    })
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      }
    )
    // Only the page's rectangle has a size; everything else is empty (never a cover).
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const page = this.classList.contains('web-viewer-body')
      const box = page ? { left: 600, top: 40, width: 600, height: 760 } : { left: 0, top: 0, width: 0, height: 0 }
      return { ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box } as DOMRect
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root.render(createElement(WebViewerPane, { uri: 'https://example.test/', nav: null })))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    useSettingsEditor.getState().close()
    useSchedule.getState().closeEditor()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function send(command: MenuCommand): Promise<void> {
    await act(async () => {
      for (const listener of [...menu]) listener(command)
    })
  }

  async function goFullscreen(): Promise<void> {
    await act(async () => notify({ kind: 'fullscreen', mode: 'content' }))
    shown.length = 0
  }

  it('a menu command that brings up a screen hides the view (main leaves full screen) and shows it again', async () => {
    for (const command of ['openSettings', 'showThreads', 'showFiles', 'showSearch', 'showExtensions'] as const) {
      await goFullscreen()
      await send(command)
      expect(shown, command).toEqual([false, true])
    }
  })

  it('the settings opened without a menu command (the AI) leave full screen too', async () => {
    await goFullscreen()
    await act(async () => useSettingsEditor.getState().open || useSettingsEditor.setState({ open: true }))
    expect(shown).toEqual([false, true])
  })

  it('the settings already open and pointed at another item (the AI again) leave full screen too', async () => {
    await act(async () => jumpToSetting('fullDelegation'))
    await goFullscreen()
    await act(async () => jumpToSetting('backup'))
    expect(shown).toEqual([false, true])
  })

  it('the scheduled-run editor already open and switched to another job (a reminder notification) leaves it too', async () => {
    await act(async () => useSchedule.getState().openEditor('a'))
    await goFullscreen()
    await act(async () => useSchedule.getState().openEditor('b'))
    expect(shown).toEqual([false, true])
  })

  it('the menu command and the panel it opens leave only once (main has not answered yet)', async () => {
    await goFullscreen()
    menu.add((command) => {
      if (command === 'openSettings') useSettingsEditor.getState().openEditor()
    })
    await send('openSettings')
    expect(shown).toEqual([false, true])
  })

  it('nothing happens outside full screen, and for commands that show nothing outside the viewer', async () => {
    shown.length = 0
    await send('openSettings')
    expect(shown).toEqual([])
    await goFullscreen()
    await send('save')
    expect(shown).toEqual([])
    expect(leavesWebFullscreen('toggleSidebar')).toBe(false)
  })
})
