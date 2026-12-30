// @vitest-environment jsdom
/**
 * TODO 1359: ViewerPane alone fills the window (VS Code's Toggle Maximized Editor Group).
 *
 * - A temporary state over the window layout: the remembered layout (`WindowLayout`, main's `WindowLayouts`) never changes, and the
 *   flag only travels next to it in the report (for the View menu's checks).
 * - A hidden / folded viewer is on screen while maximized and goes back to hidden on the restore; Cmd+B / Alt+Cmd+B put it back too.
 * - What ends it: Esc (when nothing of the document takes it), a new approval / question for the conversation shown, and anything
 *   that asks for a hidden part (the sidebar mode, a search field, settings).
 * - The Web page's frame (`web.setBounds`) follows the maximize and the restore; the title bar button and the menu say the state.
 *
 * Neither the model nor main is used; only `window.aios` is faked.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { DEFAULT_WINDOW_LAYOUT } from '../src/shared/window-layout.js'
import { WindowLayouts } from '../src/main/windows.js'
import { layoutCheckState, viewMenuEntries } from '../src/main/menu-model.js'
import { conflictsOf, effectiveKeybinding } from '../src/shared/keybindings.js'
import {
  currentWindowLayout,
  installWindowLayoutReport,
  isViewerHidden,
  isViewerMaximized,
  isViewerShown,
  maximizeViewer,
  restoreViewerLayout,
  setViewerFits,
  setViewerHidden,
  toggleSidebarLayout,
  toggleViewerLayout,
  toggleViewerMaximized,
  useViewerLayout
} from '../src/renderer/src/windowLayout.js'
import { installViewerMaximizeExits, maximizeEscapeLeaves, newApprovalFor } from '../src/renderer/src/viewerMaximize.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { useSearch } from '../src/renderer/src/searchStore.js'
import { useSettingsEditor } from '../src/renderer/src/settingsEditorStore.js'
import { LayoutToggles } from '../src/renderer/src/components/LayoutToggles.js'
import { LinkNotice } from '../src/renderer/src/components/LinkNotice.js'
import { useLinkNotice } from '../src/renderer/src/linkNoticeStore.js'
import { useStore } from '../src/renderer/src/store.js'
import { claimEscape } from '../src/renderer/src/escape-claim.js'
import type { ApprovalItem } from '../src/shared/thread.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function approval(id: string, threadId: string): ApprovalItem {
  return { id, threadId, questions: null } as unknown as ApprovalItem
}

function resetLayout(): void {
  restoreViewerLayout()
  useThreads.setState({
    sidebarCollapsed: false,
    activeThreadId: null,
    composerFocus: null,
    approvals: [],
    mode: 'threads'
  } as never)
  setViewerHidden(false)
  setViewerFits(true)
  useViewerLayout.setState({ viewerMaximized: false })
  document.body.innerHTML = ''
}

describe('the maximized viewer is a temporary state over the layout (windowLayout.ts)', () => {
  beforeEach(resetLayout)

  it('changes nothing of the remembered layout, and the report carries the flag next to it', () => {
    const sent: unknown[] = []
    const stop = installWindowLayoutReport((layout, shown, maximized) => sent.push([layout, shown, maximized]))
    const before = currentWindowLayout()
    toggleViewerMaximized()
    expect(isViewerMaximized()).toBe(true)
    expect(currentWindowLayout()).toEqual(before)
    expect(sent.at(-1)).toEqual([before, true, true])
    toggleViewerMaximized()
    expect(isViewerMaximized()).toBe(false)
    expect(sent.at(-1)).toEqual([before, true, false])
    expect(sent).toHaveLength(3)
    stop()
  })

  it('a hidden or folded viewer is on screen while maximized and goes back to that on the restore', () => {
    setViewerHidden(true)
    expect(isViewerShown()).toBe(false)
    maximizeViewer()
    expect(isViewerShown()).toBe(true)
    expect(isViewerHidden()).toBe(true)
    restoreViewerLayout()
    expect(isViewerShown()).toBe(false)
    expect(isViewerHidden()).toBe(true)
    setViewerHidden(false)
    setViewerFits(false)
    maximizeViewer()
    expect(isViewerShown()).toBe(true)
    restoreViewerLayout()
    expect(isViewerShown()).toBe(false)
  })

  it('Cmd+B while maximized puts the layout back with the sidebar shown; Alt+Cmd+B puts it back with the viewer hidden', () => {
    useThreads.setState({ sidebarCollapsed: true } as never)
    maximizeViewer()
    toggleSidebarLayout()
    expect(isViewerMaximized()).toBe(false)
    expect(useThreads.getState().sidebarCollapsed).toBe(false)
    // The sidebar was shown before: it stays shown (not toggled away).
    maximizeViewer()
    toggleSidebarLayout()
    expect(useThreads.getState().sidebarCollapsed).toBe(false)
    maximizeViewer()
    const expand = vi.fn()
    toggleViewerLayout(true, expand)
    expect(isViewerMaximized()).toBe(false)
    expect(isViewerHidden()).toBe(true)
    expect(expand).not.toHaveBeenCalled()
  })

  it('a focus in a part that goes away is taken out, and given back on the restore when it went nowhere', async () => {
    document.body.innerHTML =
      '<header class="titlebar"><button id="max">m</button></header><div class="thread-pane"><textarea id="prompt"></textarea></div>' +
      '<div class="viewer-pane"><input id="in-viewer"></div>'
    const prompt = document.getElementById('prompt') as HTMLTextAreaElement
    prompt.focus()
    maximizeViewer()
    expect(document.activeElement).toBe(document.body)
    restoreViewerLayout()
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(document.activeElement).toBe(prompt)
    // A focus in the viewer or on the title bar button stays where it is.
    const button = document.getElementById('max') as HTMLButtonElement
    button.focus()
    maximizeViewer()
    expect(document.activeElement).toBe(button)
    restoreViewerLayout()
    const inViewer = document.getElementById('in-viewer') as HTMLInputElement
    inViewer.focus()
    maximizeViewer()
    expect(document.activeElement).toBe(inViewer)
  })
})

describe('what puts a maximized viewer back (viewerMaximize.ts)', () => {
  let stop: () => void = () => undefined
  beforeEach(() => {
    resetLayout()
    stop = installViewerMaximizeExits(window)
  })
  afterEach(() => stop())

  it('newApprovalFor: only a new item for the conversation shown', () => {
    const a = approval('a', 'c1')
    const b = approval('b', 'c2')
    expect(newApprovalFor('c1', [], [a])).toBe(true)
    expect(newApprovalFor('c1', [a], [a, b])).toBe(false)
    expect(newApprovalFor(null, [], [a])).toBe(false)
  })

  it('a new approval or question for the conversation shown restores; one for another conversation does not', () => {
    useThreads.setState({ activeThreadId: 'c1', approvals: [approval('old', 'c1')] } as never)
    maximizeViewer()
    // One already waiting when it was maximized was in front of the user then.
    useThreads.setState({ approvals: [approval('old', 'c1'), approval('other', 'c2')] } as never)
    expect(isViewerMaximized()).toBe(true)
    useThreads.setState({ approvals: [approval('old', 'c1'), approval('other', 'c2'), approval('q', 'c1')] } as never)
    expect(isViewerMaximized()).toBe(false)
  })

  it('switching to a conversation that has one waiting restores', () => {
    useThreads.setState({ activeThreadId: 'c1', approvals: [approval('w', 'c2')] } as never)
    maximizeViewer()
    useThreads.setState({ activeThreadId: 'c2' } as never)
    expect(isViewerMaximized()).toBe(false)
  })

  it('asking for a hidden part restores: the sidebar mode, a search field, settings', () => {
    maximizeViewer()
    useThreads.setState({ mode: 'files' } as never)
    expect(isViewerMaximized()).toBe(false)
    maximizeViewer()
    useSearch.getState().requestFocus('names')
    expect(isViewerMaximized()).toBe(false)
    maximizeViewer()
    useSettingsEditor.setState({ open: true } as never)
    expect(isViewerMaximized()).toBe(false)
    useSettingsEditor.setState({ open: false } as never)
  })

  it('Esc restores only when nothing of the document takes it (decided after the dispatch)', async () => {
    document.body.innerHTML = '<div class="viewer-pane"><input id="field"><div role="listbox" id="list"></div></div>'
    const press = async (target: EventTarget, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
      target.dispatchEvent(event)
      await new Promise((resolve) => setTimeout(resolve, 5))
      return event
    }
    maximizeViewer()
    // A text field and an open list keep their Esc.
    await press(document.getElementById('field') as HTMLElement)
    await press(document.getElementById('list') as HTMLElement)
    // A handler that took it, a modifier, an IME composition.
    const taken = (event: Event): void => event.preventDefault()
    document.body.addEventListener('keydown', taken)
    await press(document.body)
    document.body.removeEventListener('keydown', taken)
    await press(document.body, { shiftKey: true })
    await press(document.body, { isComposing: true })
    expect(isViewerMaximized()).toBe(true)
    const event = await press(document.body)
    expect(isViewerMaximized()).toBe(false)
    // The browser's own default of the key is left alone (nothing is prevented on the way).
    expect(event.defaultPrevented).toBe(false)
    expect(maximizeEscapeLeaves(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(false)
  })
})

describe('review fixes (wave 112): an Esc another part of the window used does not also restore', () => {
  let stop: () => void = () => undefined
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    resetLayout()
    // Installed before the band mounts, as in the app (App's effect runs once; the band's listener comes when a band appears).
    stop = installViewerMaximizeExits(window)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    stop()
    useLinkNotice.setState({ notice: null })
  })

  const pressEscape = async (target: EventTarget = document.body): Promise<void> => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }

  it('LinkNotice: Esc clears the band and the viewer stays maximized; the next Esc restores', async () => {
    useStore.setState({ appInfo: { homeUri: 'file:///Users/me', platform: 'darwin' } } as never)
    act(() => root.render(createElement(LinkNotice)))
    maximizeViewer()
    act(() => useLinkNotice.getState().show({ ok: false, reason: 'link-not-found', tried: ['/Users/me/a.md'] }))
    expect(container.querySelector('.link-notice')).not.toBeNull()
    await pressEscape()
    expect(useLinkNotice.getState().notice).toBeNull()
    expect(isViewerMaximized()).toBe(true)
    await pressEscape()
    expect(isViewerMaximized()).toBe(false)
  })

  it('a listener added after this one (in either phase) that claims the Esc keeps it, whatever the order', async () => {
    for (const capture of [false, true]) {
      maximizeViewer()
      const later = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') claimEscape(event)
      }
      window.addEventListener('keydown', later, capture)
      await pressEscape()
      window.removeEventListener('keydown', later, capture)
      expect(isViewerMaximized()).toBe(true)
      await pressEscape()
      expect(isViewerMaximized()).toBe(false)
    }
  })

  it('every window / document Esc listener of the renderer marks the key as used (or stops it)', () => {
    // The listeners on window / document that act on Esc, found by text. Each one must call `preventDefault`, `stopPropagation` or
    // `claimEscape`, so the maximized viewer's Esc (which decides after the event) can tell. Tooltip is the one deliberate exception:
    // dismissing a tooltip is not something the user aims Esc at, and it says so ("other Esc jobs are not stopped").
    const dir = 'src/renderer/src/components'
    const files = readdirSync(dir).filter((name) => name.endsWith('.tsx'))
    const listening = files.filter((name) => {
      const text = readFileSync(join(dir, name), 'utf8')
      return /(window|document)\.addEventListener\('keydown'/.test(text) && text.includes("'Escape'")
    })
    expect(listening.length).toBeGreaterThan(5)
    for (const name of listening) {
      if (name === 'Tooltip.tsx') continue
      const text = readFileSync(join(dir, name), 'utf8')
      expect([name, /preventDefault\(\)|stopPropagation\(\)|claimEscape\(/.test(text)]).toEqual([name, true])
    }
  })
})

describe('review fixes (wave 112): the focus comes back after the title bar button', () => {
  let stop: () => void = () => undefined
  beforeEach(() => {
    resetLayout()
    stop = installViewerMaximizeExits(window)
    document.body.innerHTML =
      '<header class="titlebar"><button id="max">m</button></header><div class="thread-pane"><textarea id="prompt"></textarea></div>' +
      '<div class="viewer-pane"><input id="in-viewer"></div>'
  })
  afterEach(() => stop())

  const frame = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40))

  it('the prompt box focused before the button was pressed gets the focus back on the restore', async () => {
    const prompt = document.getElementById('prompt') as HTMLTextAreaElement
    const button = document.getElementById('max') as HTMLButtonElement
    prompt.focus()
    button.focus()
    maximizeViewer()
    restoreViewerLayout()
    await frame()
    expect(document.activeElement).toBe(prompt)
  })

  it('not when the focus had left it before (blank click, or the viewer)', async () => {
    const prompt = document.getElementById('prompt') as HTMLTextAreaElement
    const button = document.getElementById('max') as HTMLButtonElement
    prompt.focus()
    prompt.blur()
    button.focus()
    maximizeViewer()
    restoreViewerLayout()
    await frame()
    expect(document.activeElement).toBe(button)
    prompt.focus()
    ;(document.getElementById('in-viewer') as HTMLInputElement).focus()
    button.focus()
    maximizeViewer()
    restoreViewerLayout()
    await frame()
    expect(document.activeElement).toBe(button)
  })
})

describe('main and the menu', () => {
  it('main keeps the flag apart from the layout: View > Sidebar unchecked, View > Viewer checked, forgotten with the window', () => {
    const layouts = new WindowLayouts()
    layouts.set(1, { sidebarHidden: false, viewerHidden: true })
    layouts.setViewerShown(1, true)
    layouts.setViewerMaximized(1, true)
    expect(layouts.get(1)).toEqual({ sidebarHidden: false, viewerHidden: true })
    expect(layouts.checks(1)).toEqual({ sidebar: false, viewer: true, viewerMaximized: true })
    layouts.setViewerMaximized(1, false)
    layouts.setViewerShown(1, false)
    expect(layouts.checks(1)).toEqual({ sidebar: true, viewer: false, viewerMaximized: false })
    layouts.setViewerMaximized(1, true)
    layouts.forget(1)
    expect(layouts.checks(1)).toEqual({ sidebar: true, viewer: true, viewerMaximized: false })
    expect(layouts.get(1)).toEqual(DEFAULT_WINDOW_LAYOUT)
  })

  it('View > Maximize Viewer is a check item with Cmd+Shift+M, after View > Viewer', () => {
    const entries = viewMenuEntries('darwin').filter((entry) => entry !== 'separator')
    const last = entries.at(-1)
    expect(last).toMatchObject({ command: 'toggleViewerMaximized', accelerator: 'CmdOrCtrl+Shift+M', binding: 'view.maximizeViewer' })
    for (const platform of ['mac', 'other'] as const) {
      const key = effectiveKeybinding('view.maximizeViewer', platform, {})
      expect(key).toBe('CmdOrCtrl+Shift+M')
      // No other row and no reserved key has it.
      expect(conflictsOf(key ?? '', 'view.maximizeViewer', platform, {})).toEqual({ commands: [], reserved: [] })
    }
    const checks = { sidebar: false, viewer: true, viewerMaximized: true }
    expect(layoutCheckState('toggleViewerMaximized', checks)).toEqual({ enabled: true, checked: true })
    expect(layoutCheckState('toggleViewerMaximized', null)).toEqual({ enabled: false, checked: false })
  })

  it('the CSS hides the other parts (not removing them) and keeps the viewer', () => {
    const css = readFileSync('src/renderer/src/styles.css', 'utf8')
    const rule = /\.workspace\.viewer-maximized > \.sidebar,\s*\.workspace\.viewer-maximized > \.pane-divider,\s*\.workspace\.viewer-maximized > \.thread-pane \{ display: none; \}/
    expect(css).toMatch(rule)
    expect(css).not.toMatch(/\.viewer-maximized[^{]*\.viewer-pane[^{]*\{[^}]*display: none/)
  })
})

describe('the title bar button', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('says "restore" while maximized (aria-pressed, the filled icon, the label) and calls its toggle', () => {
    const onToggleMaximized = vi.fn()
    const render = (viewerMaximized: boolean): void =>
      act(() =>
        root.render(
          createElement(LayoutToggles, {
            sidebarShown: !viewerMaximized,
            viewerShown: true,
            viewerMaximized,
            onToggleSidebar: vi.fn(),
            onToggleViewer: vi.fn(),
            onToggleMaximized
          })
        )
      )
    render(false)
    const button = (): HTMLButtonElement => container.querySelector('.layout-toggle-maximize') as HTMLButtonElement
    expect(button().getAttribute('aria-pressed')).toBe('false')
    expect(button().getAttribute('aria-label')).toBe('Maximize Viewer')
    expect(button().querySelectorAll('rect[fill="currentColor"]')).toHaveLength(0)
    render(true)
    expect(button().getAttribute('aria-pressed')).toBe('true')
    expect(button().getAttribute('aria-label')).toBe('Restore Layout')
    expect(button().querySelectorAll('rect[fill="currentColor"]')).toHaveLength(1)
    act(() => button().click())
    expect(onToggleMaximized).toHaveBeenCalledTimes(1)
  })
})

describe("the Web page's frame follows the maximize (WebViewerPane)", () => {
  class FakeResizeObserver {
    observe(): void {}
    disconnect(): void {}
  }
  let container: HTMLDivElement
  let root: Root
  let WebViewerPane: typeof import('../src/renderer/src/components/WebViewerPane.js').WebViewerPane
  let store: typeof import('../src/renderer/src/store.js')
  const setBounds = vi.fn(async () => undefined)
  /** The rectangle jsdom reports for the Web body: the right half normally, the whole width while maximized. */
  const original = HTMLElement.prototype.getBoundingClientRect

  beforeAll(async () => {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver
    window.focus = () => undefined
    const web = {
      load: vi.fn(async () => true),
      setBounds,
      setVisible: vi.fn(async () => null),
      setShortcuts: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      focus: vi.fn(async () => undefined),
      find: vi.fn(async () => undefined),
      stopFind: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      onEvent: (): (() => void) => () => undefined,
      certificateStatus: vi.fn(async () => ({ trustable: false, changed: false, fingerprint: null })),
      trustCertificate: vi.fn(async () => false)
    }
    ;(window as unknown as { aios: unknown }).aios = { web, app: { openExternal: vi.fn(async () => true), onMenuCommand: () => () => {} }, fs: {} }
    ;({ WebViewerPane } = await import('../src/renderer/src/components/WebViewerPane.js'))
    store = await import('../src/renderer/src/store.js')
  })

  beforeEach(async () => {
    resetLayout()
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
      if (!this.classList.contains('web-viewer-body')) return original.call(this)
      const left = isViewerMaximized() ? 0 : 600
      return { left, top: 80, right: 1200, bottom: 760, width: 1200 - left, height: 680, x: left, y: 80 } as DOMRect
    }
    store.useStore.setState({ selectedUri: 'https://a.example/', viewerDeferred: false, transient: null })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root.render(createElement(WebViewerPane, { uri: 'https://a.example/', nav: null })))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    HTMLElement.prototype.getBoundingClientRect = original
  })

  it('sends the new frame on the maximize and on the restore', async () => {
    expect(setBounds.mock.calls.at(-1)).toEqual([{ x: 600, y: 80, width: 600, height: 680 }])
    await act(async () => maximizeViewer())
    expect(setBounds.mock.calls.at(-1)).toEqual([{ x: 0, y: 80, width: 1200, height: 680 }])
    await act(async () => restoreViewerLayout())
    expect(setBounds.mock.calls.at(-1)).toEqual([{ x: 600, y: 80, width: 600, height: 680 }])
  })
})
