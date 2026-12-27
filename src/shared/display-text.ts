/**
 * How text written by someone else is made safe to look at in an approval frame (TODO 1509 / 1512): a shell command, a mail to send, a prompt. Pure functions,
 * shared by main (write proposals) and the renderer, so there is **one** judgment of what looks blank.
 */

/**
 * Everything that draws as nothing or as blank space: all Unicode white space (what the folding above eats, so nothing it eats can hide here), controls and
 * format characters, the ignorable ones (Hangul fillers, variation selectors, tags) and the few glyphs that are blank without being any of these.
 */
const BLANK = '\\p{White_Space}\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc\\u{1d159}\\u{13441}\\u{13442}'
const BLANK_RUN = new RegExp(`[${BLANK}]+`, 'gu')
const BLANK_LINE = new RegExp(`^[${BLANK}]*$`, 'u')
/** Blank-looking lines in a row that are kept, and spaces in a row that are kept. */
const MAX_BLANK_LINES = 2
const MAX_SPACES = 40

/** Without the spaces and tabs at the end of a line. A loop: a regular expression is quadratic here. */
function trimLineEnd(line: string): string {
  let end = line.length
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1
  return line.slice(0, end)
}

/** A run of blank-looking characters: spaces and tabs as they are, the rest as a visible code, and only the start of a long run. */
function showBlankRun(run: string, prose: boolean): string {
  if ((prose ? /^[\t\p{Zs}]*$/u : /^[ \t]*$/).test(run)) return run.length < MAX_SPACES ? run : `${run.slice(0, 8)}…`
  let out = ''
  let count = 0
  let codes = 0
  for (const ch of run) {
    if (count === 16 || codes === 3) return `${out}…`
    count += 1
    if (ch === ' ' || ch === '\t') out += ch
    else {
      codes += 1
      out += `‹U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}›`
    }
  }
  return out
}

function showLine(line: string, prose: boolean): string {
  return trimLineEnd(line).replace(BLANK_RUN, (run: string, offset: number, whole: string) => {
    // The selector that makes an emoji an emoji is part of what is drawn.
    const emoji = run[0] === '\ufe0f' && /\p{Extended_Pictographic}$/u.test(whole.slice(Math.max(0, offset - 2), offset))
    return emoji ? `\ufe0f${showBlankRun(run.slice(1), prose)}` : showBlankRun(run, prose)
  })
}

/**
 * Nothing that could mislead the eye: a character that draws as nothing (or as a blank other than a space or a tab) becomes a visible code, a CR is a line
 * break, and a long run of blank-looking characters or lines, **of whatever kind and mixture**, is shortened, so it cannot push what follows out of sight.
 * Lines are told apart as blank by what they look like, not by which character they hold.
 * With `prose` (a mail, a prompt: no shell reads it) the blanks people write with, such as U+3000 and U+00A0, stay as they are; the shortening is the same.
 */
export function showBlanks(text: string, { prose = false }: { readonly prose?: boolean } = {}): string {
  const out: string[] = []
  let blanks = 0
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    blanks = BLANK_LINE.test(line) ? blanks + 1 : 0
    if (blanks <= MAX_BLANK_LINES) out.push(showLine(line, prose))
  }
  while (out[0] === '') out.shift()
  while (out.at(-1) === '') out.pop()
  return out.join('\n')
}
