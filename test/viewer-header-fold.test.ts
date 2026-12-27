/** TODO 1514-1: which heading buttons fold into the "…" menu (`viewer-header-fold.ts`). The widths are the measured ones, rounded. */
import { describe, expect, it } from 'vitest'
import { ADDRESS_MIN_PX, foldHeaderItems, type FoldItem } from '../src/renderer/src/viewer-header-fold.js'

/** The heading of an HTML file, in DOM order, with the rank each element folds at. */
const HTML: readonly FoldItem[] = [
  { key: 'modes', rank: 8, width: 125 },
  { key: 'openWeb', rank: 7, width: 124 },
  { key: 'reopenWith', rank: 5, width: 20 },
  { key: 'openEditor', rank: 4, width: 20 },
  { key: 'showInFiles', rank: 3, width: 20 },
  { key: 'copyPath', rank: 2, width: 20 },
  { key: 'reveal', rank: 1, width: 20 }
]
const fold = (heading: number, items: readonly FoldItem[] = HTML): readonly string[] =>
  foldHeaderItems({ available: heading - 20, gap: 10, fixed: [46], items })

/** What is left for the bar: the heading minus the padding, the fixed part, the shown buttons, "…" and the gaps. */
const barWidth = (heading: number): number => {
  const folded = fold(heading)
  const shown = HTML.filter((item) => !folded.includes(item.key))
  const more = folded.length > 0 ? 1 : 0
  return heading - 20 - 46 - shown.reduce((sum, item) => sum + item.width, 0) - more * 20 - 10 * (1 + shown.length + more)
}

describe('foldHeaderItems', () => {
  it('folds nothing when everything fits beside the bar', () => {
    expect(fold(900)).toEqual([])
  })

  it('keeps the bar at its minimum down to the narrowest heading that can hold it', () => {
    for (let heading = 290; heading <= 900; heading++) expect(barWidth(heading)).toBeGreaterThanOrEqual(ADDRESS_MIN_PX)
  })

  it('folds in the order of the ranks, the view switch last', () => {
    expect(fold(531)).toEqual(['reveal', 'copyPath', 'showInFiles', 'openEditor', 'reopenWith', 'openWeb'])
    expect(fold(280)).toEqual(['reveal', 'copyPath', 'showInFiles', 'openEditor', 'reopenWith', 'openWeb', 'modes'])
  })

  it('never folds more as the heading gets wider', () => {
    for (let heading = 280; heading < 900; heading++) expect(fold(heading + 1).length).toBeLessThanOrEqual(fold(heading).length)
  })

  it('folds everything when even that is not enough, and nothing when there is nothing to fold', () => {
    expect(fold(100)).toHaveLength(HTML.length)
    expect(fold(100, [])).toEqual([])
  })
})
