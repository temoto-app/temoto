/**
 * TODO 995: a small popover next to a link that could not be resolved (disappears in a few seconds). Positioned at the lower left of the link that was pressed.
 * It is added to the band (`LinkNotice`), not a replacement for it. It does not steal clicks (`pointer-events: none`).
 */
import { useEffect, useLayoutEffect, useState } from 'react'
import { useT } from '../i18n/index.js'
import { useLinkPopover } from '../linkNoticeStore.js'
import { useViewerLayout } from '../windowLayout.js'

export function LinkPopover(): React.JSX.Element | null {
  const t = useT()
  const popover = useLinkPopover((state) => state.popover)
  const clear = useLinkPopover((state) => state.clear)

  // TODO 1511 (4): the link it points at is hidden once the viewer is maximized, so it closes then (and gives up its Esc).
  // One that appears while already maximized (a link pressed inside the viewer) is shown as usual.
  useEffect(
    () =>
      useViewerLayout.subscribe((state, previous) => {
        if (state.viewerMaximized && !previous.viewerMaximized) useLinkPopover.getState().clear()
      }),
    []
  )

  useEffect(() => {
    if (popover === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      // The Esc that closed the popover is not passed on to other Esc handling (aborting a turn, denying an approval).
      event.preventDefault()
      event.stopPropagation()
      clear()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [popover, clear])

  // TODO 1549-2: stay beside the link while the bubble is up: the band that comes with it (and the timeline re-pinning its scroll)
  // moves the link after the click. Measured after the commit, then on each frame; a link that is gone keeps the last position.
  const [at, setAt] = useState<{ readonly seq: number; readonly x: number; readonly y: number } | null>(null)
  useLayoutEffect(() => {
    const follow = popover?.follow
    if (popover === null || follow === undefined) return
    let frame: number | null = null
    const measure = (): void => {
      const now = follow()
      if (now === 'hidden') {
        clear()
        return
      }
      if (now !== null) {
        setAt((prev) =>
          prev !== null && prev.seq === popover.seq && prev.x === now.x && prev.y === now.y ? prev : { seq: popover.seq, x: now.x, y: now.y }
        )
      }
      frame = requestAnimationFrame(measure)
    }
    measure()
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [popover, clear])

  if (popover === null) return null
  const point = at !== null && at.seq === popover.seq ? at : popover
  // Shift it so it does not overflow at the window edge (a short sentence within 200px wide).
  const left = Math.max(8, Math.min(point.x, window.innerWidth - 208))
  const top = Math.max(8, Math.min(point.y + 6, window.innerHeight - 40))
  return (
    <div className="link-popover" role="status" style={{ left, top }}>
      {t(popover.kind === 'notFound' ? 'linkPopover.notFound' : 'linkPopover.denied')}
    </div>
  )
}
