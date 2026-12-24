// @vitest-environment jsdom
/**
 * The looks and number formats of `.xlsx` (TODO 1502): pure parts of `aios.office`. The file is untrusted, so the last block feeds it broken values.
 */
import { describe, expect, it } from 'vitest'
import { applyTint, css, indexedColor, parseHex } from '../plugins/aios.office/viewer/colors.js'
import { builtinFormatCode, formatValue, generalText, roundDecimal } from '../plugins/aios.office/viewer/number-format.js'
import { builtinTableLook, DEFAULT_STYLES, fontFamily, fontNameOf, maxDigitWidth, readStyles, readTheme, DEFAULT_FONT } from '../plugins/aios.office/viewer/styles.js'

const show = (code: string, value: number | string, date1904 = false): string | null =>
  formatValue(code, value, { date1904, ja: true })?.text ?? null
/** 2026-08-18 13:34:05 */
const SERIAL = 46252 + (13 * 3600 + 34 * 60 + 5) / 86400

describe('number formats', () => {
  const NUMBERS: readonly (readonly [string, number, string])[] = [
    ['0', 1.5, '2'],
    ['0.00', 1.005, '1.01'],
    ['#,##0', 1234567, '1,234,567'],
    ['#,##0', 12, '12'],
    ['#,##0', -1234, '-1,234'],
    ['#,##0', 0, '0'],
    ['#,###', 0, ''],
    ['0,000', 5, '0,005'],
    ['#,##0.0,', 1234567, '1,234.6'],
    ['0.0,,"M"', 12345678, '12.3M'],
    ['0%', 0.256, '26%'],
    ['0.00%', -0.5, '-50.00%'],
    ['0.0#', 1.5, '1.5'],
    ['0.0#', 1.25, '1.25'],
    ['.00', 0.5, '.50'],
    ['0.00E+00', 12345, '1.23E+04'],
    ['0.00E+00', 0.00099999, '1.00E-03'],
    ['##0.0E+0', 12345, '12.3E+3'],
    ['000-0000', 1234567, '123-4567'],
    ['"¥"#,##0;[Red]"¥"\\-#,##0', -1500, '¥-1,500'],
    ['[$¥-411]#,##0', 1500, '¥1,500'],
    ['[$€-2] #,##0.00', 3, '€ 3.00'],
    ['#,##0"件"', 1200, '1,200件'],
    ['0;-0;"zero"', 0, 'zero'],
    ['0;(0);"-"', -7, '(7)'],
    [';;;', 5, ''],
    ['[>=1000]#,##0,"k";0', 2500, '3k'],
    ['[>=1000]#,##0,"k";0', 25, '25'],
    ['General"円"', 1.5, '1.5円'],
    ['0', 1e20, '100000000000000000000']
  ]
  it('numbers, percentages, currencies, conditions and scientific notation', () => {
    for (const [code, value, text] of NUMBERS) expect(show(code, value), `${code} of ${value}`).toBe(text)
  })

  const DATES: readonly (readonly [string, string])[] = [
    ['yyyy/mm/dd hh:mm', '2026/08/18 13:34'],
    ['yyyy/m/d h:mm', '2026/8/18 13:34'],
    ['yy-mmm-d', '26-Aug-18'],
    ['mm:ss', '34:05'],
    ['h:mm:ss AM/PM', '1:34:05 PM'],
    ['[$-411]AM/PM h"時"mm"分"', '午後 1時34分'],
    ['yyyy"年"m"月"d"日"(aaa)', '2026年8月18日(火)'],
    ['dddd, mmmm d', 'Tuesday, August 18'],
    ['[$-411]ggge"年"m"月"d"日"', '令和8年8月18日'],
    ['[$-411]ge.m.d', 'R8.8.18']
  ]
  it('dates and times, in English and Japanese', () => {
    for (const [code, text] of DATES) expect(show(code, SERIAL), code).toBe(text)
  })

  it('elapsed time, the 1900 leap-year error and the 1904 epoch', () => {
    expect(show('[h]:mm', 1.5)).toBe('36:00')
    expect(show('yyyy/m/d', 1)).toBe('1900/1/1')
    expect(show('yyyy/m/d', 61)).toBe('1900/3/1')
    expect(show('yyyy/m/d', 0, true)).toBe('1904/1/1')
  })

  it('text goes through the text section only', () => {
    expect(show('0;0;0;"<"@">"', 'x')).toBe('<x>')
    expect(show('0.00', 'x')).toBe('x')
    expect(show('@', 'x')).toBe('x')
  })

  it('a color comes from the fixed table', () => {
    expect(formatValue('0;[Red]-0', -1, { date1904: false, ja: false })).toEqual({ text: '-1', color: '#ff0000' })
    expect(formatValue('[Color10]0', 1, { date1904: false, ja: false })?.color).toBe('#008000')
  })

  it('what it does not understand is null (shown as before)', () => {
    for (const code of ['# ?/?', '[DBNum1]0', 'ss.00', 'Q0', '[broken', '0'.repeat(5000)]) expect(show(code, 1.25)).toBeNull()
    expect(show('yyyy/m/d', -1)).toBeNull()
    expect(show('0', Number.POSITIVE_INFINITY)).toBeNull()
    expect(builtinFormatCode(5, true)).toBeNull()
    expect(builtinFormatCode(14, true)).toBe('yyyy/m/d')
    expect(builtinFormatCode(14, false)).toBe('m/d/yyyy')
  })

  it('General: at most 11 characters, and fewer decimals in a narrower cell', () => {
    expect(generalText(0.1 + 0.2, 11)).toBe('0.3')
    expect(generalText(1 / 3, 11)).toBe('0.333333333')
    expect(generalText(123456789012, 11)).toBe('1.23457E+11')
    expect(generalText(12345678901, 11)).toBe('12345678901')
    expect(generalText(3.14159, 4, true)).toBe('3.14')
    expect(generalText(-3.14159, 4, true)).toBe('-3.1')
    expect(generalText(123456, 4, true)).toBeNull()
    expect(roundDecimal(0.0004, 2)).toEqual({ int: '', frac: '00' })
    expect(roundDecimal(999.995, 2)).toEqual({ int: '1000', frac: '00' })
  })
})

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
const doc = (xml: string): Document => new DOMParser().parseFromString(xml, 'application/xml')

describe('number formats (review before the merge of TODO 1502)', () => {
  it('a locale by name is not shown, and ja is Japanese', () => {
    expect(show('[$-en-US]mmmm d, yyyy;@', SERIAL)).toBe('August 18, 2026')
    expect(show('[$-ja-JP-x-gannen]ggge"年"m"月"d"日";@', SERIAL)).toBe('令和8年8月18日')
    expect(show('[$-ja]AM/PM', SERIAL)).toBe('午後')
    expect(show('[$¥-ja-JP]#,##0', 5)).toBe('¥5')
    expect(show('[$€-x-euro2] #,##0.00', 5)).toBe('€ 5.00')
    expect(show('[$$-en-US]#,##0', 5)).toBe('$5')
  })

  it('the second section has its own sign only when the first one takes the positive numbers', () => {
    expect(show('[>=1000]#,##0,"K";0', -5)).toBe('-5')
    expect(show('[>100]0;0', -5)).toBe('-5')
    expect(show('[>=0]0;(0)', -5)).toBe('(5)')
    expect(show('0;(0)', -5)).toBe('(5)')
  })

  it('a last section with @ is for text only', () => {
    expect(show('0.00;@', -5)).toBe('-5.00')
    expect(show('0.00;@', 'x')).toBe('x')
    expect(show('0;-0;;@', 0)).toBe('')
  })

  it('the day that never was, the days before it, and the Japanese name of General', () => {
    expect(show('yyyy/m/d', 60)).toBe('1900/2/29')
    expect(show('yyyy/m/d', 59)).toBe('1900/2/28')
    expect(show('yyyy/m/d', 0)).toBe('1900/1/0')
    expect(show('ddd', 1)).toBe('Sun')
    expect(show('G/標準', 5)).toBe('5')
    expect(show('G/標準"円"', 1.5)).toBe('1.5円')
  })

  it('a word that every object has is not in a table', () => {
    expect(show('[constructor]0', 5)).toBeNull()
    const styles = readStyles(doc(`<styleSheet ${NS}><fills><fill><patternFill patternType="constructor"><fgColor rgb="FF000000"/><bgColor rgb="FFFFFFFF"/></patternFill></fill></fills><borders><border><left style="constructor"/></border></borders><cellXfs><xf><alignment horizontal="constructor"/></xf></cellXfs></styleSheet>`), null)
    expect(styles.looks[0]).toMatchObject({ fill: '#bfbfbf', borders: { left: null }, align: { horizontal: null } })
  })
})

describe('colors', () => {
  it('rgb, indexed, theme and tint', () => {
    expect(parseHex('FF4472C4')).toBe(0x4472c4)
    expect(indexedColor(10)).toBe('#ff0000')
    expect(indexedColor(22)).toBe('#c0c0c0')
    expect(indexedColor(63)).toBe('#333333')
    expect(indexedColor(64)).toBeNull()
    // Excel's "Blue, Accent 1, Lighter 80%" of the Office theme.
    expect(css(applyTint(0x4472c4, 0.7999816888943144))).toBe('#dae3f3')
    expect(css(applyTint(0xffffff, -0.15))).toBe('#d9d9d9')
  })

  it('reads the theme in the order of the theme attribute', () => {
    const theme = readTheme(
      doc('<a:theme xmlns:a="x"><a:themeElements><a:clrScheme><a:dk1><a:sysClr val="windowText" lastClr="010101"/></a:dk1><a:lt1><a:srgbClr val="FEFEFE"/></a:lt1><a:accent1><a:srgbClr val="123456"/></a:accent1></a:clrScheme></a:themeElements></a:theme>')
    )
    expect(theme?.slice(0, 2)).toEqual([0xfefefe, 0x010101])
    expect(theme?.[4]).toBe(0x123456)
    expect(theme?.[5]).toBe(0xed7d31)
    expect(readTheme(doc('<x/>'))).toBeNull()
  })
})

describe('styles.xml', () => {
  it('reads fonts, fills, borders, alignment and the format of an xf', () => {
    const styles = readStyles(
      doc(`<styleSheet ${NS}><numFmts><numFmt numFmtId="164" formatCode="0.0"/></numFmts>
        <fonts><font><sz val="11"/><name val="Calibri"/></font><font><b/><i val="0"/><u val="double"/><strike/><sz val="14"/><color theme="0"/><name val="游ゴシック"/></font></fonts>
        <fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0070C0"/></patternFill></fill></fills>
        <borders><border/><border><left style="thin"><color auto="1"/></left><bottom style="double"><color indexed="10"/></bottom></border></borders>
        <cellXfs><xf/><xf numFmtId="164" fontId="1" fillId="2" borderId="1"><alignment horizontal="center" vertical="center" wrapText="1" indent="2"/></xf></cellXfs></styleSheet>`),
      null
    )
    const look = styles.looks[1]
    expect(look?.font).toEqual({ name: '游ゴシック', size: 14, bold: true, italic: false, underline: 'double', strike: true, color: '#ffffff' })
    expect(look?.fill).toBe('#0070c0')
    expect(look?.borders.left).toEqual({ width: 1, style: 'solid', color: null })
    expect(look?.borders.bottom).toEqual({ width: 3, style: 'double', color: '#ff0000' })
    expect(look?.align).toEqual({ horizontal: 'center', vertical: 'middle', wrap: true, indent: 2, shrink: false })
    expect(look?.formatCode).toBe('0.0')
    expect(styles.visible).toEqual([false, true])
  })

  it('the built-in table styles come from the theme', () => {
    const medium2 = builtinTableLook('TableStyleMedium2', DEFAULT_STYLES.colors)
    expect(medium2?.headerRow).toMatchObject({ fill: '#4472c4', fontColor: '#ffffff', bold: true })
    expect(medium2?.firstRowStripe?.fill).toBe('#dae3f3')
    for (const [kind, count] of [['Light', 21], ['Medium', 28], ['Dark', 11]] as const) {
      for (let n = 1; n <= count; n++) expect(builtinTableLook(`TableStyle${kind}${n}`, DEFAULT_STYLES.colors), `${kind}${n}`).not.toBeNull()
      expect(builtinTableLook(`TableStyle${kind}${count + 1}`, DEFAULT_STYLES.colors)).toBeNull()
    }
  })

  it('the width of a digit follows the default font', () => {
    expect(maxDigitWidth({ ...DEFAULT_FONT, name: 'Calibri' })).toBe(7)
    expect(maxDigitWidth({ ...DEFAULT_FONT, name: '游ゴシック' })).toBe(8)
    expect(maxDigitWidth({ ...DEFAULT_FONT, name: 'Arial', size: 10 })).toBe(7)
  })
})

describe('a hostile file', () => {
  it('a font name is letters or nothing, so it cannot end the CSS value', () => {
    for (const bad of ['x"; background: url(https://x.example)', 'a;b', 'a(b)', "a'b", 'a\\b', '', 'x'.repeat(65), 'a\nb']) expect(fontNameOf(bad), bad).toBeNull()
    expect(fontNameOf('ＭＳ Ｐゴシック')).toBe('MS Pゴシック')
    expect(fontFamily(fontNameOf('MS Pゴシック'))).toContain('"Hiragino Sans"')
  })

  it('bad colors, ids and sizes fall back', () => {
    const styles = readStyles(
      doc(`<styleSheet ${NS}><fonts><font><sz val="1e9"/><color rgb="red;}"/><name val="a;b"/></font></fonts>
        <fills><fill><patternFill patternType="solid"><fgColor rgb="url(x)"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor theme="99" tint="NaN"/></patternFill></fill></fills>
        <borders><border><left style="url(x)"/></border></borders>
        <cellXfs><xf fontId="99" fillId="-1" borderId="x" numFmtId="zz"/><xf fillId="1"/></cellXfs></styleSheet>`),
      null
    )
    expect(styles.looks[0]).toMatchObject({ fill: null, font: { name: null, size: 409, color: null }, borders: { left: null } })
    expect(styles.looks[1]?.fill).toBeNull()
  })

  it('no styles part at all', () => {
    expect(readStyles(null, null).looks).toEqual([])
    expect(readStyles(doc('<other/>'), null).looks).toEqual([])
  })
})
