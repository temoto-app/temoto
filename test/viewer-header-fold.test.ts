/** TODO 1514-1: which heading buttons fold into the "…" menu (`viewer-header-fold.ts`). The widths are the measured ones, rounded. */
import { describe, expect, it } from 'vitest'
import { ADDRESS_MIN_PX, foldHeaderItems, type FoldItem } from '../src/renderer/src/viewer-header-fold.js'

/** The heading of an HTML file, in DOM order, with the rank each element folds at (the rightmost first; TODO 1579). */
const HTML: readonly FoldItem[] = [
  { key: 'modes', rank: 7, width: 113 },
  { key: 'openWeb', rank: 6, width: 124 },
  { key: 'showInFiles', rank: 4, width: 20 },
  { key: 'reveal', rank: 3, width: 20 },
  { key: 'reopenWith', rank: 2, width: 20 },
  { key: 'openEditor', rank: 1, width: 20 }
]
const fold = (heading: number, items: readonly FoldItem[] = HTML): readonly string[] =>
  foldHeaderItems({ available: heading - 20, gap: 4, fixed: [46, 20], items })

/** What is left for the bar: the heading minus the padding, the fixed part, the shown buttons, "…" and the gaps. */
const barWidth = (heading: number): number => {
  const folded = fold(heading)
  const shown = HTML.filter((item) => !folded.includes(item.key))
  const more = folded.length > 0 ? 1 : 0
  return heading - 20 - 46 - 20 - shown.reduce((sum, item) => sum + item.width, 0) - more * 20 - 4 * (2 + shown.length + more)
}

describe('foldHeaderItems', () => {
  it('folds nothing when everything fits beside the bar', () => {
    expect(fold(900)).toEqual([])
  })

  it('keeps the bar at its minimum down to the narrowest heading that can hold it', () => {
    for (let heading = 300; heading <= 900; heading++) expect(barWidth(heading)).toBeGreaterThanOrEqual(ADDRESS_MIN_PX)
  })

  it('folds in the order of the ranks, the view switch last', () => {
    expect(fold(420)).toEqual(['openEditor', 'reopenWith', 'reveal', 'showInFiles', 'openWeb'])
    expect(fold(280)).toEqual(['openEditor', 'reopenWith', 'reveal', 'showInFiles', 'openWeb', 'modes'])
  })

  it('keeps more for a bar with a button drawn inside it (TODO 1579)', () => {
    const at = (barMin: number): number =>
      foldHeaderItems({ available: 500, gap: 4, fixed: [46], items: HTML, barMin }).length
    expect(at(ADDRESS_MIN_PX + 100)).toBeGreaterThan(at(ADDRESS_MIN_PX))
  })

  it('never folds more as the heading gets wider', () => {
    for (let heading = 280; heading < 900; heading++) expect(fold(heading + 1).length).toBeLessThanOrEqual(fold(heading).length)
  })

  it('folds everything when even that is not enough, and nothing when there is nothing to fold', () => {
    expect(fold(100)).toHaveLength(HTML.length)
    expect(fold(100, [])).toEqual([])
  })
})
