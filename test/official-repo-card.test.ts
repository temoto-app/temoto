// @vitest-environment jsdom
/**
 * TODO 1422: the fixed card for the official repository in Settings > Update.
 * It shows bundled text, builds its URL from product.json, and pressing it opens the Web view and closes the settings editor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import product from '../src/shared/product.json' with { type: 'json' }

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const openExternalLink = vi.fn()
vi.mock('../src/renderer/src/markdown-link.js', () => ({ openExternalLink }))

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  openExternalLink.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('OfficialRepoCard', () => {
  it('shows the card with a URL built from product.json and opens it in the Web view, then closes settings', async () => {
    const { OfficialRepoCard, OFFICIAL_REPO_URL } = await import('../src/renderer/src/components/OfficialRepoCard.js')
    const { useSettingsEditor } = await import('../src/renderer/src/settingsEditorStore.js')
    expect(OFFICIAL_REPO_URL).toBe(`https://github.com/${product.releaseRepo}/releases`)
    const closeSpy = vi.fn()
    useSettingsEditor.setState({ close: closeSpy } as never)
    act(() => root.render(createElement(OfficialRepoCard)))
    const button = host.querySelector<HTMLButtonElement>('button.official-repo-card')
    expect(button).not.toBeNull()
    expect(host.textContent).toContain(product.releaseRepo)
    act(() => button!.click())
    expect(openExternalLink).toHaveBeenCalledTimes(1)
    expect(openExternalLink.mock.calls[0]![0]).toBe(OFFICIAL_REPO_URL)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})
