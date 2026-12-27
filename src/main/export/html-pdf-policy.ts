/**
 * What the HTML of the gateway's `htmlToPdf` may load (TODO 1523, ARCHITECTURE.md 7.6.11). **Pure functions only**: nothing here touches a file.
 *
 * The HTML was written by the AI and may carry text taken from outside, so it is not trusted. Two exits have to stay shut: the network (a URL can
 * carry a secret out) and files outside the folder of the HTML (they would be copied into the PDF). Everything here lists what passes; whatever is
 * not listed is refused.
 *
 *   1. `neutralizeHtml` + the response headers of the document: what never reaches the request filter. A `<link rel=dns-prefetch>` resolves its
 *      host without any request (measured: neither the request filter, a CSP, a dead proxy nor offline emulation stops it), also inside an
 *      `<iframe srcdoc>` whose markup is entity-encoded. Hence no `<link>` but a plain stylesheet, and no embedded document of any kind.
 *   2. `judgeRequest`: the request filter. The document once, and images / stylesheets / fonts that are `data:` or a file under the folder.
 *   3. `HtmlPdfAssets` (`html-to-pdf.ts`) then judges the real file behind the path (links followed) and reads it itself.
 */
import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sniffEmbeddableImage } from '../paste/temp-image.js'

export type AssetKind = 'image' | 'stylesheet' | 'font'

const ASSET_EXTENSIONS: Readonly<Record<string, AssetKind>> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.svg': 'image',
  '.bmp': 'image',
  '.avif': 'image',
  '.css': 'stylesheet',
  '.woff2': 'font',
  '.woff': 'font',
  '.ttf': 'font',
  '.otf': 'font'
}

/** By the extension of a path. null = not something a PDF may contain. */
export function assetKindOf(path: string): AssetKind | null {
  const ext = extname(path).toLowerCase()
  return Object.hasOwn(ASSET_EXTENSIONS, ext) ? (ASSET_EXTENSIONS[ext] ?? null) : null
}

export function isHtmlPath(path: string): boolean {
  const ext = extname(path).toLowerCase()
  return ext === '.html' || ext === '.htm'
}

export function isPdfPath(path: string): boolean {
  return extname(path).toLowerCase() === '.pdf'
}

/** The absolute path a `file:` URL names, or null (another scheme, a host, an encoded slash, NUL, anything unreadable). */
export function localPathOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:' || parsed.hostname !== '' || parsed.username !== '' || parsed.password !== '') return null
    const path = fileURLToPath(parsed)
    return path.includes('\0') || resolve(path) !== path ? null : path
  } catch {
    return null
  }
}

/** Strictly under `folder`, by string. Case-sensitive: a different spelling is refused, not guessed. */
export function isUnderFolder(path: string, folder: string): boolean {
  return path.startsWith(folder.endsWith('/') ? folder : `${folder}/`)
}

const DATA_PREFIXES: Readonly<Record<AssetKind, RegExp>> = {
  image: /^data:image\//i,
  stylesheet: /^data:text\/css[;,]/i,
  font: /^data:(?:font\/|application\/(?:x-)?font-|application\/vnd\.ms-opentype[;,])/i
}

/** The resource types of the request filter that are an asset. Frames, objects, media, scripts, pings and `other` have no entry. */
const REQUEST_KINDS: Readonly<Record<string, AssetKind>> = { image: 'image', stylesheet: 'stylesheet', font: 'font' }

export interface JudgedDocument {
  /** The path of the document as it is loaded (the real one). */
  readonly path: string
  /** The folders whose files may be read: the real folder of the HTML, and the same folder as the AI named it. */
  readonly folders: readonly string[]
}

export type RequestVerdict =
  | { readonly kind: 'document' }
  | { readonly kind: 'data' }
  | { readonly kind: 'asset'; readonly path: string }
  | { readonly kind: 'refused' }

const REFUSED: RequestVerdict = { kind: 'refused' }

/** Judges one request by its strings. A `document` verdict is for the caller to grant once only (a reload is a navigation). */
export function judgeRequest(url: string, resourceType: string, document: JudgedDocument): RequestVerdict {
  if (resourceType === 'mainFrame') return localPathOf(url) === document.path ? { kind: 'document' } : REFUSED
  const kind = Object.hasOwn(REQUEST_KINDS, resourceType) ? REQUEST_KINDS[resourceType] : undefined
  if (kind === undefined) return REFUSED
  if (/^data:/i.test(url)) return DATA_PREFIXES[kind].test(url) ? { kind: 'data' } : REFUSED
  const path = localPathOf(url)
  if (path === null || assetKindOf(path) !== kind) return REFUSED
  return document.folders.some((folder) => isUnderFolder(path, folder)) ? { kind: 'asset', path } : REFUSED
}

/**
 * The content type of an asset, from its bytes: a file that merely has the extension of an image or a font is not served. A stylesheet has no
 * signature, so it goes as `text/css` (with `nosniff`): text that is not CSS draws nothing.
 */
export function assetContentType(kind: AssetKind, data: Uint8Array): string | null {
  if (kind === 'stylesheet') return 'text/css'
  if (kind === 'image') return sniffEmbeddableImage(data)
  const magic = Buffer.from(data.subarray(0, 4)).toString('latin1')
  if (magic === 'wOF2') return 'font/woff2'
  if (magic === 'wOFF') return 'font/woff'
  if (magic === 'OTTO') return 'font/otf'
  return magic === '\x00\x01\x00\x00' || magic === 'true' ? 'font/ttf' : null
}

/**
 * The headers of every answer. The policy is a second layer over the request filter (each alone stops the network). The prefetch header beats a
 * `<meta http-equiv=x-dns-prefetch-control content=on>`, which would resolve the host of every `<a>`.
 */
export const ANSWER_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; img-src file: data:; style-src file: data: 'unsafe-inline'; font-src file: data:; form-action 'none'; frame-ancestors 'none'",
  'x-dns-prefetch-control': 'off',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store'
}

/** Elements that embed another document. Void ones become `<meta>` (void as well), the others an unknown element, so the page around them stays whole. */
const EMBEDDERS = /<(\/?)(iframe|frameset|frame|object|embed|applet|portal|fencedframe|webview|controlledframe)(?=[\t\n\f\r />]|$)/gi
const VOID_EMBEDDERS: ReadonlySet<string> = new Set(['frame', 'embed'])
const LINK = /<link(?=[\t\n\f\r />]|$)/gi
/** One attribute in its plainest spelling. Anything else (a stray quote, `=` in a name, no blank between two) makes the tag fail `isPlainStylesheetLink`. */
const PLAIN_ATTRIBUTE = /[\t\n\f\r ]+([a-zA-Z][a-zA-Z0-9-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'`=<>]+)))?/y
const TAG_END = /[\t\n\f\r ]*\/?>/y
const MAX_LINK_ATTRIBUTES = 20

/** Whether the start tag whose name ends at `from` is `<link>` with `rel` exactly `stylesheet`, spelled so plainly that no parser can read it otherwise. */
function isPlainStylesheetLink(html: string, from: number): boolean {
  let at = from
  let rel: string | null = null
  for (let i = 0; i < MAX_LINK_ATTRIBUTES; i += 1) {
    PLAIN_ATTRIBUTE.lastIndex = at
    const match = PLAIN_ATTRIBUTE.exec(html)
    if (match === null) break
    at = PLAIN_ATTRIBUTE.lastIndex
    if ((match[1] ?? '').toLowerCase() !== 'rel') continue
    if (rel !== null) return false
    rel = (match[2] ?? match[3] ?? match[4] ?? '').toLowerCase()
  }
  TAG_END.lastIndex = at
  return rel === 'stylesheet' && TAG_END.test(html)
}

/**
 * Takes out what reaches outside without a request that could be refused (see the top). With no JavaScript every element comes from a literal `<name`
 * in the source, so each occurrence is rewritten wherever it stands (a comment and an attribute value too: harmless there). `removed` is for the answer to the AI.
 */
export function neutralizeHtml(html: string): { readonly html: string; readonly removed: readonly string[] } {
  const removed = new Set<string>()
  const embedded = html.replace(EMBEDDERS, (_all, slash: string, raw: string) => {
    const name = raw.toLowerCase()
    if (slash === '') removed.add(name)
    return VOID_EMBEDDERS.has(name) ? `<${slash}meta` : `<${slash}x-${name}`
  })
  const out = embedded.replace(LINK, (all: string, offset: number) => {
    if (isPlainStylesheetLink(embedded, offset + all.length)) return all
    removed.add('link')
    return '<meta'
  })
  return { html: out, removed: [...removed] }
}

/**
 * The text of the HTML file. It is always handed on as UTF-8 with the charset in the header, so what `neutralizeHtml` read is what the parser reads.
 * A byte order mark, then strict UTF-8, then the charset the document names near its top. null = not text.
 */
export function decodeHtml(data: Uint8Array): string | null {
  const read = (label: string): string | null => {
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(data)
      return text.includes('\0') ? null : text
    } catch {
      return null
    }
  }
  if (data[0] === 0xff && data[1] === 0xfe) return read('utf-16le')
  if (data[0] === 0xfe && data[1] === 0xff) return read('utf-16be')
  const utf8 = read('utf-8')
  if (utf8 !== null) return utf8
  const head = Buffer.from(data.subarray(0, 2048)).toString('latin1')
  const named = /<meta[^>]*charset\s*=\s*(?:["']\s*)?([a-zA-Z0-9_:-]+)/i.exec(head)?.[1]
  return named === undefined ? null : read(named)
}

/** The address in a console message about a load the policy blocked (`Loading the image '<url>' violates …`). */
export function blockedUrlOf(message: string): string | null {
  return /^(?:Loading|Refused to load) (?:the )?[a-z ]+ '([^']+)'/i.exec(message)?.[1] ?? null
}
