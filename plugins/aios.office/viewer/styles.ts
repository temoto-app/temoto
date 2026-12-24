/**
 * The looks of `.xlsx` cells (TODO 1502, ARCHITECTURE 7.4.9): `styles.xml` (cellXfs, fonts, fills, borders, numFmts, dxfs, tableStyles) and `theme1.xml`.
 *
 * - The file is untrusted input. Every value becomes a number, a boolean, a word of a fixed list, or a font name of letters, and the CSS is written from
 *   those (`colors.ts` for colors, `fontFamily` for names) — no string of the file is copied into a style.
 * - Every list is bounded, and a part that cannot be read leaves the defaults (the sheet still opens).
 * - `cellStyleXfs` is not read: a cell's own `xf` already holds the ids Excel draws with (the named style only matters when the style is edited).
 */
import { DEFAULT_COLORS, DEFAULT_THEME, THEME_ELEMENTS, applyTint, css, mix, parseHex, readColor, type ColorContext, type Rgb } from './colors.js'
import { MAX_FORMAT_CODE, builtinFormatCode } from './number-format.js'
import { childElements, descendants, firstChild, own } from './xml.js'

export interface FontLook {
  /** A checked font name (see `fontNameOf`), or null for the viewer's own font. */
  readonly name: string | null
  /** Points. */
  readonly size: number
  readonly bold: boolean
  readonly italic: boolean
  readonly underline: 'single' | 'double' | null
  readonly strike: boolean
  readonly color: string | null
}

/** One border line: its width in pixels, CSS style and color (null = the sheet's text color). */
export interface Edge {
  readonly width: 1 | 2 | 3
  readonly style: 'solid' | 'dashed' | 'dotted' | 'double'
  readonly color: string | null
}

export interface Borders {
  readonly left: Edge | null
  readonly right: Edge | null
  readonly top: Edge | null
  readonly bottom: Edge | null
}

export type HorizontalAlign = 'left' | 'center' | 'right' | 'justify' | 'centerContinuous' | 'fill'

export interface AlignLook {
  /** null = by the kind of value (`general`). */
  readonly horizontal: HorizontalAlign | null
  readonly vertical: 'top' | 'middle' | 'bottom'
  readonly wrap: boolean
  readonly indent: number
  readonly shrink: boolean
}

export interface CellLook {
  readonly font: FontLook
  readonly fill: string | null
  readonly borders: Borders
  readonly align: AlignLook
  /** The id and code of the number format (`code: null` for a built-in id; `builtinFormatCode` gives it for the display language). */
  readonly formatId: number
  readonly formatCode: string | null
}

/** A partial look (a `dxf`: conditional formats and table styles). `undefined` = not set. `horizontal` / `vertical` are the lines between cells. */
export interface PartialLook {
  readonly fill?: string
  readonly fontColor?: string
  readonly bold?: boolean
  readonly italic?: boolean
  readonly underline?: 'single' | 'double' | null
  readonly strike?: boolean
  readonly borders?: Partial<Record<'left' | 'right' | 'top' | 'bottom' | 'horizontal' | 'vertical', Edge>>
}

export type TablePart =
  | 'wholeTable'
  | 'headerRow'
  | 'totalRow'
  | 'firstColumn'
  | 'lastColumn'
  | 'firstRowStripe'
  | 'secondRowStripe'
  | 'firstColumnStripe'
  | 'secondColumnStripe'

export type TableLook = Partial<Record<TablePart, PartialLook>>

export interface BookStyles {
  readonly looks: readonly CellLook[]
  /** Whether a style can be seen on an empty cell (a fill or a border). */
  readonly visible: readonly boolean[]
  readonly dxfs: readonly PartialLook[]
  /** The look of a table style by name (the file's own, else a built-in one). null if unknown. */
  readonly tableLook: (name: string) => TableLook | null
  readonly colors: ColorContext
}

const MAX_XFS = 65_536
const MAX_PARTS = 65_536
const MAX_DXFS = 10_000
/** Excel allows a few hundred formats of a book's own. */
const MAX_FORMATS = 2_000
const UNKNOWN_CODE = '[?]'

const NO_BORDERS: Borders = { left: null, right: null, top: null, bottom: null }
export const DEFAULT_ALIGN: AlignLook = { horizontal: null, vertical: 'bottom', wrap: false, indent: 0, shrink: false }
export const DEFAULT_FONT: FontLook = { name: null, size: 11, bold: false, italic: false, underline: null, strike: false, color: null }
export const DEFAULT_LOOK: CellLook = {
  font: DEFAULT_FONT,
  fill: null,
  borders: NO_BORDERS,
  align: DEFAULT_ALIGN,
  formatId: 0,
  formatCode: null
}
export const DEFAULT_STYLES: BookStyles = {
  looks: [],
  visible: [],
  dxfs: [],
  tableLook: (name) => builtinTableLook(name, DEFAULT_COLORS),
  colors: DEFAULT_COLORS
}

// ---- Theme ----

/** The colors of `<clrScheme>` (null when the part cannot be read). */
export function readTheme(doc: Document | null): readonly Rgb[] | null {
  const scheme = doc === null ? undefined : descendants(doc, 'clrScheme')[0]
  if (scheme === undefined) return null
  return THEME_ELEMENTS.map((name, i) => {
    const color = firstChild(scheme, name)?.firstElementChild ?? null
    const value = color?.localName === 'sysClr' ? color.getAttribute('lastClr') : color?.getAttribute('val')
    return parseHex(value) ?? (DEFAULT_THEME[i] as Rgb)
  })
}

// ---- Fonts ----

/** A font name as written in CSS: letters, digits, spaces and `- _ . &` only (so quotes, `;`, `(` cannot end the value). null if it is anything else. */
export function fontNameOf(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null
  const name = text.normalize('NFKC').replace(/^@/, '').trim()
  return name.length <= 64 && /^[\p{L}\p{N}][\p{L}\p{N} ー_.&-]*$/u.test(name) ? name : null
}

/** Names that are the same face on this system (Japanese names of Windows fonts, and the closest faces macOS has). */
const FONT_ALIASES: readonly (readonly [RegExp, string])[] = [
  [/^(游ゴシック|yu gothic)/i, '"Yu Gothic", "YuGothic", "Hiragino Sans"'],
  [/^(游明朝|yu mincho)/i, '"Yu Mincho", "YuMincho", "Hiragino Mincho ProN", serif'],
  [/^(ms *p?ゴシック|ms p?gothic|ms ui gothic)/i, '"MS PGothic", "Hiragino Sans"'],
  [/^(ms *p?明朝|ms p?mincho)/i, '"MS PMincho", "Hiragino Mincho ProN", serif'],
  [/^(メイリオ|meiryo)/i, '"Meiryo", "Hiragino Sans"'],
  [/^(times|cambria|georgia|garamond|book antiqua)/i, '"Times New Roman", serif'],
  [/^(courier|consolas|menlo|monaco)/i, '"Menlo", monospace'],
  [/^(calibri|aptos)/i, '"Carlito"']
]

/** What follows every font of the file (written out, not a CSS variable: the canvas that measures the texts does not know variables). */
const FONT_STACK = '"Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif'

/** The CSS `font-family` of a font name. The sheet's own stack follows, so a missing font falls back to it. */
export function fontFamily(name: string | null): string {
  if (name === null) return FONT_STACK
  const alias = FONT_ALIASES.find(([pattern]) => pattern.test(name))?.[1]
  return `"${name}", ${alias === undefined ? '' : `${alias}, `}${FONT_STACK}`
}

/** Width of a digit over the font size, for the fonts files name most (others: the ratio of the default fonts). */
const DIGIT_RATIOS: readonly (readonly [RegExp, number])[] = [
  [/^(游ゴシック|yu gothic|ms *p?ゴシック|ms p?gothic|ms ui gothic|メイリオ|meiryo)/i, 0.55],
  [/^(ms *p?明朝|ms p?mincho|游明朝|yu mincho)/i, 0.52],
  [/^(arial narrow)/i, 0.456],
  [/^(arial|helvetica|segoe|tahoma|bookman|courier|consolas|ヒラギノ|hiragino|noto)/i, 0.55],
  [/^verdana/i, 0.636],
  [/^(times|cambria|garamond)/i, 0.5]
]

export function digitRatio(name: string | null): number {
  if (name === null) return 0.507
  return DIGIT_RATIOS.find(([pattern]) => pattern.test(name))?.[1] ?? 0.507
}

/** The maximum digit width in pixels of the workbook's default font: the unit of the file's column widths (Calibri 11 = 7, Yu Gothic 11 = 8). */
export function maxDigitWidth(font: FontLook): number {
  return Math.max(4, Math.min(24, Math.round((digitRatio(font.name) * font.size * 4) / 3)))
}

function flag(el: Element | null): boolean | undefined {
  if (el === null) return undefined
  const val = el.getAttribute('val')
  return val !== '0' && val !== 'false'
}

function underlineOf(el: Element | null): 'single' | 'double' | null | undefined {
  if (el === null) return undefined
  const val = el.getAttribute('val') ?? 'single'
  return val === 'none' ? null : val.startsWith('double') ? 'double' : 'single'
}

function readFont(el: Element, colors: ColorContext): FontLook {
  const size = Number(firstChild(el, 'sz')?.getAttribute('val') ?? '11')
  const color = readColor(firstChild(el, 'color'), colors)
  return {
    name: fontNameOf(firstChild(el, 'name')?.getAttribute('val')),
    size: Number.isFinite(size) ? Math.max(1, Math.min(409, size)) : 11,
    bold: flag(firstChild(el, 'b')) ?? false,
    italic: flag(firstChild(el, 'i')) ?? false,
    underline: underlineOf(firstChild(el, 'u')) ?? null,
    strike: flag(firstChild(el, 'strike')) ?? false,
    color: color === null ? null : css(color)
  }
}

// ---- Fills ----

/** How much of a pattern is its foreground color. */
const PATTERN_DENSITY: Readonly<Record<string, number>> = {
  gray0625: 0.0625,
  gray125: 0.125,
  lightGray: 0.25,
  mediumGray: 0.5,
  darkGray: 0.75
}

/** A fill as one color: a pattern is the mix of its two colors, a gradient its first color. In a `dxf` a solid fill is the *background* color. */
function readFill(el: Element | null, colors: ColorContext, differential: boolean): string | null {
  if (el === null) return null
  const gradient = firstChild(el, 'gradientFill')
  if (gradient !== null) {
    const stop = firstChild(gradient, 'stop')
    const color = readColor(stop === null ? null : firstChild(stop, 'color'), colors)
    return color === null ? null : css(color)
  }
  const pattern = firstChild(el, 'patternFill')
  if (pattern === null) return null
  const type = pattern.getAttribute('patternType') ?? (differential ? 'solid' : 'none')
  if (type === 'none') return null
  const fg = readColor(firstChild(pattern, 'fgColor'), colors)
  const bg = readColor(firstChild(pattern, 'bgColor'), colors)
  if (type === 'solid') {
    const color = differential ? (bg ?? fg) : fg
    return color === null ? null : css(color)
  }
  return css(mix(fg ?? 0x000000, bg ?? 0xffffff, own(PATTERN_DENSITY, type) ?? (type.startsWith('dark') ? 0.5 : 0.25)))
}

// ---- Borders ----

const EDGE_STYLES: Readonly<Record<string, readonly [Edge['width'], Edge['style']]>> = {
  hair: [1, 'dotted'],
  dotted: [1, 'dotted'],
  dashed: [1, 'dashed'],
  dashDot: [1, 'dashed'],
  dashDotDot: [1, 'dashed'],
  thin: [1, 'solid'],
  medium: [2, 'solid'],
  mediumDashed: [2, 'dashed'],
  mediumDashDot: [2, 'dashed'],
  mediumDashDotDot: [2, 'dashed'],
  slantDashDot: [2, 'dashed'],
  thick: [3, 'solid'],
  double: [3, 'double']
}

function readEdge(el: Element | null, colors: ColorContext): Edge | null {
  const known = own(EDGE_STYLES, el?.getAttribute('style') ?? '')
  if (el === null || known === undefined) return null
  const color = readColor(firstChild(el, 'color'), colors)
  return { width: known[0], style: known[1], color: color === null ? null : css(color) }
}

function readBorders(el: Element, colors: ColorContext): Borders {
  return {
    left: readEdge(firstChild(el, 'left') ?? firstChild(el, 'start'), colors),
    right: readEdge(firstChild(el, 'right') ?? firstChild(el, 'end'), colors),
    top: readEdge(firstChild(el, 'top'), colors),
    bottom: readEdge(firstChild(el, 'bottom'), colors)
  }
}

export function edgeCss(edge: Edge): string {
  return `${edge.width}px ${edge.style} ${edge.color ?? 'var(--sheet-fg)'}`
}

// ---- Differential formats ----

function readDxf(el: Element, colors: ColorContext): PartialLook {
  const out: { -readonly [K in keyof PartialLook]: PartialLook[K] } = {}
  const fill = readFill(firstChild(el, 'fill'), colors, true)
  if (fill !== null) out.fill = fill
  const font = firstChild(el, 'font')
  if (font !== null) {
    const color = readColor(firstChild(font, 'color'), colors)
    if (color !== null) out.fontColor = css(color)
    const bold = flag(firstChild(font, 'b'))
    if (bold !== undefined) out.bold = bold
    const italic = flag(firstChild(font, 'i'))
    if (italic !== undefined) out.italic = italic
    const underline = underlineOf(firstChild(font, 'u'))
    if (underline !== undefined) out.underline = underline
    const strike = flag(firstChild(font, 'strike'))
    if (strike !== undefined) out.strike = strike
  }
  const border = firstChild(el, 'border')
  if (border !== null) {
    const borders: { -readonly [K in keyof NonNullable<PartialLook['borders']>]: Edge } = {}
    for (const side of ['left', 'right', 'top', 'bottom', 'horizontal', 'vertical'] as const) {
      const edge = readEdge(firstChild(border, side), colors)
      if (edge !== null) borders[side] = edge
    }
    out.borders = borders
  }
  return out
}

// ---- Table styles ----

/**
 * The built-in table styles (`TableStyleLight1`-`21`, `Medium1`-`28`, `Dark1`-`11`). The file only names them, so their looks are written here from the
 * theme: each group of seven is one design in black and the six accents. An approximation of the designs, not a copy of every line.
 */
export function builtinTableLook(name: string, colors: ColorContext): TableLook | null {
  const match = /^TableStyle(Light|Medium|Dark)(\d{1,2})$/.exec(name)
  if (match === null) return null
  const n = Number(match[2])
  const kind = match[1] as 'Light' | 'Medium' | 'Dark'
  if (n < 1 || n > (kind === 'Light' ? 21 : kind === 'Medium' ? 28 : 11)) return null
  const theme = (index: number, tint = 0): string => css(applyTint(colors.theme[index] ?? (DEFAULT_THEME[index] as Rgb), tint))
  const variant = (n - 1) % 7
  /** The style's color: black (the first of a group) or an accent. The black one lightens from white, as Excel does. */
  const accent = (tint = 0): string => {
    if (variant > 0) return theme(3 + variant, tint)
    return tint > 0 ? theme(0, tint >= 0.8 ? -0.15 : tint >= 0.6 ? -0.25 : -0.35) : theme(1, tint)
  }
  const [light, dark] = [theme(0), theme(1)]
  const line = (color: string, width: Edge['width'] = 1): Edge => ({ width, style: 'solid', color })
  const box = (edge: Edge): NonNullable<PartialLook['borders']> => ({ left: edge, right: edge, top: edge, bottom: edge })
  const bold = { bold: true }
  if (kind === 'Light') {
    const edge = line(accent())
    if (n <= 7) {
      return {
        wholeTable: { fontColor: accent(-0.25), borders: { top: edge, bottom: edge } },
        headerRow: { ...bold, borders: { bottom: edge } },
        totalRow: { ...bold, borders: { top: edge } },
        firstColumn: bold,
        lastColumn: bold,
        firstRowStripe: { fill: accent(0.8) },
        firstColumnStripe: { fill: accent(0.8) }
      }
    }
    if (n <= 14) {
      return {
        wholeTable: { fontColor: dark, borders: box(edge) },
        headerRow: { ...bold, fill: accent(), fontColor: light },
        totalRow: { ...bold, borders: { top: { width: 3, style: 'double', color: accent() } } },
        firstColumn: bold,
        lastColumn: bold,
        firstRowStripe: { borders: { top: edge, bottom: edge } },
        firstColumnStripe: { borders: { left: edge, right: edge } }
      }
    }
    return {
      wholeTable: { fontColor: dark, borders: { ...box(edge), horizontal: edge, vertical: edge } },
      headerRow: { ...bold, borders: { bottom: line(accent(), 2) } },
      totalRow: { ...bold, borders: { top: { width: 3, style: 'double', color: accent() } } },
      firstColumn: bold,
      lastColumn: bold,
      firstRowStripe: { fill: accent(0.8) },
      firstColumnStripe: { fill: accent(0.8) }
    }
  }
  if (kind === 'Medium') {
    const head = { ...bold, fill: accent(), fontColor: light }
    if (n <= 7) {
      const edge = line(accent(0.4))
      return {
        wholeTable: { fontColor: dark, borders: { ...box(edge), horizontal: edge } },
        headerRow: head,
        totalRow: { ...bold, borders: { top: { width: 3, style: 'double', color: accent() } } },
        firstColumn: bold,
        lastColumn: bold,
        firstRowStripe: { fill: accent(0.8) },
        firstColumnStripe: { fill: accent(0.8) }
      }
    }
    if (n <= 14) {
      const edge = line(light)
      return {
        wholeTable: { fontColor: dark, fill: accent(0.8), borders: { horizontal: edge, vertical: edge } },
        headerRow: { ...head, borders: { bottom: line(light, 3) } },
        totalRow: { ...head, borders: { top: line(light, 3) } },
        firstColumn: head,
        lastColumn: head,
        firstRowStripe: { fill: accent(0.6) },
        firstColumnStripe: { fill: accent(0.6) }
      }
    }
    if (n <= 21) {
      const edge = line(dark, 2)
      const grey = theme(0, -0.15)
      return {
        wholeTable: { fontColor: dark, borders: { top: edge, bottom: edge } },
        headerRow: { ...head, borders: { bottom: edge } },
        totalRow: { borders: { top: { width: 3, style: 'double', color: dark } } },
        firstColumn: head,
        lastColumn: head,
        firstRowStripe: { fill: grey },
        firstColumnStripe: { fill: grey }
      }
    }
    const edge = line(accent(0.4))
    return {
      wholeTable: { fontColor: dark, fill: accent(0.8), borders: { ...box(edge), horizontal: edge, vertical: edge } },
      headerRow: bold,
      totalRow: { ...bold, borders: { top: line(dark, 2) } },
      firstColumn: bold,
      lastColumn: bold,
      firstRowStripe: { fill: accent(0.6) },
      firstColumnStripe: { fill: accent(0.6) }
    }
  }
  if (n <= 7) {
    const whole = variant === 0 ? theme(1, 0.45) : accent()
    const deep = variant === 0 ? theme(1, 0.25) : accent(-0.25)
    return {
      wholeTable: { fill: whole, fontColor: light },
      headerRow: { ...bold, fill: dark, fontColor: light, borders: { bottom: line(light, 2) } },
      totalRow: { ...bold, fill: deep, fontColor: light, borders: { top: line(light, 2) } },
      firstColumn: { ...bold, fill: deep },
      lastColumn: { ...bold, fill: deep },
      firstRowStripe: { fill: deep },
      firstColumnStripe: { fill: deep }
    }
  }
  // Dark8-11: black, then the accents in pairs (1 with 2, 3 with 4, 5 with 6).
  const pair = n - 8
  const body = (tint: number): string => (pair === 0 ? theme(0, tint >= 0.8 ? -0.15 : -0.35) : theme(2 + pair * 2, tint))
  return {
    wholeTable: { fill: body(0.8), fontColor: dark },
    headerRow: { fill: pair === 0 ? dark : theme(3 + pair * 2), fontColor: light },
    totalRow: { ...bold, borders: { top: { width: 3, style: 'double', color: dark } } },
    firstColumn: bold,
    lastColumn: bold,
    firstRowStripe: { fill: body(0.6) },
    firstColumnStripe: { fill: body(0.6) }
  }
}

const TABLE_PARTS: readonly TablePart[] = [
  'wholeTable',
  'headerRow',
  'totalRow',
  'firstColumn',
  'lastColumn',
  'firstRowStripe',
  'secondRowStripe',
  'firstColumnStripe',
  'secondColumnStripe'
]

// ---- styles.xml ----

const HORIZONTAL: Readonly<Record<string, HorizontalAlign>> = {
  left: 'left',
  center: 'center',
  right: 'right',
  fill: 'fill',
  justify: 'justify',
  distributed: 'justify',
  centerContinuous: 'centerContinuous'
}

function readAlign(el: Element | null): AlignLook {
  if (el === null) return DEFAULT_ALIGN
  const horizontal = own(HORIZONTAL, el.getAttribute('horizontal') ?? '') ?? null
  const vertical = el.getAttribute('vertical')
  const indent = Number(el.getAttribute('indent') ?? '0')
  const on = (name: string): boolean => el.getAttribute(name) === '1' || el.getAttribute(name) === 'true'
  return {
    horizontal,
    vertical: vertical === 'top' || vertical === 'justify' || vertical === 'distributed' ? 'top' : vertical === 'center' ? 'middle' : 'bottom',
    wrap: on('wrapText') || horizontal === 'justify' || vertical === 'justify' || vertical === 'distributed',
    indent: Number.isFinite(indent) ? Math.max(0, Math.min(250, Math.trunc(indent))) : 0,
    shrink: on('shrinkToFit')
  }
}

function listOf(doc: Document, list: string, item: string, limit: number): Element[] {
  const parent = firstChild(doc.documentElement, list)
  return parent === null ? [] : childElements(parent, item).slice(0, limit)
}

/** `styles.xml` + the theme -> the looks of the book. A missing document gives the defaults. */
export function readStyles(doc: Document | null, theme: readonly Rgb[] | null): BookStyles {
  const palette =
    doc === null
      ? []
      : descendants(doc, 'indexedColors')
          .slice(0, 1)
          .flatMap((list) => childElements(list, 'rgbColor').slice(0, 64))
          .map((el) => parseHex(el.getAttribute('rgb')))
  const colors: ColorContext = { theme: theme ?? DEFAULT_THEME, indexed: palette }
  if (doc === null) return { ...DEFAULT_STYLES, colors, tableLook: (name) => builtinTableLook(name, colors) }

  const codes = new Map<number, string>()
  for (const fmt of listOf(doc, 'numFmts', 'numFmt', MAX_FORMATS)) {
    const id = Number(fmt.getAttribute('numFmtId'))
    const code = fmt.getAttribute('formatCode')
    // A code past the limit is replaced by one that is not understood (it is used as a key below and while drawing).
    if (Number.isInteger(id) && code !== null) codes.set(id, code.length <= MAX_FORMAT_CODE ? code : UNKNOWN_CODE)
  }
  const fonts = listOf(doc, 'fonts', 'font', MAX_PARTS).map((el) => readFont(el, colors))
  const fills = listOf(doc, 'fills', 'fill', MAX_PARTS).map((el) => readFill(el, colors, false))
  const borders = listOf(doc, 'borders', 'border', MAX_PARTS).map((el) => readBorders(el, colors))
  const looks = listOf(doc, 'cellXfs', 'xf', MAX_XFS).map((xf): CellLook => {
    const id = (name: string): number => Number(xf.getAttribute(name) ?? '0')
    return {
      font: fonts[id('fontId')] ?? fonts[0] ?? DEFAULT_FONT,
      fill: fills[id('fillId')] ?? null,
      borders: borders[id('borderId')] ?? NO_BORDERS,
      align: readAlign(firstChild(xf, 'alignment')),
      formatId: id('numFmtId'),
      formatCode: codes.get(id('numFmtId')) ?? null
    }
  })
  const dxfs = listOf(doc, 'dxfs', 'dxf', MAX_DXFS).map((el) => readDxf(el, colors))
  const custom = new Map<string, TableLook>()
  for (const style of listOf(doc, 'tableStyles', 'tableStyle', 1000)) {
    const look: TableLook = {}
    for (const el of childElements(style, 'tableStyleElement')) {
      const part = TABLE_PARTS.find((p) => p === el.getAttribute('type'))
      const dxf = dxfs[Number(el.getAttribute('dxfId') ?? 'NaN')]
      if (part !== undefined && dxf !== undefined) look[part] = dxf
    }
    custom.set(style.getAttribute('name') ?? '', look)
  }
  return {
    looks,
    visible: looks.map((l) => l.fill !== null || Object.values(l.borders).some((edge) => edge !== null)),
    dxfs,
    tableLook: (name) => custom.get(name) ?? builtinTableLook(name, colors),
    colors
  }
}

/** The format code of a look for the display language (null = not known: shown as before). */
export function formatCodeOf(look: CellLook, ja: boolean): string | null {
  if (look.formatCode !== null) return look.formatCode
  return builtinFormatCode(look.formatId, ja)
}
