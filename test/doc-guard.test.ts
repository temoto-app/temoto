// TODO 184: a check that documents are not cut off in the middle (scripts/check-doc-shrink.mjs).
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { shrinkProblem, tailProblem } from '../scripts/check-doc-shrink.mjs'

const enc = new TextEncoder()

describe('check-doc-shrink (TODO 184)', () => {
  it('UTF-8 ending in a newline passes', () => {
    expect(tailProblem(enc.encode('# 見出し\n本文\n'))).toBeNull()
  })

  it('catches a tail cut in the middle of a character (the 262,144-byte shape of 2026-09-27)', () => {
    const bytes = enc.encode('# 見出し\n日本語')
    expect(tailProblem(bytes.slice(0, bytes.length - 1))).toMatch(/UTF-8/)
  })

  it('catches a file that does not end in a newline and an empty file', () => {
    expect(tailProblem(enc.encode('abc'))).toMatch(/newline/)
    expect(tailProblem(new Uint8Array())).toMatch(/empty/)
  })

  it('shrinkage is stopped from the ratio of the limit', () => {
    expect(shrinkProblem(1000, 950, 0.1)).toBeNull()
    expect(shrinkProblem(1000, 900, 0.1)).toMatch(/10\.0%/)
    expect(shrinkProblem(336553, 262144, 0.1)).not.toBeNull()
    expect(shrinkProblem(0, 10, 0.1)).toBeNull()
  })
})
