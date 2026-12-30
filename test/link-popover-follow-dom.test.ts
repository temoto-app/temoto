// @vitest-environment jsdom
/**
 * TODO 1549-2: the bubble beside a link that could not be opened follows the link: the band that opens with it pushes the text down
 * after the position was taken at the click.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LinkPopover } from '../src/renderer/src/components/LinkPopover.js'
import { useLinkPopover } from '../src/renderer/src/linkNoticeStore.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => useLinkPopover.getState().clear())

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()))

describe('LinkPopover follows its link (TODO 1549-2)', () => {
  it('takes the position after the band has moved the link, and keeps the last one once the link is gone', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => root.render(createElement(LinkPopover)))
    let link: { x: number; y: number } | null = { x: 40, y: 167 }
    const bubble = (): HTMLElement => host.querySelector('.link-popover') as HTMLElement
    // The click took y = 101; by the time the bubble is drawn the link is 66 px lower.
    act(() => useLinkPopover.getState().show({ x: 40, y: 101, follow: () => link }, 'notFound'))
    expect(bubble().style.top).toBe('173px')
    expect(bubble().style.left).toBe('40px')
    link = { x: 40, y: 200 }
    await act(async () => {
      await nextFrame()
      await nextFrame()
    })
    expect(bubble().style.top).toBe('206px')
    link = null
    await act(async () => {
      await nextFrame()
      await nextFrame()
    })
    expect(bubble().style.top).toBe('206px')
    act(() => root.unmount())
    host.remove()
  })

  it('without a follow it stays at the position of the click', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => root.render(createElement(LinkPopover)))
    act(() => useLinkPopover.getState().show({ x: 12, y: 101 }, 'denied'))
    expect((host.querySelector('.link-popover') as HTMLElement).style.top).toBe('107px')
    act(() => root.unmount())
    host.remove()
  })
})
