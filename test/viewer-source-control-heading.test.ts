// @vitest-environment jsdom
/**
 * TODO 1508: the heading of ViewerPane while it shows the Source Control view of a folder (`aios-git:`).
 *
 * - The address bar shows the folder's path, "Open in editor" is not offered, and "Copy path" / "Reveal in Finder" work on the folder.
 * - A remembered folder that cannot be opened any more says so, with its path.
 *
 * The clipboard is a stand-in; the iframe is not loaded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ResolvedViewer } from '../src/shared/plugin.js'
import { useStore } from '../src/renderer/src/store.js'
import { useLocale } from '../src/renderer/src/localeStore.js'
import { en } from './helpers/i18n.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  })) as unknown as typeof window.matchMedia
}

const REPO = 'aios-git:///Users/me/my%20repo'
const FOLDER = 'file:///Users/me/my%20repo'
const GIT: ResolvedViewer = { pluginId: 'aios.git', name: 'Git', url: 'aios-plugin://aios.git/viewer/index.html', editable: false, delivery: 'text' }

let container: HTMLDivElement
let root: Root
let opens: boolean
const reveal = vi.fn(async () => ({ ok: true }))
const writeText = vi.fn(async () => undefined)

function fakeAios(): unknown {
  const noop = (): (() => void) => () => undefined
  const deep = (path: string): unknown =>
    new Proxy(() => Promise.resolve(undefined), {
      get: (_target, key) => (typeof key === 'string' ? deep(`${path}.${key}`) : undefined),
      apply: () => (path.includes('.on') ? noop() : Promise.resolve(undefined))
    })
  const own: Record<string, unknown> = {
    viewer: {
      open: async () => (opens ? GIT : null),
      close: async () => undefined,
      untrackWatch: () => undefined,
      read: async () => ({ kind: 'text', text: '', truncated: false, size: 0, mtimeMs: 0, readOnly: true })
    },
    editor: { reveal },
    plugins: { onChanged: noop },
    app: { onMenuCommand: noop }
  }
  return new Proxy(own, { get: (target, key) => (key in target ? target[String(key)] : deep(String(key))) })
}

async function show(uri: string): Promise<void> {
  await act(async () => useStore.getState().select(uri))
  for (let i = 0; i < 10; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}

const button = (label: string): HTMLButtonElement | null => container.querySelector(`.viewer-header button[aria-label="${label}"]`)

describe('ViewerPane heading in the Source Control view (TODO 1508)', () => {
  beforeEach(async () => {
    opens = true
    reveal.mockClear()
    writeText.mockClear()
    vi.stubGlobal('aios', fakeAios())
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    useLocale.setState({ resolved: 'en' })
    useStore.setState({ selectedUri: null, transient: null, viewerDrafts: {}, roots: [], appInfo: { homeUri: 'file:///Users/me', platform: 'darwin' } } as never)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    const { ViewerPane } = await import('../src/renderer/src/components/ViewerPane.js')
    await act(async () => root.render(createElement(ViewerPane)))
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('shows the path of the folder and no "Open in editor", in the heading and in its right-click menu', async () => {
    await show(REPO)
    const address = container.querySelector<HTMLInputElement>('.viewer-address')
    expect(address?.value).toBe('~/my repo')
    expect(container.querySelector('.viewer-open-editor')).toBeNull()
    await act(async () => void address?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    const items = [...document.querySelectorAll('.context-menu-item')].map((item) => item.textContent)
    expect(items).toEqual([en['path.copy'], en['path.revealMac'], en['contextMenu.newChatHere']])
  })

  it('copies and reveals the folder itself', async () => {
    await show(REPO)
    await act(async () => button(en['path.copy'])?.click())
    await act(async () => button(en['path.revealMac'])?.click())
    expect(writeText).toHaveBeenCalledWith('/Users/me/my repo')
    expect(reveal).toHaveBeenCalledWith(FOLDER, true)
  })

  it('keeps "Open in editor" for a file', async () => {
    await show('file:///Users/me/a.ts')
    expect(container.querySelector('.viewer-open-editor')).not.toBeNull()
  })

  it('orders the heading: copy inside the address bar, reveal beside "Show in Files", "new tab" last (TODO 1578 / 1579)', async () => {
    await show('file:///Users/me/a.ts')
    const header = container.querySelector('.viewer-header')!
    expect(header.querySelector('.viewer-address-field > .viewer-address-copy + input.viewer-address')).not.toBeNull()
    const names = [...header.querySelectorAll(':scope > button')].map((b) => b.getAttribute('aria-label'))
    const at = (label: string | RegExp): number => names.findIndex((n) => (typeof label === 'string' ? n === label : label.test(n ?? '')))
    expect(at(en['path.revealMac'])).toBe(at(/Files/) + 1)
    expect(at(/^Open in /)).toBeGreaterThan(at(en['path.revealMac']))
    expect(at(en['viewer.newTab'])).toBe(names.length - 1)
  })

  it('says which folder cannot be opened when a remembered one is gone', async () => {
    opens = false
    await show(REPO)
    expect(container.textContent).toContain('~/my repo')
    expect(container.textContent).not.toContain(en['viewer.noViewer'])
  })
})
