// @vitest-environment jsdom
/**
 * TODO 1577: the scan display at the bottom of Files says in its tooltip what is scanned and that it updates by itself,
 * also over the disabled "Rescan" button. Uses neither the model nor Electron.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { translate } from '../src/renderer/src/i18n/index.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let reactRoot: Root
let host: HTMLDivElement

beforeEach(() => {
  ;(window as unknown as { aios: unknown }).aios = { app: { onMenuCommand: () => () => undefined } }
  host = document.createElement('div')
  document.body.append(host)
  reactRoot = createRoot(host)
})

afterEach(() => {
  act(() => reactRoot.unmount())
  host.remove()
})

describe('the tooltip of the scan display (TODO 1577)', () => {
  it('is on the label and on the wrapper of the disabled button, below the date of the last full scan', async () => {
    const { useStore } = await import('../src/renderer/src/store.js')
    const { useThreads } = await import('../src/renderer/src/threadStore.js')
    const { StatusBar } = await import('../src/renderer/src/components/Sidebar.js')
    useThreads.setState({ mode: 'files' })
    const lastFullScanAt = Date.UTC(2027, 0, 1)
    useStore.setState({
      results: null,
      scan: {
        state: 'scanning',
        indexed: 174000,
        skipped: false,
        lastFullScanAt,
        nextFullScanAt: null,
        denied: 0,
        message: null
      } as never
    })
    act(() => reactRoot.render(createElement(StatusBar)))
    const about = translate('en', 'sidebar.scan.about')
    const label = host.querySelector('.status-bar > span')!
    expect(label.getAttribute('title')).toBe(`${new Date(lastFullScanAt).toLocaleString()}\n${about}`)
    const wrapper = host.querySelector('.status-rescan')!
    expect(wrapper.getAttribute('title')).toBe(about)
    expect(wrapper.querySelector('button')!.disabled).toBe(true)
  })
})
