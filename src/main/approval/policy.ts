/**
 * Matching the approval defaults (ARCHITECTURE.md 4.2 "default allow / stop patterns / strict mode", T12).
 *
 * This file is **pure functions only**. The Broker uses it when it decides "how to handle an incoming permission request".
 * aios cannot decide which operations go through approval (spike 9b), so what is judged here is
 * limited to requests for which the CLI showed a permission prompt.
 *
 * How matching works:
 * - A command is looked at after **whitespace is normalized** (`make  all` and `make all` are the same).
 * - Stop patterns are **prefix matches**. But they are applied not only to the start of the whole command but also to the **start of each segment**
 *   split by `|` / `&&` / `||` / `;` / newline (so the `rm -rf` of `echo x && rm -rf y` is not missed).
 * - A pattern that starts with an operator, such as `| sh`, matches only the segment immediately after that operator
 *   (`curl … | sh` is stopped, a lone `sh script.sh` is not).
 * - No match in the middle of a word (`rm -rf` does not match `rm -rfoo`).
 *
 * **Coarse is fine.** The purpose is to stop accidents, not to cover malicious commands exhaustively.
 * Where exhaustiveness is needed, use strict mode (stops everything per thread).
 */
import { createHash } from 'node:crypto'
import { redactText } from '@shared/redact.js'

/** Collapse whitespace into one space and trim both ends. Used for stop-pattern matching and one-line summaries, **not for keys** (`commandKey`). */
export function normalizeCommand(command: string): string {
  return command.replace(/\s+/g, ' ').trim()
}

/**
 * Where a blank is more than "the next word starts here": quotes and `\\`, `${...}`, `[[ ... ]]`, parentheses other than `$(` (patterns such as zsh's `x(a|b  c)`),
 * and any white space other than the space and the tab (line breaks separate commands, U+00A0 is an ordinary character to the shell).
 */
const BLANKS_MATTER = /['"\\]|\$\{|\[\[|(?<!\$)\(|[^\S \t]/

/**
 * What "the same command" means for a stored permission (TODO 1513): **two commands with the same key are the same command to the shell**. Only when nothing in
 * the command gives blanks a meaning are runs of spaces and tabs folded (and blank lines around it dropped); otherwise the key is the command itself, character by character (the indentation of a
 * heredoc, `rm a<U+00A0>b`, `foo \\` before a line break).
 * It never matches more than the folding it replaced, and one line with single spaces keeps the key it always had, so most stored rules still match.
 */
export function commandKey(command: string): string {
  const inner = command.trim()
  const at = command.indexOf(inner)
  const around = command.slice(0, at) + command.slice(at + inner.length)
  return BLANKS_MATTER.test(inner) || /[^ \t\n]/.test(around) ? command : normalizeCommand(inner)
}

/** The SHA-256 (hex) of the key: what "Always allow" rules and grant rows are matched by (TODO 859: the command itself is not kept). */
export function commandHash(command: string): string {
  return createHash('sha256').update(commandKey(command)).digest('hex')
}

/**
 * The text of a rule or a row that is stored and listed: the key, so the lines stay, masked. Masking goes by what it finds in the lines **and** on one line
 * (`mysql -u root \\` + newline + `  -pX` is found only there); when only the one-line form gives it away, that form is what is kept.
 */
export function storedCommandText(command: string): string {
  const text = redactText(commandKey(command)).text
  const folded = normalizeCommand(text)
  return redactText(folded).text === folded ? text : redactText(normalizeCommand(command)).text
}

/** Shell separators. Tried from the left in order, so `||` and `&&` are placed before the one-character ones. */
const SEPARATORS = ['||', '&&', '|', ';', '\n'] as const

interface Segment {
  /** The operator just before this segment. '' for the first segment. */
  readonly operator: string
  readonly text: string
}

/** Split a command into segments. The inside of quotes is not looked at (the coarseness is by design). */
export function splitCommand(command: string): readonly Segment[] {
  const segments: Segment[] = []
  let rest = command
  let operator = ''
  while (rest.length > 0) {
    let cut = -1
    let found = ''
    for (const separator of SEPARATORS) {
      const index = rest.indexOf(separator)
      if (index >= 0 && (cut < 0 || index < cut)) {
        cut = index
        found = separator
      }
    }
    if (cut < 0) {
      segments.push({ operator, text: normalizeCommand(rest) })
      break
    }
    segments.push({ operator, text: normalizeCommand(rest.slice(0, cut)) })
    operator = found === '\n' ? ';' : found
    rest = rest.slice(cut + found.length)
  }
  return segments.filter((segment) => segment.text !== '')
}

/** A prefix match that respects word boundaries. */
function startsWithWord(text: string, prefix: string): boolean {
  if (prefix === '') return false
  if (!text.startsWith(prefix)) return false
  if (text.length === prefix.length) return true
  // If the end of the pattern is a symbol (such as `dd if=`), it matches whatever comes right after.
  const last = prefix[prefix.length - 1] ?? ''
  if (!/[A-Za-z0-9_-]/.test(last)) return true
  const next = text[prefix.length] ?? ''
  return !/[A-Za-z0-9_-]/.test(next)
}

/**
 * Whether a stop pattern matches. Returns the pattern that matched (null if none).
 * It returns the pattern itself rather than a boolean to leave "what stopped it" in the audit log.
 */
export function matchDenyPattern(
  command: string,
  patterns: readonly string[]
): string | null {
  const segments = splitCommand(command)
  for (const raw of patterns) {
    const pattern = normalizeCommand(raw)
    if (pattern === '') continue
    for (const segment of segments) {
      const operatorPattern = SEPARATORS.find((separator) => pattern.startsWith(separator))
      if (operatorPattern !== undefined) {
        // The form `| sh`: the operator matches, and the segment to its right starts with the rest of the pattern.
        if (segment.operator !== operatorPattern) continue
        const body = normalizeCommand(pattern.slice(operatorPattern.length))
        if (startsWithWord(segment.text, body)) return raw
        continue
      }
      if (startsWithWord(segment.text, pattern)) return raw
    }
  }
  return null
}

export function commandOf(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const command = (input as Record<string, unknown>)['command']
  return typeof command === 'string' && command.trim() !== '' ? command : null
}
