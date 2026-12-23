// @vitest-environment jsdom
/**
 * TODO 994: the one line in the approval frame saying why it is asking, and in strict mode, Bash's "do not ask about Bash in this conversation".
 *
 * - shared: `approvalQueueReasonCode` makes the reason code for the log (the strings from before wave 52), and
 *   `canAllowForThread` is true only for Bash queued in strict mode.
 * - renderer: the mapping of `approvalReasonMessage` (reason -> dictionary key), and that the keys exist in both ja and en.
 * - DOM: the strict-mode Bash frame shows four lines (Allow / Always allow / Deny / Do not ask about Bash in this conversation), and the fourth sends `allow-thread`
 *   (number 3 is Deny, as in the other frames). It does not appear in non-strict frames or frames that send outward.
 * It is built the same way as `test/approval-outbound-prompt.test.ts`. Neither the model nor Electron is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  approvalQueueReasonCode,
  canAllowForThread,
  type ApprovalDecision,
  type ApprovalItem,
  type ApprovalQueueReason,
  type ApprovalScheduleDetail
} from '../src/shared/thread.js'
import { approvalReasonMessage, siteConsentSummary } from '../src/renderer/src/approval-reason.js'
import { translate } from '../src/renderer/src/i18n/index.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const decide = vi.fn<(id: string, decision: ApprovalDecision) => Promise<void>>(async () => {})

const item = (over: Partial<ApprovalItem> = {}): ApprovalItem => ({
  id: 'req-1',
  threadId: 't1',
  threadTitle: '',
  toolName: 'Bash',
  summary: 'ls',
  input: { command: 'ls' },
  requestedAt: Date.now(),
  questions: null,
  subtask: null,
  ...over
})

const GRANT = { subjects: [{ kind: 'command-prefix' as const, value: 'ls -la' }] }

const JOB: ApprovalScheduleDetail = {
  name: 'n',
  prompt: 'p',
  spec: { kind: 'daily', times: ['09:00'] },
  cwdUri: null,
  modelId: null,
  thinking: null,
  approvalStrict: false,
  osSandbox: false
}

const ALL_REASONS: readonly ApprovalQueueReason[] = [
  { kind: 'question' },
  { kind: 'plan' },
  { kind: 'side-effect' },
  { kind: 'site-consent', level: 'read', hasRead: false, inside: false, plainHttp: false },
  { kind: 'schedule-add', job: JOB },
  { kind: 'outbound', match: 'mail' },
  { kind: 'strict' },
  { kind: 'not-default' },
  { kind: 'no-command' },
  { kind: 'deny-pattern', pattern: 'sudo' },
  { kind: 'unknown' }
]

describe('reason codes (shared)', () => {
  it('the log strings are the same as before wave 52', () => {
    expect(ALL_REASONS.map(approvalQueueReasonCode)).toEqual([
      'question',
      'plan',
      'side-effect',
      'site-consent',
      'schedule-add',
      'outbound:mail',
      'strict',
      'not-default',
      'no-command',
      'deny-pattern:sudo',
      'unknown'
    ])
  })

  it('canAllowForThread is queued in strict mode and only for requests that main attached a proposal (threadGrant) to', () => {
    expect(canAllowForThread(item({ reason: { kind: 'strict' }, threadGrant: GRANT }))).toBe(true)
    // Not shown for a request with no suggestion (no target can be built, or a tool whose read/write nature is unknown).
    expect(canAllowForThread(item({ reason: { kind: 'strict' } }))).toBe(false)
    expect(canAllowForThread(item({ reason: { kind: 'strict' }, threadGrant: { subjects: [] } }))).toBe(false)
    // Even for non-Bash (a write path), it is shown if there is a suggestion (983 stage 3).
    expect(canAllowForThread(item({ reason: { kind: 'strict' }, toolName: 'Write', threadGrant: GRANT }))).toBe(true)
    expect(canAllowForThread(item({ reason: { kind: 'deny-pattern', pattern: 'sudo' }, threadGrant: GRANT }))).toBe(false)
    expect(canAllowForThread(item({ reason: null, threadGrant: GRANT }))).toBe(false)
    expect(canAllowForThread(item({ threadGrant: GRANT }))).toBe(false)
    expect(
      canAllowForThread(
        item({
          reason: { kind: 'strict' },
          threadGrant: GRANT,
          outbound: { channel: 'shell', match: 'x', to: null, subject: null, body: null, command: 'ls' }
        })
      )
    ).toBe(false)
    expect(canAllowForThread(item({ reason: { kind: 'strict' }, threadGrant: GRANT, plan: '# plan' }))).toBe(false)
  })
})

describe('TODO 1452 (3): the AI browser site card', () => {
  const card = (reason: ApprovalQueueReason): ApprovalItem =>
    item({ toolName: 'mcp__aios__browserNavigate', summary: 'English', input: { site: 'example.com', level: 'read' }, reason })
  it('says the answer is remembered (not "always asks") in both languages, and the summary is in the display language', () => {
    const reason: ApprovalQueueReason = { kind: 'site-consent', level: 'read', hasRead: false, inside: false, plainHttp: true }
    for (const locale of ['ja', 'en'] as const) {
      const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]): string => translate(locale, key, params)
      const message = approvalReasonMessage(card(reason))!
      expect(translate(locale, message.key)).not.toMatch(/毎回聞きます|always asks/i)
      const text = siteConsentSummary(card(reason), t)!
      expect(text).toContain('example.com')
      expect(text).toContain(locale === 'ja' ? 'このアプリで覚えます' : 'Remembered for this app')
      expect(text).toContain(locale === 'ja' ? 'http' : '(http)')
    }
    expect(siteConsentSummary(item(), (key) => key)).toBeNull()
    expect(approvalReasonMessage(card({ kind: 'site-consent', level: 'operate', hasRead: true, inside: true, plainHttp: false }))?.key).toBe('approval.reason.siteConsentInside')
  })
})

describe('approvalReasonMessage (renderer)', () => {
  it('a key and interpolation per reason; unknown and no reason are not shown', () => {
    const keys = ALL_REASONS.map((reason) => approvalReasonMessage(item({ reason }))?.key ?? null)
    expect(keys).toEqual([
      'approval.reason.question',
      'approval.reason.plan',
      'approval.reason.sideEffect',
      'approval.reason.siteConsent',
      'approval.reason.scheduleAdd',
      'approval.reason.outbound',
      'approval.reason.strict',
      'approval.reason.notDefault',
      'approval.reason.noCommand',
      'approval.reason.denyPattern',
      null
    ])
    expect(approvalReasonMessage(item())).toBeNull()
    // TODO 1015: strict mode for a thread woken by a scheduled job guides the user to the job's settings (the name is inserted).
    expect(approvalReasonMessage(item({ reason: { kind: 'strict' } }), { id: 'j1', name: 'Morning round', approvalStrict: true })).toEqual({
      key: 'approval.reason.strictScheduled',
      params: { job: 'Morning round' }
    })
    expect(approvalReasonMessage(item({ reason: { kind: 'strict' } }), null)?.key).toBe('approval.reason.strict')
    // If the job is now OFF (an old thread from before migration 32), the job wording is not used.
    expect(approvalReasonMessage(item({ reason: { kind: 'strict' } }), { id: 'j1', name: 'x', approvalStrict: false })?.key).toBe(
      'approval.reason.strict'
    )
    expect(approvalReasonMessage(item({ reason: { kind: 'deny-pattern', pattern: 'sudo' } }), { id: 'j1', name: 'x', approvalStrict: true })?.key).toBe(
      'approval.reason.denyPattern'
    )
    expect(approvalReasonMessage(item({ reason: { kind: 'outbound', match: 'chat-webhook' } }))).toEqual({
      key: 'approval.reason.outbound',
      params: { match: 'chat-webhook' }
    })
    expect(approvalReasonMessage(item({ reason: { kind: 'deny-pattern', pattern: 'sudo' } }))?.params).toEqual({
      pattern: 'sudo'
    })
    expect(approvalReasonMessage(item({ reason: { kind: 'not-default' }, toolName: 'Write' }))?.params).toEqual({
      tool: 'Write'
    })
  })

  it('the key exists in both ja / en, and strict mode says to release it with ⋯', () => {
    for (const reason of ALL_REASONS) {
      const message = approvalReasonMessage(item({ reason }))
      if (message === null) continue
      for (const locale of ['ja', 'en'] as const) {
        expect(translate(locale, message.key, message.params)).not.toBe(message.key)
      }
    }
    expect(translate('ja', 'approval.reason.strict')).toContain('⋯')
    expect(translate('en', 'approval.reason.strict')).toContain('⋯')
    expect(translate('ja', 'approval.reason.strictScheduled', { job: '朝' })).toContain('「朝」')
    expect(translate('en', 'approval.reason.strictScheduled', { job: 'morning' })).toContain('“morning”')
    for (const locale of ['ja', 'en'] as const) {
      expect(translate(locale, 'approval.reason.editJob')).not.toBe('approval.reason.editJob')
    }
    expect(translate('en', 'approval.reason.outbound', { match: 'mail' })).toContain('mail')
  })
})

describe('ApprovalPrompt: strict mode (TODO 994)', () => {
  let root: Root
  let host: HTMLDivElement

  beforeEach(() => {
    decide.mockClear()
    ;(window as unknown as { aios: unknown }).aios = {
      approvals: { decide, diff: vi.fn() },
      threads: { interrupt: vi.fn(async () => {}) }
    }
    host = document.createElement('div')
    host.className = 'thread-pane'
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  async function render(over: Partial<ApprovalItem> = {}): Promise<void> {
    const { ApprovalPrompt } = await import('../src/renderer/src/components/ApprovalPrompt.js')
    act(() => root.render(createElement(ApprovalPrompt, { item: item(over), waiting: 0 })))
  }

  it('Bash in strict mode: one reason row and 4 rows; the 3rd row is deny (field) and the 4th sends allow-thread', async () => {
    await render({ reason: { kind: 'strict' }, threadGrant: GRANT })
    expect(host.querySelector('.approval-reason')).not.toBeNull()
    const rows = [...host.querySelectorAll<HTMLElement>('.question-choice')]
    expect(rows).toHaveLength(4)
    expect(rows[2]!.querySelector('textarea')).not.toBeNull()
    act(() => rows[3]!.click())
    expect(decide).toHaveBeenCalledWith('req-1', { kind: 'allow-thread' })
  })

  it('Bash in strict mode: number 3 is deny like the other frames (does not become a broad allow) and 4 is allow-thread', async () => {
    await render({ reason: { kind: 'strict' }, threadGrant: GRANT })
    const frame = host.querySelector<HTMLElement>('.question-frame')!
    const press = (target: HTMLElement, key: string): void => {
      act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      })
    }
    press(frame, '3')
    expect(decide).not.toHaveBeenCalled()
    const textarea = host.querySelector('textarea')!
    expect(document.activeElement).toBe(textarea)
    // With the field empty, Enter denies.
    press(textarea, 'Enter')
    expect(decide).toHaveBeenCalledWith('req-1', { kind: 'deny' })
  })

  it('Bash in strict mode: number 4 sends allow-thread', async () => {
    await render({ reason: { kind: 'strict' }, threadGrant: GRANT })
    const frame = host.querySelector<HTMLElement>('.question-frame')!
    act(() => {
      frame.dispatchEvent(new KeyboardEvent('keydown', { key: '4', bubbles: true, cancelable: true }))
    })
    expect(decide).toHaveBeenCalledWith('req-1', { kind: 'allow-thread' })
  })

  it('Write in strict mode: stays 3 rows, and the Always allow hint says it has no effect in strict mode', async () => {
    await render({ reason: { kind: 'strict' }, toolName: 'Write', summary: '/a', input: { file_path: '/a' } })
    const rows = [...host.querySelectorAll<HTMLElement>('.question-choice')]
    expect(rows).toHaveLength(3)
    // Whichever language jsdom defaults to, the text is the hint for strict mode.
    expect([translate('ja', 'approval.alwaysToolStrictHint'), translate('en', 'approval.alwaysToolStrictHint')]).toContain(
      rows[1]!.title
    )
  })

  it('Bash queued by a stop pattern: 3 rows, and the reason row shows the stop pattern', async () => {
    await render({ reason: { kind: 'deny-pattern', pattern: 'sudo' } })
    expect(host.querySelectorAll('.question-choice')).toHaveLength(3)
    expect(host.querySelector('.approval-reason')!.textContent).toContain('sudo')
  })

  it('a request without a reason shows no reason row', async () => {
    await render()
    expect(host.querySelector('.approval-reason')).toBeNull()
  })
})
