/**
 * The command of a stored permission in a list ("Always allowed" in the settings, "Allowed for this job" / "... this Teammate"). TODO 1513: a command allowed
 * with several lines is shown with its lines, so it cannot be taken for the one-line command of the same words. The height is capped: a long one scrolls inside.
 * Main masked it before storing it; it is masked again for display, as in every list (unlike the approval frame, which masks nothing).
 */
import type { ReactNode } from 'react'
import { redactText } from '@shared/redact.js'
import { commandForDisplay } from '../approval-command.js'

export function RuleCommand({ command, children }: { command: string; children?: ReactNode }): React.JSX.Element {
  const shown = commandForDisplay(redactText(command).text)
  return (
    <span className={shown.includes('\n') ? 'approval-summary approval-rule-lines' : 'approval-summary'} title={shown}>
      {shown}
      {children}
    </span>
  )
}
