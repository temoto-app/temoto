/**
 * Number / date formats of `.xlsx` (TODO 1502, ARCHITECTURE 7.4.9). Pure functions: a format code (ECMA-376 18.8.31) and a value -> the text Excel shows.
 *
 * - Covered: sections (`positive;negative;zero;text`, and `[>=100]`-style conditions), digit placeholders `0 # ?`, thousands separators and scaling commas,
 *   `%`, scientific notation, literals (`"..."`, `\x`, `_x`, `*x`), currency tags (`[$¥-411]`), colors (`[Red]`, `[Color 3]`), dates and times
 *   (including `[h]`, AM/PM, Japanese eras and weekdays), and `General` inside a section.
 * - **A code this does not understand gives null** (fractions, `[DBNum1]`, fractions of a second, unknown letters), and the caller shows the value as before.
 * - The codes come from the file, so they are untrusted: the length is bounded, nothing is evaluated, and the color is a value from a fixed table.
 */
import { css, indexedColor } from './colors.js'
import { own } from './xml.js'

export interface FormattedValue {
  readonly text: string
  /** `#rrggbb` when the section has a color. */
  readonly color: string | null
}

export interface FormatOptions {
  readonly date1904: boolean
  /** The display language is Japanese (the system date format, id 14, follows it). */
  readonly ja: boolean
}

/** Upper bound on the length of a format code (Excel itself allows 255 characters). */
export const MAX_FORMAT_CODE = 512

/** Upper bound on a formatted text: what one cell of Excel can hold. A code that repeats `@` would otherwise multiply a long text. */
export const MAX_CELL_TEXT = 32_767

/**
 * Built-in format ids (ECMA-376 18.8.30). 27-36 / 50-58 are those of the Japanese edition. The currency ids (5-8, 41-44) depend on the system's
 * currency and Excel writes their code into the file, so they are not listed (null: shown as before).
 */
const BUILTIN: Readonly<Record<number, string>> = {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  27: '[$-411]ge.m.d',
  28: '[$-411]ggge"年"m"月"d"日"',
  29: '[$-411]ggge"年"m"月"d"日"',
  30: 'm/d/yy',
  31: 'yyyy"年"m"月"d"日"',
  32: 'h"時"mm"分"',
  33: 'h"時"mm"分"ss"秒"',
  34: 'yyyy"年"m"月"',
  35: 'm"月"d"日"',
  36: '[$-411]ge.m.d',
  37: '#,##0;(#,##0)',
  38: '#,##0;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  48: '##0.0E+0',
  49: '@',
  50: '[$-411]ge.m.d',
  51: '[$-411]ggge"年"m"月"d"日"',
  52: 'yyyy"年"m"月"',
  53: 'm"月"d"日"',
  54: '[$-411]ggge"年"m"月"d"日"',
  55: 'yyyy"年"m"月"',
  56: 'm"月"d"日"',
  57: '[$-411]ge.m.d',
  58: '[$-411]ggge"年"m"月"d"日"'
}

/** The code of a built-in id (null if it is not known here). The system's short date (14, 22) follows the display language. */
export function builtinFormatCode(id: number, ja: boolean): string | null {
  if (id === 14) return ja ? 'yyyy/m/d' : 'm/d/yyyy'
  if (id === 22) return ja ? 'yyyy/m/d h:mm' : 'm/d/yyyy h:mm'
  return BUILTIN[id] ?? null
}

type Token =
  | { readonly t: 'lit'; readonly v: string }
  | { readonly t: 'digit'; readonly v: '0' | '#' | '?' }
  | { readonly t: 'dot' }
  | { readonly t: 'comma' }
  | { readonly t: 'percent' }
  | { readonly t: 'exp'; readonly plus: boolean }
  | { readonly t: 'text' }
  | { readonly t: 'general' }
  /** A run of one date letter (`yyyy`, `m`, ...), lower case. */
  | { readonly t: 'date'; readonly v: string }
  /** `[h]` / `[mm]` / `[s]`: the letter and how many. */
  | { readonly t: 'elapsed'; readonly v: 'h' | 'm' | 's'; readonly n: number }
  | { readonly t: 'ampm'; readonly short: boolean }

interface Condition {
  readonly op: '<' | '<=' | '>' | '>=' | '=' | '<>'
  readonly value: number
}

interface Section {
  readonly tokens: readonly Token[]
  readonly color: string | null
  readonly condition: Condition | null
  /** `[$-411]`: Japanese weekday and AM/PM names. */
  readonly japanese: boolean
  readonly isDate: boolean
}

const NAMED_COLORS: Readonly<Record<string, number>> = {
  black: 0x000000,
  blue: 0x0000ff,
  cyan: 0x00ffff,
  green: 0x00ff00,
  magenta: 0xff00ff,
  red: 0xff0000,
  white: 0xffffff,
  yellow: 0xffff00,
  黒: 0x000000,
  青: 0x0000ff,
  水: 0x00ffff,
  緑: 0x00ff00,
  紫: 0xff00ff,
  赤: 0xff0000,
  白: 0xffffff,
  黄: 0xffff00
}

/** Split a code at the `;` outside quotes, escapes and brackets. */
function splitSections(code: string): string[] {
  const out: string[] = []
  let current = ''
  for (let i = 0; i < code.length; i++) {
    const ch = code[i] as string
    if (ch === '"' || ch === '[') {
      const end = code.indexOf(ch === '"' ? '"' : ']', i + 1)
      const stop = end < 0 ? code.length - 1 : end
      current += code.slice(i, stop + 1)
      i = stop
    } else if (ch === '\\' || ch === '_' || ch === '*') {
      current += code.slice(i, i + 2)
      i++
    } else if (ch === ';') {
      out.push(current)
      current = ''
    } else current += ch
  }
  out.push(current)
  return out
}

function parseSection(source: string): Section | null {
  const tokens: Token[] = []
  let color: string | null = null
  let condition: Condition | null = null
  let japanese = false
  let isDate = false
  const literal = (v: string): void => {
    tokens.push({ t: 'lit', v })
  }
  for (let i = 0; i < source.length; ) {
    const ch = source[i] as string
    if (ch === '"') {
      const end = source.indexOf('"', i + 1)
      literal(source.slice(i + 1, end < 0 ? source.length : end))
      i = end < 0 ? source.length : end + 1
      continue
    }
    if (ch === '\\') {
      literal(source.slice(i + 1, i + 2))
      i += 2
      continue
    }
    if (ch === '_') {
      // The width of the next character: a space is close enough.
      literal(' ')
      i += 2
      continue
    }
    if (ch === '*') {
      // Fill the cell with the next character: the fill is not drawn.
      i += 2
      continue
    }
    if (ch === '[') {
      const end = source.indexOf(']', i)
      if (end < 0) return null
      const inner = source.slice(i + 1, end)
      i = end + 1
      const elapsed = /^(h+|m+|s+)$/i.exec(inner)
      const cond = /^(<=|>=|<>|<|>|=)\s*(-?\d+(?:\.\d+)?)$/.exec(inner)
      const palette = /^(?:color|色)\s*(\d{1,2})$/i.exec(inner)
      const named = own(NAMED_COLORS, inner.toLowerCase())
      if (elapsed !== null) {
        tokens.push({ t: 'elapsed', v: inner[0]?.toLowerCase() as 'h' | 'm' | 's', n: inner.length })
        isDate = true
      } else if (cond !== null) condition = { op: cond[1] as Condition['op'], value: Number(cond[2]) }
      else if (named !== undefined) color = css(named)
      else if (palette !== null) color = indexedColor(Number(palette[1]) + 7)
      else if (inner.startsWith('$')) {
        // `[$symbol-locale]`: the locale is a number (`411`) or a name (`ja-JP-x-gannen`), so it begins at the first `-`.
        const dash = inner.indexOf('-')
        const symbol = inner.slice(1, dash < 0 ? undefined : dash)
        if (symbol !== '') literal(symbol)
        if (dash > 0 && /^(?:[0-9a-f]*411|ja(?:-.*)?)$/i.test(inner.slice(dash + 1))) japanese = true
      } else return null
      continue
    }
    const general = /^(?:general|G\/標準)/i.exec(source.slice(i, i + 7))
    if (general !== null) {
      tokens.push({ t: 'general' })
      i += general[0].length
      continue
    }
    const ampm = /^(am\/pm|a\/p)/i.exec(source.slice(i, i + 5))
    if (ampm !== null) {
      tokens.push({ t: 'ampm', short: ampm[0].length === 3 })
      isDate = true
      i += ampm[0].length
      continue
    }
    const exponent = /^e([+-])/i.exec(source.slice(i, i + 2))
    if (exponent !== null) {
      tokens.push({ t: 'exp', plus: exponent[1] === '+' })
      i += 2
      continue
    }
    const run = /^(y+|m+|d+|h+|s+|g+|e+|a{3,4})/i.exec(source.slice(i))
    if (run !== null) {
      tokens.push({ t: 'date', v: run[0].toLowerCase() })
      isDate = true
      i += run[0].length
      continue
    }
    if (ch === '0' || ch === '#' || ch === '?') tokens.push({ t: 'digit', v: ch })
    else if (ch === '.') tokens.push({ t: 'dot' })
    else if (ch === ',') tokens.push({ t: 'comma' })
    else if (ch === '%') tokens.push({ t: 'percent' })
    else if (ch === '@') tokens.push({ t: 'text' })
    else if (/[A-Za-z]/.test(ch)) return null
    else literal(ch)
    i++
  }
  if (!isDate) {
    // `# ?/?`: a fraction is not drawn.
    const slash = tokens.findIndex((t) => t.t === 'lit' && t.v === '/')
    if (slash > 0 && tokens[slash - 1]?.t === 'digit') return null
    if (tokens.filter((t) => t.t === 'dot').length > 1 || tokens.filter((t) => t.t === 'exp').length > 1) return null
  } else if (tokens.some((t) => t.t === 'digit' || t.t === 'exp' || t.t === 'text' || t.t === 'general')) {
    // `ss.00` and other mixtures.
    return null
  }
  return { tokens, color, condition, japanese, isDate }
}

const parsedCodes = new Map<string, readonly Section[] | null>()

function sectionsOf(code: string): readonly Section[] | null {
  const known = parsedCodes.get(code)
  if (known !== undefined) return known
  let sections: Section[] | null = null
  if (code.length <= MAX_FORMAT_CODE) {
    const parsed = splitSections(code).slice(0, 4).map(parseSection)
    sections = parsed.every((s): s is Section => s !== null) ? parsed : null
  }
  if (parsedCodes.size > 2000) parsedCodes.clear()
  parsedCodes.set(code, sections)
  return sections
}

/** `abs` rounded half up in decimal to `decimals` places (15 significant digits, as Excel): the integer digits (no leading zero) and the fraction digits. */
export function roundDecimal(abs: number, decimals: number): { int: string; frac: string } {
  if (abs === 0) return { int: '', frac: '0'.repeat(decimals) }
  const [mantissa = '0', exponent = '0'] = abs.toExponential(14).split('e')
  const digits = mantissa.replace('.', '')
  // digits = d0 d1 ... d14, value = d0.d1... * 10^exponent. `point` = how many digits are left of the decimal point.
  const point = Number(exponent) + 1
  let all = point >= 0 ? digits : '0'.repeat(Math.min(-point, decimals + 2)) + digits
  const intLength = Math.max(point, 0)
  if (all.length < intLength + decimals + 1) all = all.padEnd(intLength + decimals + 1, '0')
  const keep = all.slice(0, intLength + decimals)
  const up = (all[intLength + decimals] ?? '0') >= '5'
  let scaled = BigInt(keep === '' ? '0' : keep)
  if (up) scaled += 1n
  const text = scaled.toString().padStart(decimals + 1, '0')
  const int = text.slice(0, text.length - decimals).replace(/^0+/, '')
  return { int, frac: decimals === 0 ? '' : text.slice(text.length - decimals) }
}

function formatNumber(section: Section, value: number, signed: boolean): string | null {
  const { tokens } = section
  let abs = Math.abs(value)
  const dot = tokens.findIndex((t) => t.t === 'dot')
  const expAt = tokens.findIndex((t) => t.t === 'exp')
  const mantissaEnd = expAt < 0 ? tokens.length : expAt
  const intEnd = dot < 0 ? mantissaEnd : Math.min(dot, mantissaEnd)
  let intDigits = 0
  let lastIntDigit = -1
  let decimals = 0
  tokens.forEach((token, i) => {
    if (token.t !== 'digit' || i >= mantissaEnd) return
    if (i < intEnd) {
      intDigits++
      lastIntDigit = i
    } else decimals++
  })
  let lastDigit = -1
  for (let i = 0; i < mantissaEnd; i++) if (tokens[i]?.t === 'digit') lastDigit = i
  let thousands = false
  let firstDigitSeen = false
  tokens.forEach((token, i) => {
    if (token.t === 'digit') firstDigitSeen = true
    if (token.t === 'percent') abs *= 100
    if (token.t !== 'comma' || !firstDigitSeen) return
    if (i < lastIntDigit) thousands = true
    else if (i > lastDigit || i < intEnd) abs /= 1000
  })
  if (decimals > 30) return null
  const hasDigits = intDigits + decimals > 0
  let exponent = 0
  let rounded: { int: string; frac: string }
  if (expAt >= 0) {
    if (abs !== 0) {
      const step = Math.max(1, intDigits)
      exponent = Math.floor(Number(abs.toExponential(14).split('e')[1]) / step) * step
      const scaled = (e: number): number => Number(`${abs.toExponential(14).split('e')[0]}e${Number(abs.toExponential(14).split('e')[1]) - e}`)
      rounded = roundDecimal(scaled(exponent), decimals)
      if (rounded.int.length > step) {
        exponent += step
        rounded = roundDecimal(scaled(exponent), decimals)
      }
    } else rounded = roundDecimal(0, decimals)
  } else rounded = roundDecimal(abs, decimals)

  // The integer digits, from the right; the leftmost placeholder takes all that remain.
  const pieces = new Map<number, string>()
  let position = 0
  let rest = rounded.int
  let left = intDigits
  const separated = (digit: string): string => {
    const text = thousands && position > 0 && position % 3 === 0 ? `${digit},` : digit
    position++
    return text
  }
  for (let i = intEnd - 1; i >= 0; i--) {
    const token = tokens[i]
    if (token?.t !== 'digit') continue
    left--
    let text = ''
    do {
      const digit = rest.slice(-1)
      rest = rest.slice(0, -1)
      if (digit !== '') text = separated(digit) + text
      else if (token.v === '0') text = separated('0') + text
      else if (token.v === '?') text = `\u2007${text}`
    } while (left === 0 && rest !== '')
    pieces.set(i, text)
  }
  // The fraction digits, from the left; trailing zeros of `#` are dropped, of `?` are blanks.
  const fractionAt: number[] = []
  if (dot >= 0) for (let i = dot + 1; i < mantissaEnd; i++) if (tokens[i]?.t === 'digit') fractionAt.push(i)
  let trailing = true
  for (let k = fractionAt.length - 1; k >= 0; k--) {
    const at = fractionAt[k] as number
    const token = tokens[at] as { v: string }
    const digit = rounded.frac[k] ?? '0'
    if (digit !== '0' || token.v === '0') trailing = false
    pieces.set(at, !trailing ? digit : token.v === '?' ? '\u2007' : '')
  }
  let text = ''
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as Token
    if (token.t === 'lit') text += token.v
    else if (token.t === 'dot') text += '.'
    else if (token.t === 'percent') text += '%'
    else if (token.t === 'general') text += generalText(abs, 11)
    else if (token.t === 'text') text += generalText(value, 11)
    else if (token.t === 'digit' && i < mantissaEnd) text += pieces.get(i) ?? ''
    else if (token.t === 'comma' && !hasDigits) text += ','
    else if (token.t === 'exp') {
      const count = tokens.slice(i + 1).filter((t) => t.t === 'digit').length
      const sign = exponent < 0 ? '-' : token.plus ? '+' : ''
      text += `E${sign}${String(Math.abs(exponent)).padStart(count, '0')}`
    }
  }
  return signed && value < 0 ? `-${text}` : text
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const DAYS_JA = ['日', '月', '火', '水', '木', '金', '土']

/** Japanese eras: first day (UTC), letter, one character, name. */
const ERAS: readonly (readonly [number, string, string, string])[] = [
  [Date.UTC(2019, 4, 1), 'R', '令', '令和'],
  [Date.UTC(1989, 0, 8), 'H', '平', '平成'],
  [Date.UTC(1926, 11, 25), 'S', '昭', '昭和'],
  [Date.UTC(1912, 6, 30), 'T', '大', '大正'],
  [Date.UTC(1868, 0, 25), 'M', '明', '明治']
]

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0')
}

function formatDate(section: Section, serial: number, date1904: boolean): string | null {
  if (serial < 0 || serial > 2_958_466) return null
  const totalSeconds = Math.round(serial * 86_400)
  // The 1900 system counts a 1900-02-29 that never was, so the days before it are one off.
  const shift = date1904 ? 1462 : serial >= 1 && serial < 60 ? 1 : 0
  const date = new Date((Math.floor(totalSeconds / 86_400) + shift - 25_569) * 86_400_000)
  const seconds = totalSeconds % 86_400
  const [h, mi, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  const { tokens, japanese } = section
  const twelve = tokens.some((t) => t.t === 'ampm')
  // The days of the 1900 system that no calendar has: 0 is "January 0", 60 is February 29; its weekdays run on over them.
  const serialDay = Math.floor(totalSeconds / 86_400)
  const odd = date1904 ? null : serialDay === 60 ? { month: 1, day: 29 } : serialDay === 0 ? { month: 0, day: 0 } : null
  const year = odd === null ? date.getUTCFullYear() : 1900
  const month = odd === null ? date.getUTCMonth() : odd.month
  const dayOfMonth = odd === null ? date.getUTCDate() : odd.day
  const weekday = date1904 ? date.getUTCDay() : (serialDay + 6) % 7
  const units = tokens.map((t) => (t.t === 'date' || t.t === 'elapsed' ? (t.v[0] ?? '') : ''))
  const neighbour = (from: number, step: 1 | -1): string => {
    for (let i = from + step; i >= 0 && i < units.length; i += step) if (units[i] !== '') return units[i] as string
    return ''
  }
  const era = ERAS.find(([start]) => date.getTime() >= start)
  let text = ''
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as Token
    switch (token.t) {
      case 'lit':
        text += token.v
        break
      case 'dot':
        text += '.'
        break
      case 'comma':
        text += ','
        break
      case 'percent':
        text += '%'
        break
      case 'ampm':
        text += japanese && !token.short ? (h < 12 ? '午前' : '午後') : token.short ? (h < 12 ? 'A' : 'P') : h < 12 ? 'AM' : 'PM'
        break
      case 'elapsed': {
        const unit = token.v === 'h' ? 3600 : token.v === 'm' ? 60 : 1
        text += pad(Math.floor(totalSeconds / unit), token.n)
        break
      }
      case 'date': {
        const n = token.v.length
        switch (token.v[0]) {
          case 'y':
            text += n <= 2 ? pad(year % 100, 2) : pad(year, 4)
            break
          case 'm': {
            if (n <= 2 && (neighbour(i, -1) === 'h' || neighbour(i, 1) === 's')) {
              text += pad(mi, n)
              break
            }
            const name = MONTHS[month] ?? ''
            text += n <= 2 ? pad(month + 1, n) : n === 3 ? name.slice(0, 3) : n === 5 ? name.slice(0, 1) : name
            break
          }
          case 'd': {
            if (n <= 2) text += pad(dayOfMonth, n)
            else if (japanese) text += n === 3 ? DAYS_JA[weekday] : `${DAYS_JA[weekday]}曜日`
            else text += n === 3 ? DAYS[weekday]?.slice(0, 3) : DAYS[weekday]
            break
          }
          case 'a':
            text += n === 3 ? DAYS_JA[weekday] : `${DAYS_JA[weekday]}曜日`
            break
          case 'h':
            text += pad(twelve ? (h % 12 === 0 ? 12 : h % 12) : h, Math.min(n, 2))
            break
          case 's':
            text += pad(s, Math.min(n, 2))
            break
          case 'g':
            text += era === undefined ? '' : era[Math.min(n, 3) as 1 | 2 | 3]
            break
          case 'e': {
            text += pad(era === undefined ? year : year - new Date(era[0]).getUTCFullYear() + 1, Math.min(n, 2))
            break
          }
        }
        break
      }
      default:
        return null
    }
  }
  return text
}

/**
 * `General`: up to `chars` characters (Excel shows at most 11 in a wide cell; a narrower one rounds the decimals away and then turns to scientific notation).
 * null when not even that fits.
 */
export function generalText(value: number, chars: number): string
export function generalText(value: number, chars: number, strict: true): string | null
export function generalText(value: number, chars: number, strict = false): string | null {
  if (!Number.isFinite(value)) return String(value)
  if (value === 0) return '0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  const room = Math.max(1, chars - (strict ? sign.length : 0))
  const exponent = Number(abs.toExponential(14).split('e')[1])
  // Plain notation: from 0.0001 up to 11 integer digits.
  if (exponent >= -5 && exponent < 11) {
    const intLength = Math.max(1, exponent + 1)
    if (intLength <= room) {
      const { int, frac } = roundDecimal(abs, Math.max(0, Math.min(room - intLength - 1, 14)))
      const trimmed = frac.replace(/0+$/, '')
      const text = `${int === '' ? '0' : int}${trimmed === '' ? '' : `.${trimmed}`}`
      if ((exponent >= -4 || text.length < room) && !(text === '0' && !strict)) return sign + text
    }
  }
  // `1.23457E+11`: at most 5 decimals.
  for (let decimals = Math.min(5, Math.max(0, room - 6)); decimals >= 0; decimals--) {
    const [mantissa = '', e = '0'] = abs.toExponential(decimals).split('e')
    const shown = `${mantissa.includes('.') ? mantissa.replace(/\.?0+$/, '') : mantissa}E${Number(e) < 0 ? '-' : '+'}${pad(Math.abs(Number(e)), 2)}`
    if (!strict || shown.length <= room) return sign + shown
  }
  return null
}

function holds(condition: Condition, value: number): boolean {
  switch (condition.op) {
    case '<':
      return value < condition.value
    case '<=':
      return value <= condition.value
    case '>':
      return value > condition.value
    case '>=':
      return value >= condition.value
    case '=':
      return value === condition.value
    case '<>':
      return value !== condition.value
  }
}

/** Whether a code is plain `General` (the number is then fitted to the column by the caller). */
export function isGeneralCode(code: string): boolean {
  return code === '' || /^(?:general|G\/標準)$/i.test(code.trim())
}

/** The text of a value in a format. null = this code is not understood (the caller shows the value as before). A date is given as its serial number. */
export function formatValue(code: string, value: number | string, options: FormatOptions): FormattedValue | null {
  const sections = sectionsOf(code)
  if (sections === null) return null
  if (typeof value === 'string') {
    const last = sections[sections.length - 1]
    const section = sections.length === 4 ? last : last?.tokens.some((t) => t.t === 'text') ? last : undefined
    if (section === undefined) return { text: value, color: null }
    let text = ''
    for (const token of section.tokens) {
      if (token.t === 'lit') text += token.v
      else if (token.t === 'text' || token.t === 'general') text += value
      if (text.length > MAX_CELL_TEXT) return null
    }
    return { text, color: section.color }
  }
  if (!Number.isFinite(value)) return null
  // The section for text never takes a number: the fourth one, or a last one with `@` (`0.00;@`).
  const forText = sections.length === 4 || (sections.length > 1 && sections[sections.length - 1]?.tokens.some((t) => t.t === 'text') === true)
  const numeric = forText ? sections.slice(0, -1) : sections
  let index: number
  if (numeric.some((s) => s.condition !== null)) {
    index = numeric.findIndex((s, i) => (s.condition === null ? i === numeric.length - 1 || i === 1 : holds(s.condition, value)))
    if (index < 0) return null
  } else if (numeric.length >= 3) index = value > 0 ? 0 : value < 0 ? 1 : 2
  else index = numeric.length === 2 && value < 0 ? 1 : 0
  const section = numeric[index]
  if (section === undefined) return null
  // The second section writes its own sign when the first one takes all the positive numbers (no condition, `>0` or `>=0`). A section chosen by a condition
  // of its own does too when it takes only negative numbers.
  const first = numeric[0]?.condition ?? null
  const ownSign =
    section.condition === null
      ? index === 1 && (first === null || ((first.op === '>' || first.op === '>=') && first.value === 0))
      : (section.condition.op === '<' || section.condition.op === '<=') && section.condition.value <= 0
  const text = section.isDate ? formatDate(section, value, options.date1904) : formatNumber(section, value, !ownSign)
  return text === null || text.length > MAX_CELL_TEXT ? null : { text, color: section.color }
}
