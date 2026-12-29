/**
 * The BottomBar badge about automatic backups (TODO 1306, TODO 1318). At most one of:
 *
 * - "Backup off": the one-time notice that automatic backups wait for a passphrase. Pressing it opens the backup item in settings and
 *   dismisses the notice for good (`backup.noticeDismissed`, all windows); settings can still set the passphrase later.
 * - "Backup failed" (TODO 1318): backups are not being made, and until then that was only visible in the settings item. The last
 *   automatic / manual backup failed and none has succeeded since (`BackupStatus.lastFailure`, which main already limits to failures
 *   after the newest generation). It goes away with the next backup that succeeds (the next attempt is at most an hour later).
 * - "Passphrase not set" (TODO 1541): there are backups of ours but no usable passphrase (the keychain item was lost, or the app has
 *   just restored from a backup): nothing runs and nothing is recorded as a failure, and the one-time notice may have been dismissed
 *   long ago. Same error color as a failure, but it does not claim that a backup failed.
 *   For both, the tooltip says why; pressing it opens the backup item. Neither can be dismissed.
 * - "No backup for N days" (TODO 1331 item 2): automatic backup waits while any conversation is running and records no failure then, so
 *   main reports `BackupStatus.stale` once the newest generation is 3 days old. The renderer does not read a clock. Goes away with the
 *   next success ("Back Up Now" in settings works at once).
 * - "Backup incomplete" (TODO 1331 item 3): the newest generation is a success but could not hold some events (a line hit its size limit);
 *   `BackupStatus.skipped`. Not called a failure.
 *   Only one shows at a time: passphrase / failed > stale > incomplete. Both new ones are unobtrusive and open the backup item.
 *
 * It used to be a band at the top of the window; that stole the title bar's drag region and did not match the rest of the UI. It has
 * the same unobtrusive shape as the agent CLI update notice (`AgentUpdateNotice`), next to the version badge.
 * The urgent states (damaged DB, restore results) stay as bands in `BackupBanner`.
 */
import { useEffect } from 'react'
import { DATA_TRANSFER_MIN_PASSPHRASE, EXPORT_SKIP_REASONS, type ExportSkipCounts } from '@shared/data-transfer.js'
import type { BackupFailure, BackupStatus } from '@shared/backup.js'
import { useT, type Translate } from '../i18n/index.js'
import { backupApi, initBackup, useBackup } from '../backupStore.js'
import { jumpToSetting } from '../settingsJump.js'
import { backupBannerKind } from './BackupBanner.js'
import { Tooltip } from './Tooltip.js'

export type BackupBadge =
  | { readonly kind: 'notice' }
  | { readonly kind: 'failed'; readonly reason: BackupFailure }
  | { readonly kind: 'no-passphrase' }
  | { readonly kind: 'stale'; readonly days: number }
  | { readonly kind: 'skipped'; readonly events: number; readonly threads: number; readonly reasons?: ExportSkipCounts }

/** Which badge to show for a state (null = none). Pure, for tests. */
export function backupBadge(status: BackupStatus | null): BackupBadge | null {
  if (backupBannerKind(status) === 'notice') return { kind: 'notice' }
  if (status === null || !status.supported) return null
  if (status.passphraseSet && status.lastFailure !== null) return { kind: 'failed', reason: status.lastFailure.reason }
  if (!status.passphraseSet && status.generations.length > 0) return { kind: 'no-passphrase' }
  if (status.stale !== null) return { kind: 'stale', days: status.stale.days }
  if (status.skipped !== null) {
    return status.skipped.reasons === undefined
      ? { kind: 'skipped', events: status.skipped.events, threads: status.skipped.threads }
      : { kind: 'skipped', events: status.skipped.events, threads: status.skipped.threads, reasons: status.skipped.reasons }
  }
  return null
}

/** "N events" / "M conversations" for what a backup could not hold. Counts only. */
export function skippedText(
  t: Translate,
  skipped: { readonly events: number; readonly threads: number; readonly reasons?: ExportSkipCounts }
): string {
  const parts: string[] = []
  if (skipped.events > 0) parts.push(t('backup.skipped.events', { count: skipped.events }))
  if (skipped.threads > 0) parts.push(t('backup.skipped.threads', { count: skipped.threads }))
  const base = parts.join(t('backup.skipped.join'))
  const why = skippedReasonsText(t, skipped.reasons)
  return why === '' ? base : `${base} (${why})`
}

/** "1 too-long event, 2 ..." from the reason counts (codes only; no titles). Empty when nothing is known. */
export function skippedReasonsText(t: Translate, reasons: ExportSkipCounts | undefined): string {
  if (reasons === undefined) return ''
  const parts: string[] = []
  for (const code of EXPORT_SKIP_REASONS) {
    const count = reasons[code]
    if (count !== undefined && count > 0) parts.push(t(`backup.skipReason.${code}`, { count }))
  }
  return parts.join(t('backup.skipped.reasonJoin'))
}

export function BackupNoticeBadge(): React.JSX.Element | null {
  const t = useT()
  const status = useBackup((state) => state.status)
  useEffect(() => initBackup(), [])
  const badge = backupBadge(status)
  if (badge === null) return null
  if (badge.kind === 'failed' || badge.kind === 'no-passphrase') {
    const title =
      badge.kind === 'failed'
        ? t('backup.badge.failedTitle', {
            reason: t(`settings.backup.error.${badge.reason}`, { min: DATA_TRANSFER_MIN_PASSPHRASE })
          })
        : t('backup.badge.noPassphraseTitle')
    return (
      <Tooltip content={title}>
        <button type="button" className="build-badge backup-notice-badge failed" aria-label={title} onClick={() => jumpToSetting('backup')}>
          <span className="build-badge-updated">{badge.kind === 'failed' ? t('backup.badge.failed') : t('backup.badge.noPassphrase')}</span>
        </button>
      </Tooltip>
    )
  }
  if (badge.kind === 'stale' || badge.kind === 'skipped') {
    const title =
      badge.kind === 'stale'
        ? t('backup.badge.staleTitle', { days: badge.days })
        : t('backup.badge.skippedTitle', { what: skippedText(t, badge) })
    return (
      <Tooltip content={title}>
        <button type="button" className="build-badge updated backup-notice-badge" aria-label={title} onClick={() => jumpToSetting('backup')}>
          <span className="build-badge-updated">
            {badge.kind === 'stale' ? t('backup.badge.stale', { days: badge.days }) : t('backup.badge.skipped')}
          </span>
        </button>
      </Tooltip>
    )
  }
  const title = t('backup.banner.notice')
  return (
    <Tooltip content={title}>
      <button
        type="button"
        className="build-badge updated backup-notice-badge"
        aria-label={title}
        onClick={() => {
          void backupApi()?.dismissNotice?.()
          jumpToSetting('backup')
        }}
      >
        <span className="build-badge-updated">{t('backup.badge.text')}</span>
      </button>
    </Tooltip>
  )
}
