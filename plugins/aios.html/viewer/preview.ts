/**
 * Build the document passed to `aios.html` Preview (TODO 401, ARCHITECTURE 7.4.10).
 *
 * **Draw only what is inside this one HTML. Do not load a single external or other file** (owner decision 2026-10-04).
 * There are three layers of defense, and if any one fails the others still stop it:
 *
 *  1. A nested `<iframe sandbox="">` (`PREVIEW_SANDBOX`). Scripts do not run (no `allow-scripts`), the
 *     origin is opaque (no `allow-same-origin`), and there is no form submission, popup or top-level navigation.
 *     The plugin's own iframe is also `sandbox="allow-scripts"`, so the nested one cannot be wider than that.
 *  2. A CSP put at the top (`PREVIEW_CSP`): `default-src 'none'` blocks images (other than data:), CSS `@import` / `url()`,
 *     fonts, video, frames and fetch. Only inline `<style>` and `style` attributes are allowed.
 *     In addition, a srcdoc document **inherits the CSP of its parent (the plugin's iframe)** (the HTML policy container),
 *     so the CSP of the plugin's `index.html` applies at the same time.
 *  3. DOMPurify (`PURIFY_CONFIG`): drops `<script>`, event attributes (such as `onerror`) and `javascript:`, and
 *     also drops whole `<iframe>` / `<object>` / `<embed>` / `<link>` / `<meta>` (including `refresh`) / `<base>` elements.
 *
 * Links (`<a href>` / `<area href>`) cannot be followed: a script inside the nested document cannot intercept them (a different origin as seen from the parent),
 * and a plain click would try to navigate the nested frame itself to that URL, be stopped by the plugin's CSP (`frame-src` -> `default-src 'none'`),
 * and be replaced by a Chromium error page. So anything other than `#…` gets `target="_blank"`, and because the sandbox has no
 * `allow-popups`, the click does **nothing** (the link still looks like a link).
 *
 * `main.ts` is an entry script that imports `@pluginshared` and cannot be loaded from vitest, so this part is split out here
 * (same shape as `aios.markdown`'s `reveal-mode.ts`).
 */
import DOMPurify, { type DOMPurify as Purifier } from 'dompurify'
import { insertAtTextOffset, wrapTextMatches } from '@pluginshared/dom-highlight.js'

/** The `sandbox` attribute of the nested iframe. Empty = every permission removed. */
export const PREVIEW_SANDBOX = ''

/** The CSP put at the start of the srcdoc `<head>`. */
export const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"

/**
 * Draw the nested document in the same "light scheme" as a plain browser (the default of TODO 401). `:where()` makes the specificity 0.
 * **No background color is set here** — putting a background on html stops the body color from propagating to the whole view when the HTML
 * writes a background only on body (it stays inside the body box). The white background is laid on the nested iframe element side (`background: Canvas` of `.html-preview` in `html.css`).
 * The nested document is transparent by default, so without that the dark background of the dark theme shows through and
 * the default black text gets buried (confirmed on Electron 44, bundle A of docs/notes/wave22.md).
 */
export const PREVIEW_BASE_STYLE = ':where(html){color-scheme:light}'

/** Elements dropped in addition to DOMPurify's defaults. All are dropped by default too, but they are listed explicitly to pin down the intent. */
export const FORBID_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'portal',
  'link',
  'meta',
  'base'
] as const

export const PURIFY_CONFIG = {
  // Keep `<html>` / `<head>` / `<style>` / `<title>` (as a fragment, the `<style>` of head would move into body).
  WHOLE_DOCUMENT: true,
  FORBID_TAGS: [...FORBID_TAGS],
  // `srcdoc` is an attribute that can create a nested-nested document. `<iframe>` is dropped, but drop the attribute too just in case.
  FORBID_ATTR: ['srcdoc', 'ping'],
  RETURN_TRUSTED_TYPE: false
}

/**
 * Make links "do nothing when pressed" (the explanation is at the top). `#…` (inside the same document) is rewritten to `about:srcdoc#…` —
 * the base URL of a srcdoc document is the URL of the parent (the plugin's `index.html`), so a bare `#sec2` would become
 * a navigation to `aios-plugin://…/index.html#sec2`, be stopped by the plugin's CSP and show an error page
 * (the 27th proxy verification, 455-2). The document's URL is `about:srcdoc`, so writing it this way only scrolls inside the document.
 */
function neuterLinks(node: Element): void {
  const tag = node.nodeName.toLowerCase()
  if (tag !== 'a' && tag !== 'area') return
  const href = node.getAttribute('href')
  if (href === null) return
  if (href.trim().startsWith('#')) {
    node.setAttribute('href', `about:srcdoc${href.trim()}`)
    return
  }
  node.setAttribute('target', '_blank')
  node.setAttribute('rel', 'noopener noreferrer')
}

/**
 * A DOMPurify dedicated to this plugin. The default instance gets its own hook added by the shared Markdown renderer (`@shared/markdown/render.ts`),
 * so a separate instance is made to keep hooks from mixing (once, on first use).
 */
let purifier: Purifier | null = null

function purify(): Purifier {
  if (purifier === null) {
    purifier = DOMPurify(window)
    purifier.addHook('afterSanitizeAttributes', neuterLinks)
  }
  return purifier
}

/** Sanitize and put the CSP and the base style at the top. Returns the `<html>` element of a detached document. */
function sanitizedRoot(source: string): Element {
  // WHOLE_DOCUMENT + RETURN_DOM returns the `<html>` element (DOMParser always supplies `<head>`). Instead of cutting and pasting the string,
  // insert at the top via the DOM (so things like `<head>` inside an attribute do not mislead it).
  const root = purify().sanitize(source, { ...PURIFY_CONFIG, RETURN_DOM: true }) as Element
  const doc = root.ownerDocument
  let head = root.querySelector(':scope > head')
  if (head === null) {
    head = doc.createElement('head')
    root.prepend(head)
  }
  const meta = doc.createElement('meta')
  meta.setAttribute('http-equiv', 'Content-Security-Policy')
  meta.setAttribute('content', PREVIEW_CSP)
  const style = doc.createElement('style')
  style.textContent = PREVIEW_BASE_STYLE
  head.prepend(meta, style)
  return root
}

/** Turn the HTML body into the string that goes into Preview's `srcdoc`. */
export function buildPreviewDocument(source: string): string {
  return sanitizedRoot(source).outerHTML
}

// ---------------------------------------------------------------------------
// TODO 1354: in-document search of Preview (ARCHITECTURE 7.4.3)
// ---------------------------------------------------------------------------

/** The `id` of match n (1-based) in the find document. The viewer navigates the nested frame to `about:srcdoc#<id>` to show it. */
export function findMatchId(n: number): string {
  return `${FIND_ID_PREFIX}${n}`
}
/** The `id` of the empty anchor left where the last match was when the marks are removed (or when nothing matches). */
export const FIND_ANCHOR_ID = 'aios-find-anchor'
const FIND_ID_PREFIX = 'aios-find-'
/** Marker attribute of the `<mark>`s this builder inserted (the document's own `<mark>`s are left alone). */
export const FIND_MARK_ATTR = 'data-aios-find'
/**
 * Marker of the current match drawn into the document (review Y 4): a redraw that must not scroll (`scroll: false`) cannot navigate to the
 * fragment, so the current match is lit by this attribute until a fragment is the target.
 */
export const FIND_CURRENT_ATTR = 'data-aios-find-current'

/**
 * Elements whose inside is not searched in Preview. The `dom-highlight.ts` set plus elements whose content cannot hold a `<mark>` after the
 * document is serialized into `srcdoc` and parsed again (`<select>` / `<option>` drop it, MathML moves it out) and invisible ones.
 */
export const FIND_SKIP_SELECTOR =
  'button, script, style, svg, textarea, select, option, optgroup, datalist, math, noscript, template, title'

/**
 * The colors of the marks. The viewer reads them from `viewer.css` (the probe in `main.ts`), so no color is written in this file (7.4.1);
 * values that are not a plain color are replaced by system colors (`sanitizeFindColor`).
 */
export interface FindColors {
  readonly hitBackground: string
  readonly hitColor: string
  readonly currentBackground: string
}

export const FALLBACK_FIND_COLORS: FindColors = {
  hitBackground: 'Mark',
  hitColor: 'MarkText',
  currentBackground: 'Highlight'
}

/** Accept only a hex color or `rgb()` / `rgba()` with numbers (what `getComputedStyle` returns). Anything else becomes `fallback`. */
export function sanitizeFindColor(value: string, fallback: string): string {
  const v = value.trim()
  return /^#[0-9a-f]{3,8}$/i.test(v) || /^rgba?\([0-9.,\s%/]+\)$/i.test(v) ? v : fallback
}

/**
 * The style of the marks inside the nested document. `!important` so that the document's own rules for `mark` / descendants do not hide them.
 * The current match is the fragment target (`:target`), so moving between matches is a fragment navigation and needs no redraw.
 * `scroll-margin-block` puts the target about 40 % down instead of at the very top (close to the centering of the other viewers).
 */
export function findStyle(colors: FindColors): string {
  const bg = sanitizeFindColor(colors.hitBackground, FALLBACK_FIND_COLORS.hitBackground)
  const fg = sanitizeFindColor(colors.hitColor, FALLBACK_FIND_COLORS.hitColor)
  const cur = sanitizeFindColor(colors.currentBackground, FALLBACK_FIND_COLORS.currentBackground)
  const mark = `mark[${FIND_MARK_ATTR}]`
  const drawn = `body:not(:has(:target)) ${mark}[${FIND_CURRENT_ATTR}]`
  return (
    `${mark},${mark} *{background-color:${bg}!important;color:${fg}!important}` +
    `${mark}:target,${mark}:target *,${drawn},${drawn} *{background-color:${cur}!important}` +
    `${mark}[id],#${FIND_ANCHOR_ID}{scroll-margin-block:40vh}`
  )
}

export interface FindDocument {
  /** The `srcdoc` string. */
  readonly html: string
  /** The number of matches. */
  readonly count: number
  /** The start of each match in the text of the body (used as the anchor position later). */
  readonly starts: readonly number[]
  /** Whether the anchor (`FIND_ANCHOR_ID`) was placed. */
  readonly anchored: boolean
  /** The match drawn as current (1-based, clamped to the matches; 0 if none). */
  readonly current: number
}

/**
 * The Preview document with the matches of `query` (one literal term, case-insensitive, the same matching as `dom-find.ts`) wrapped in
 * `<mark data-aios-find>`. The first `<mark>` of match n has `id = findMatchId(n)`. When there is no match and `anchor` is given, an empty
 * `<span id="aios-find-anchor">` is put at that text position so the viewer can keep the view where it was. Sanitizing is exactly
 * `buildPreviewDocument`'s; the marks are added to the sanitized DOM, never to the source string. With `current`, the marks of that match
 * (clamped) also get `data-aios-find-current`, which lights it while no fragment is the target.
 */
export function buildFindDocument(
  source: string,
  request: {
    readonly query: string | null
    readonly anchor?: number | null
    readonly current?: number
    readonly colors: FindColors
  }
): FindDocument {
  const root = sanitizedRoot(source)
  const doc = root.ownerDocument
  // The document cannot borrow our ids or marker (a fragment navigation would land on its element instead).
  for (const el of Array.from(root.querySelectorAll(`[id^="${FIND_ID_PREFIX}"]`))) el.removeAttribute('id')
  for (const el of Array.from(root.querySelectorAll(`[${FIND_MARK_ATTR}], [${FIND_CURRENT_ATTR}]`))) {
    el.removeAttribute(FIND_MARK_ATTR)
    el.removeAttribute(FIND_CURRENT_ATTR)
  }
  const body = root.querySelector(':scope > body')
  const term = request.query?.trim() ?? ''
  let count = 0
  let current = 0
  let starts: readonly number[] = []
  let anchored = false
  if (body !== null) {
    if (term !== '') {
      const wrapped = wrapTextMatches(body, [term], { skip: FIND_SKIP_SELECTOR })
      wrapped.hits.forEach((marks, i) => {
        for (const mark of marks) {
          // The class from dom-highlight.ts is for viewer.css, which does not reach this document. Our own marker replaces it.
          mark.removeAttribute('class')
          mark.removeAttribute('data-search-hit')
          mark.setAttribute(FIND_MARK_ATTR, '')
        }
        marks[0]?.setAttribute('id', findMatchId(i + 1))
      })
      count = wrapped.hits.length
      starts = wrapped.starts
      if (count > 0 && request.current !== undefined) {
        current = Math.min(Math.max(request.current, 1), count)
        for (const mark of wrapped.hits[current - 1] ?? []) mark.setAttribute(FIND_CURRENT_ATTR, '')
      }
    }
    if (count === 0 && typeof request.anchor === 'number' && request.anchor >= 0) {
      const span = doc.createElement('span')
      span.id = FIND_ANCHOR_ID
      anchored = insertAtTextOffset(body, request.anchor, span, FIND_SKIP_SELECTOR)
    }
  }
  if (count > 0 || anchored) {
    const style = doc.createElement('style')
    style.textContent = findStyle(request.colors)
    root.querySelector(':scope > head')?.append(style)
  }
  return { html: root.outerHTML, count, starts, anchored, current }
}
