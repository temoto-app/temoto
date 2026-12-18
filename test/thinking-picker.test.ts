// @vitest-environment jsdom
/**
 * TODO 1434 review fix (R6): the thinking menu keeps each level's description (the old segment's `title`) as the row hint,
 * and the button shows the selected level's label.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ThinkingPicker } from '../src/renderer/src/components/ThinkingPicker.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const options = [
  { value: 'low', label: 'Light', title: 'thinking: Light' },
  { value: 'high', label: 'Deep', title: 'thinking: Deep' }
] as const

describe('ThinkingPicker', () => {
  it('shows the selected label on the button and the descriptions as hints in the menu', async () => {
    await act(async () => {
      root.render(createElement(ThinkingPicker, { options, value: 'high', onChange: () => {} }))
    })
    const button = host.querySelector('button')!
    expect(button.textContent).toContain('Deep')
    await act(async () => {
      button.click()
    })
    const hints = Array.from(document.querySelectorAll('.context-menu-hint')).map((e) => e.textContent)
    expect(hints).toEqual(['thinking: Light', 'thinking: Deep'])
  })
})
