/**
 * The find engine of the `aios.html` Preview (TODO 1354, ARCHITECTURE 7.4.3).
 *
 * Preview is a nested `<iframe sandbox="">` (no scripts, opaque origin), so the viewer cannot read or mark its DOM and nothing inside it can
 * scroll. Instead (plan (c) of TODO 1354; `webContents.findInPage` was measured and rejected because it searches the whole window):
 *
 * - **Typing** redraws the frame: `buildFindDocument` sanitizes the same body again and wraps the matches in `<mark data-aios-find>`
 *   (the first `<mark>` of match n has `id="aios-find-n"`). The new document goes into a **fresh copy of the iframe element** that replaces
 *   the old one: assigning `srcdoc` to a live frame again pushes an entry into the window's joint session history (measured in Electron 44,
 *   wave 111 bundle A), a new element does not. So the engine is bound to the container and looks the frame up each time.
 * - **Showing a match** is a fragment navigation of the frame to `about:srcdoc#aios-find-n` (`location.replace` - a parent may navigate a
 *   cross-origin child, a same-document navigation fetches nothing and adds no history entry). The current match is styled by `:target`, so
 *   Enter / Shift+Enter needs no redraw. After a redraw it waits for the frame's `load`.
 * - **Keeping the place**: when the query stops matching, or the box closes, the frame is redrawn without marks and with an empty anchor
 *   where the last current match started, and the frame is navigated to it (so Esc does not throw the view back to the top).
 * - **A redraw by the viewer with the box open** (another revision, the draft from Source, another file): `render()` asks
 *   `documentForRedraw()` for the marked document and puts it in the frame it draws, so the frame loads once; the following `refresh()` adopts
 *   that frame and honours `scroll: false` (no fragment navigation - the current match is lit by `data-aios-find-current` drawn in the
 *   document). Another file (`docKey`) starts again from its first match and forgets the old anchor; another revision of the same file keeps the
 *   match number but forgets the anchor (its text offsets belong to the old text). (review Y 3 / 4)
 *
 * The frame's own scroll position cannot be read from outside, so "where it was" means "where the last current match was".
 */
import type { FindEngine } from '@pluginshared/dom-find.js'
import { stepTarget } from '@pluginshared/hit-nav.js'
import { FIND_ANCHOR_ID, buildFindDocument, findMatchId, type FindColors, type FindDocument } from './preview.js'

export interface PreviewFindDeps {
  /** The Preview frame currently in the container (null in Source). */
  readonly frame: () => HTMLIFrameElement | null
  /** Which document is shown (the URI). A different key = another file: the match number and the anchor start over. */
  readonly docKey: () => string
  /** The body currently shown (including the Source draft). */
  readonly source: () => string
  readonly colors: () => FindColors
  /** Navigate the nested frame to a fragment of its `about:srcdoc` document. Replaced in tests. */
  readonly navigate?: (frame: HTMLIFrameElement, fragment: string) => void
}

export interface PreviewFindEngine extends FindEngine {
  /**
   * For the viewer's own redraw while the box is open: the `srcdoc` with the current query marked for the body shown now (and the current match
   * drawn), or null when nothing is marked (draw the plain Preview). The next `apply()` adopts a frame holding exactly this document.
   */
  documentForRedraw(): string | null
}

/** The real navigation: a same-document fragment navigation that replaces the current entry. */
export function navigateFrame(frame: HTMLIFrameElement, fragment: string): void {
  try {
    frame.contentWindow?.location.replace(`about:srcdoc#${fragment}`)
  } catch {
    // The frame went away between the check and the call.
  }
}

export function createPreviewFindEngine(deps: PreviewFindDeps): PreviewFindEngine {
  const navigate = deps.navigate ?? navigateFrame
  /** The frame this engine drew or adopted last (a different frame in the container = the viewer redrew it). */
  let shown: HTMLIFrameElement | null = null
  /** The query the shown frame's document is marked with ('' = the plain document). */
  let marked = ''
  let starts: readonly number[] = []
  let count = 0
  let current = 0
  /** Text position of the last current match (the anchor when the marks go away). */
  let anchor: number | null = null
  /** A redraw is in flight: the fragment waits for that frame's `load`. */
  let loading = false
  let pending: string | null = null
  /** The document the state above belongs to. */
  let docKey: string | null = null
  let docSource: string | null = null
  /** The document handed out by `documentForRedraw` (adopted by the next `apply` if the frame holds it). */
  let prepared: { readonly query: string; readonly built: FindDocument } | null = null

  /** Forget what belongs to another document (review Y 3). */
  const syncDocument = (): void => {
    const key = deps.docKey()
    const source = deps.source()
    if (key !== docKey) {
      current = 0
      count = 0
      starts = []
      anchor = null
    } else if (source !== docSource) {
      // The same file with another text: the match number stays (as the DOM viewers keep it), the offsets do not.
      anchor = null
    }
    docKey = key
    docSource = source
  }

  const show = (fragment: string): void => {
    if (loading) {
      pending = fragment
      return
    }
    if (shown !== null) navigate(shown, fragment)
  }
  const onLoad = (event: Event): void => {
    const frame = event.currentTarget as HTMLIFrameElement
    frame.removeEventListener('load', onLoad)
    if (frame !== shown) return
    loading = false
    const fragment = pending
    pending = null
    if (fragment !== null) navigate(frame, fragment)
  }
  /** `frame` holds a document of ours that is loading: fragments wait for its `load`. */
  const watch = (frame: HTMLIFrameElement): void => {
    shown = frame
    loading = true
    pending = null
    frame.addEventListener('load', onLoad)
  }
  const take = (built: FindDocument, query: string): void => {
    count = built.count
    starts = built.starts
    marked = built.count > 0 ? query : ''
    current = built.current
    if (current > 0) anchor = starts[current - 1] ?? anchor
  }

  /** Rebuild the document for `query` into a fresh frame. Returns whether the anchor was placed. A plain document that stays plain is not reloaded. */
  const redraw = (frame: HTMLIFrameElement, query: string, wanted: number): boolean => {
    const built = buildFindDocument(deps.source(), { query, anchor, current: wanted, colors: deps.colors() })
    if (built.count === 0 && marked === '') {
      count = 0
      starts = []
      current = 0
      return false
    }
    take(built, query)
    // A shallow copy keeps `sandbox`, `class`, `title` and `referrerpolicy`; `srcdoc` is set before it is inserted (sandbox first, as in main.ts).
    const next = frame.cloneNode(false) as HTMLIFrameElement
    next.srcdoc = built.html
    watch(next)
    frame.replaceWith(next)
    return built.anchored
  }

  const setCurrent = (n: number): void => {
    current = n
    anchor = starts[n - 1] ?? anchor
    show(findMatchId(n))
  }

  return {
    documentForRedraw() {
      syncDocument()
      prepared = null
      if (marked === '') return null
      const built = buildFindDocument(deps.source(), { query: marked, current: Math.max(current, 1), colors: deps.colors() })
      if (built.count === 0) return null
      prepared = { query: marked, built }
      return built.html
    },
    apply(query, options) {
      const frame = deps.frame()
      // Source (the box closes after the view switched): nothing to show it in.
      if (frame === null) return
      syncDocument()
      const term = query?.trim() ?? ''
      // `scroll: false` = the box re-applies after the viewer's redraw (TODO 828): neither scroll nor jump.
      const scroll = options?.scroll !== false
      if (frame !== shown) {
        const ready = prepared
        prepared = null
        if (ready !== null && frame.srcdoc === ready.built.html) {
          // The viewer drew the marked document itself (`documentForRedraw`): adopt it without loading it a second time.
          take(ready.built, ready.query)
          watch(frame)
          if (term === ready.query) {
            if (scroll) show(findMatchId(current))
            return
          }
        } else {
          // The viewer drew this frame plain (first use, back from Source, nothing was marked).
          shown = frame
          marked = ''
          loading = false
          pending = null
        }
      }
      // Nothing to mark and nothing marked: leave the frame alone (opening the box must not reload the document).
      if (term === '' && marked === '') {
        starts = []
        count = 0
        current = 0
        return
      }
      const anchored = redraw(frame, term, options?.keepIndex ?? 1)
      if (count === 0) {
        current = 0
        if (anchored && scroll) show(FIND_ANCHOR_ID)
        return
      }
      if (scroll) setCurrent(current)
    },
    step(step) {
      const target = stepTarget(step, current, count)
      if (target === null) return
      setCurrent(target)
    },
    position: () => ({ index: current, count }),
    // The `load` listener removes itself, so the last redraw of `close()` (the anchor) still lands after the box is gone.
    destroy() {}
  }
}
