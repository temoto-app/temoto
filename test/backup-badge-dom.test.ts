// @vitest-environment jsdom
/**
 * TODO 1541: what the BottomBar backup badge actually says. A missing passphrase (the state right after restoring from a backup) is not
 * reported as a failed backup.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { BackupStatus } from '../src/shared/backup.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const restored = {
  supported: true,
  passphraseSet: false,
  noticeDismissed: true,
  generations: [{ fileName: 'x', at: 1, bytes: 1 }],
  lastFailure: null,
  health: 'ok',
  restore: null,
  keep: 3,
  stale: null,
  skipped: null
} as unknown as BackupStatus

let root: Root | null = null
let host: HTMLDivElement

async function render(status: BackupStatus, locale: 'en' | 'ja'): Promise<HTMLButtonElement | null> {
  const { BackupNoticeBadge } = await import('../src/renderer/src/components/BackupNoticeBadge.js')
  const { useBackup } = await import('../src/renderer/src/backupStore.js')
  const { useLocale } = await import('../src/renderer/src/localeStore.js')
  useLocale.setState({ resolved: locale })
  useBackup.setState({ status })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root!.render(createElement(BackupNoticeBadge)))
  return host.querySelector('button')
}

afterEach(() => {
  act(() => root?.unmount())
  root = null
  host.remove()
})

describe('BackupNoticeBadge (TODO 1541)', () => {
  it('says the passphrase is not set, not that a backup failed, after a restore (en and ja)', async () => {
    const en = await render(restored, 'en')
    expect(en?.textContent).toBe('Backup passphrase not set')
    expect(en?.getAttribute('aria-label')).not.toMatch(/fail/i)
    act(() => root!.unmount())
    host.remove()
    const ja = await render(restored, 'ja')
    expect(ja?.textContent).toBe('バックアップのパスフレーズ未設定')
    expect(ja?.getAttribute('aria-label')).not.toContain('失敗')
  })

  it('still says a backup failed when one did', async () => {
    const button = await render({ ...restored, passphraseSet: true, lastFailure: { at: 2, reason: 'io' } } as BackupStatus, 'en')
    expect(button?.textContent).toBe('Backup failed')
  })
})
