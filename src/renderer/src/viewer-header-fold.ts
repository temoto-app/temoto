/**
 * TODO 1514-1: the viewer's heading (file and Web tab) keeps the address bar readable. When the heading is too narrow for the bar's
 * minimum width and every button, buttons move into the "…" menu (VS Code's editor actions overflow).
 *
 * - A foldable element is a direct child of the heading with `data-fold="<rank>"` and `data-fold-key`; the lowest rank folds
 *   first. A folded element stays in the DOM (`data-folded`: out of the flow and invisible, so not focusable) and can
 *   still be measured.
 * - The Save button / "Saved" status is deliberately not counted: it comes and goes while editing, and the other buttons
 *   must not move under the pointer because of it. The bar is narrower while it is shown.
 */
import { useCallback, useLayoutEffect, useState } from 'react'

/** The width the address bar keeps before a button is folded (about two dozen characters of the heading's font). */
export const ADDRESS_MIN_PX = 180
/** The width of the "…" button (`.icon-button`). */
const MORE_PX = 20

export interface FoldItem {
  readonly key: string
  readonly rank: number
  readonly width: number
}

/** The keys to fold, so that the fixed parts, the bar at its minimum, the other buttons and "…" fit in `available`. */
export function foldHeaderItems({
  available,
  gap,
  fixed,
  items,
  barMin = ADDRESS_MIN_PX
}: {
  readonly available: number
  readonly gap: number
  /** The widths of what never folds beside the bar (back / forward, the Web tab's site button, "new tab"). */
  readonly fixed: readonly number[]
  readonly items: readonly FoldItem[]
  /** What the bar keeps; wider than `ADDRESS_MIN_PX` when a button is drawn inside it. */
  readonly barMin?: number
}): readonly string[] {
  const byRank = [...items].sort((a, b) => a.rank - b.rank)
  for (let count = 0; count <= byRank.length; count++) {
    const shown = byRank.slice(count)
    const more = count > 0 ? 1 : 0
    const need =
      fixed.reduce((sum, width) => sum + width, 0) +
      barMin +
      shown.reduce((sum, item) => sum + item.width, 0) +
      more * MORE_PX +
      gap * (fixed.length + shown.length + more)
    if (need <= available) return byRank.slice(0, count).map((item) => item.key)
  }
  return byRank.map((item) => item.key)
}

/** Measures the heading, marks what is folded and returns it. All widths are 0 without a layout (jsdom): nothing folds. */
function measureAndMark(header: HTMLElement): readonly string[] {
  const elements = [...header.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.dataset['fold'] !== undefined
  )
  const style = getComputedStyle(header)
  const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
  const folded =
    header.clientWidth <= 0
      ? []
      : foldHeaderItems({
          available: header.clientWidth - padding,
          gap: parseFloat(style.columnGap) || 0,
          // TODO 1579: "copy path" is drawn inside the bar, so the bar keeps its text width beside it.
          barMin: ADDRESS_MIN_PX + (header.querySelector<HTMLElement>('.viewer-address-copy')?.offsetWidth ?? 0),
          fixed: [...header.querySelectorAll<HTMLElement>(':scope > .viewer-nav-group, :scope > .web-site-info, :scope > .viewer-new-tab')].map(
            (el) => el.offsetWidth
          ),
          items: elements.map((el) => ({
            key: el.dataset['foldKey'] ?? '',
            rank: Number(el.dataset['fold']),
            width: el.offsetWidth
          }))
        })
  for (const el of elements) el.toggleAttribute('data-folded', folded.includes(el.dataset['foldKey'] ?? ''))
  return folded
}

/** `ref` goes on the heading; `folded` lists the `data-fold-key`s that are in the "…" menu now. */
export function useHeaderFold(): { readonly ref: (header: HTMLElement | null) => void; readonly folded: readonly string[] } {
  const [header, setHeader] = useState<HTMLElement | null>(null)
  const [folded, setFolded] = useState<readonly string[]>([])
  const update = useCallback((el: HTMLElement) => {
    const next = measureAndMark(el)
    setFolded((old) => (old.join() === next.join() ? old : next))
  }, [])
  // After every render: what is in the heading changes with the file and with what the viewer reports.
  useLayoutEffect(() => {
    if (header !== null) update(header)
  })
  useLayoutEffect(() => {
    if (header === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => update(header))
    observer.observe(header)
    return () => observer.disconnect()
  }, [header, update])
  return { ref: setHeader, folded }
}
