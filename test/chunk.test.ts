/**
 * Unit tests for the Chunk stage (ARCHITECTURE.md 6.2 / 6.5).
 *
 * A chunk holds **only byte positions within the canonical copy**, and the display is cut out from there.
 * If the positions drift, a snippet points to another place, so the correctness of the positions is checked
 * with Japanese text included (3-byte characters).
 */
import { describe, expect, it } from 'vitest'
import { chunkText } from '../src/index-kernel/chunk.js'

describe('chunkText', () => {
  it('an empty body makes no chunks', () => {
    expect(chunkText('')).toEqual([])
    expect(chunkText('   \n\n  ')).toEqual([])
  })

  it('a short body is 1 chunk', () => {
    const chunks = chunkText('一行だけの本文です。')
    expect(chunks).toHaveLength(1)
    expect(chunks[0]?.byteStart).toBe(0)
  })

  it('byte positions match the canonical copy (including Japanese)', () => {
    const text = ['# 見出し', '本文の一行目です。', '本文の二行目です。'].join('\n')
    const buffer = Buffer.from(text, 'utf8')
    for (const chunk of chunkText(text, { maxChars: 10, overlapChars: 0 })) {
      const slice = buffer.subarray(chunk.byteStart, chunk.byteEnd).toString('utf8')
      // The cut range contains that chunk's body (ignoring line-break differences).
      expect(slice.replace(/\s/g, '')).toContain(chunk.text.replace(/\s/g, '').slice(0, 5))
    }
  })

  it('splits a long body into several chunks and keeps the order', () => {
    const text = Array.from({ length: 60 }, (_, i) => `${i} 行目の本文です。`).join('\n')
    const chunks = chunkText(text, { maxChars: 100, overlapChars: 10 })
    expect(chunks.length).toBeGreaterThan(3)
    expect(chunks.map((c) => c.seq)).toEqual(chunks.map((_, i) => i))
    expect(chunks[0]?.byteStart).toBe(0)
    for (let i = 1; i < chunks.length; i += 1) {
      expect(chunks[i]!.byteStart).toBeGreaterThanOrEqual(chunks[i - 1]!.byteStart)
    }
  })

  it('wraps and advances even for a body with a very long line (minified)', () => {
    const text = 'a'.repeat(5000)
    const chunks = chunkText(text, { maxChars: 500, overlapChars: 50 })
    expect(chunks.length).toBeGreaterThan(5)
    expect(chunks.every((chunk) => chunk.chars <= 500)).toBe(true)
  })

  it('respects the cap on the number of chunks (a huge file does not bloat the index)', () => {
    const text = Array.from({ length: 5000 }, (_, i) => `${i} line`).join('\n')
    const chunks = chunkText(text, { maxChars: 40, overlapChars: 0, maxChunks: 20 })
    expect(chunks).toHaveLength(20)
  })

  it('covers the first 256 KB of a body whatever the length of its lines (TODO 1566)', () => {
    const limit = 256 * 1024
    const lines: Record<string, readonly number[]> = {
      '40': [40],
      '300': [300],
      '451': [451],
      '520': [520],
      '700': [700],
      '1001': [1001],
      'one long line': [limit * 2],
      // The most chunks per byte: a long line is wrapped into two, and the short one after it becomes a chunk of its own.
      '1001 and 1 in turn': [1001, 1]
    }
    for (const [name, lengths] of Object.entries(lines)) {
      const parts: string[] = []
      for (let bytes = 0, i = 0; bytes < limit; i += 1) {
        const length = lengths[i % lengths.length] as number
        parts.push('x'.repeat(length))
        bytes += length + 1
      }
      const text = parts.join('\n').slice(0, limit - 9) + '\nlastword'
      const chunks = chunkText(text)
      expect(chunks[chunks.length - 1]?.text.endsWith('lastword'), name).toBe(true)
      // No gap in between either (only the line break itself).
      for (let i = 1; i < chunks.length; i += 1) {
        expect(chunks[i]!.byteStart, name).toBeLessThanOrEqual(chunks[i - 1]!.byteEnd + 1)
      }
      expect(chunks.length, name).toBeLessThan(800)
    }
  })

  it('a longer body stops there, but never earlier than before (TODO 1566)', () => {
    // Text of a conversation has no byte limit of its own. ASCII lines of 520: 256 KB take about 500 chunks.
    const ascii = chunkText(Array.from({ length: 4000 }, () => 'x'.repeat(520)).join('\n'))
    expect(ascii[ascii.length - 1]!.byteEnd).toBeGreaterThanOrEqual(256 * 1024)
    expect(ascii[ascii.length - 2]!.byteEnd).toBeLessThan(256 * 1024)
    // Three bytes per character: 256 KB fit in far fewer chunks than the 260 it always got.
    const japanese = chunkText(Array.from({ length: 20_000 }, () => 'あ'.repeat(40)).join('\n'))
    expect(japanese).toHaveLength(260)
  })

  it('the byte range does not exceed the length of the canonical copy', () => {
    const text = '日本語の本文。\nEnglish line.\n'
    const bytes = Buffer.byteLength(text, 'utf8')
    for (const chunk of chunkText(text, { maxChars: 8, overlapChars: 2 })) {
      expect(chunk.byteEnd).toBeLessThanOrEqual(bytes)
      expect(chunk.byteStart).toBeLessThan(chunk.byteEnd)
    }
  })

  it('a chunk of a wrapped long line never starts or ends inside a surrogate pair (TODO 1468)', () => {
    // The second piece starts at character 900 (1000 - 100 of overlap), which is the low half of the emoji here.
    const text = `${'a'.repeat(899)}😀${'b'.repeat(2500)}`
    const buffer = Buffer.from(text, 'utf8')
    const chunks = chunkText(text)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(buffer.subarray(chunk.byteStart, chunk.byteEnd).toString('utf8')).toBe(chunk.text)
    }
    expect(chunks[1]?.text.startsWith('😀b')).toBe(true)
  })

  it('no character is lost between wrapped pieces without overlap (TODO 1468)', () => {
    const text = '😀'.repeat(50)
    const chunks = chunkText(text, { maxChars: 7, overlapChars: 0 })
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(text)
  })
})
