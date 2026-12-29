// @vitest-environment jsdom
/**
 * TODO 1542 item 1: the Model menu says why the other backend cannot be used as a sentence, not as the reason code main sent.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { formatReason } from '../src/shared/reason.js'
import type { BackendChoice } from '../src/shared/thread.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const models = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: id }))
const other = (message: string | null): BackendChoice =>
  ({ id: 'other', label: 'OpenCode', available: false, message, models: [], modelSelect: true }) as unknown as BackendChoice

let root: Root | null = null
let host: HTMLDivElement

async function openMenu(message: string | null, locale: 'en' | 'ja'): Promise<string> {
  const { ModelPicker } = await import('../src/renderer/src/components/ModelPicker.js')
  const { useLocale } = await import('../src/renderer/src/localeStore.js')
  useLocale.setState({ resolved: locale })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() =>
    root!.render(
      createElement(ModelPicker, {
        models,
        value: 'a',
        onChange: () => {},
        backends: [{ id: 'own', label: 'Own', available: true } as unknown as BackendChoice, other(message)],
        backendId: 'own',
        onSwitchBackend: () => {}
      })
    )
  )
  act(() => host.querySelector('button')!.click())
  return document.body.textContent ?? ''
}

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

describe('ModelPicker: the reason of an unusable backend (TODO 1542)', () => {
  const code = formatReason('backend-not-installed', { backend: 'OpenCode', install: 'brew install opencode' })

  it('translates the reason code', async () => {
    const ja = await openMenu(code, 'ja')
    expect(ja).toContain('OpenCode が見つかりません。brew install opencode')
    expect(ja).not.toContain('aios-reason')
  })

  it('translates it in English too', async () => {
    const en = await openMenu(code, 'en')
    expect(en).toContain('brew install opencode')
    expect(en).not.toContain('aios-reason')
  })

  it('falls back to the generic sentence without a message', async () => {
    const en = await openMenu(null, 'en')
    expect(en).toContain('OpenCode')
    expect(en).toContain('Unavailable')
  })
})
