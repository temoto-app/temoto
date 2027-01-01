/**
 * The isolated local HTML page of the Web view (TODO 1367, ARCHITECTURE 5.2.1 "local HTML"). **Does not import electron**:
 * `register.ts` wires these decisions to the real session (`protocol.handle`, `webRequest.onBeforeRequest`) and tests call them directly.
 *
 * The line drawn (every decision refuses by default):
 *
 * - **Who may open one**: only the HTML viewer's heading button (a bundled plugin in `OPEN_IN_WEB_VIEW_EXTENSIONS_BY_PLUGIN`, for the file
 *   the host itself is drawing). main re-validates the URI with `FsAccess.assertAllowed`, the real path's extension (`.html` / `.htm`),
 *   that it is a regular file and its size (`LOCAL_HTML_MAX_BYTES`) before issuing a token (`checkLocalHtmlOpen`).
 *   One exception (TODO 1575, owner decision 2027-01-01): the AI's `openFile`, for an HTML file this conversation's AI wrote itself under
 *   the conversation's working folder. main alone decides it (`agent-local-html.ts`, the same file checks: `checkLocalHtmlFile`); no
 *   argument asks for it. `openUrl` and the other tools have no way here. Such a page is held to more: see `AGENT_LOCAL_HTML_PARTITION` and
 *   `register.ts` (every request asks what the conversation is now, the HTML must still be what the AI wrote, no inner address).
 * - **What a token serves** (`resolveLocalHtmlRequest`): the HTML itself, and - only when its folder is not a broad one
 *   (`isBroadFolder`: `/`, a top-level folder, a volume root, the home folder, its ancestors and direct children such as Downloads,
 *   the temp folders, the iCloud Drive root) - files **under the same folder** whose extension is a Web resource
 *   (`LOCAL_HTML_RESOURCE_TYPES`: scripts, styles, images, fonts; not other HTML, not data). Each request is resolved again:
 *   no `..` / empty / dot-file segments, the choke point (`assertAllowed`, the exclusion rules) is passed every time **before the real path is
 *   looked up** (TODO 1475: a link to a stopped volume is refused without a touch) and again for the real path, which (symlinks resolved)
 *   must stay under the folder, and the file is opened with `O_NOFOLLOW` and checked to be a
 *   regular file within the size limit (`openForServe`).
 * - **Who may ask** (`localRequestDecision`, the session's `onBeforeRequest`): a request for `aios-local:` passes only when the
 *   requesting frame's origin is that same token's origin (or it is the view's own top-level load). An `http(s)` frame inside the page,
 *   another token's page, or anything else cannot read it - Chromium does not apply CORP to a custom scheme, so this is the check
 *   (measured with Electron 44.4.3, `docs/notes/wave114.md`). `file:` and other schemes are refused; `http(s)` / `ws(s)` / `data:` / `blob:` pass
 *   (owner decision 2026-12-02: external traffic such as a CDN is allowed).
 * - **Where the view may go** (`localNavigationDecision`): only the same document (a `#` or query change). `http(s)` / `mailto:` go to the OS
 *   browser, so the isolated session never shows (and never logs into) another site - and only right after the user's own input in the
 *   shown view (`localExternalOpenDecision`), so the page cannot open the browser by itself. Child frames are not held to this
 *   (`localGuardApplies`); their requests are checked by `localRequestDecision`.
 */
import { constants as fsConstants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { join, sep } from 'node:path'
import {
  LOCAL_HTML_PROTOCOL,
  localHtmlTokenOf,
  localHtmlUrl,
  mayOpenInWebView,
  mayOpenPathInWebView,
  type LocalHtmlRefusal
} from '@shared/local-html.js'
import { isOpenableExternally } from '@shared/open-external.js'
import { pathToUri } from '../../common/uri.js'
import { openNoFollow } from '../../common/os/open-flags.js'

/**
 * The page session. **Not `persist:`** = in memory: cookies, localStorage and the cache of the pages are gone when the app quits.
 * One session for every local page; the pages are kept apart by origin (one token = one origin) and by `localRequestDecision`.
 */
export const LOCAL_HTML_PARTITION = 'aios-local-html'

/** TODO 1575: the same for the pages the AI opened by itself, so that every request of this session can be judged as one (also in memory). */
export const AGENT_LOCAL_HTML_PARTITION = 'aios-agent-local-html'

/** Upper bound on the size of the HTML and of each resource (bytes). The example of TODO 1367 is 26 MB, almost all inline JS. */
export const LOCAL_HTML_MAX_BYTES = 64 * 1024 * 1024

/** Upper bound on the tokens of one launch. Past it the oldest is forgotten (its tab can no longer load). */
export const MAX_LOCAL_HTML_GRANTS = 500

/** The HTML itself (only the token's own file is served as a document). */
const HTML_TYPE = 'text/html; charset=utf-8'

/**
 * The resources a page may load from its own folder, by extension (lower case) -> content type. Only what a Web page needs to draw:
 * scripts, styles, images, fonts. Not HTML (no second document), not data (`.json` / `.csv` / `.txt`) and not media.
 */
export const LOCAL_HTML_RESOURCE_TYPES: ReadonlyMap<string, string> = new Map([
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['svg', 'image/svg+xml'],
  ['ico', 'image/x-icon'],
  ['bmp', 'image/bmp'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['ttf', 'font/ttf'],
  ['otf', 'font/otf']
])

/** One file the user opened: the token and what it may serve. */
export interface LocalHtmlGrant {
  readonly token: string
  /** The real path of the HTML (symlinks resolved). */
  readonly path: string
  /** The `file:` URI the user opened (shown in the address bar, given to the AI's tools instead of the token URL). */
  readonly fileUri: string
  /** The real path of its folder. */
  readonly dir: string
  /** Whether files under `dir` are served (false when the folder is a broad one). */
  readonly resources: boolean
  /** The page URL (`aios-local://<token>/<name>`). */
  readonly url: string
  /**
   * TODO 1575: the conversation whose AI opened the page by itself (`openFile`), or null for the person's button. Such a page has its own token
   * and lives in the AI pages' session, where every request is judged by what that conversation is now (`register.ts`).
   */
  readonly agentThread: string | null
}

/** The file-system part of the checks (the real one is `FsAccess` + `node:fs`; tests pass fakes). */
export interface LocalHtmlFs {
  /** `FsAccess.assertAllowed(uri, false)`: the logical path, or throws. */
  assertAllowed(uri: string): string
  /** `realpathSync.native`. Throws if missing. */
  realpath(path: string): string
  /** `lstatSync` of a real path. */
  lstat(path: string): { isFile(): boolean; readonly size: number }
}

export interface LocalHtmlOpenDeps extends LocalHtmlFs {
  /** Whether `pluginId` is a bundled plugin (asks PluginHost again). */
  isBundledPlugin(pluginId: string): boolean
}

/** The extension (lower case) of the last segment of a real path. */
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf(sep) + 1)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

function parentOf(path: string): string {
  const cut = path.lastIndexOf(sep)
  return cut <= 0 ? sep : path.slice(0, cut)
}

/**
 * The checks before a token is issued (the `web.openLocal` IPC). The order: the table (plugin and the URI's extension) and that the
 * plugin is bundled -> the choke point -> the real path (symlinks resolved) and its extension -> a regular file -> the size.
 */
export function checkLocalHtmlOpen(
  deps: LocalHtmlOpenDeps,
  uri: unknown,
  pluginId: unknown
): { readonly ok: true; readonly path: string; readonly fileUri: string } | { readonly ok: false; readonly reason: LocalHtmlRefusal } {
  if (typeof uri !== 'string' || typeof pluginId !== 'string') return { ok: false, reason: 'not-allowed' }
  if (!mayOpenInWebView(pluginId, uri) || !deps.isBundledPlugin(pluginId)) return { ok: false, reason: 'not-allowed' }
  return checkLocalHtmlFile(deps, uri, pluginId)
}

/**
 * The checks of the file itself, shared by the button (`checkLocalHtmlOpen`) and the AI's `openFile` (`decideAgentLocalHtml`): the URI's
 * extension -> the choke point -> the real path and its extension -> a regular file -> the size.
 */
export function checkLocalHtmlFile(
  deps: LocalHtmlFs,
  uri: string,
  pluginId: string
): { readonly ok: true; readonly path: string; readonly fileUri: string } | { readonly ok: false; readonly reason: LocalHtmlRefusal } {
  if (!mayOpenInWebView(pluginId, uri)) return { ok: false, reason: 'not-allowed' }
  let logical: string
  try {
    logical = deps.assertAllowed(uri)
  } catch {
    return { ok: false, reason: 'not-allowed' }
  }
  let real: string
  try {
    real = deps.realpath(logical)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (!mayOpenPathInWebView(pluginId, real)) return { ok: false, reason: 'not-html' }
  let stats: { isFile(): boolean; readonly size: number }
  try {
    stats = deps.lstat(real)
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (!stats.isFile()) return { ok: false, reason: 'not-file' }
  if (stats.size > LOCAL_HTML_MAX_BYTES) return { ok: false, reason: 'too-large' }
  return { ok: true, path: real, fileUri: pathToUri(logical) }
}

/**
 * Whether a folder is too broad to serve its contents (only the HTML itself is served then). `homes` is the home folder and its real
 * path; `extra` are other broad folders (the real temp folder).
 */
export function isBroadFolder(dir: string, homes: readonly string[], extra: readonly string[] = []): boolean {
  const clean = dir.length > 1 && dir.endsWith(sep) ? dir.slice(0, -1) : dir
  const parts = clean.split(sep).filter((part) => part !== '')
  if (parts.length <= 1) return true // `/`, `/tmp`, `/Users`, `/Volumes`, `/private`, ...
  if (parts[0] === 'Volumes' && parts.length === 2) return true // a volume's root
  const temps = ['/private/tmp', '/private/var/tmp', '/var/tmp', '/private/var/folders', '/var/folders']
  if (temps.includes(clean)) return true
  for (const broad of extra) if (broad !== '' && clean === stripSep(broad)) return true
  for (const raw of homes) {
    const home = stripSep(raw)
    if (home === '') continue
    if (clean === home || home.startsWith(clean + sep)) return true // the home folder and its ancestors
    if (parentOf(clean) === home) return true // Desktop, Documents, Downloads, ...
    if (clean === join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')) return true
  }
  return false
}

function stripSep(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path
}

/** The tokens of this launch (token -> the file). main only; nothing is persisted. */
export class LocalHtmlGrants {
  private readonly byToken = new Map<string, LocalHtmlGrant>()
  private readonly byPath = new Map<string, string>()

  constructor(
    private readonly deps: {
      /** 32 lower-case hex characters (`randomBytes(16).toString('hex')`). */
      readonly newToken: () => string
      /** Whether files under this folder may be served (`!isBroadFolder(...)`). */
      readonly servesFolder: (dir: string) => boolean
      readonly max?: number
    }
  ) {}

  /**
   * The grant of a checked file (`checkLocalHtmlOpen`, or `decideAgentLocalHtml` with `agentThread`). The same real path opened by the same
   * side gets the same token again (one tab, one origin); the person's page and each conversation's own page never share one.
   */
  issue(path: string, fileUri: string, agentThread: string | null = null): LocalHtmlGrant {
    const key = `${agentThread ?? ''}\0${path}`
    const known = this.byPath.get(key)
    const existing = known === undefined ? undefined : this.byToken.get(known)
    if (existing !== undefined) {
      // Most recently used goes last (the oldest is forgotten first).
      this.byToken.delete(existing.token)
      // The name it was opened by this time: the earlier one (a symlink) may be gone.
      const renewed = { ...existing, fileUri }
      this.byToken.set(existing.token, renewed)
      return renewed
    }
    let token = this.deps.newToken()
    while (this.byToken.has(token)) token = this.deps.newToken()
    const dir = parentOf(path)
    const name = path.slice(path.lastIndexOf(sep) + 1)
    const grant: LocalHtmlGrant = {
      token,
      path,
      fileUri,
      dir,
      resources: this.deps.servesFolder(dir),
      url: localHtmlUrl(token, name),
      agentThread
    }
    this.byToken.set(token, grant)
    this.byPath.set(key, token)
    const max = this.deps.max ?? MAX_LOCAL_HTML_GRANTS
    for (const [oldToken, old] of this.byToken) {
      if (this.byToken.size <= max) break
      this.byToken.delete(oldToken)
      this.byPath.delete(`${old.agentThread ?? ''}\0${old.path}`)
    }
    return grant
  }

  /** The grant of a token (null if this launch did not issue it). */
  get(token: string | null): LocalHtmlGrant | null {
    return token === null ? null : (this.byToken.get(token) ?? null)
  }

  /** The grant of a page URL (null if it is not one main issued). */
  forUrl(url: unknown): LocalHtmlGrant | null {
    return this.get(localHtmlTokenOf(url))
  }
}

/** Where a request for `aios-local:` goes: a real file to stream, or a status. */
export type LocalHtmlTarget =
  | { readonly ok: true; readonly path: string; readonly contentType: string }
  | { readonly ok: false; readonly status: 400 | 403 | 404 }

/** The path of the entry document in a page URL (`/<encoded name>`). */
function entryPathname(grant: LocalHtmlGrant): string {
  return new URL(grant.url).pathname
}

/**
 * Resolves one request for `aios-local://<token>/<path>` to a file (the protocol handler). The query and fragment are ignored. The HTML
 * itself is re-checked (choke point; still the same real file). A resource is served only under the folder (see the file comment).
 */
export function resolveLocalHtmlRequest(grant: LocalHtmlGrant | null, url: string, fs: LocalHtmlFs): LocalHtmlTarget {
  if (grant === null) return { ok: false, status: 404 }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, status: 400 }
  }
  if (parsed.protocol !== LOCAL_HTML_PROTOCOL || parsed.hostname !== grant.token) return { ok: false, status: 404 }
  if (parsed.pathname === entryPathname(grant)) {
    try {
      const logical = fs.assertAllowed(grant.fileUri)
      // The name that was opened must still be the same real file (it was not swapped for a link to another file).
      if (fs.realpath(logical) !== grant.path) return { ok: false, status: 403 }
    } catch {
      return { ok: false, status: 403 }
    }
    return { ok: true, path: grant.path, contentType: HTML_TYPE }
  }
  if (!grant.resources) return { ok: false, status: 404 }
  const segments: string[] = []
  for (const raw of parsed.pathname.split('/').slice(1)) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return { ok: false, status: 400 }
    }
    if (segment === '' || segment.startsWith('.') || /[/\\\0]/.test(segment)) return { ok: false, status: 404 }
    segments.push(segment)
  }
  if (segments.length === 0) return { ok: false, status: 404 }
  const type = LOCAL_HTML_RESOURCE_TYPES.get(extensionOf(segments[segments.length - 1] ?? ''))
  if (type === undefined) return { ok: false, status: 404 }
  let logical: string
  try {
    logical = fs.assertAllowed(pathToUri(join(grant.dir, ...segments)))
  } catch {
    return { ok: false, status: 403 }
  }
  let real: string
  try {
    real = fs.realpath(logical)
  } catch {
    return { ok: false, status: 404 }
  }
  // Symlinks are resolved: the real file must still be under the folder and still have a resource extension.
  if (!real.startsWith(grant.dir === sep ? sep : grant.dir + sep)) return { ok: false, status: 403 }
  const realType = LOCAL_HTML_RESOURCE_TYPES.get(extensionOf(real))
  if (realType === undefined) return { ok: false, status: 403 }
  try {
    fs.assertAllowed(pathToUri(real))
  } catch {
    return { ok: false, status: 403 }
  }
  return { ok: true, path: real, contentType: realType }
}

/** An opened file ready to stream. The caller closes `handle` (the stream does when it ends). */
export interface ServedFile {
  readonly handle: FileHandle
  readonly size: number
}

/**
 * Opens a resolved file for streaming without following a final symlink (`openNoFollow`) and checks it is a regular file within the
 * limit. Async (the 26 MB HTML is streamed, never read whole on main's thread). Throws with `status` 403 / 404 / 413.
 */
export async function openForServe(path: string, max: number = LOCAL_HTML_MAX_BYTES): Promise<ServedFile> {
  let handle: FileHandle
  try {
    // No final symlink, and `O_NONBLOCK` so a FIFO cannot hang the open (the OS gate, TODO 1238).
    handle = await openNoFollow(path, fsConstants.O_RDONLY)
  } catch {
    throw Object.assign(new Error('cannot open'), { status: 404 })
  }
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) throw Object.assign(new Error('not a regular file'), { status: 403 })
    if (stats.size > max) throw Object.assign(new Error('too large'), { status: 413 })
    return { handle, size: stats.size }
  } catch (err) {
    await handle.close().catch(() => undefined)
    throw err
  }
}

/**
 * TODO 1575: the whole of a resolved file, for the AI's own pages: what is checked is exactly what is served, and nothing written to the file
 * afterwards can follow through an open stream. Throws like `openForServe`.
 */
export async function readServed(path: string, max: number = LOCAL_HTML_MAX_BYTES): Promise<Uint8Array<ArrayBuffer>> {
  const { handle, size } = await openForServe(path, max)
  try {
    const bytes = new Uint8Array(size)
    let length = 0
    while (length < size) {
      const { bytesRead } = await handle.read(bytes, length, size - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return bytes.subarray(0, length)
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** The facts of one request the session's `onBeforeRequest` sees. */
export interface LocalRequestFacts {
  readonly url: string
  /** electron's `resourceType` (`mainFrame`, `subFrame`, `script`, `xhr`, ...). */
  readonly resourceType: string
  /** The origin of the requesting frame (`details.frame.origin`), null if unknown. */
  readonly frameOrigin: string | null
  /** The token of the view that made the request (the view main loaded it into), null if the view is not a local page. */
  readonly viewToken: string | null
}

/** Schemes a local page may reach besides its own (owner decision 2026-12-02: external traffic passes). */
const OUTSIDE_SCHEMES: readonly string[] = ['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:']

/** Whether one request of the local session may go (see the file comment). */
export function localRequestDecision(facts: LocalRequestFacts): 'allow' | 'cancel' {
  let parsed: URL
  try {
    parsed = new URL(facts.url)
  } catch {
    return 'cancel'
  }
  if (parsed.protocol === LOCAL_HTML_PROTOCOL) {
    const token = localHtmlTokenOf(facts.url)
    if (token === null || facts.viewToken === null || token !== facts.viewToken) return 'cancel'
    if (facts.resourceType === 'mainFrame') return 'allow'
    return facts.frameOrigin === `${LOCAL_HTML_PROTOCOL}//${token}` ? 'allow' : 'cancel'
  }
  return OUTSIDE_SCHEMES.includes(parsed.protocol) ? 'allow' : 'cancel'
}

/**
 * Where the main frame of a local page may navigate (`will-navigate` / `will-redirect` / a new window). `entryUrl` is the URL main loaded.
 * The same document (another `#` or query) stays; `http(s)` / `mailto:` go to the OS browser; everything else is stopped.
 */
export function localNavigationDecision(entryUrl: string, url: unknown): 'allow' | 'external' | 'deny' {
  if (typeof url === 'string') {
    try {
      const target = new URL(url)
      const entry = new URL(entryUrl)
      if (target.protocol === entry.protocol && target.host === entry.host && target.pathname === entry.pathname) return 'allow'
    } catch {
      return 'deny'
    }
  }
  return isOpenableExternally(url) ? 'external' : 'deny'
}

/**
 * Whether a navigation guard applies to this event of a local page (review of TODO 1367). Only the **main frame** is held to
 * `localNavigationDecision`: a child frame (an `http(s)` iframe the page embeds, and its redirects) is not the page's destination - every
 * request it makes is already checked by `localRequestDecision` in the session (redirects included) - so it is let through instead of being
 * cancelled and handed to the OS browser. An event without the flag (an old electron shape) is treated as the main frame.
 */
export function localGuardApplies(isMainFrame: unknown): boolean {
  return isMainFrame !== false
}

/**
 * How long a user input on a local page lets it hand one URL to the OS browser / mail client (review of TODO 1367). Electron's
 * `will-navigate` / `will-redirect` / `setWindowOpenHandler` carry no user-gesture flag (checked in Electron 44.4.3's typings), so the host
 * records the view's own input events (`input-event`) and treats the next few seconds as the gesture - Chromium's transient user
 * activation also lasts 5 seconds. One activation is used up by one external open.
 */
export const LOCAL_EXTERNAL_ACTIVATION_MS = 5_000

/** The input events that count as a user gesture (the ones Chromium's user activation counts: a press, a key, a tap). */
const ACTIVATION_INPUTS: ReadonlySet<string> = new Set(['mouseDown', 'rawKeyDown', 'keyDown', 'touchEnd', 'gestureTap'])

/** Whether an electron `InputEvent` (the view's `input-event`) is a user gesture. Escape does not count (as in Chromium). */
export function isActivationInput(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  const { type, key } = input as { type?: unknown; key?: unknown }
  return typeof type === 'string' && ACTIVATION_INPUTS.has(type) && key !== 'Escape'
}

/**
 * Whether a local page may hand an `external` URL (`localNavigationDecision`) to the OS now (review of TODO 1367). A downloaded, untrusted
 * HTML file must not open the browser by itself (`setInterval` + `location.href`, a meta refresh, `window.open`: the navigation is cancelled,
 * so the page lives on and could repeat it forever). It is opened only when
 * - the view is the one the user is looking at (`shown`: the window's shown tab with the pane on screen; never a hidden tab or a background
 *   view the AI reads with `getOpenUrlText`), and
 * - the user pressed / typed / tapped in that view within `LOCAL_EXTERNAL_ACTIVATION_MS` and that activation has not been used yet.
 * Anything else is refused (`hidden` / `no-gesture`) and the caller logs it.
 */
export function localExternalOpenDecision(input: {
  readonly shown: boolean
  /** The time of the view's last unused activation (`isActivationInput`), or null. */
  readonly activatedAt: number | null
  readonly now: number
}): 'open' | 'hidden' | 'no-gesture' {
  if (!input.shown) return 'hidden'
  if (input.activatedAt === null) return 'no-gesture'
  const age = input.now - input.activatedAt
  return age >= 0 && age <= LOCAL_EXTERNAL_ACTIVATION_MS ? 'open' : 'no-gesture'
}
