/**
 * The write-proposal frame (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1), shown in the Composer's place like the approval frame (no new dialog).
 *
 * An unattended trigger conversation asked to write something; aios did not do it and queued it here. Pressing "Run" asks main to run the **frozen** proposal
 * (the window sends only the id, the version hash it saw and the choice). Everything shown was built by main from the frozen row: the heading is aios's, the fields are
 * the extension's own account from its data, and the AI's text is in its own labelled box, shown whole as plain text (no Markdown, no links; invisible and
 * bidirectional characters were already made visible). There is no "always allow" / "do not ask" row and no "all at once": one proposal at a time.
 */
import { useState } from 'react'
import type { ProposalView } from '@shared/proposal.js'
import { useT } from '../i18n/index.js'
import { useProposals } from '../proposalStore.js'

export function ProposalPrompt({ view, waiting }: { view: ProposalView; waiting: number }): React.JSX.Element {
  const t = useT()
  const decide = useProposals((state) => state.decide)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const running = view.state === 'executing'
  const retry = view.state === 'failed' || view.state === 'unknown'
  const expires = new Date(view.expiresAt).toLocaleString()

  const press = (decision: 'execute' | 'decline'): void => {
    if (busy || running) return
    setBusy(true)
    setRefused(null)
    void decide(view, decision)
      .then((result) => {
        if (!result.ok) setRefused(t(`proposal.refusal.${result.reason}`))
      })
      .catch(() => setRefused(t('proposal.refusal.error')))
      .finally(() => setBusy(false))
  }

  return (
    <div className="question-prompt approval-prompt">
      <div className="question-frame proposal-frame" tabIndex={-1} role="group" aria-label={t('proposal.region')}>
        <div className="question-top">
          <span className="question-kind">
            {`⚡ ${view.triggerName} — ${view.operation}`}
          </span>
          {view.irreversible ? <span className="approval-outbound-badge">{t('proposal.irreversible')}</span> : null}
          {waiting > 0 ? <span className="question-waiting">{t('approval.waiting', { count: waiting })}</span> : null}
        </div>
        <div className="question-body">
          <p className="approval-reason">{t('proposal.notice')}</p>
          {view.eventHeading === '' ? null : (
            <p className="proposal-event">
              <span className="proposal-label">{t('proposal.event')}</span> {view.eventHeading}
            </p>
          )}
          <dl className="proposal-fields">
            {view.fields.map((field, index) => (
              <div key={`${field.label}-${index}`} className="proposal-field">
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
          </dl>
          {view.body === null ? null : (
            <div className="proposal-body-box">
              <div className="proposal-label">{t('proposal.bodyLabel')}</div>
              <pre className="proposal-body">{view.body}</pre>
            </div>
          )}
          {view.failure === null ? null : (
            <p className="denied">
              {view.state === 'unknown' ? t('proposal.unknown') : t('proposal.failed', { reason: t(`proposal.failure.${view.failure}`) })}
            </p>
          )}
          {refused === null ? null : <p className="denied">{refused}</p>}
          <p className="hint">{t('proposal.expires', { time: expires })}</p>
        </div>
        <div className="question-actions">
          <button type="button" disabled={busy || running} onClick={() => press('execute')}>
            {running ? t('proposal.running') : retry ? t('proposal.retry') : view.irreversible ? t('proposal.runIrreversible') : t('proposal.run')}
          </button>
          <button type="button" disabled={busy || running} onClick={() => press('decline')}>
            {t('proposal.decline')}
          </button>
        </div>
      </div>
    </div>
  )
}
