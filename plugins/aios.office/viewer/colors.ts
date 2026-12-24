/**
 * Colors of `.xlsx` (TODO 1502, ARCHITECTURE 7.4.9): `rgb`, `theme` + `tint` and `indexed` -> `#rrggbb`.
 *
 * **A string of the file never reaches the CSS.** Every color is parsed into a number and written again as `#rrggbb`; anything else is null (no color).
 * The numbers below are constants of the file format (ECMA-376 18.8.27, and the Office theme used when the file has none), not colors of this app's look,
 * so they are not in the token blocks of `viewer.css`.
 */
export type Rgb = number

export function css(rgb: Rgb): string {
  return `#${rgb.toString(16).padStart(6, '0')}`
}

/** `RRGGBB` / `AARRGGBB` (the alpha is ignored, as Excel does). */
export function parseHex(text: string | null | undefined): Rgb | null {
  if (text === null || text === undefined || !/^(?:[0-9a-f]{2})?[0-9a-f]{6}$/i.test(text)) return null
  return parseInt(text.slice(-6), 16)
}

/** Indexes 8-63 of the default palette (0-7 repeat 8-15). */
const PALETTE = (
  '000000 ffffff ff0000 00ff00 0000ff ffff00 ff00ff 00ffff 800000 008000 000080 808000 800080 008080 ' +
  'c0c0c0 808080 9999ff 993366 ffffcc ccffff 660066 ff8080 0066cc ccccff 000080 ff00ff ffff00 00ffff ' +
  '800080 800000 008080 0000ff 00ccff ccffff ccffcc ffff99 99ccff ff99cc cc99ff ffcc99 3366ff 33cccc ' +
  '99cc00 ffcc00 ff9900 ff6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333'
).split(' ')

/** A palette color as CSS (`custom` = `<indexedColors>` of the file). null for 64 / 65 (the system colors) and unknown indexes. */
export function indexedColor(index: number, custom: readonly (Rgb | null)[] = []): string | null {
  const rgb = indexedRgb(index, custom)
  return rgb === null ? null : css(rgb)
}

export function indexedRgb(index: number, custom: readonly (Rgb | null)[] = []): Rgb | null {
  if (!Number.isInteger(index) || index < 0 || index > 63) return null
  const own = custom[index]
  if (own !== undefined && own !== null) return own
  const at = index < 8 ? index : index - 8
  return parseHex(PALETTE[at])
}

/** The Office theme in the order of the `theme` attribute: lt1, dk1, lt2, dk2, accent1-6, hlink, folHlink. */
export const DEFAULT_THEME: readonly Rgb[] = [
  0xffffff, 0x000000, 0xe7e6e6, 0x44546a, 0x4472c4, 0xed7d31, 0xa5a5a5, 0xffc000, 0x5b9bd5, 0x70ad47, 0x0563c1, 0x954f72
]

/** The element names of `<clrScheme>` in the order of the `theme` attribute (light and dark are swapped against the order in the file). */
export const THEME_ELEMENTS = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const

/** `tint` (-1..1): the lightness in HLS goes toward black / white (ECMA-376 18.8.19). */
export function applyTint(rgb: Rgb, tint: number): Rgb {
  if (!Number.isFinite(tint) || tint === 0) return rgb
  const t = Math.max(-1, Math.min(1, tint))
  const [r, g, b] = [(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255]
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  const next = t < 0 ? l * (1 + t) : l * (1 - t) + t
  const c = (1 - Math.abs(2 * next - 1)) * s
  const x = c * (1 - Math.abs((h % 2) - 1))
  const m = next - c / 2
  const [r1, g1, b1] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x]
  const byte = (v: number): number => Math.max(0, Math.min(255, Math.round((v + m) * 255)))
  return (byte(r1) << 16) | (byte(g1) << 8) | byte(b1)
}

/** `ratio` of `over` on `under` (pattern fills are drawn as one mixed color). */
export function mix(over: Rgb, under: Rgb, ratio: number): Rgb {
  const channel = (shift: number): number => Math.round(((over >> shift) & 255) * ratio + ((under >> shift) & 255) * (1 - ratio))
  return (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

export interface ColorContext {
  readonly theme: readonly Rgb[]
  readonly indexed: readonly (Rgb | null)[]
}

export const DEFAULT_COLORS: ColorContext = { theme: DEFAULT_THEME, indexed: [] }

/** A `<color>` / `<fgColor>` / `<bgColor>` element. null for automatic, system or unreadable colors. */
export function readColor(el: Element | null, context: ColorContext): Rgb | null {
  if (el === null) return null
  const tint = Number(el.getAttribute('tint') ?? '0')
  const theme = el.getAttribute('theme')
  let base: Rgb | null = null
  if (theme !== null) base = /^\d{1,2}$/.test(theme) ? (context.theme[Number(theme)] ?? null) : null
  else if (el.getAttribute('rgb') !== null) base = parseHex(el.getAttribute('rgb'))
  else if (el.getAttribute('indexed') !== null) base = indexedRgb(Number(el.getAttribute('indexed')), context.indexed)
  return base === null ? null : applyTint(base, tint)
}
