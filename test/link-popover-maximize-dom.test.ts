// @vitest-environment jsdom
/**
 * TODO 1511 (4): the bubble beside a link that could not be opened closes when the viewer is maximized (the link is hidden then),
 * and no longer takes Esc. One shown while already maximized stays.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LinkPopover } from '../src/renderer/src/components/LinkPopover.js'
import { useLinkPopover } from '../src/renderer/src/linkNoticeStore.js'
import { useViewerLayout } from '../src/renderer/src/windowLayout.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  useLinkPopover.getState().clear()
  useViewerLayout.setState({ viewerMaximized: false })
  vi.useRealTimers()
})

describe('LinkPopover and the maximized viewer', () => {
  it('closes on maximize and leaves Esc alone; one shown while maximized stays', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => root.render(createElement(LinkPopover)))
    act(() => useLinkPopover.getState().show({ x: 1, y: 1 }, 'notFound'))
    expect(host.querySelector('.link-popover')).not.toBeNull()
    act(() => useViewerLayout.setState({ viewerMaximized: true }))
    expect(host.querySelector('.link-popover')).toBeNull()
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => {
      window.dispatchEvent(esc)
    })
    expect(esc.defaultPrevented).toBe(false)
    act(() => useLinkPopover.getState().show({ x: 1, y: 1 }, 'denied'))
    expect(host.querySelector('.link-popover')).not.toBeNull()
    act(() => root.unmount())
    host.remove()
  })
})
