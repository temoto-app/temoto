// @vitest-environment jsdom
/**
 * TODO 1542 item 7: "Open log" in the error band says so when the log file is gone. The band is drawn for real and its button goes to
 * main's own function (only the OS call is faked).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isPathMissing, revealLogFile } from '../src/main/editor/reveal.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.innerHTML = ''
})

describe('ErrorNotice "Open log" (TODO 1542)', () => {
  it('shows the folder to open by hand when the log file no longer exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'notice-log-'))
    const path = join(dir, 'gone.log')
    const show = vi.fn()
    ;(window as unknown as { aios: unknown }).aios = {
      editor: { revealLogs: () => revealLogFile({ path, isMissing: isPathMissing, show }) },
      app: { getLogInfo: async () => ({ path, dir }) }
    }
    const { ErrorNotice } = await import('../src/renderer/src/components/ErrorNotice.js')
    const { useLocale } = await import('../src/renderer/src/localeStore.js')
    useLocale.setState({ resolved: 'ja' })
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root!.render(createElement(ErrorNotice, { message: 'boom', onDismiss: () => {} })))
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'ログを開く')!
    await act(async () => {
      button.click()
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    await vi.waitFor(() => expect(host.textContent).toContain('ログを開けませんでした'))
    expect(host.textContent).toContain(dir)
    expect(show).not.toHaveBeenCalled()
    rmSync(dir, { recursive: true, force: true })
  })
})
