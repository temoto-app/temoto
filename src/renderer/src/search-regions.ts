/**
 * How to lay out the search results' "this working folder" -> "everywhere" sections (items 100 / 292).
 * Pure functions. `SearchMode.tsx` passes its row (`Row`) type and uses them.
 *
 * The cwd section is shown when `cwd !== null` (= that section was **searched**; if there is no cwd or it is not in the index, main does not
 * return it and the store is also null). Even with 0 hits the subheading is shown, and below it a single `note` line
 * says "not found here" (item 292). If everywhere also has 0 hits, nothing is shown (the caller's
 * existing behavior).
 */

export interface RegionHeadRow {
  readonly kind: 'region'
  readonly id: string
  readonly label: string
  /** Only for the cwd section. The path for display, folded to `~`. */
  readonly path: string | null
  readonly count: string
}

/** The single line "0 hits in the cwd section" (item 292). */
export interface RegionNoteRow {
  readonly kind: 'note'
  readonly id: string
  readonly text: string
}

export interface RegionInput<R> {
  readonly prefix: string
  readonly cwd: { readonly path: string; readonly count: string } | null
  readonly cwdRows: readonly R[]
  readonly allCount: string
  readonly allRows: readonly R[]
  readonly labels: {
    readonly cwd: string
    readonly all: string
    /** The sentence "not found" with `path` filled in. */
    readonly cwdEmpty: (path: string) => string
    /** The same for `only: 'cwd'`: nothing is shown from elsewhere, and `elsewhere` says how many hits wait there. */
    readonly cwdOnlyEmpty?: (path: string, elsewhere: string) => string
  }
  /**
   * `'cwd'`: the box looks only at the working folder (the scope toggle is `local`). The "everywhere" section is not laid out; when
   * the folder has no hit but elsewhere has, one line says so. Without a cwd section (`cwd === null`) there is nothing to narrow to,
   * so everything is shown as usual.
   */
  readonly only?: 'cwd'
}

export function regionRows<R>(input: RegionInput<R>): (RegionHeadRow | RegionNoteRow | R)[] {
  const { prefix, cwd, cwdRows, allCount, allRows, labels } = input
  const out: (RegionHeadRow | RegionNoteRow | R)[] = []
  if (input.only === 'cwd' && cwd !== null) {
    if (cwdRows.length === 0 && allRows.length === 0) return out
    out.push({ kind: 'region', id: `${prefix}-r-cwd`, label: labels.cwd, path: cwd.path, count: cwd.count })
    if (cwdRows.length > 0) out.push(...cwdRows)
    else {
      const text = (labels.cwdOnlyEmpty ?? labels.cwdEmpty)(cwd.path, allCount)
      out.push({ kind: 'note', id: `${prefix}-r-cwd-empty`, text })
    }
    return out
  }
  if (cwd !== null && (cwdRows.length > 0 || allRows.length > 0)) {
    out.push({
      kind: 'region',
      id: `${prefix}-r-cwd`,
      label: labels.cwd,
      path: cwd.path,
      count: cwd.count
    })
    if (cwdRows.length > 0) out.push(...cwdRows)
    else out.push({ kind: 'note', id: `${prefix}-r-cwd-empty`, text: labels.cwdEmpty(cwd.path) })
  }
  if (allRows.length > 0) {
    out.push({ kind: 'region', id: `${prefix}-r-all`, label: labels.all, path: null, count: allCount })
    out.push(...allRows)
  }
  return out
}
