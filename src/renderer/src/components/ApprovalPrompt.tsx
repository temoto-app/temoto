/**
 * Shows pending approvals **in the Composer's place** (item 182, wave 14 bundle C, ARCHITECTURE.md 4.2 / 5.4).
 *
 * Item 166 moved multiple-choice questions into the Composer's place. In the CLI and VS Code, permission requests and plan approval
 * also appear in the prompt box's place and replace the input, so this follows that: if the thread has pending approvals,
 * **only the oldest one** is shown (the CLI also goes one at a time) and the rest are shown only as a count. The Composer is hidden with `hidden`.
 * The former approval frame (`ApprovalInbox`, stacking all items right above the Composer) is gone.
 *
 * The shape was read from the CLI 2.1.280 binary and the VS Code extension 2.1.283 webview (`docs/notes/wave14.md`):
 *
 * - **Permission request**: under the heading asking whether to proceed (the CLI's `Do you want to proceed?`) are numbered rows:
 *   1 allow / `2. Always allow` / 3 deny (the CLI's `Yes` / `Yes, and don't ask again for …` /
 *   `No`). The deny row is itself an input (VS Code's `Tell … what to do instead`, the shape of the CLI's `No` input);
 *   writing text and pressing Enter declines with "do this instead", and choosing it while empty declines as "stop and wait".
 * - **Plan approval** (item 256; wave 15 bundle F made it the same three choices as the CLI): under the plan (Markdown) are
 *   `1. Yes, auto-accept edits` (the previous "go ahead", i.e. the default that raises almost no approvals) /
 *   `2. Yes, manually approve edits` (go ahead and **put that thread in strict mode**; main sees `allow-manual` and switches) /
 *   `3. No, keep planning` (+ the input `Tell … what to change`, the previous "fix this"). The wording is English copied from CLI 2.1.280
 *   (`docs/notes/wave15.md`). "keep planning" cannot be sent empty.
 * - **Esc and the stop button mean "deny + abort"**. In the CLI's permission screen, Esc denies and stops the turn (cancelAndAbort).
 *   In aios, stopping (`threads.interrupt`, items 96 / 161) first cancels the pending approval and then aborts,
 *   so we call that. The stop button is placed on the bottom row in place of the hidden Composer.
 * - "View diff" (item 97) and "Details" (the raw arguments) are placed inside the permission screen (the CLI shows the diff inside its permission screen).
 * - Multiple-choice questions use `QuestionPrompt` (same place, same frame shape).
 * - **Outbound operations** (TODO 959, `item.outbound`): the heading gets an "outbound" badge, and the body shows the destination, subject and body (the whole command for a shell)
 *   already expanded (so it cannot be pressed without reading what is being sent). `Always allow` is not shown (main makes no rule either).
 * - **Why we are asking** (TODO 994, `item.reason`): one line above the body (for example "this thread is in strict mode (turn off with the menu)").
 * - **Bash in strict mode** (TODO 994, `canAllowForThread`): after `Deny` (the 4th row) we add a row "do not ask about <target> in this conversation"
 *   (wave 91 983 stage 3: the target is what main decided: the head word of the Bash command, the path of a write, or the name of a read-only tool. The renderer only returns `allow-thread`)
 *   (as one row, not a dropdown. The numbers 1-3 are the same as in the other frames). For `Always allow` on a tool name alone in a strict-mode frame, the hint
 *   says "it has no effect in strict mode" (main does not look at rules on a tool name alone in strict mode).
 * - **Role conversations** (TODO 983, `canAllowForRole`, 5. of 4.2.5): in the frame of a scheduled job's conversation, instead of the 994 row, after `Deny` there is
 *   "allow this role (<job name>) from now on: <value>", with a small expiry selector to the right of that row (default "forever" / today only / this conversation only).
 *   The value was decided by main when it queued the item; only the expiry is sent (`allow-role`).
 * - **ssh / scp / sftp / rsync destinations** (TODO 1029, `canAllowHost`): when the only thing missing is the host in the "do not ask" connection targets, we put
 *   "do not ask about this host from now on (<host>)" at the **end**. Choosing it makes main add it to the "do not ask" connection targets in settings.
 *
 * - **Paths outside the working folder** (TODO 1020, `EXTERNAL_DIRECTORY_TOOL`): the heading becomes "outside the working folder" and the body
 *   "path outside the working folder: ...". The name is aios's neutral one; which backend's what it stands for is in the compat table.
 *
 * - **A scheduled job the AI wants to register** (TODO 1497, reason `schedule-add`): the body is the whole job as main will write it - when, how often, folder,
 *   Model, whether the OS sandbox is on, and the prompt **in full** (it scrolls inside; nothing is cut or masked). `Always allow` is not shown.
 *
 * **Allow / Deny are in view from the start** (TODO 1506): what is asked about (`.approval-content`) scrolls inside its own box and gives way first, so
 * the rows never go below the fold while the cursor sits on "allow". The box says when there is more below.
 *
 * **A command is shown with its lines** (TODO 1509, `approval-command.ts`), in the body and in the row "do not ask about this command". Only the display:
 * main matches and stores its own folded value.
 *
 * **The renderer does not look at backend tool names** (it branches on `item.plan` / `item.questions` / `item.diffable`).
 * The route that sends the decision (`window.aios.approvals.decide`) and the validation of the content (main's `asDecision` / Broker) are unchanged.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ROLE_GRANT_SCOPES,
  canAllowForRole,
  canAllowForThread,
  canAllowHost,
  asksEveryTime,
  canAlwaysAllow,
  isRoleGrantScope,
  type ApprovalDiffFailure,
  type ApprovalItem,
  type ApprovalScheduleDetail,
  type OutboundDetail,
  type RoleGrantOffer,
  type RoleGrantScope
} from '@shared/thread.js'
import { nextScheduleTime, runsPerDay } from '@shared/schedule.js'
import { renderMarkdown } from '@shared/markdown/render.js'
import { useStore } from '../store.js'
import { useThreads } from '../threadStore.js'
import { formatHeld } from '../thread/timeline.js'
import { moveCursor, questionKeyAction } from '../question-keys.js'
import { useT, type Translate } from '../i18n/index.js'
import { approvalReasonMessage, siteConsentSummary } from '../approval-reason.js'
import { useSchedule } from '../scheduleStore.js'
import { describePerDay, describeSpec, formatScheduleWhen } from '../schedule-format.js'
import { thinkingLabel } from '../composer-choice.js'
import { pathOfFileUri } from '../composer-at.js'
import { Composer } from './Composer.js'
import { ProposalPrompt } from './ProposalPrompt.js'
import { useProposals } from '../proposalStore.js'
import { QuestionPrompt } from './QuestionPrompt.js'
import { ToolInput } from './ToolInput.js'
import { showBlanks } from '@shared/display-text.js'
import { commandForDisplay, proseForDisplay, shownCommand, valueForDisplay } from '../approval-command.js'
import { EXTERNAL_DIRECTORY_TOOL, externalDirectoryPath } from '@shared/approval-tools.js'
import { PROMPT_STALE_MS, ScrollCue, SubtaskLabel, useHeld, usePromptFrame } from './PromptParts.js'
import { pointerReallyMoved } from '../pointer-moved.js'

/**
 * The Composer's place. If the thread has pending approvals (a question, a plan, or a permission request), shows the oldest one and
 * hides the Composer.
 *
 * The Composer is made `hidden` rather than removed. If it were removed, the Model / Thinking selection (the Composer's state) would
 * revert to the thread's values after answering. The draft, attachments and queued messages live in the store, so they survive either way.
 */
export function ApprovalOrComposer({
  threadId,
  composerHidden = false
}: {
  threadId: string
  /** TODO 982: hide the Composer even without a pending approval (a drill after its one run). */
  composerHidden?: boolean
}): React.JSX.Element {
  // Do not filter in the selector (it would be a new array every time and useSyncExternalStore would loop).
  const all = useThreads((state) => state.approvals)
  const mine = useMemo(() => all.filter((item) => item.threadId === threadId), [all, threadId])
  const first = mine[0] ?? null
  const waiting = mine.length - 1
  // TODO 1392 stage 3a: a write proposal does not stop the conversation, so a real approval or question is shown first; the oldest proposal takes the place when there is none.
  const allProposals = useProposals((state) => state.list)
  const proposals = useMemo(
    () => allProposals.filter((view) => view.threadId === threadId && (view.state === 'pending' || view.state === 'executing' || view.state === 'failed' || view.state === 'unknown')),
    [allProposals, threadId]
  )
  const proposal = first === null ? (proposals[0] ?? null) : null
  return (
    <>
      {proposal === null ? null : <ProposalPrompt key={proposal.id} view={proposal} waiting={proposals.length - 1} />}
      {first === null ? null : first.questions !== null ? (
        <QuestionPrompt item={first} waiting={waiting} />
      ) : (
        <ApprovalPrompt item={first} waiting={waiting} />
      )}
      <Composer threadId={threadId} hidden={first !== null || proposal !== null || composerHidden} />
    </>
  )
}

const CODE_SLOT = '\u0000'
/** A command up to this long, on one line, stays inside the sentence. */
const INLINE_COMMAND_CHARS = 120

/** The contents of a row. An `input` row is the input field itself (deny / "do this instead"). */
interface PromptRow {
  readonly key: 'allow' | 'always' | 'thread' | 'role' | 'host' | 'deny' | 'proceed' | 'manual' | 'revise'
  /** With `code`, the place of the command in it is `CODE_SLOT`. */
  readonly label: string
  /** A command too long for a line of text (several lines, or long): shown as a block inside the label. */
  readonly code?: string
  readonly title?: string
  readonly input?: { readonly placeholder: string; readonly aria: string }
}

export function ApprovalPrompt({
  item,
  waiting
}: {
  item: ApprovalItem
  /** The number of approvals waiting behind this one in this thread. */
  waiting: number
}): React.JSX.Element {
  // When the request changes, rebuild all state (the cursor and field belong to the previous request).
  return <PromptForm key={item.id} item={item} waiting={waiting} />
}

function PromptForm({ item, waiting }: { item: ApprovalItem; waiting: number }): React.JSX.Element {
  const t = useT()
  const decide = useThreads((state) => state.decide)
  const interrupt = useThreads((state) => state.interrupt)
  const [cursor, setCursor] = useState(0)
  const [text, setText] = useState('')
  const [sent, setSent] = useState(false)
  const [details, setDetails] = useState(false)
  // TODO 983: the expiry of "allow this role from now on". The default is "forever" (5. of 4.2.5).
  const [roleScope, setRoleScope] = useState<RoleGrantScope>('forever')
  const frameRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const rowRefs = useRef<(HTMLDivElement | null)[]>([])
  const held = useHeld(item.requestedAt)
  const plan = item.plan === undefined ? null : item.plan
  const outbound = item.outbound ?? null
  usePromptFrame(frameRef)

  const rows: readonly PromptRow[] = useMemo(() => {
    if (plan !== null) {
      return [
        { key: 'proceed', label: t('approval.planProceed'), title: t('approval.planProceedHint') },
        { key: 'manual', label: t('approval.planManual'), title: t('approval.planManualHint') },
        {
          key: 'revise',
          label: t('approval.planRevise'),
          title: t('approval.planReviseHint'),
          input: { placeholder: t('approval.planFeedbackPlaceholder'), aria: t('approval.planRevise') }
        }
      ]
    }
    const list: PromptRow[] = [{ key: 'allow', label: t('approval.allow') }]
    const strict = item.reason?.kind === 'strict'
    // Outbound operations (TODO 959) and lingering writes (TODO 1042) do not become rules: read them and press each time.
    if (canAlwaysAllow(item.toolName) && !asksEveryTime(item)) {
      list.push({
        key: 'always',
        label: t('approval.always'),
        // T40: a rule applies app-wide. Only Bash is per command. A rule on a tool name alone has no effect in strict mode (TODO 994).
        title:
          item.toolName === 'Bash'
            ? t('approval.alwaysCommandHint')
            : strict
              ? t('approval.alwaysToolStrictHint')
              : t('approval.alwaysToolHint')
      })
    }
    list.push({
      key: 'deny',
      label: t('approval.deny'),
      title: t('approval.denyHint'),
      input: { placeholder: t('approval.denyPlaceholder'), aria: t('approval.deny') }
    })
    // Only Bash in strict mode: do not ask about Bash for the rest of this conversation (TODO 994, not saved). Placed **after** deny —
    // so the numbers of allow / Always allow / deny (1 / 2 / 3) stay the same as in other frames (inserting it before would turn a "3 to deny" into a broad allow).
    if (canAllowForThread(item)) {
      list.push({
        key: 'thread',
        ...grantRowLabel(item, item.threadGrant?.subjects ?? [], t, (subject, action) =>
          t(action ? 'approval.allowThreadAction' : 'approval.allowThread', { subject })
        ),
        title: t('approval.allowThreadHint')
      })
    }
    // TODO 983: in a role conversation (a Teammate's, or a scheduled job's), "allow this role from now on" replaces the 994 row (the value is what main decided). Placed after deny.
    // Stage 4: the wording follows whose row a press adds (one row only - a Teammate's job run offers the Teammate's row, not both).
    if (canAllowForRole(item) && item.roleGrant != null) {
      const teammate = item.roleGrant.roleKind === 'teammate'
      const role = item.roleGrant.roleName
      list.push({
        key: 'role',
        ...grantRowLabel(item, item.roleGrant.subjects, t, (subject) => t(teammate ? 'approval.allowRoleTeammate' : 'approval.allowRole', { role, subject })),
        title: t(teammate ? 'approval.allowRoleTeammateHint' : 'approval.allowRoleHint')
      })
    }
    // TODO 1029: for ssh / scp / sftp / rsync where the only thing missing is the host in the "do not ask" connection targets. Placed at the **end** —
    // the numbers and order of the existing rows (1. allow / 2. deny) do not change (wave 52 review, same reason as 994).
    if (canAllowHost(item)) {
      list.push({
        key: 'host',
        label: t('approval.allowHost', { host: (item.quietHosts ?? []).join(', ') }),
        title: t('approval.allowHostHint')
      })
    }
    return list
  }, [plan, item, t])
  // TODO 1015: strictness in a thread started by a scheduled job comes from the job's setting. The frame can jump to editing the job.
  const scheduledJobId = useThreads((state) => state.threadsById[item.threadId]?.thread.scheduledJobId)
  const scheduledJob = useSchedule((state) =>
    scheduledJobId === undefined ? undefined : state.overview?.jobs.find((job) => job.id === scheduledJobId)
  )
  const openJobEditor = useSchedule((state) => state.openEditor)
  const jobRef = scheduledJob === undefined ? null : { id: scheduledJob.id, name: scheduledJob.name, approvalStrict: scheduledJob.action.kind === 'prompt' && scheduledJob.action.approvalStrict }
  const reason = plan === null ? approvalReasonMessage(item, jobRef) : null
  const inputRow = rows.findIndex((row) => row.input !== undefined)

  const send = (decision: Parameters<typeof decide>[1]): void => {
    if (sent) return
    setSent(true)
    // Restore it so it can be pressed again if it did not arrive (if it arrives, the request disappears and this component is removed).
    decide(item.id, decision).catch(() => setSent(false))
  }
  /** Esc / stop button: deny and abort (stopping first cancels the pending approval, items 96 / 161). */
  const stop = (): void => {
    if (sent) return
    setSent(true)
    interrupt(item.threadId).catch(() => setSent(false))
  }
  const commitText = (): void => {
    const body = text.trim()
    if (plan !== null) {
      // "Do this instead" needs an instruction (an empty denial would mean "discard the plan and stop").
      if (body !== '') send({ kind: 'deny', message: body })
      return
    }
    // Permission denial: if something is written, "do this instead"; if empty, "stop and wait" (the default text of item 183).
    send(body === '' ? { kind: 'deny' } : { kind: 'deny', message: body })
  }
  const chooseRow = (index: number): void => {
    const row = rows[index]
    if (row === undefined) return
    setCursor(index)
    switch (row.key) {
      case 'allow':
      case 'proceed':
        send({ kind: 'allow' })
        return
      case 'manual':
        // "Yes, manually approve edits" (item 256): passes the plan, and main puts that thread in strict mode.
        send({ kind: 'allow-manual' })
        return
      case 'always':
        send({ kind: 'allow-always' })
        return
      case 'thread':
        send({ kind: 'allow-thread' })
        return
      case 'role':
        send({ kind: 'allow-role', scope: roleScope })
        return
      case 'host':
        send({ kind: 'allow-host' })
        return
      case 'deny':
      case 'revise':
        // Enter the field (if the cursor is already on this row the effect does not run, so move here too).
        // A permission denial can be declined as is by choosing it with Enter / the number key while the field is empty.
        if (document.activeElement === textRef.current) commitText()
        else textRef.current?.focus()
        return
    }
  }

  // When the cursor lands on the field's row, enter the field; when it leaves, return to the list (same behavior as the question's "Other").
  const onInput = cursor === inputRow
  useLayoutEffect(() => {
    if (onInput) textRef.current?.focus({ preventScroll: false })
    else if (document.activeElement === textRef.current) frameRef.current?.focus({ preventScroll: true })
  }, [onInput])

  // "Details" opens at the end of the scrolling content: bring it into view.
  useLayoutEffect(() => {
    if (details) frameRef.current?.querySelector('.approval-input')?.scrollIntoView?.({ block: 'nearest' })
  }, [details])

  // In a very low window the rows scroll too: keep the row the keyboard is on in view.
  useLayoutEffect(() => {
    rowRefs.current[cursor]?.scrollIntoView?.({ block: 'nearest' })
  }, [cursor])

  const hover = (index: number): void => {
    if (document.activeElement !== textRef.current) setCursor(index)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    const textarea = textRef.current
    const inText = event.target === textarea && textarea !== null
    // Leave Enter / Space on a button to the button itself. Only Esc is caught.
    if (!inText && event.target !== frameRef.current && event.key !== 'Escape') return
    const action = questionKeyAction(event.nativeEvent, {
      numbered: rows.length,
      inText,
      caretAtStart: inText && textarea.selectionStart === 0 && textarea.selectionEnd === 0,
      caretAtEnd: inText && textarea.selectionStart === textarea.value.length
    })
    // 'submit' (⌘Enter) is an operation only for the question screen (895). Do nothing here.
    if (action.kind === 'none' || action.kind === 'submit') return
    event.preventDefault()
    event.stopPropagation()
    switch (action.kind) {
      case 'cancel':
        stop()
        return
      case 'leaveText':
        frameRef.current?.focus({ preventScroll: true })
        return
      case 'commitText':
        commitText()
        return
      case 'move':
        setCursor(moveCursor(cursor, action.delta, rows.length))
        return
      case 'choose':
        chooseRow(action.row)
        return
      case 'activate':
        chooseRow(cursor)
        return
    }
  }

  return (
    <div className="question-prompt approval-prompt" role="region" aria-label={t('approval.region')}>
      <div
        ref={frameRef}
        className={`question-frame prompt-fit${held > PROMPT_STALE_MS ? ' stale' : ''}`}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        aria-activedescendant={`a-${item.id}-${cursor}`}
      >
        <SubtaskLabel item={item} />
        <div className="question-top">
          <span className="question-kind">
            {plan !== null
              ? t('approval.plan')
              : item.toolName === EXTERNAL_DIRECTORY_TOOL
                ? t('approval.externalDirectoryKind')
                : item.toolName}
          </span>
          {outbound === null ? null : (
            <span className="approval-outbound-badge" title={t('approval.outboundHint')}>
              {t('approval.outboundBadge')}
            </span>
          )}
          {waiting > 0 ? <span className="question-waiting">{t('approval.waiting', { count: waiting })}</span> : null}
          <span className="approval-held" title={t('approval.heldHint')}>
            {formatHeld(held, t)}
          </span>
        </div>

        <div className="question-body">
          <ScrollCue className="approval-content" floor={56}>
            {reason === null ? null : (
              <p className="approval-reason">
                {t(reason.key, reason.params)}
                {reason.key === 'approval.reason.strictScheduled' && jobRef !== null ? (
                  <button type="button" className="link-button" onClick={() => openJobEditor(jobRef.id)}>
                    {t('approval.reason.editJob')}
                  </button>
                ) : null}
              </p>
            )}
            {plan !== null ? (
              <>
                <p className="approval-plan-heading">{t('approval.planHeading')}</p>
                <PlanBody plan={plan} />
              </>
            ) : (
              <PermissionBody item={item} details={details} />
            )}
          </ScrollCue>
          <p className="question-text">
            {plan !== null
              ? t('approval.planProceedQuestion')
              : outbound !== null
                ? t('approval.outboundProceed')
                : t('approval.proceed')}
          </p>
          <ScrollCue className="question-choices" floor={100} role="listbox" aria-label={t('approval.region')}>
            {rows.map((row, index) => (
              <div
                key={row.key}
                ref={(el) => {
                  rowRefs.current[index] = el
                }}
                id={`a-${item.id}-${index}`}
                role="option"
                aria-selected={false}
                title={row.title}
                className={`question-choice${cursor === index ? ' active' : ''}${row.input === undefined ? '' : ' other'}`}
                onMouseDown={row.input === undefined ? (event) => event.preventDefault() : undefined}
                onClick={row.input === undefined ? () => chooseRow(index) : () => setCursor(index)}
                onMouseMove={(event) => {
                  if (pointerReallyMoved(event.nativeEvent)) hover(index)
                }}
              >
                <span className="question-pointer" aria-hidden="true">
                  {cursor === index ? '›' : ''}
                </span>
                <span className="question-num">{index + 1}.</span>
                <span className="question-choice-body">
                  <span className="question-label">
                    {row.code === undefined ? (
                      row.label
                    ) : (
                      <>
                        {row.label.split(CODE_SLOT)[0]}
                        {/* Not a tab stop of its own (Chromium makes a scrolling box one): the whole command is readable in the body. */}
                        <ScrollCue className="approval-subject" tabIndex={-1}>
                          {row.code}
                        </ScrollCue>
                        {row.label.split(CODE_SLOT)[1]}
                      </>
                    )}
                  </span>
                  {row.key === 'role' ? (
                    // The small expiry selector (5. of 4.2.5). Pressing it does not select the row (the rest of the row and the number key select the row).
                    <select
                      className="approval-role-scope"
                      value={roleScope}
                      aria-label={t('approval.roleScope')}
                      onClick={(event) => event.stopPropagation()}
                      onMouseDown={(event) => event.stopPropagation()}
                      onKeyDown={(event) => event.stopPropagation()}
                      onChange={(event) => {
                        const value = event.target.value
                        if (isRoleGrantScope(value)) setRoleScope(value)
                      }}
                    >
                      {ROLE_GRANT_SCOPES.map((scope) => (
                        <option key={scope} value={scope}>
                          {t(`approval.roleScope.${scope}`)}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  {row.input === undefined ? null : (
                    <textarea
                      ref={textRef}
                      className="question-other-input"
                      value={text}
                      placeholder={row.input.placeholder}
                      aria-label={row.input.aria}
                      rows={1}
                      onFocus={() => setCursor(index)}
                      onChange={(event) => setText(event.target.value)}
                    />
                  )}
                </span>
              </div>
            ))}
          </ScrollCue>
          {plan === null ? (
            <div className="approval-links">
              {item.diffable === true ? <DiffButton item={item} /> : null}
              <button type="button" className="link" onClick={() => setDetails(!details)}>
                {details ? t('common.close') : t('approval.details')}
              </button>
            </div>
          ) : null}
        </div>

        <div className="question-actions">
          <span className="question-keys">{t('approval.keys')}</span>
          <button
            type="button"
            className="approval-stop"
            disabled={sent}
            onClick={stop}
            title={t('approval.stopHint')}
            aria-label={t('approval.stop')}
          >
            <span className="approval-stop-glyph" aria-hidden="true" /> {t('approval.stop')}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * The label of a "do not ask / allow from now on" row. One "this exact command" target is shown as the request's own command, with its lines (TODO 1509): as a
 * block when it does not fit in the sentence. `sentence` gets whether the last target is an action ("writing under ...") rather than a name.
 */
function grantRowLabel(
  item: ApprovalItem,
  subjects: RoleGrantOffer['subjects'],
  t: Translate,
  sentence: (subject: string, action: boolean) => string
): Pick<PromptRow, 'label' | 'code'> {
  const [only] = subjects
  if (subjects.length === 1 && only?.kind === 'command-exact') {
    const shown = commandForDisplay(only.value)
    if (shown.includes('\n') || shown.length > INLINE_COMMAND_CHARS) return { label: sentence(CODE_SLOT, false), code: shown }
    return { label: sentence(shown, false) }
  }
  const last = subjects.at(-1)?.kind
  return { label: sentence(subjects.map((subject) => roleSubjectLabel(subject, t)).join(', '), last === 'path-prefix' || last === 'host') }
}

/** Turns one of the targets of "allow this role from now on" into a sentence (TODO 983). Shown whole; main makes no row for a value that holds a secret. */
export function roleSubjectLabel(subject: RoleGrantOffer['subjects'][number], t: Translate): string {
  const value = valueForDisplay(subject.value)
  switch (subject.kind) {
    case 'command-prefix':
      return t('approval.roleSubject.commandPrefix', { value })
    case 'path-prefix':
      return t(subject.access === 'write' ? 'approval.roleSubject.pathWrite' : 'approval.roleSubject.pathRead', { value })
    case 'host':
      return t('approval.roleSubject.host', { value })
    case 'command-exact':
    case 'tool':
      return value
  }
}

/** The body of a permission request: what it does (a summary) and, when opened, the arguments (in a readable form per item 286). */
function PermissionBody({ item, details }: { item: ApprovalItem; details: boolean }): React.JSX.Element {
  const t = useT()
  const outbound = item.outbound ?? null
  // TODO 1452 (3): the AI browser's site card is written in the display language here (main's sentence is English).
  // TODO 1509: a command is shown whole and with its lines, not as main's folded one-line summary.
  const shownSummary = shownCommand(item) ?? commandForDisplay(siteConsentSummary(item, t) ?? item.summary)
  // Confirmation of a path outside the working folder (TODO 1020): instead of the summary, "path outside the working folder: ...".
  const outside = item.toolName === EXTERNAL_DIRECTORY_TOOL ? externalDirectoryPath(item.input) : null
  if (item.reason?.kind === 'schedule-add') {
    return (
      <>
        <ScheduleBody job={item.reason.job} />
        {details ? <ToolInput input={item.input} className="approval-input" approval /> : null}
      </>
    )
  }
  if (outside !== null) {
    return (
      <>
        <p className="approval-command" title={valueForDisplay(outside)}>
          {t('approval.externalDirectory', { path: valueForDisplay(outside) })}
        </p>
        {details ? <ToolInput input={item.input} className="approval-input" approval /> : null}
      </>
    )
  }
  return (
    <>
      {outbound === null ? null : <OutboundBody outbound={outbound} command={shownCommand(item)} />}
      {/* Main sends the request as it is and nothing here masks it (TODO 1512); only what is saved is masked. */}
      {item.summary === '' || outbound?.channel === 'shell' ? null : (
        <p className="approval-command" title={shownSummary}>
          {shownSummary}
        </p>
      )}
      {/* A readable form rather than raw JSON (item 286, the same formatting as the timeline's tool blocks). */}
      {details ? <ToolInput input={item.input} className="approval-input" approval /> : null}
    </>
  )
}

/**
 * The body of an outbound operation (TODO 959). For a shell, the whole command; for a tool, the destination, subject, every body and the other arguments
 * (TODO 1517). If main cut something off, a note says so above the values. Nothing is masked (TODO 1512).
 */
function OutboundBody({ outbound, command }: { outbound: OutboundDetail; command: string | null }): React.JSX.Element {
  const t = useT()
  const cut = outbound.omitted === undefined ? null : <p className="approval-outbound-cut">{t('approval.outboundCut', { count: outbound.omitted })}</p>
  if (outbound.channel === 'shell') {
    // `command` is the request's own, whole; only main's copy can be cut.
    return (
      <>
        {command === null ? cut : null}
        <pre className="approval-outbound-command">{command ?? commandForDisplay(outbound.command ?? '')}</pre>
      </>
    )
  }
  const rows: { key: string; kind?: string; label: string; value: string }[] = []
  if (outbound.to !== null) rows.push({ key: 'to', label: t('approval.outboundTo'), value: valueForDisplay(outbound.to) })
  if (outbound.subject !== null) rows.push({ key: 'subject', label: t('approval.outboundSubject'), value: proseForDisplay(outbound.subject) })
  if (outbound.bodies !== undefined) {
    for (const body of outbound.bodies) {
      rows.push({ key: `body-${body.key}`, kind: 'body', label: t('approval.outboundBodyNamed', { key: body.key }), value: proseForDisplay(body.text) })
    }
  } else if (outbound.body !== null) rows.push({ key: 'body', label: t('approval.outboundBody'), value: proseForDisplay(outbound.body) })
  if (outbound.rest !== undefined) rows.push({ key: 'rest', label: t('approval.outboundRest'), value: proseForDisplay(outbound.rest) })
  if (rows.length === 0) return <p className="approval-outbound-empty">{t('approval.outboundNoFields')}</p>
  return (
    <>
      {cut}
      <dl className="approval-outbound">
        {rows.map((row) => (
          <div key={row.key} className={`approval-outbound-row approval-outbound-${row.kind ?? row.key}`}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </>
  )
}

/**
 * The scheduled job the AI wants to register (TODO 1497). The values are the ones main will write, not masked, like the rest of the frame:
 * this is the only time a person reads the prompt before it runs unattended.
 */
function ScheduleBody({ job }: { job: ApprovalScheduleDetail }): React.JSX.Element {
  const t = useT()
  const now = Date.now()
  const next = nextScheduleTime(job.spec, now)
  const folder = job.cwdUri === null ? t('schedule.field.folderNone') : (pathOfFileUri(job.cwdUri) ?? job.cwdUri)
  const model = job.modelId ?? t('approval.schedule.modelDefault')
  const rows: { key: string; label: string; value: string }[] = [
    { key: 'name', label: t('schedule.field.name'), value: job.name },
    {
      key: 'when',
      label: t('schedule.field.when'),
      value: next === null ? describeSpec(t, job.spec) : t('approval.schedule.when', { spec: describeSpec(t, job.spec), next: formatScheduleWhen(t, next, now) })
    },
    { key: 'runs', label: t('approval.schedule.runs'), value: describePerDay(t, runsPerDay(job.spec, now)) },
    { key: 'folder', label: t('schedule.field.folder'), value: folder },
    { key: 'model', label: 'Model', value: job.thinking === null ? model : `${model} / Thinking: ${thinkingLabel(job.thinking, false, t)}` },
    { key: 'strict', label: t('schedule.strictBadge'), value: t(job.approvalStrict ? 'approval.schedule.strictOn' : 'approval.schedule.strictOff') },
    { key: 'sandbox', label: t('schedule.sandboxBadge'), value: t(job.osSandbox ? 'approval.schedule.sandboxOn' : 'approval.schedule.sandboxOff') }
  ]
  return (
    <>
      <dl className="approval-outbound approval-schedule">
        {rows.map((row) => (
          <div key={row.key} className={`approval-outbound-row approval-schedule-${row.key}`}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
      {/* The size is written so that a part below the fold is noticed. */}
      <p className="approval-plan-heading">{t('approval.schedule.prompt', { chars: job.prompt.length, lines: job.prompt.split('\n').length })}</p>
      <pre className="approval-outbound-command approval-schedule-prompt" tabIndex={0}>
        {showBlanks(job.prompt, { prose: true })}
      </pre>
    </>
  )
}

/** The plan (item 112 / 4.2.3). Drawn the same way as the body (markdown-it + DOMPurify); scrolls inside when long. */
function PlanBody({ plan }: { plan: string }): React.JSX.Element {
  const t = useT()
  const html = useMemo(() => renderMarkdown(plan).html, [plan])
  if (plan.trim() === '') return <p className="approval-plan-empty">{t('approval.planEmpty')}</p>
  return (
    <div
      className="markdown approval-plan"
      dangerouslySetInnerHTML={{ __html: html }}
      // So that the renderer does not navigate on a link in the plan (opening is the body side's job).
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('a') !== null) event.preventDefault()
      }}
    />
  )
}

/**
 * "View diff" (item 97 / 7.6.4). Has main build the before and after, and shows it in ViewerPane's temporary view (item 104).
 * When it could not be applied to the whole file (`fragment`) or could not be shown, a note is shown next to the button.
 */
function DiffButton({ item }: { item: ApprovalItem }): React.JSX.Element {
  const t = useT()
  const openDiff = useStore((state) => state.openDiff)
  const [note, setNote] = useState<'fragment' | ApprovalDiffFailure | null>(null)
  const [loading, setLoading] = useState(false)
  const open = (): void => {
    setLoading(true)
    void window.aios.approvals
      .diff(item.id)
      .then(
        (diff) => {
          if (!diff.ok) {
            setNote(diff.reason)
            return
          }
          setNote(diff.basis === 'fragment' ? 'fragment' : null)
          openDiff({ before: { name: diff.name, text: diff.before }, after: { name: diff.name, text: diff.after } })
        },
        () => setNote('gone')
      )
      .finally(() => setLoading(false))
  }
  return (
    <>
      <button type="button" className="link" disabled={loading} onClick={open}>
        {t('approval.diff')}
      </button>
      {note === null ? null : <span className="approval-diff-note">{t(`approval.diffNote.${note}`)}</span>}
    </>
  )
}
