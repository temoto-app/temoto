/**
 * Math (LaTeX) in Markdown (TODO 1342, ARCHITECTURE 5.1.10). Only for renders with `env.math` (ThreadPane answers and the conversation export);
 * everything else (the Markdown viewer plugin, plans) leaves `$` and `\(` as plain text.
 *
 * Four delimiters are accepted: `$…$` and `\(…\)` (inline), `$$…$$` and `\[…\]` (block).
 *
 * **Safety.** The text is untrusted (model output). Two layers:
 * 1. KaTeX runs with `trust: false` and `throwOnError: true`, finite `maxExpand` / `maxSize`, and a hard length cap. Anything that throws
 *    (bad LaTeX, `\href`, `\url`, `\includegraphics`, `\htmlClass`, …) is shown as the original characters, never as KaTeX's red error.
 * 2. KaTeX's output needs `style` attributes and MathML, which the answer sanitizer (`render.ts`) forbids on purpose. So the markdown rules
 *    emit an empty **slot** element; the answer is sanitized with the slot in it; then the slots are replaced by KaTeX output that went through
 *    its **own** DOMPurify pass (`sanitizeMath`). The answer sanitizer's allow list is never widened, and text written by the model
 *    (raw HTML is off, so it cannot produce a slot element) never reaches the second pass's wider allow list.
 *
 * Unterminated input (`$$` still open while streaming, `\[` alone, `$x` cut off) matches no rule, so it stays as the original characters
 * until the closing delimiter arrives.
 */
import katex from 'katex'
import DOMPurify from 'dompurify'
import type MarkdownIt from 'markdown-it'

type StateBlock = Parameters<Parameters<InstanceType<typeof MarkdownIt>['block']['ruler']['push']>[1]>[0]
type StateInline = Parameters<Parameters<InstanceType<typeof MarkdownIt>['inline']['ruler']['push']>[1]>[0]

/** The longest LaTeX source (characters) drawn. Longer stays as plain text, so one huge input cannot freeze the renderer. */
export const MAX_MATH_LENGTH = 10_000
/** Memo of source -> KaTeX HTML (streaming re-renders the whole answer on every delta). */
const CACHE_LIMIT = 500

/** Not a valid CSS color, so it cannot come from `\color{…}` in a source; it only marks KaTeX's error rendering. */
const ERROR_COLOR = 'aiosKatexError'

const cache = new Map<string, string | null>()

/** Attribute name of the slot element. Not producible by the model (raw HTML is off, `<` is escaped). */
const SLOT_ATTR = 'data-math-slot'
const SLOT_RE = /<(span|div) data-math-slot="(\d+)"><\/\1>/g

/** `env` slice that this module reads and writes. */
export interface MathEnv {
  math?: boolean
  /** KaTeX HTML per slot, in the order the rules ran. */
  mathSlots?: string[]
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** KaTeX output re-sanitized for the one place it is allowed to use `style` / SVG / MathML. */
function sanitizeMath(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, svg: true, mathMl: true },
    // KaTeX positions everything with inline `style`. Only here, only on its own subtree.
    ADD_TAGS: ['semantics', 'annotation'],
    ADD_ATTR: ['style', 'encoding'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'a', 'img', 'foreignObject'],
    FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset']
  })
}

/** Renders one source to KaTeX HTML, or null when it cannot be drawn (the caller shows the original characters). */
export function renderTex(tex: string, display: boolean): string | null {
  if (tex.length === 0 || tex.length > MAX_MATH_LENGTH) return null
  const key = `${display ? 'D' : 'I'}${tex}`
  const hit = cache.get(key)
  if (hit !== undefined) {
    // Refresh the position (Map keeps insertion order).
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  let out: string | null
  try {
    const rendered = katex.renderToString(tex, {
        displayMode: display,
        throwOnError: true,
        trust: false,
        strict: 'ignore',
        output: 'htmlAndMathml',
        maxExpand: 500,
        maxSize: 50,
        errorColor: ERROR_COLOR
      })
    // KaTeX draws unsupported commands (`\href` with trust off, `\url`, `\htmlClass`, …) in the error color instead of throwing,
    // even with `throwOnError`. The sentinel color tells us, and the source then stays as the original characters.
    out = rendered.includes(ERROR_COLOR) ? null : sanitizeMath(rendered)
    if (out === '') out = null
  } catch {
    out = null
  }
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(key, out)
  return out
}

function slotFor(env: MathEnv, tex: string, display: boolean, raw: string, tag: 'span' | 'div'): string {
  const html = renderTex(tex, display)
  if (html === null) {
    return tag === 'div'
      ? `<div class="math-raw">${escapeHtml(raw)}</div>\n`
      : `<span class="math-raw">${escapeHtml(raw)}</span>`
  }
  const slots = (env.mathSlots ??= [])
  slots.push(html)
  const slot = `<${tag} ${SLOT_ATTR}="${slots.length - 1}"></${tag}>`
  return tag === 'div' ? `${slot}\n` : slot
}

/** Replaces the slots left in the sanitized answer HTML with the KaTeX output. */
export function fillMathSlots(html: string, env: MathEnv): string {
  const slots = env.mathSlots
  if (slots === undefined || slots.length === 0) return html
  return html.replace(SLOT_RE, (whole, _tag: string, n: string) => slots[Number(n)] ?? whole)
}

const DOLLAR = 0x24
const BACKSLASH = 0x5c
const BACKTICK = 0x60

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x3000
}
function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39
}
function isAsciiAlnum(code: number): boolean {
  return isDigit(code) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
}

/**
 * Finds the end of an inline `$…$` / `$$…$$` that opens at `start`. Returns the index of the closing delimiter, or -1.
 * The currency guards (`$5 and $10`, `$5-$10`, `US$100`, `$20, $30`): the char after the opener is not a space, the char before the closer
 * is not a space, the char after the closer is not a digit / ASCII letter / `_` / `{` / `(`, and the first unescaped `$` after the opener must be that closer.
 */
/**
 * A count of the characters the formula scanners look at (a few increments per character, no clock). Tests read it to check that a long row
 * costs work proportional to its length: unlike a wall-clock bound it does not move with machine load.
 */
let scanWork = 0
export function mathScanWork(reset = false): number {
  const value = scanWork
  if (reset) scanWork = 0
  return value
}

function findDollarClose(src: string, start: number, width: 1 | 2, max: number): number {
  const first = start + width
  if (first >= max) return -1
  if (isSpace(src.charCodeAt(first))) return -1
  for (let i = first; i < max && i - first <= MAX_MATH_LENGTH; i++) {
    scanWork++
    const c = src.charCodeAt(i)
    if (c === BACKSLASH) {
      i++
      continue
    }
    if (c === BACKTICK) return -1
    if (c !== DOLLAR) continue
    if (width === 2) {
      if (src.charCodeAt(i + 1) !== DOLLAR) return -1
      return i > first ? i : -1
    }
    if (i === first || isSpace(src.charCodeAt(i - 1))) return -1
    // A closer glued to a following letter, `_`, `{` or `(` is the next variable of `$HOME/bin:$PATH` / `$a+$b` / `${A}:${B}`, not a closer.
    const after = src.charCodeAt(i + 1)
    if (isDigit(after) || isAsciiAlnum(after) || after === 0x5f || after === 0x7b || after === 0x28) return -1
    return i
  }
  return -1
}

function inlineRule(state: StateInline, silent: boolean): boolean {
  if ((state.env as MathEnv).math !== true) return false
  const src = state.src
  const pos = state.pos
  const max = state.posMax
  const code = src.charCodeAt(pos)
  let open: number
  let close: number
  let display = false
  if (code === DOLLAR) {
    // `US$100`, `a$x$`: a `$` glued to a preceding ASCII letter or digit is a price / unit, not an opener.
    if (pos > 0 && isAsciiAlnum(src.charCodeAt(pos - 1))) return false
    const width = src.charCodeAt(pos + 1) === DOLLAR ? 2 : 1
    close = findDollarClose(src, pos, width, max)
    if (close < 0) return false
    open = pos + width
    display = width === 2
  } else if (code === BACKSLASH && src.charCodeAt(pos + 1) === 0x28) {
    // `\(`: must be ahead of markdown-it's escape rule, which would eat the backslash.
    open = pos + 2
    close = -1
    for (let i = open; i < max && i - open <= MAX_MATH_LENGTH; i++) {
      const c = src.charCodeAt(i)
      if (c === BACKSLASH) {
        if (src.charCodeAt(i + 1) === 0x29) {
          close = i
          break
        }
        i++
      } else if (c === BACKTICK) {
        break
      }
    }
    if (close < 0) return false
  } else {
    return false
  }
  const tex = src.slice(open, close)
  if (tex.trim() === '' || tex.length > MAX_MATH_LENGTH) return false
  const end = code === DOLLAR ? close + (display ? 2 : 1) : close + 2
  if (!silent) {
    const token = state.push('math_inline', '', 0)
    token.content = tex
    token.markup = src.slice(pos, end)
    token.meta = { display }
  }
  state.pos = end
  return true
}

function blockRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if ((state.env as MathEnv).math !== true) return false
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false
  let pos = state.bMarks[startLine]! + state.tShift[startLine]!
  const lineMax = state.eMarks[startLine]!
  const src = state.src
  let closer: string
  if (src.startsWith('$$', pos)) closer = '$$'
  else if (src.startsWith('\\[', pos)) closer = '\\]'
  else return false
  pos += 2
  let content = ''
  let next = startLine
  let found = false
  // Same line: `$$ x $$` (the closer must end the line). A closer earlier in the line followed by more text (`$$a$$ is …`) is not a
  // block: the inline rule takes it, and an opener line with no closer at all is scanned only to the next blank line.
  const first = src.slice(pos, lineMax)
  const same = first.trimEnd()
  if (same.length > closer.length && same.endsWith(closer)) {
    content = same.slice(0, same.length - closer.length)
    found = true
  } else if (first.includes(closer)) {
    return false
  } else {
    content = first
    for (next = startLine + 1; next < endLine; next++) {
      // A line below the container's indent ends it (lazy lines do not continue a math block); so does a blank line (the block is
      // one paragraph's worth, so a still-open `$$` while streaming never swallows the paragraphs after it).
      if (state.sCount[next]! < state.blkIndent) break
      const lineStart = state.bMarks[next]! + state.tShift[next]!
      if (lineStart >= state.eMarks[next]!) break
      const line = src.slice(lineStart, state.eMarks[next]!)
      const trimmed = line.trimEnd()
      if (trimmed.endsWith(closer)) {
        content += `\n${trimmed.slice(0, trimmed.length - closer.length)}`
        found = true
        break
      }
      content += `\n${line}`
      if (content.length > MAX_MATH_LENGTH) return false
    }
  }
  if (!found || content.trim() === '' || content.length > MAX_MATH_LENGTH) return false
  if (silent) return true
  state.line = next + 1
  const token = state.push('math_block', '', 0)
  token.content = content.trim()
  token.markup = closer === '$$' ? '$$' : '\\['
  token.map = [startLine, state.line]
  token.block = true
  return true
}

/** Stands in for a `|` inside a formula while the table rule splits a row into cells (a private-use char, restored afterwards). */
const BAR_STAND_IN = ''

/** Rows longer than this are left to the plain table rule (protecting nothing): a bound on the work per row, whatever the input. */
const MAX_ROW_LENGTH = 100_000

/** End index (past the closing run) of the code span that opens with the backtick run at `i`, or the end of the run when it has no closer. */
function skipCodeSpan(text: string, i: number, noCloser: Set<number>): number {
  let n = 0
  while (text.charCodeAt(i + n) === BACKTICK) n++
  // A run length with no closer after it has none later either; remembering that keeps a row of lone backticks linear.
  if (noCloser.has(n)) return i + n
  const closer = text.indexOf('`'.repeat(n), i + n)
  scanWork += (closer < 0 ? text.length : closer) - i
  if (closer < 0) {
    noCloser.add(n)
    return i + n
  }
  return closer + n
}

/** Number of cells GFM cuts a row into: unescaped `|` outside code spans, ignoring one leading and one trailing pipe. */
function countCells(row: string): number {
  let text = row.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const noCloser = new Set<number>()
  let cells = 1
  for (let i = 0; i < text.length; i++) {
    scanWork++
    const c = text.charCodeAt(i)
    if (c === BACKSLASH) {
      i++
    } else if (c === BACKTICK) {
      i = skipCodeSpan(text, i, noCloser) - 1
    } else if (c === 0x7c) {
      cells++
    }
  }
  return cells
}

const UNESCAPED_BAR = /(?<!\\)\|/g

/**
 * Replaces the unescaped `|` inside formulas of one table row with {@link BAR_STAND_IN}, so GFM's cell splitting (which knows only
 * code spans and `\|`) does not cut `$\sum_{d|n}$` in two. Same openers and currency guards as the inline rule; code spans are skipped.
 * An escaped `\|` is left alone (the table rule turns it into `|`, as before).
 *
 * A pair found across the whole row can straddle two cells (`| $HOME | home dir ($) |`), which the inline rule never sees. So a
 * candidate is protected only while the row still has more cells than the delimiter row, taking candidates left to right (greedy):
 * the Moebius row (`$\sum_{d|n}…$`) has 3 cells unprotected and 2 protected, so it is protected; the `$HOME` row already fits, so it is not.
 *
 * One linear pass: the cells are counted once, each candidate carries its own bar count, and the output is built once. A row longer
 * than {@link MAX_ROW_LENGTH} is returned as it is.
 */
function protectBars(line: string, columns: number): string {
  if (line.length > MAX_ROW_LENGTH || !line.includes('|') || (!line.includes('$') && !line.includes('\\('))) return line
  const candidates: { from: number; to: number; bars: number }[] = []
  const noCloser = new Set<number>()
  const max = line.length
  let i = 0
  while (i < max) {
    scanWork++
    const c = line.charCodeAt(i)
    if (c === BACKTICK) {
      i = skipCodeSpan(line, i, noCloser)
      continue
    }
    let end = -1
    let openLen = 1
    if (c === DOLLAR && !(i > 0 && isAsciiAlnum(line.charCodeAt(i - 1)))) {
      const width = line.charCodeAt(i + 1) === DOLLAR ? 2 : 1
      // Stops at the first unescaped `$` after the opener, so the opener scans add up to one pass over the row.
      const close = findDollarClose(line, i, width, max)
      if (close >= 0) {
        end = close + width
        openLen = width
      }
    } else if (c === BACKSLASH && line.charCodeAt(i + 1) === 0x28) {
      // Same window and stop at a backtick as the inline rule, so many `\(` without a `\)` stay linear.
      const open = i + 2
      for (let j = open; j < max && j - open <= MAX_MATH_LENGTH; j++) {
        scanWork++
        const d = line.charCodeAt(j)
        if (d === BACKSLASH) {
          if (line.charCodeAt(j + 1) === 0x29) {
            end = j + 2
            openLen = 2
            break
          }
          j++
        } else if (d === BACKTICK) {
          break
        }
      }
    }
    if (end < 0) {
      // Skip the char after a backslash so an escaped `\$` does not open a formula.
      if (c === BACKSLASH && i + 1 < max) i++
      i++
      continue
    }
    const from = i + openLen
    const to = end - openLen
    const bars = line.slice(from, to).match(UNESCAPED_BAR)?.length ?? 0
    if (bars > 0) candidates.push({ from, to, bars })
    i = end
  }
  let cells = countCells(line)
  if (cells <= columns) return line
  let out = ''
  let cursor = 0
  for (const candidate of candidates) {
    if (cells <= columns) break
    out += line.slice(cursor, candidate.from) + line.slice(candidate.from, candidate.to).replace(UNESCAPED_BAR, BAR_STAND_IN)
    cursor = candidate.to
    cells -= candidate.bars
  }
  return out + line.slice(cursor)
}

type TableRule = (state: StateBlock, startLine: number, endLine: number, silent: boolean) => boolean

/**
 * GFM cuts a table row into cells before inline rules run, so a `|` inside a formula (`$\sum_{d|n}\mu(d)$`, the Moebius function) split
 * it and left a stray `$` (TODO 1357). This wraps the table rule: for the lines of a would-be table it hides those bars, runs the original
 * rule, and puts the bars back in the cell contents it produced. Offsets do not move (one char for one char), and a block that is not a
 * table is left as it was.
 */
function wrapTableRule(md: InstanceType<typeof MarkdownIt>): void {
  const ruler = md.block.ruler as unknown as {
    __rules__: { name: string; fn: TableRule; alt: string[] }[]
    at: (name: string, fn: TableRule, options?: { alt: string[] }) => void
  }
  const rule = ruler.__rules__.find((r) => r.name === 'table')
  if (rule === undefined) return
  const original = rule.fn
  const alt = rule.alt
  ruler.at('table', (state, startLine, endLine, silent) => {
    if ((state.env as MathEnv).math !== true || startLine + 2 > endLine) return original(state, startLine, endLine, silent)
    const lineText = (n: number): string => state.src.slice(state.bMarks[n]!, state.eMarks[n]!)
    // Cheap gate: only a block whose second line looks like a delimiter row (`|---|:--:|`) can be a table.
    const delimiter = lineText(startLine + 1)
    if (!delimiter.includes('-') || !/^[\s|:-]+$/.test(delimiter)) return original(state, startLine, endLine, silent)
    const columns = countCells(delimiter)
    let last = startLine
    while (last < endLine && lineText(last).trim() !== '') last++
    const saved = state.src
    let rewritten = ''
    let cursor = 0
    let changed = false
    for (let n = startLine; n < last; n++) {
      const from = state.bMarks[n]!
      const to = state.eMarks[n]!
      const text = saved.slice(from, to)
      const safe = n === startLine + 1 ? text : protectBars(text, columns)
      if (safe !== text) changed = true
      rewritten += saved.slice(cursor, from) + safe
      cursor = to
    }
    if (!changed) return original(state, startLine, endLine, silent)
    rewritten += saved.slice(cursor)
    const before = state.tokens.length
    state.src = rewritten
    let ok: boolean
    try {
      ok = original(state, startLine, endLine, silent)
    } finally {
      state.src = saved
    }
    if (ok) {
      for (let t = before; t < state.tokens.length; t++) {
        const token = state.tokens[t]!
        if (token.content.includes(BAR_STAND_IN)) token.content = token.content.split(BAR_STAND_IN).join('|')
      }
    }
    return ok
  }, { alt })
}

export function mathPlugin(md: InstanceType<typeof MarkdownIt>): void {
  wrapTableRule(md)
  // Ahead of `escape` (so `\(` is seen before the backslash is eaten as an escape) and ahead of `fence` / paragraph interruption.
  md.inline.ruler.before('escape', 'math_inline', inlineRule)
  md.block.ruler.before('fence', 'math_block', blockRule, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })
  md.renderer.rules['math_inline'] = (tokens, idx, _options, env) => {
    const token = tokens[idx]!
    const display = (token.meta as { display: boolean }).display
    return slotFor(env as MathEnv, token.content, display, token.markup, 'span')
  }
  md.renderer.rules['math_block'] = (tokens, idx, _options, env) => {
    const token = tokens[idx]!
    const closer = token.markup === '$$' ? '$$' : '\\]'
    return slotFor(env as MathEnv, token.content, true, `${token.markup}${token.content}${closer}`, 'div')
  }
}
