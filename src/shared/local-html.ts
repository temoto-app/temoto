/**
 * A local HTML file shown in the ViewerPane's Web view, isolated (TODO 1367, ARCHITECTURE 5.2.1 "local HTML").
 *
 * The HTML viewer (`aios.html`) Preview strips scripts and draws in a sandboxed iframe (7.4.10), so a page drawn by its scripts
 * (a Plotly export) is blank there. Its heading has a button that opens the same file in the Web view instead, where the scripts run.
 * What is shared by main and the renderer lives here (no DOM, no Node):
 *
 * - **The page URL is `aios-local://<token>/<file name>`.** main issues the token (128 random bits) for one file the user asked for
 *   and keeps token -> real path to itself (`src/main/web/local-html.ts`). Neither the renderer nor the page can name a path; the URL
 *   only carries the token and the file name (for the label). Tokens live for one launch.
 * - The scheme is served **only in its own in-memory session** (not `persist:aios-web`, not the app's), so a normal Web page cannot
 *   even resolve it.
 * - Which viewer may offer the button (`OPEN_IN_WEB_VIEW_EXTENSIONS_BY_PLUGIN`) and the host's check of the offer (`acceptWebViewOffer`).
 */

/** The scheme of an isolated local HTML page (without the colon). */
export const LOCAL_HTML_SCHEME = 'aios-local'
/** The same with the colon (as `URL.protocol` reports it). */
export const LOCAL_HTML_PROTOCOL = `${LOCAL_HTML_SCHEME}:`

/** The token is 32 lower-case hex characters (128 bits). It is the URL's host. */
const TOKEN_PATTERN = /^[0-9a-f]{32}$/

/** Upper bound on the URL length handled (a file name is at most 255 bytes; percent-encoding triples it). */
export const MAX_LOCAL_HTML_URL_LENGTH = 4096

/** What is written to logs instead of the host of a local page (the token is a capability; it is not logged). */
export const LOCAL_HTML_LOG_HOST = 'local-html'

/** The token of a local page URL, or null when `url` is not one (shape only; main checks that it issued it). */
export function localHtmlTokenOf(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_LOCAL_HTML_URL_LENGTH) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== LOCAL_HTML_PROTOCOL) return null
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null
  if (!TOKEN_PATTERN.test(parsed.hostname)) return null
  if (parsed.pathname === '' || parsed.pathname === '/') return null
  return parsed.hostname
}

/** Whether `url` has the shape of an isolated local page URL (`aios-local://<token>/<name>`). */
export function isLocalHtmlUrl(url: unknown): url is string {
  return localHtmlTokenOf(url) !== null
}

/** The URL of a local page: the token as the host and the file name as the only path segment. */
export function localHtmlUrl(token: string, fileName: string): string {
  return `${LOCAL_HTML_PROTOCOL}//${token}/${encodeURIComponent(fileName)}`
}

/** The file name a local page URL carries (its last path segment, decoded). '' if it is not a local page URL. */
export function localHtmlFileName(url: unknown): string {
  if (!isLocalHtmlUrl(url)) return ''
  try {
    const path = new URL(url).pathname
    const last = path.slice(path.lastIndexOf('/') + 1)
    return decodeURIComponent(last)
  } catch {
    return ''
  }
}

/**
 * Which bundled viewer may offer "open in the Web view", and for which extensions (lower case, no dot). Only `aios.html` for
 * `.html` / `.htm` (owner decision 2026-12-02). main checks the same table again and asks PluginHost whether the plugin is bundled.
 */
export const OPEN_IN_WEB_VIEW_EXTENSIONS_BY_PLUGIN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['aios.html', new Set(['html', 'htm'])]
])

/** The extension (lower case) of the last segment of a path or `file:` URI, ignoring nothing after it (`#` / `?` are part of a path). */
function extensionOfLast(value: string): string {
  const name = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

/** Whether `pluginId` may offer / ask to open `uri` (a `file:` URI) in the Web view. */
export function mayOpenInWebView(pluginId: unknown, uri: unknown): boolean {
  if (typeof pluginId !== 'string' || typeof uri !== 'string' || !uri.startsWith('file://')) return false
  if (uri.includes('?') || uri.includes('#')) return false
  return OPEN_IN_WEB_VIEW_EXTENSIONS_BY_PLUGIN.get(pluginId)?.has(extensionOfLast(uri)) ?? false
}

/** Whether a real path (after the choke point and symlink resolution) has an extension the table allows for `pluginId`. */
export function mayOpenPathInWebView(pluginId: unknown, path: unknown): boolean {
  if (typeof pluginId !== 'string' || typeof path !== 'string') return false
  return OPEN_IN_WEB_VIEW_EXTENSIONS_BY_PLUGIN.get(pluginId)?.has(extensionOfLast(path)) ?? false
}

/**
 * The host's check of a viewer's `web-view-offer` (ViewerPane). The offer only says "the file I am drawing can be opened in the Web view";
 * it carries no path the host would use - on click the host sends **its own** displayed URI (`drawnUri`). Returns the URI the offer is for,
 * or null (dropped) when it is not about the drawn file, the viewer is not in the table, or `available` is not true.
 */
export function acceptWebViewOffer(
  message: { readonly uri?: unknown; readonly available?: unknown },
  drawnUri: string | null,
  pluginId: string
): string | null {
  if (drawnUri === null || message.uri !== drawnUri || message.available !== true) return null
  return mayOpenInWebView(pluginId, drawnUri) ? drawnUri : null
}

/** Why main refused to open a local HTML file in the Web view (the renderer picks the wording). */
export type LocalHtmlRefusal = 'not-allowed' | 'not-html' | 'not-file' | 'too-large' | 'missing'

/** The answer of `web.openLocal`. */
export type LocalHtmlOpenResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: LocalHtmlRefusal }
