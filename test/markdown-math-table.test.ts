/**
 * @vitest-environment jsdom
 *
 * Math inside GFM table cells (TODO 1357): a `|` inside `$…$` / `\(…\)` must not split the cell.
 */
import { describe, expect, it } from 'vitest'
import { MAX_MATH_LENGTH, mathScanWork } from '../src/shared/markdown/math.js'
import { renderMarkdown } from '../src/shared/markdown/render.js'

const math = (src: string): string => renderMarkdown(src, { math: true }).html
const hasMath = (html: string): boolean => html.includes('class="katex')
const tags = (html: string, selector: string): number =>
  new DOMParser().parseFromString(html, 'text/html').querySelectorAll(selector).length
const count = (html: string): number => html.match(/class="katex"/g)?.length ?? 0

const table = (cell: string): string => `| n | value |\n|---|---|\n| 1 | $1$ |\n| 2 | ${cell} |\n`
const forms = [
  '$\\sum_{d|n}\\mu(d)$',
  '\\(\\sum_{d|n}\\mu(d)\\)',
  '$\\prod_{p\\mid n}(1-p)$',
  '$\\lvert x|y \\rvert$',
  '$\\mu(n)=\\begin{cases}1 & n=1 \\\\ 0 & n|4\\end{cases}$',
  '$\\mu(n)=\\begin{cases}1 & n=1 \\\\ 0 & \\text{otherwise}\\end{cases}$'
]

describe('math inside table cells (TODO 1357)', () => {
  for (const cell of forms) {
    it(`draws a formula with a bar or cases in a cell: ${cell}`, () => {
      const html = math(table(cell))
      expect(count(html)).toBe(2)
      expect(tags(html, 'td')).toBe(4)
      expect(html).not.toContain('math-raw')
    })
  }
  it('passes the bar to KaTeX unchanged and keeps the cell count', () => {
    const html = math('| a | b |\n|---|---|\n| $x|y$ | z |\n')
    expect(html).toContain('<annotation encoding="application/x-tex">x|y</annotation>')
    expect(tags(html, 'td')).toBe(2)
    expect(html).not.toContain('')
  })
  it('keeps an escaped bar working as before', () => {
    const html = math('| a | b |\n|---|---|\n| $x\\|y$ | z |\n')
    expect(count(html)).toBe(1)
    expect(tags(html, 'td')).toBe(2)
  })
  it('does not swallow cell separators next to prices, shell variables and code spans', () => {
    for (const row of ['| $5 | $10 |', '|$5|$10|', '| $HOME | $PATH |', '| `$a|b` | x |', '| $5 and | $10 |']) {
      const html = math(`| a | b |\n|---|---|\n${row}\n`)
      expect(hasMath(html), row).toBe(false)
      expect(tags(html, 'td'), row).toBe(2)
    }
  })
  it('keeps two columns when stray dollars sit in different cells', () => {
    const rows = [
      '| $HOME | home dir ($) |',
      '| 5$ | ($) |',
      '| a $ b | c $ d |',
      '| $HOME | $PATH |',
      '| $ | cost $x |',
      '| lone $ | plain |'
    ]
    for (const row of rows) {
      const html = math(`| a | b |\n|---|---|\n${row}\n`)
      expect(tags(html, 'td'), row).toBe(2)
      expect(tags(html, 'tbody td:empty'), row).toBe(0)
      expect(html, row).not.toContain('')
    }
  })
  it('protects a formula bar next to a stray dollar in another cell', () => {
    const html = math('| a | b | c |\n|---|---|---|\n| $x|y$ | cost ($) | z |\n')
    expect(count(html)).toBe(1)
    expect(tags(html, 'td')).toBe(3)
  })
  // Counts scanned characters (mathScanWork) instead of reading a clock, so machine load cannot make it flaky. The quadratic version scanned
  // about n^2 / 2 characters for the long row (billions); the linear one a small multiple of the row length.
  it('handles a very long row of formulas in linear work', () => {
    const row = `| ${'$a|b$ '.repeat(16_000)}| z |`
    mathScanWork(true)
    const html = math(`| a | b |\n|---|---|\n${row}\n`)
    expect(mathScanWork(true)).toBeLessThan(row.length * 10)
    expect(tags(html, 'td')).toBe(2)
    // The assertion above is a count; the wall time is only KaTeX drawing 16,000 formulas (about 1.5 s idle), so a loaded machine needs more
    // than the default 5 s (TODO 1400 item 12). The bound and the row length stay as they are.
  }, 30_000)
  it('handles long rows of unmatched openers in linear work', () => {
    for (const piece of ['$a|', '\\(a|', '`a|', '$$a|']) {
      const row = `| ${piece.repeat(15_000)} | z |`
      mathScanWork(true)
      math(`| a | b |\n|---|---|\n${row}\n`)
      // Each `\(` opener may scan a bounded window (MAX_MATH_LENGTH) before giving up, so that case is linear in the opener count; the rest
      // are a few characters per character. Dropping the window would push the first case well past its bound.
      const bound = piece.startsWith('\\(') ? 15_000 * (MAX_MATH_LENGTH + 100) : row.length * 10
      expect(mathScanWork(true), piece).toBeLessThan(bound)
    }
  })
  // TODO 1376 (22): the only input where a code span run has no closer again and again is a row of strictly shorter runs (a run of n backticks
  // is a closer for any earlier run of at most n, so an equal-length repeat always finds one). That worst case is bounded by the number of
  // distinct run lengths (about sqrt(2 * length)) times the row length. (`skipCodeSpan` once had a "no closer" memo; it could never be hit and was removed.)
  it('handles a row of strictly shorter backtick runs (no closer for each) within the distinct-length bound', () => {
    let body = '$x|y$ ' // a formula, so the row is scanned at all (the scan needs a `$` and a `|`)
    for (let n = 200; n >= 1; n--) body += `${'`'.repeat(n)}a| `
    const row = `| ${body}| z |`
    mathScanWork(true)
    math(`| a | b |\n|---|---|\n${row}\n`)
    const work = mathScanWork(true)
    expect(work).toBeGreaterThan(row.length)
    expect(work).toBeLessThan(row.length * 2 * 200)
  })
  it('does not throw while a table row or formula is still being written', () => {
    const rows = ['| 3 | $\\sum_{d|n', '| 3 | $\\sum_{d|n}\\mu(d)', '| 3 | $\\sum_{d|n}\\mu(d)$', '| 3 | $\\sum_{d|n}\\mu(d)$ |']
    const out = rows.map((r) => math(`| n | v |\n|---|---|\n| 1 | $1$ |\n${r}`))
    expect(count(out[0]!)).toBe(1)
    expect(count(out[1]!)).toBe(1)
    expect(count(out[2]!)).toBe(2)
    expect(count(out[3]!)).toBe(2)
  })
  it('does not change a table when math is off', () => {
    const html = renderMarkdown(table(forms[0]!)).html
    expect(hasMath(html)).toBe(false)
  })
})
