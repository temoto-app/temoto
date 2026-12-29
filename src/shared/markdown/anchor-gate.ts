/**
 * The gate for links in HTML that goes through DOMPurify (ARCHITECTURE.md 5.1 / 7.4.9).
 *
 * One rule for every place that draws a document's links: the Markdown renderer (`render.ts`) and the Word documents of `aios.office`
 * (TODO 1542). DOMPurify's default URI rule knows neither `file:` nor `thread:`, so a caller passes `ALLOWED_URI_REGEXP` (what is widened) and
 * registers `gateAnchor` and `gateOtherUris` as its `afterSanitizeAttributes` hooks (what was widened is checked again).
 *
 * This says only which `href` may stay on an element. Where a click goes is `shared/link.ts`, and main validates it again.
 */
import { EXTERNAL_PROTOCOLS } from '../open-external.js'
import { hasScheme } from '../link.js'

/** Never a link, whatever comes after it. */
export const BAD_PROTO = /^(?:javascript|vbscript|data):/i

/**
 * Schemes allowed in `href`. `file:` and `thread:` are interpreted on the ViewerPane side, and only
 * `EXTERNAL_PROTOCOLS` (`http:` / `https:` / `mailto:`) is handed to the external browser;
 * this table and main's re-validation look at the same constant (5.1 "external links").
 */
const SAFE_PROTOCOLS = [...EXTERNAL_PROTOCOLS, 'file:', 'thread:']

/**
 * DOMPurify's default URI allow rule has neither `file:` nor `thread:`, so it is widened.
 * What was widened is checked again in `gateAnchor` and `gateOtherUris`: always use the three together.
 */
export const ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto|file|thread):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$)|[^:/?#]+:\d+(?::\d+)?(?:#.*)?$)/i

/** Attributes DOMPurify never reads as a URI (its own `URI_SAFE_ATTRIBUTES`): `title="file: notes"` is text. */
const TEXT_ATTRS = new Set(['alt', 'class', 'for', 'id', 'label', 'name', 'pattern', 'placeholder', 'role', 'summary', 'title', 'value', 'style', 'xmlns'])
/** What `ALLOWED_URI_REGEXP` lets through on top of DOMPurify's default: `file:`, `thread:` and `name:42`. */
const WIDENED = /^(?:(?:file|thread):|[a-z][^:/?#]*:\d+(?::\d+)?(?:#.*)?$)/i

/**
 * `ALLOWED_URI_REGEXP` applies to every URI attribute, but it was widened only for the `href` of a link. Everything else goes back to DOMPurify's
 * default here (an `<img src="file:…">` would be read by the page itself, not opened by a click). With `localImages` the `src` of an `<img>` may
 * stay `file:`: the Markdown renderer's callers never load it, they resolve it through main first (`markdown-images.ts`).
 */
export function gateOtherUris(node: Element, options: { readonly localImages: boolean }): void {
  for (const { name, value } of Array.from(node.attributes)) {
    if (TEXT_ATTRS.has(name) || /^(?:data|aria)-/.test(name)) continue
    if (name === 'href' && node instanceof HTMLAnchorElement) continue
    const seen = value.replace(/[\p{Cc}\s]/gu, '')
    if (!WIDENED.test(seen)) continue
    if (options.localImages && name === 'src' && node instanceof HTMLImageElement && /^file:/i.test(seen)) continue
    node.removeAttribute(name)
  }
}

/** The `afterSanitizeAttributes` hook: drops the `href` of a link that is not in the table above, and shows where an external one goes. */
export function gateAnchor(node: Element): void {
  if (!(node instanceof HTMLAnchorElement)) return
  const href = node.getAttribute('href')
  if (href === null) return
  let protocol: string | null = null
  // Browsers ignore control characters in a URL (`java<TAB>script:`), so they are not looked at here either.
  const trimmed = href.replace(/\p{Cc}/gu, '').trim()
  if (BAD_PROTO.test(trimmed)) {
    node.removeAttribute('href')
  } else if (!hasScheme(trimmed)) {
    // Relative (`memory/x.md`, `src/a.ts:42`) and the `name.extension:line` form (`README.md:42`, item 280-1).
    // `new URL('note.txt:2', 'file:///')` reads `note.txt:` as a scheme, so it is not let through; it is kept as "no scheme"
    // by the same decision as `linkAction` / `hasScheme` on the click side (main's `fs.resolveLink` does the opening).
  } else {
    try {
      const url = new URL(href, 'file:///')
      if (SAFE_PROTOCOLS.includes(url.protocol)) protocol = url.protocol
      else node.removeAttribute('href')
    } catch {
      node.removeAttribute('href')
    }
  }
  // An external link is handed to main by the host on click, and main re-validates it and passes it to the OS browser
  // (5.1 "external links"). `rel` is insurance in case `target` is added; DOMPurify's default
  // allowed attributes include `rel` / `title` (test/markdown.test.ts checks this).
  node.setAttribute('rel', 'noopener noreferrer')
  // It is an outward action, so the href is shown in `title` so the destination is visible before clicking.
  // The Markdown title (`[x](url "title")`) is overwritten: if the author could decide both the displayed text and the title,
  // the destination could be disguised.
  if (protocol !== null && EXTERNAL_PROTOCOLS.includes(protocol)) {
    node.setAttribute('title', href)
  }
}
