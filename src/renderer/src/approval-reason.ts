/**
 * The one line in the approval frame saying "why we are asking" (TODO 994).
 *
 * Turns the reason decided when main's Broker queued the item (`ApprovalItem.reason`, the decision order of 4.2.1) into a
 * dictionary key and the values to substitute. The wording itself is in `i18n/{ja,en}.ts`. With no reason or `unknown`, nothing is shown (null).
 * It is a pure function so the mapping can be checked without rendering React (`test/approval-reason.test.ts`).
 */
import type { ApprovalItem } from '@shared/thread.js'
import type { MessageKey, MessageParams } from './i18n/index.js'

export interface ApprovalReasonMessage {
  readonly key: MessageKey
  readonly params?: MessageParams
}

/** TODO 1015: the scheduled job that started this approval's thread (only one that still exists under Settings -> scheduled runs). */
export interface ApprovalScheduledJob {
  readonly id: string
  readonly name: string
  /** The job's current `approvalStrict`. If false, strictness does not come from the job (an old thread). */
  readonly approvalStrict: boolean
}

export function approvalReasonMessage(
  item: ApprovalItem,
  scheduledJob: ApprovalScheduledJob | null = null
): ApprovalReasonMessage | null {
  const reason = item.reason ?? null
  if (reason === null) return null
  switch (reason.kind) {
    case 'strict':
      // TODO 1015: in a scheduled job's thread, the place to turn it off is the job's settings (with the thread's ⋯ it would be strict again the next morning).
      if (scheduledJob !== null && scheduledJob.approvalStrict)
        return { key: 'approval.reason.strictScheduled', params: { job: scheduledJob.name } }
      return { key: 'approval.reason.strict' }
    case 'outbound':
      return { key: 'approval.reason.outbound', params: { match: reason.match } }
    case 'persistence':
      // TODO 1042: a write that lingers or removes a choke point. Shown when the write target (a path or a key) is known.
      return reason.target === null
        ? { key: 'approval.reason.persistenceKind', params: { match: reason.match } }
        : { key: 'approval.reason.persistence', params: { target: reason.target } }
    case 'secret-read':
      // TODO 1043: a route out of the conversation after a secret was read. What was read (the kind) and which route.
      return { key: 'approval.reason.secretRead', params: { source: reason.source, egress: reason.egress } }
    case 'deny-pattern':
      return { key: 'approval.reason.denyPattern', params: { pattern: reason.pattern } }
    case 'not-default':
      return { key: 'approval.reason.notDefault', params: { tool: item.toolName } }
    case 'no-command':
      return { key: 'approval.reason.noCommand' }
    case 'side-effect':
      return { key: 'approval.reason.sideEffect' }
    case 'site-consent':
      // TODO 1452 (3): first-time consent for a site in the AI's browser: asked until answered, then remembered (not "always asks").
      return { key: reason.inside ? 'approval.reason.siteConsentInside' : 'approval.reason.siteConsent' }
    case 'unattended':
      // TODO 1289: an unattended turn wants a gateway tool (only `openUrl` asks this way today).
      return reason.action === 'open-url'
        ? { key: 'approval.reason.unattendedOpenUrl' }
        : { key: 'approval.reason.unattended', params: { action: reason.action } }
    case 'schedule-add':
      // TODO 1497: the AI wants to register a scheduled job. One answer covers every unattended run that follows.
      return { key: 'approval.reason.scheduleAdd' }
    case 'question':
      return { key: 'approval.reason.question' }
    case 'plan':
      return { key: 'approval.reason.plan' }
    case 'unknown':
      return null
  }
}

/**
 * TODO 1452 (3): the sentence of the AI browser's site card in the display language (main's `agentHostConsentSummary` is a fixed English sentence for the
 * model and the log). null when this is not such a card, so the caller shows `item.summary` as before. The pieces mirror the English one.
 */
export function siteConsentSummary(item: ApprovalItem, t: (key: MessageKey, params?: MessageParams) => string): string | null {
  const reason = item.reason ?? null
  if (reason === null || reason.kind !== 'site-consent') return null
  const input = item.input
  const site = typeof input === 'object' && input !== null && !Array.isArray(input) && typeof input['site'] === 'string' ? input['site'] : null
  if (site === null) return null
  const what = reason.level === 'read' ? 'approval.siteConsent.read' : reason.hasRead ? 'approval.siteConsent.operateHasRead' : 'approval.siteConsent.operate'
  return [
    t(what, { site }),
    t('approval.siteConsent.remembered'),
    reason.level === 'operate' ? t('approval.siteConsent.send') : '',
    t('approval.siteConsent.signedIn'),
    reason.plainHttp ? t('approval.siteConsent.http') : '',
    reason.inside ? t('approval.siteConsent.inside') : ''
  ]
    .filter((part) => part !== '')
    .join(' ')
}
