/**
 * How a command is **shown** in the approval frame (TODO 1509). Pure functions only.
 *
 * **Nothing in the frame is masked** (TODO 1512, owner decision 2026-12-26): any rule that hides a value can be made to hide what runs. What is stored is masked
 * by main (`redactText`); what is on this screen is what the person is asked to allow.
 *
 * Main folds every run of whitespace (newlines too) into one space for the one-line summary and for the values it matches and stores, and cuts the summary
 * at 200 characters. Shown as is, `terraform plan⏎terraform apply` looks like one command. So the frame shows the command itself, taken from the request's
 * arguments (`item.input`, what actually runs), with its lines.
 *
 * **Nothing here is sent back or matched**: main decides with its own strings, and the renderer returns only which row was pressed. What keeps the two from
 * drifting apart is that the arguments are used only when, folded the same way, they are exactly what main sent; otherwise main's string is shown.
 */
import { showBlanks } from '@shared/display-text.js'
import type { ApprovalItem } from '@shared/thread.js'

/** The same folding as main's `normalizeCommand` (`src/main/approval/policy.ts`); `test/approval-command.test.ts` holds them together. */
export function foldWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** A command as it is shown: whole, with nothing that could mislead the eye (`showBlanks`). */
export function commandForDisplay(command: string): string {
  return showBlanks(command)
}

/** The same for text no shell reads (the subject or the body of a mail). */
export function proseForDisplay(text: string): string {
  return showBlanks(text, { prose: true })
}

/** The same for a value inside a sentence (a path, a host): one line, with a line break as a visible mark. */
export function valueForDisplay(value: string): string {
  return commandForDisplay(value).replace(/\n/g, ' ⏎ ').trim()
}

function commandOfInput(item: ApprovalItem): string | null {
  const input = item.input
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const command = input['command']
  return typeof command === 'string' && command.trim() !== '' ? command : null
}

/** The request's command with its lines, whole. null when the summary was not made from the arguments' command (then the summary is what to show). */
export function shownCommand(item: ApprovalItem): string | null {
  const command = commandOfInput(item)
  if (command === null || item.summary === '') return null
  // The summary is the folded command, cut at the end (with or without an ellipsis, by backend).
  const folded = foldWhitespace(command)
  return folded === item.summary || (item.summary.length >= 200 && folded.startsWith(item.summary.replace(/…$/, ''))) ? commandForDisplay(command) : null
}
