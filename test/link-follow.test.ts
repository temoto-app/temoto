// @vitest-environment jsdom
/**
 * TODO 1549-2 (review): where the bubble follows its link to. A hidden conversation pane closes it; a link scrolled out of the
 * timeline leaves it where it was.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { LinkPopover } from '../src/renderer/src/components/LinkPopover.js'
import { linkFollow, useLinkPopover } from '../src/renderer/src/linkNoticeStore.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => {
  useLinkPopover.getState().clear()
  document.body.innerHTML = ''
})

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect

function timeline(): { link: HTMLAnchorElement; box: { now: DOMRect } } {
  document.body.innerHTML = '<div class="thread-body"><a>x</a></div>'
  const body = document.querySelector('.thread-body') as HTMLElement
  const link = document.querySelector('a') as HTMLAnchorElement
  body.getBoundingClientRect = () => rect(0, 100, 600, 500)
  const box = { now: rect(40, 150, 50, 16) }
  link.getBoundingClientRect = () => box.now
  return { link, box }
}

describe('linkFollow (TODO 1549-2 review)', () => {
  it('gives the bottom left; null once out of the timeline or gone; "hidden" with no size', () => {
    const { link, box } = timeline()
    const follow = linkFollow(link)
    expect(follow()).toEqual({ x: 40, y: 166 })
    box.now = rect(40, 50, 50, 16)
    expect(follow()).toBeNull()
    box.now = rect(40, 700, 50, 16)
    expect(follow()).toBeNull()
    box.now = rect(0, 0, 0, 0)
    expect(follow()).toBe('hidden')
    link.remove()
    expect(follow()).toBeNull()
  })

  it('the bubble closes when its link is hidden, and does not jump to the top left corner', async () => {
    const { link, box } = timeline()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    act(() => root.render(createElement(LinkPopover)))
    act(() => useLinkPopover.getState().show({ x: 40, y: 166, follow: linkFollow(link) }, 'notFound'))
    expect(host.querySelector('.link-popover')).not.toBeNull()
    box.now = rect(0, 0, 0, 0)
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    expect(host.querySelector('.link-popover')).toBeNull()
    act(() => root.unmount())
  })
})
