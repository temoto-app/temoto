import { describe, expect, it } from 'vitest'
import { ADDRESS_ELLIPSIS, elideAddressHead } from '../src/renderer/src/viewer-address-elide.js'

/** A measure where every code point is `1` wide, except full-width ones which are `2`. */
const widthOf = (s: string): number => Array.from(s).reduce((n, c) => n + (c.charCodeAt(0) > 0x2000 && c !== ADDRESS_ELLIPSIS ? 2 : 1), 0)
const within = (max: number) => (s: string): boolean => widthOf(s) <= max

describe('elideAddressHead', () => {
  it('returns the text unchanged when it fits', () => {
    expect(elideAddressHead('~/a/b.txt', within(20))).toBe('~/a/b.txt')
  })

  it('drops the start and keeps the file name', () => {
    const out = elideAddressHead('~/git/snowmoon/sm/ios/notes.md', within(12))
    expect(out.startsWith(ADDRESS_ELLIPSIS)).toBe(true)
    expect(out.endsWith('notes.md')).toBe(true)
    expect(widthOf(out)).toBeLessThanOrEqual(12)
    // As long as it can be: exactly 12 wide, one more character would not fit.
    expect(out).toBe('…os/notes.md')
  })

  it('counts full-width Japanese characters by their measured width', () => {
    const path = '~/git/snowmoon/sm/ios/スクリプト編集と画像差し替えの確認手順'
    const out = elideAddressHead(path, within(20))
    expect(widthOf(out)).toBeLessThanOrEqual(20)
    expect(out.endsWith('確認手順')).toBe(true)
    expect(out.startsWith(ADDRESS_ELLIPSIS)).toBe(true)
  })

  it('never cuts a surrogate pair', () => {
    const out = elideAddressHead('~/dir/😀😀😀😀', within(6))
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(out).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it('never cuts a ZWJ emoji sequence or a combining mark apart', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
    const out = elideAddressHead(`~/dir/${family}${family}`, within(3 + 2))
    expect(out).toBe(ADDRESS_ELLIPSIS + family)
    // `…` + `fe` + a mark is 4 code points: too long, and the mark must not be left behind, so only "é" (e + mark) stays.
    expect(elideAddressHead('~/dir/cafe\u0301', (c) => Array.from(c).length <= 3)).toBe(ADDRESS_ELLIPSIS + 'e\u0301')
  })

  it('keeps at least one character when nothing fits', () => {
    expect(elideAddressHead('~/abc/def', within(0))).toBe('…f')
  })

  it('handles the empty and the one-character text', () => {
    expect(elideAddressHead('', within(0))).toBe('')
    expect(elideAddressHead('x', within(0))).toBe('x')
  })
})
