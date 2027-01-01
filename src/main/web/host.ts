/**
 * The owner, one per window, of the ViewerPane's web view (TODO 400, ARCHITECTURE 5.2.1).
 *
 * The page is drawn in a `WebContentsView` that main owns, layered over the renderer's (ViewerPane's) rectangle. **Does not
 * import electron** — the real view is made by `register.ts` and passed in via `createView`, and tests pass a fake
 * (`test/web-view.test.ts`). What this file decides:
 *
 *   - What may be loaded: both `load` and navigation inside the page (`will-navigate` / `will-redirect`) allow
 *     only `isWebViewerUrl` (`http:` / `https:`). `mailto:` goes to the OS mail client; everything else is stopped.
 *   - New windows: `setWindowOpenHandler` **always denies**. A plain `target=_blank` opens in the same view, and
 *     Cmd / shift (and `window.open` windows) open in the OS browser.
 *   - TODO 1376 (15): every hand-off to the OS (an external scheme, `window.open`, a download) goes through `openGatedExternal`: only for
 *     the shown view, right after the user's own input in it, one per input. The TODO 857 login hand-off is the one exception.
 *   - History: page navigation is reported to the renderer as `navigated`, and the renderer makes it one step of the viewer's history (TODO 369).
 *     The page side's `navigationHistory` is not used (the default of TODO 411).
 *   - Keys: when the page has focus nothing reaches the renderer's keydown, so `before-input-event` matches the key against the table
 *     the renderer passed and sends it back.
 *   - TODO 530: views are **per tab**, and the most recent `WEB_LIVE_VIEWS` are kept alive and hidden in an LRU. If `load` is
 *     given a tab id and that tab's view is alive and showing the same URL, it is just swapped in without reloading
 *     (scroll, input, and SPA state remain). "The same URL" is compared not with the settled `getURL()` but with the URL last
 *     pointed at that view (`target`, TODO 599) — so that when the previous URL is requested of a view that is loading, the load in progress
 *     is not committed as it is. Views of older tabs are closed and reloaded the next time they are shown.
 *     Notifications to the renderer (`send`) are only for the view being shown, and the tab-badge notifications (`onNavigated` /
 *     `onTitle` / `onFavicon` / `onFailed`) are passed with that tab's id even for hidden views.
 *   - TODO 580: when the pane goes away (switched to a file, etc.), the views are hidden and kept alive (`hide`), and closed if not
 *     returned to within `WEB_HIDDEN_VIEWS_TTL_MS` (10 minutes). The X that closed them all at once went away in TODO 1326.
 *   - TODO 1221: fullscreen of the Web content (a fullscreen the page asked for / Ctrl+Cmd+F). Make the window fullscreen and spread the view over the whole window,
 *     and on exit restore the window and the view's rectangle. **The worst case is failing to exit and leaving the view over the whole window**, so
 *     it exits on any of: the shown view changes, the pane is hidden / closed, a cover appears, the view crashes, or the window's fullscreen is undone from outside.
 *   - TODO 1370: which page is the window's current page (`currentPageId` / `isPageVisible`) for the microphone / camera decision
 *     (`media-permissions.ts`), and a call (`onCurrentPageChanged`) whenever that changes.
 *   - TODO 1367: a tab may instead show an **isolated local HTML page** (`aios-local://<token>/<name>`, `local-html.ts`). Only a URL main
 *     issued passes (`isLocalPage`); its view is made in the local session (`createView({ url })`) and is never reused for a Web page or
 *     another file (the kind is checked on every `load`). Its main frame stays on that one document (`localNavigationDecision`):
 *     `http(s)` / `mailto:` go to the OS browser, and new windows are never made in it.
 *   - TODO 1427 item 10: the page's scroll is its display position (`page-position.ts`, ARCHITECTURE 5.3.2). It is read after the person's input
 *     settles and before the page is left, sent as `position`, and a `restorePosition` scrolls the shown view only on the same URL.
 *
 * It holds and keeps no body text (constraints 9 / 10). Logs go only as far as the host name (5.1.1).
 */
import { isEmbedRefusedLogin, isLoginPageUrl, isOpenableExternally, isWebViewerUrl } from '@shared/open-external.js'
import {
  isFullscreenExitKey,
  matchWebShortcut,
  sanitizeWebShortcuts,
  toViewBounds,
  webHostOf,
  webShortcutFocusesRendererInput,
  windowOpenDecision,
  type WebFullscreenMode,
  type WebNavigationDecision,
  type WebViewEvent,
  type WebViewInput,
  type WebViewShortcut
} from '@shared/web-view.js'
import { isLocalHtmlUrl, localHtmlTokenOf } from '@shared/local-html.js'
import { log } from '../../common/logger.js'
import { LOCAL_EXTERNAL_ACTIVATION_MS, isActivationInput, localExternalOpenDecision, localGuardApplies, localNavigationDecision } from './local-html.js'
import {
  PAGE_LOAD_WAIT_MS,
  PAGE_SETTLE_INTERVAL_MS,
  PAGE_SETTLE_PROBES,
  PAGE_TEXT_PROBE,
  PAGE_TEXT_SCRIPT,
  looksLikeLoginPage,
  PAGE_TEXT_WORLD_ID,
  parsePageText,
  type TabTextOutcome
} from './page-text.js'
import {
  DialogFlood,
  asksPerson,
  autoAnswer,
  pageDialogTypeOf,
  sanitizeDialogMessage,
  type PageDialogAudience
} from './page-dialog.js'
import { agentScrollScript, parseScrollResult, type AgentScrollOutcome, type DebuggerLike } from './agent-snapshot.js'
import {
  PAGE_POSITION_SCRIPT,
  WEB_POSITION_REPORT_MS,
  WEB_RESTORE_RETRY_MS,
  WEB_RESTORE_WAIT_MS,
  mayScrollPage,
  pageScrollScript,
  parsePagePosition
} from './page-position.js'
import type { ViewerScrollPosition } from '@shared/plugin.js'
import { acceptViewerPosition } from '@shared/viewer-position.js'

/** The part of electron's `WebContents` that is used here. */
export interface WebContentsLike {
  /** TODO 1370: electron's `webContents.id` (which view a permission request came from). Absent in old test fakes. */
  readonly id?: number
  loadURL(url: string): Promise<void>
  getURL(): string
  reload(): void
  stop(): void
  focus(): void
  isDestroyed(): boolean
  close(): void
  /** TODO 530: "loading" when a view is swapped in. If absent, treated as false (a test fake). */
  isLoading?(): boolean
  findInPage(text: string, options: { forward: boolean; findNext: boolean }): number
  stopFindInPage(action: 'clearSelection' | 'keepSelection' | 'activateSelection'): void
  capturePage(): Promise<{ isEmpty(): boolean; toJPEG(quality: number): Uint8Array }>
  setWindowOpenHandler(
    handler: (details: { url: string; disposition: string; referrer?: { url?: string } }) => { action: 'deny' }
  ): void
  on(event: string, listener: (...args: never[]) => void): unknown
  /**
   * TODO 1052: run the app's fixed JS (`page-text.ts`) in an isolated world. If absent the body cannot be read (a test fake from TODO 400).
   */
  executeJavaScriptInIsolatedWorld?(worldId: number, scripts: { code: string }[], userGesture?: boolean): Promise<unknown>
  /** TODO 1327: silence the page while the window's viewer is not on screen. If absent (a test fake), nothing is muted. */
  setAudioMuted?(muted: boolean): void
  /** TODO 1327: whether the page holds the keyboard focus (so hiding it hands the focus back). If absent, treated as false. */
  isFocused?(): boolean
  /** TODO 1388: the page's debugger (already attached by the chrome shim). Only `AgentCdp` sends to it for the AI. Absent in test fakes. */
  readonly debugger?: DebuggerLike
  /** TODO 1388: the view's own history (`browserNavigate` back / forward). Absent in test fakes. */
  readonly navigationHistory?: NavigationHistoryLike
}

/** TODO 1388: the part of electron's `webContents.navigationHistory` used for the AI's back / forward. */
export interface NavigationHistoryLike {
  canGoBack(): boolean
  canGoForward(): boolean
  getActiveIndex(): number
  getEntryAtIndex(index: number): { readonly url?: string } | null | undefined
  goBack(): void
  goForward(): void
}

/** TODO 1388: the outcome of the AI's back / forward / reload in its tab. */
export type AgentNavigateOutcome =
  | { readonly ok: true; readonly url: string; readonly loading: boolean; readonly failed: boolean }
  | { readonly ok: false; readonly reason: 'not-shown' | 'no-history' | 'not-web' | 'changed' }

/** TODO 1388 (review): the URL back / forward / reload of `contents` would load (reload: the page's own URL). Undefined if none. */
function historyTargetOf(contents: WebContentsLike, action: 'back' | 'forward' | 'reload'): string | undefined {
  if (action === 'reload') return contents.getURL()
  const history = contents.navigationHistory
  if (history === undefined) return undefined
  const can = action === 'back' ? history.canGoBack() : history.canGoForward()
  if (!can) return undefined
  return history.getEntryAtIndex(history.getActiveIndex() + (action === 'back' ? -1 : 1))?.url
}

/** TODO 1388: how long a person's input after the AI's own input finished is still counted as the AI's (spike 45 (a): ≤ 0.1 ms late). */
export const AGENT_INPUT_GRACE_MS = 50

/** TODO 1404: the page dialog the person is being asked about. `dest` (beforeunload) is the navigation the page held back. */
interface PendingPageDialog {
  readonly id: string
  readonly type: 'alert' | 'confirm' | 'beforeunload'
  readonly kind: 'cdp' | 'unload'
  readonly dest?: string
  /** TODO 1569 (15): `dest` is where the page itself was going (`pageMove`), not a load of this host. */
  readonly byPage?: boolean
  /** TODO 1569 (15): the page refused a move of its own, so a load of this host may still be on its way ("Stay" does not end that one). */
  readonly moveHeld?: boolean
  /** TODO 1569 (14): the load held back is the person's own (`userNavigation`), so "Leave" goes on with it as theirs. */
  readonly byPerson?: boolean
  /** TODO 1564: `loadSeq` of the view when the page held the load back (a later load is not undone by "Stay"). */
  readonly seq?: number
}

/** TODO 1564 / 1567: what stands in a view instead of a page: the error page of a failed load, or a crashed page. */
interface BrokenPage {
  /** The view's address then: what the tab shows and "Reload" is about. Undefined: there was none (it crashed with nothing shown yet). */
  url: string | undefined
  readonly event: Extract<WebViewEvent, { kind: 'failed' | 'gone' }>
  /** Whether the renderer has the band for it now (it takes the band off when it asks for a load). */
  announced: boolean
}

/**
 * TODO 1376 (review) / 1569 (14): one navigation the person started, which may lead to one open outside the app. It belongs to that
 * navigation: `from` is the address it started at, and once it is over without a page, `ended` is the address it had come to.
 */
interface UserNavigation {
  /** The time of the person's input. */
  readonly at: number
  readonly from: string
  /** Electron says `will-download` only after `did-stop-loading` (measured), so the navigation's own download comes when it is already over. */
  ended?: string | undefined
}

/** The address as Chromium writes it (`loadURL` is given what was typed: spaces, no trailing slash). */
function canonicalUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    return new URL(url).href
  } catch {
    return url
  }
}

/** The part of electron's `WebContentsView` that is used here. */
export interface WebViewLike {
  readonly webContents: WebContentsLike
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void
  setVisible(visible: boolean): void
  /** Preparation to finish before the first navigation (chrome-shim). If absent, do not wait (a test fake). */
  readonly ready?: Promise<void>
}

/** TODO 1367: what kind of view to make. Absent = a Web page (`persist:aios-web`); `local` = an isolated local HTML page. */
export interface LocalViewSpec {
  /** The page URL main issued (`aios-local://<token>/<name>`). */
  readonly url: string
}

export interface WebViewHostDeps {
  /**
   * Create a view and layer it over the window (in the hidden state). `local` makes it in the local HTML session (TODO 1367); `agent`
   * makes it in the AI's own session (TODO 1388, `persist:aios-agent-web`), for a tab the AI opened.
   */
  createView(local?: LocalViewSpec, agent?: boolean): WebViewLike
  /** TODO 1388: whether tab `tabId` is the AI's (`WebTab.opener === 'agent'`, main's own mark). If absent, no tab is. */
  isAgentTab?(tabId: string): boolean
  /** TODO 1388 (3.1): a person pressed / typed in the AI's tab, or loaded another address in it. The AI's next operation is told once. */
  onAgentTabTouched?(tabId: string): void
  /**
   * TODO 1413 (4): the AI's page `contentsId` (`openerUrl`: the opening frame's referrer, '' when none) chose a load this host makes in the same view (`window.open` /
   * `target=_blank`). It carries no initiator, so the AI's request gate is told it is the page's, not a move of the AI or the person.
   */
  onAgentPageChoseLoad?(contentsId: number, openerUrl: string, url: string): void
  /** Review 2 of TODO 1413: main loads `url` in the AI's page `contentsId` for the AI or the person (`load`), not for the page. */
  onAgentBrowserLoad?(contentsId: number, url: string): void
  /**
   * TODO 1367: whether `url` is a local HTML page main issued in this launch (`LocalHtmlGrants`). If absent, every local URL is refused.
   */
  isLocalPage?(url: string): boolean
  /**
   * TODO 1575: for the view of a local page the AI opened by itself, whether its conversation still lets it ask for the OS browser. Null (or
   * absent): not such a view.
   */
  agentPageMayHandOff?(contentsId: number): boolean | null
  /** Remove it from the window. Closing the webContents is the job of this side (the host). */
  removeView(view: WebViewLike): void
  /** Open in the OS browser / mail client. `openExternalChecked` re-validates inside. */
  openExternal(url: string): void
  /** Notify this window's renderer. */
  send(event: WebViewEvent): void
  /** The window renderer's zoom factor (CSS px -> DIP). */
  zoom(): number
  /** The size of the window's content area (DIP). */
  contentSize(): { width: number; height: number }
  /**
   * Page transitions (TODO 522: tab badges and history). `full` is a per-document navigation (`did-navigate`); false means in-page
   * (the main frame of `did-navigate-in-page`). If absent, nothing is reported (staying as the TODO 400 tests had it).
   * `tabId` is the tab that made that view load (TODO 530, the id passed to `load`; null if none was passed).
   */
  onNavigated?(url: string, full: boolean, tabId: string | null): void
  /** The page's title changed (`page-title-updated`). */
  onTitle?(title: string, tabId: string | null): void
  /** Candidate URLs for the page's favicon (`page-favicon-updated`). */
  onFavicon?(urls: readonly string[], tabId: string | null): void
  /**
   * TODO 601: loading the main frame failed (`did-fail-load`, excluding ERR_ABORTED). A failed navigation delivers neither
   * `did-navigate` nor `page-title-updated`, so the tab badge's title stays as the previous page's. The receiver
   * makes the title the host name (the history title is not rewritten — a failure should not overwrite the title from when it opened before).
   */
  onFailed?(url: string, tabId: string | null): void
  /**
   * TODO 1564: a load of `from` ended without a page ("Stay", a 204, a download, stopped), so the view still shows `url`. The tab got
   * `from` before the load (`willLoad`) and goes back to `url`. `told`: the renderer shows the tab and gets `reverted` too.
   */
  onReverted?(from: string, url: string, tabId: string | null, told: boolean): void
  /** TODO 580: the clock until hidden views are closed (replaced by tests). `setTimeout` if absent. */
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
  /**
   * TODO 588: return native focus to the window's renderer (`BrowserWindow.webContents.focus()`).
   * Called only after a send-back for which `webShortcutFocusesRendererInput` is true — if not called, even when the renderer's
   * `activeElement` becomes the field, characters typed on the physical keyboard go to the page (webContents keeps the focus).
   */
  focusRenderer?(): void
  /** TODO 1052: the wait before reading the body (loading, SPA rendering). `setTimeout` if absent. Tests resolve it immediately. */
  sleep?(ms: number): Promise<void>
  /** TODO 1221: whether the window is (OS) fullscreen. If absent, treated as false. */
  isWindowFullScreen?(): boolean
  /** TODO 1221: make the window fullscreen / restore it. If absent, the window is not touched (a test fake). */
  setWindowFullScreen?(on: boolean): void
  /** TODO 1221: show / hide the "Press Esc to exit fullscreen" bubble (layered over the page, as Chrome does). */
  fullscreenHint?(show: boolean): void
  /**
   * TODO 1370: the window's current page (`currentPageId`) changed - another tab, the pane hidden or closed, the viewer off / on
   * the screen. The caller sends the new page's microphone / camera state to the renderer.
   */
  onCurrentPageChanged?(): void
  /** Review of TODO 1367: the clock for a local page's user activation (`localExternalOpenDecision`). `Date.now` if absent. */
  now?(): number
}

/** TODO 1221: the state of the Web content's fullscreen (which view is fullscreen, and through which entry). */
interface FullscreenState {
  readonly view: WebViewLike
  /** Whether a fullscreen the page asked for (Fullscreen API) is in progress. */
  page: boolean
  /** Whether a fullscreen from Ctrl+Cmd+F / the View menu is in progress. If this remains after the page's fullscreen exits, it stays fullscreen (as Chrome does). */
  content: boolean
  /** The window was not fullscreen before entering (on exit the window is restored too). A window that was already fullscreen is not restored. */
  restoreWindow: boolean
}

/** TODO 1221: how long the bubble stays up on entering fullscreen (it disappears after a few seconds, like Chrome's "Press Esc to exit full screen"). */
export const FULLSCREEN_HINT_MS = 3500

/** TODO 1221: fixed JS that makes the page exit its fullscreen from outside (run in the isolated world. The DOM is shared, so it works). */
const EXIT_PAGE_FULLSCREEN_SCRIPT =
  'void (document.fullscreenElement ? document.exitFullscreen().catch(() => undefined) : undefined)'

/** TODO 530: the number of views kept alive (owner decision 2026-10-09: 3, LRU). 1 view = 1 renderer process. */
export const WEB_LIVE_VIEWS = 3

/**
 * TODO 580: the time, after the pane is hidden (switched to a file, moved to a thread with no file, ...), until the views kept alive are closed
 * (owner decision 2026-10-10: 10 minutes). If the user returns to the Web pane in that time, it is shown without reloading.
 */
export const WEB_HIDDEN_VIEWS_TTL_MS = 10 * 60 * 1000

/** The view key when no tab id was passed to `load` (the "one per window" shape of TODO 400). */
const NO_TAB = ''

/** The `did-fail-load` that is not reported: ERR_ABORTED (overtaken by the next navigation, or stopped). */
const ABORTED = -3

/** The snapshot used when hiding (TODO 411's default "only when flicker is noticeable" -> added because it was noticeable with the bubble). */
const SNAPSHOT_QUALITY = 70

/** How navigation inside a page is handled (`will-navigate` / `will-redirect` / new windows). */
export function navigationDecision(url: unknown): WebNavigationDecision {
  if (isWebViewerUrl(url)) return 'allow'
  if (isOpenableExternally(url)) return 'external'
  return 'deny'
}

function protocolOf(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    return new URL(url).protocol
  } catch {
    return null
  }
}

/** The first argument of electron's `will-navigate` (Event + `url`). The old shape (url as the second argument) is also accepted. */
interface NavigateEventLike {
  readonly url?: string
  readonly isMainFrame?: boolean
  preventDefault(): void
}

export class WebViewHost {
  /** The view being shown now (layered over the renderer's rectangle). */
  private view: WebViewLike | null = null
  /** TODO 530: the live views (tab id -> view). The Map's order is the LRU (oldest first). `view` is also in here. */
  private readonly views = new Map<string, WebViewLike>()
  private shortcuts: readonly WebViewShortcut[] = []
  /** A view in the middle of a navigation started from inside the page (a link, `target=_blank`). Makes the next `did-navigate` a "new step". */
  private readonly pageInitiated = new WeakSet<WebViewLike>()
  /**
   * A view whose last main frame load failed (code-review 2026-10-10, TODO 547 x 530). `getURL()` returns the failed
   * URL, so as is, `load` would see "the same URL" and merely swap it in, and the error page would remain even after trusting a certificate.
   * A failed view is reloaded even for the same URL. TODO 1565: a committed page (`did-navigate`) takes the mark off, whoever started the
   * load (`reload`, a link). TODO 1567: a page whose process crashed while shown has the mark too. The error page itself never sends `did-navigate`, only `did-fail-load` (measured, Electron 44).
   */
  private readonly failedLoad = new WeakSet<WebViewLike>()
  /** TODO 1564: the failed or crashed page a view shows (absent: the page at `committed`). Unlike `failedLoad` it stays while a load is under way. */
  private readonly broken = new WeakMap<WebViewLike, BrokenPage>()
  /** TODO 1564: views whose load waits for `ready`: the end of the preparation's own `about:blank` is not the end of that load. */
  private readonly preparing = new WeakSet<WebViewLike>()
  /** TODO 1564: counts the loads this host made in a view. */
  private readonly loadSeq = new WeakMap<WebViewLike, number>()
  /**
   * TODO 599: the URL the view is heading to (the URL last passed to `loadURL` or settled on. A URL that only started
   * from inside the page is `pending`). TODO 1564: when the load ends without a page, it goes back to what the view shows (`settle`).
   * `getURL()` is the URL of the settled page, so if the previous URL is requested of a view in the middle of loading a different URL, it looks "the same" and
   * the correct load is discarded (the second half of 598-4). `load`'s "just swap in" compares against this.
   */
  private readonly target = new WeakMap<WebViewLike, string>()
  /**
   * A URL that started from inside the page (`will-navigate` / the main frame's `will-redirect`) but is not settled yet
   * (code-review, TODO 599). Some navigations never settle (downloads, 204, ERR_ABORTED), so it is not put into `target`; it is
   * moved to `target` on `did-navigate`, and dropped if it ends unsettled (`did-stop-loading` / that URL's `did-fail-load`).
   */
  private readonly pending = new WeakMap<WebViewLike, string>()
  /**
   * TODO 857: the URL the current navigation started from (`load`, a link in the page, a new window in the same view). Not rewritten by redirects —
   * so that when sent to a login screen, the original URL including the part after `#` (such as `compose=…` for Gmail) is opened in the default browser.
   */
  private readonly started = new WeakMap<WebViewLike, string>()
  /**
   * TODO 1055 (3): a view created without being shown, for the AI to read. Even if it hits a login screen it does not open the default browser
   * (that would open a browser without the user knowing; the model is returned `login-required`). Removed once shown (it becomes the user's action).
   */
  private readonly background = new WeakSet<WebViewLike>()

  /** TODO 1404: the page dialog the person is being asked about, per view (only ever the shown view's: switching away answers it). */
  private readonly pageDialogs = new Map<WebViewLike, PendingPageDialog>()
  /** TODO 1404: views whose next `beforeunload` is let through (the person pressed "Leave"). Spent by that navigation or when loading stops. */
  private readonly leaveOnce = new WeakSet<WebViewLike>()
  /** TODO 1569 (15): the id of a view's main frame in the debugger's events. */
  private readonly mainFrame = new WeakMap<WebViewLike, string>()
  /** TODO 1569 (15): where the page of a view is asking to go, until that is under way or given up (see `onFrameEvent`). */
  private readonly pageMove = new WeakMap<WebViewLike, string>()
  private readonly dialogFlood = new WeakMap<WebViewLike, DialogFlood>()
  private dialogSeq = 0
  /**
   * Review 2 (b): the address that last committed in each view (`did-navigate` / in-page). `closedByPage` reopens this, never `target`
   * (which may be a load the page chose with `window.open` and that never committed - reopening it in a new view would make it a move).
   */
  private readonly committed = new WeakMap<WebViewLike, string>()
  /** TODO 1413 (12): the shown view's tab and address after the page destroyed its own view (`window.close()`); `reload` reopens it. */
  private closedByPage: { key: string; url: string } | null = null

  /** Review 2 of TODO 1413: tells the AI's request gate that this load of the AI's view is the AI's or the person's own. */
  private noteAgentBrowserLoad(view: WebViewLike, url: string): void {
    const id = view.webContents.id
    if (this.agentViews.has(view) && id !== undefined) this.deps.onAgentBrowserLoad?.(id, url)
  }

  /** If there is preparation (`ready`), wait for it to finish and then load. If not, load synchronously. */
  private startLoad(view: WebViewLike, url: string): Promise<void> {
    this.loadSeq.set(view, (this.loadSeq.get(view) ?? 0) + 1)
    if (view.ready === undefined) return view.webContents.loadURL(url)
    this.preparing.add(view)
    return view.ready.then(() => {
      this.preparing.delete(view)
      return view.webContents.loadURL(url)
    })
  }

  /** The tab id of a live view (null: the view without a tab). Undefined if the view is closed or evicted. */
  private tabOf(view: WebViewLike): string | null | undefined {
    for (const [key, live] of this.views) if (live === view) return key === NO_TAB ? null : key
    return undefined
  }

  /**
   * TODO 1564: `view` has no load under way: its address goes back to what it shows. `load` sets the address (`target`, the tab, the
   * renderer's) before the load, and some loads end with no page: the page's `beforeunload` and "Stay", a 204, a download, a stopped
   * load. After a commit or a failure this changes nothing.
   *
   * - A failed or crashed page that a load did not replace gets its mark back (`failedLoad`), and the renderer its band.
   * - With nothing ever shown there is no address to go back to: only `target` is forgotten, so the same URL can be asked for again.
   * - `force`: the caller knows the load is over though the view still loads (a frame that never ends in the page that stayed).
   * - `leaving`: the view is being swapped out, the renderer already shows something else and is told nothing.
   */
  private settle(view: WebViewLike, options: { readonly force?: boolean; readonly leaving?: boolean } = {}): void {
    const contents = view.webContents
    // "Leave" may still take the load on, so the address waits for the answer.
    if (contents.isDestroyed() || this.preparing.has(view) || this.pageDialogs.get(view)?.kind === 'unload') return
    // The end of an earlier load: a newer one is already on its way (measured: `isLoading()` is true from `loadURL` on).
    if (options.force !== true && contents.isLoading?.() === true) return
    const broken = this.broken.get(view)
    if (broken !== undefined) this.failedLoad.add(view)
    const from = this.target.get(view)
    const url = broken?.url ?? this.committed.get(view)
    const tell = this.view === view && options.leaving !== true
    if (url === undefined) this.target.delete(view)
    else if (from !== undefined && from !== url) {
      this.target.set(view, url)
      // The login hand-off (TODO 857) must not open the address that was not loaded; one already handed off is not opened again.
      if (isEmbedRefusedLogin(url)) this.started.delete(view)
      else this.started.set(view, url)
      const tabId = this.tabOf(view)
      log.info('web.load.reverted', { host: webHostOf(url) })
      if (tabId !== undefined) this.deps.onReverted?.(from, url, tabId, tell)
      if (tell) this.deps.send({ kind: 'reverted', from, url, tabId: tabId ?? null })
    }
    if (tell && broken !== undefined) this.announceBroken(broken)
  }

  private announceBroken(broken: BrokenPage): void {
    if (broken.announced) return
    broken.announced = true
    this.deps.send(broken.event)
  }

  /** The renderer asks for a load in `view` and has taken the band off. */
  private bandTakenOff(view: WebViewLike): void {
    const broken = this.broken.get(view)
    if (broken !== undefined) broken.announced = false
  }
  /** Whether the renderer wants it shown. If a "show" arrives while a snapshot is being taken, do not hide it even after the snapshot is done. */
  private wantVisible = false
  private closed = false
  private lastBounds: unknown = null
  /** TODO 580: the clock from hiding the pane to closing all views (null if not hidden). */
  private hiddenTimer: unknown = null
  /** TODO 1221: the Web content's fullscreen (null if none). */
  private fullscreen: FullscreenState | null = null
  /** TODO 1221: the clock that hides the bubble. */
  private hintTimer: unknown = null
  /**
   * TODO 1327: the window's viewer is off the screen (hidden by the user, or folded to the strip of a narrow window), so every live
   * view is muted (`setViewerShown`). It belongs to the window, not to a view: views made meanwhile start muted, and it outlives `close`.
   */
  private silenced = false
  /** TODO 1370: the last `currentPageId` reported through `onCurrentPageChanged`. */
  private reportedPage: number | null = null
  /** TODO 1367: the entry URL of each local HTML view (absent = a Web page view). */
  private readonly localEntry = new WeakMap<WebViewLike, string>()
  /** Review of TODO 1367: the time of a local view's last unused user input (the stand-in for a user gesture, `isActivationInput`). */
  private readonly activatedAt = new WeakMap<WebViewLike, number>()
  /**
   * TODO 1376 (review): a view whose navigation in flight was started by the user (`load` with `user`, or a link clicked in the page right after
   * an input). Lets the one external open that navigation leads to pass; dropped when a page commits, the next load starts, or it is stopped.
   */
  private readonly userNavigation = new WeakMap<WebViewLike, UserNavigation>()
  /** TODO 1388: the views made in the AI's own session (for the AI's tabs). A view never changes session; a mismatch makes a new view. */
  private readonly agentViews = new WeakSet<WebViewLike>()
  /**
   * TODO 1388 (7.): views where the AI's input is in flight (count) and when the last one ended. While set, `input-event` is not a
   * person's input: it neither opens the gate to the OS (`activatedAt`) nor counts as "a person touched the AI's tab".
   */
  private readonly agentInput = new WeakMap<WebViewLike, { depth: number; endedAt: number }>()

  /** TODO 1427 item 10: the pending read of a view's scroll after the person's input (a timer handle). */
  private readonly positionTimers = new Map<WebViewLike, unknown>()
  /** TODO 1427 item 10: when the person last gave input in a view (a restore's second application yields to it). */
  private readonly touchedAt = new WeakMap<WebViewLike, number>()
  /** TODO 1427 item 10: the position to restore once the shown view has `url` committed and loaded. */
  private restoreWant: {
    readonly url: string
    readonly position: ViewerScrollPosition
    readonly until: number
    /** Review R2: the view the restore is for (the one shown when it was asked). Another view never gets it, even on the same URL. */
    readonly view: WebViewLike | null
  } | null = null

  constructor(private readonly deps: WebViewHostDeps) {}

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private setTimer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f: () => void, t: number) => setTimeout(f, t)))(fn, ms)
  }

  private clearTimer(handle: unknown): void {
    if (this.deps.clearTimer !== undefined) this.deps.clearTimer(handle)
    else clearTimeout(handle as ReturnType<typeof setTimeout>)
  }

  /** TODO 1427 item 10: the person gave input in `view` that may scroll it: read its position once the input settles. */
  private schedulePositionRead(view: WebViewLike): void {
    const previous = this.positionTimers.get(view)
    if (previous !== undefined) this.clearTimer(previous)
    this.positionTimers.set(
      view,
      this.setTimer(() => {
        this.positionTimers.delete(view)
        void this.readPosition(view)
      }, WEB_POSITION_REPORT_MS)
    )
  }

  /** TODO 1427 item 10: the page is about to be left (another tab, hidden, a navigation): read a pending position now. */
  private flushPositionRead(view: WebViewLike | null): void {
    if (view === null) return
    const timer = this.positionTimers.get(view)
    if (timer === undefined) return
    this.clearTimer(timer)
    this.positionTimers.delete(view)
    void this.readPosition(view)
  }

  private dropPositionRead(view: WebViewLike): void {
    const timer = this.positionTimers.get(view)
    if (timer !== undefined) this.clearTimer(timer)
    this.positionTimers.delete(view)
  }

  /**
   * TODO 1427 item 10: reads `view`'s scroll in the isolated world and sends it as the position of the page committed in it. A result for
   * another URL (the page moved meanwhile) is dropped. Only Web pages (not a local HTML page, whose URL lives for one launch).
   */
  private async readPosition(view: WebViewLike): Promise<void> {
    const contents = view.webContents
    const url = this.committed.get(view)
    if (this.closed || contents.isDestroyed() || url === undefined || !isWebViewerUrl(url) || this.localEntry.has(view)) return
    if (contents.executeJavaScriptInIsolatedWorld === undefined) return
    let result: unknown
    try {
      result = await contents.executeJavaScriptInIsolatedWorld(PAGE_TEXT_WORLD_ID, [{ code: PAGE_POSITION_SCRIPT }])
    } catch {
      return
    }
    const parsed = parsePagePosition(result)
    if (parsed === null || parsed.url !== url || this.committed.get(view) !== url || this.closed) return
    this.deps.send({ kind: 'position', url, position: parsed.position })
  }

  /**
   * TODO 1427 item 10: scroll the shown page back to `position` when it shows `url` (owner decision 2026-12-18: the same URL only; another URL
   * opens at its top). Waits for the page to be committed and loaded (up to `WEB_RESTORE_WAIT_MS`). False if refused (the renderer's
   * values are not trusted).
   */
  restorePosition(url: unknown, raw: unknown): boolean {
    if (this.closed || !isWebViewerUrl(url)) return false
    const position = acceptViewerPosition(raw)
    if (position === null || position.kind !== 'offset') return false
    // The renderer asks after its `load` (IPC keeps the order), so the shown view is the one that load picked or made.
    this.restoreWant = { url, position, until: this.nowMs() + WEB_RESTORE_WAIT_MS, view: this.view }
    this.tryRestore(this.view)
    return true
  }

  /** Applies the waiting restore to `view` if it is the shown view, loaded, with the restore's URL committed. */
  private tryRestore(view: WebViewLike | null): void {
    const want = this.restoreWant
    if (want === null || view === null || view !== this.view) return
    // Review R2: only the view it was asked for, and never in the AI's tab (the AI scrolls its own page) or while the AI is operating a page.
    if (view !== want.view || this.agentViews.has(view)) {
      this.restoreWant = null
      return
    }
    if (this.agentInputActive(view)) return
    if (this.nowMs() > want.until) {
      this.restoreWant = null
      return
    }
    const contents = view.webContents
    if (contents.isDestroyed() || contents.isLoading?.() === true || this.committed.get(view) !== want.url) return
    this.restoreWant = null
    const at = this.nowMs()
    this.scrollPage(view, want)
    this.setTimer(() => {
      // A page that grew after loading: once more, unless the person touched the page or it moved on.
      if ((this.touchedAt.get(view) ?? -1) >= at || this.view !== view || this.agentInputActive(view)) return
      this.scrollPage(view, want)
    }, WEB_RESTORE_RETRY_MS)
  }

  private scrollPage(view: WebViewLike, want: { readonly url: string; readonly position: ViewerScrollPosition }): void {
    const contents = view.webContents
    const code = pageScrollScript(want.position)
    if (code === null || contents.isDestroyed() || this.committed.get(view) !== want.url) return
    contents.executeJavaScriptInIsolatedWorld?.(PAGE_TEXT_WORLD_ID, [{ code }]).catch(() => undefined)
  }

  /** TODO 1388: whether tab `key` should be shown in the AI's session. */
  private wantsAgent(key: string): boolean {
    return key !== NO_TAB && this.deps.isAgentTab?.(key) === true
  }

  /** TODO 1388: whether `input-event` on `view` now comes from the AI's own input (in flight, or within the grace after it). */
  private agentInputActive(view: WebViewLike): boolean {
    const state = this.agentInput.get(view)
    if (state === undefined) return false
    if (state.depth > 0) return true
    const now = this.deps.now?.() ?? Date.now()
    return now - state.endedAt >= 0 && now - state.endedAt <= AGENT_INPUT_GRACE_MS
  }

  /**
   * TODO 1388 (7., ahead of stage 2): runs the AI's input `fn` on tab `tabId`'s view with the "AI's input" mark set. Spike 45 (a): the
   * `input-event` of a debugger input arrives before its command resolves (mouse / key, ≤ 3.7 ms earlier; a wheel's gesture events up to
   * 0.1 ms after), so the mark is kept for `AGENT_INPUT_GRACE_MS` after `fn` settles. Null when the tab has no live view.
   */
  async withAgentInput<T>(tabId: string, fn: (contents: WebContentsLike) => Promise<T>): Promise<T | null> {
    const view = this.views.get(tabId)
    if (view === undefined || view.webContents.isDestroyed()) return null
    const state = this.agentInput.get(view) ?? { depth: 0, endedAt: 0 }
    state.depth += 1
    this.agentInput.set(view, state)
    // Review fix (8.): a person's input shortly before must not lend its grant to what the AI's input starts (the page's `window.open`,
    // an external scheme, a download): both of the person's marks on this view are spent before the AI's input begins.
    this.activatedAt.delete(view)
    this.userNavigation.delete(view)
    try {
      return await fn(view.webContents)
    } finally {
      state.depth -= 1
      state.endedAt = this.deps.now?.() ?? Date.now()
    }
  }

  /**
   * TODO 1388: the page of the AI's tab `tabId`, **only while it is the view this window shows** (the AI operates where the person can
   * see it - 7.6.10 3.). Null for a person's tab, a hidden or covered pane, or a closed view.
   */
  agentContents(tabId: string): WebContentsLike | null {
    const view = this.views.get(tabId)
    if (view === undefined || !this.agentViews.has(view) || view.webContents.isDestroyed()) return null
    const shown = this.shownContents()
    return shown !== null && shown.tabId === tabId ? view.webContents : null
  }

  /** TODO 1388 (review): the `webContents.id` of the AI's view of tab `tabId` in this window (shown or not), or null. */
  agentContentsId(tabId: string): number | null {
    const view = this.views.get(tabId)
    if (view === undefined || !this.agentViews.has(view) || view.webContents.isDestroyed()) return null
    return view.webContents.id ?? null
  }

  /**
   * TODO 1388 (review): where back / forward / reload of the AI's tab `tabId` would go, read from the view's own history **before** it
   * moves (the gateway judges that URL with the site consent and the secret gate first). Null when there is no such entry, it is not a
   * Web page, or the tab has no live AI view in this window (then the move is refused: an unknown target is never judged as allowed).
   */
  agentHistoryTarget(tabId: string, action: 'back' | 'forward' | 'reload'): string | null {
    const view = this.views.get(tabId)
    if (view === undefined || !this.agentViews.has(view) || view.webContents.isDestroyed()) return null
    const target = historyTargetOf(view.webContents, action)
    return isWebViewerUrl(target) ? target : null
  }

  /**
   * TODO 1388: the AI's back / forward / reload in its shown tab. The target history entry must be a Web page (`isWebViewerUrl`), the same
   * single decision as every other navigation; nothing goes through `Page.navigate`. Waits for the load to finish (up to `PAGE_LOAD_WAIT_MS`).
   * `expect` (review): the target the gateway judged (`agentHistoryTarget`); if the entry is another URL now (the person or the page moved
   * the tab in between), nothing moves (`changed`).
   */
  async agentNavigate(tabId: string, action: 'back' | 'forward' | 'reload', expect?: string): Promise<AgentNavigateOutcome> {
    const contents = this.agentContents(tabId)
    const view = this.views.get(tabId)
    if (contents === null || view === undefined) return { ok: false, reason: 'not-shown' }
    if (action !== 'reload') {
      const history = contents.navigationHistory
      if (history === undefined) return { ok: false, reason: 'no-history' }
      const can = action === 'back' ? history.canGoBack() : history.canGoForward()
      if (!can) return { ok: false, reason: 'no-history' }
    }
    const target = historyTargetOf(contents, action)
    if (!isWebViewerUrl(target)) return { ok: false, reason: 'not-web' }
    if (expect !== undefined && target !== expect) return { ok: false, reason: 'changed' }
    this.failedLoad.delete(view)
    if (action === 'reload') contents.reload()
    else if (action === 'back') contents.navigationHistory?.goBack()
    else contents.navigationHistory?.goForward()
    return this.agentSettled(tabId, view)
  }

  /** TODO 1388: the AI's own `load` of `url` in its shown tab (the same `load` as every navigation), then waits for it to finish. */
  async agentLoad(tabId: string, url: string): Promise<AgentNavigateOutcome> {
    if (this.agentContents(tabId) === null) return { ok: false, reason: 'not-shown' }
    if (!isWebViewerUrl(url)) return { ok: false, reason: 'not-web' }
    if (!this.load(url, tabId)) return { ok: false, reason: 'not-web' }
    const view = this.views.get(tabId)
    if (view === undefined) return { ok: false, reason: 'not-shown' }
    return this.agentSettled(tabId, view)
  }

  /** TODO 1388: the AI's shown tab once it stopped loading (up to `PAGE_LOAD_WAIT_MS`); null if it is not (or no longer) shown. */
  async agentReady(tabId: string): Promise<WebContentsLike | null> {
    let contents = this.agentContents(tabId)
    for (let waited = 0; contents !== null && contents.isLoading?.() === true && waited < PAGE_LOAD_WAIT_MS; waited += PAGE_SETTLE_INTERVAL_MS) {
      await this.sleep(PAGE_SETTLE_INTERVAL_MS)
      contents = this.agentContents(tabId)
    }
    return contents
  }

  /** TODO 1388: scrolls the AI's shown tab with the app's fixed script in the isolated world (no input event is made). */
  async agentScroll(tabId: string, direction: 'up' | 'down'): Promise<AgentScrollOutcome> {
    const contents = await this.agentReady(tabId)
    if (contents === null) return { ok: false, reason: 'not-shown' }
    const run = contents.executeJavaScriptInIsolatedWorld
    if (run === undefined) return { ok: false, reason: 'unreadable' }
    let parsed: ReturnType<typeof parseScrollResult> = null
    try {
      parsed = parseScrollResult(await run.call(contents, PAGE_TEXT_WORLD_ID, [{ code: agentScrollScript(direction) }]))
    } catch {
      parsed = null
    }
    if (parsed === null) return { ok: false, reason: 'unreadable' }
    return { ok: true, url: contents.getURL(), atTop: parsed.top <= 0, atBottom: parsed.top >= parsed.max }
  }

  /** Waits until the view stops loading (up to `PAGE_LOAD_WAIT_MS`) and reports where it is. */
  private async agentSettled(tabId: string, view: WebViewLike): Promise<AgentNavigateOutcome> {
    const contents = view.webContents
    // Give the navigation a moment to start (a `reload` / `goBack` sets `isLoading` asynchronously).
    await this.sleep(PAGE_SETTLE_INTERVAL_MS)
    for (let waited = 0; contents.isLoading?.() === true && waited < PAGE_LOAD_WAIT_MS; waited += PAGE_SETTLE_INTERVAL_MS) {
      if (this.closed || contents.isDestroyed() || this.views.get(tabId) !== view) return { ok: false, reason: 'not-shown' }
      await this.sleep(PAGE_SETTLE_INTERVAL_MS)
    }
    if (this.closed || contents.isDestroyed() || this.views.get(tabId) !== view) return { ok: false, reason: 'not-shown' }
    const url = contents.getURL()
    return { ok: true, url, loading: contents.isLoading?.() === true, failed: this.failedLoad.has(view) }
  }

  /**
   * TODO 1370: the `webContents.id` of the page the window shows now - the pane is on it and the window's viewer is on the screen.
   * Covers (a menu, a dialog) do not change it. Null if none. Only this page may be asked about or keep its question answerable.
   */
  currentPageId(): number | null {
    const view = this.view
    if (this.closed || this.silenced || view === null || view.webContents.isDestroyed()) return null
    return view.webContents.id ?? null
  }

  /**
   * TODO 1370: `currentPageId` and visible right now (not covered, not a blank tab or a temporary view over the pane). A new
   * microphone / camera request is let through or asked about only then.
   */
  isPageVisible(contentsId: number): boolean {
    return this.wantVisible && this.currentPageId() === contentsId
  }

  /** TODO 1370: tells the caller when `currentPageId` changed (called at the end of every change of the shown view). */
  private noteCurrentPage(): void {
    const page = this.currentPageId()
    if (page === this.reportedPage) return
    this.reportedPage = page
    this.deps.onCurrentPageChanged?.()
  }

  /** Whether there is a view (for tests). */
  get hasView(): boolean {
    return this.view !== null
  }

  /** Whether the pane is hidden and the clock that closes the views is running (for tests). */
  get hidden(): boolean {
    return this.hiddenTimer !== null
  }

  /** The tab ids of the live views (oldest first. For tests). */
  get liveTabs(): readonly string[] {
    return [...this.views.keys()]
  }

  /** TODO 1221: the current kind of fullscreen (the page's fullscreen takes priority). Null if not fullscreen. */
  get fullscreenMode(): WebFullscreenMode | null {
    const state = this.fullscreen
    if (state === null) return null
    return state.page ? 'page' : 'content'
  }

  /**
   * TODO 1221: Ctrl+Cmd+F / "Fullscreen" in the View menu. While the Web content is fullscreen it exits, and if a Web page is being shown
   * it makes only the Web content fullscreen. When neither applies (a non-Web viewer is in front, a blank tab, or hidden by a cover) it
   * returns false and the caller toggles the window's fullscreen as before.
   */
  toggleContentFullscreen(): boolean {
    if (this.fullscreen !== null) {
      this.exitFullscreen('toggle')
      return true
    }
    const view = this.view
    if (this.closed || view === null || !this.wantVisible || view.webContents.isDestroyed()) return false
    this.enterFullscreen(view, 'content')
    return true
  }

  /** TODO 1221: Esc (when the renderer has focus). If fullscreen, exit and return true (the key is not passed on). */
  escapeFullscreen(): boolean {
    if (this.fullscreen === null) return false
    this.exitFullscreen('escape')
    return true
  }

  /**
   * TODO 1221: the window's fullscreen was undone from outside (the green button, Mission Control). The Web content's fullscreen exits too —
   * otherwise the view would remain over the whole window even after the window returns. The window is no longer fullscreen, so it is not restored.
   */
  windowLeftFullScreen(): void {
    const state = this.fullscreen
    if (state === null) return
    state.restoreWindow = false
    this.exitFullscreen('window')
  }

  /** TODO 1221: the window's size changed (the transition into fullscreen is asynchronous). If fullscreen, re-fit the view to the whole window. */
  windowResized(): void {
    if (this.fullscreen !== null) this.applyFullscreenBounds()
  }

  /**
   * Load `url`. Returns false if refused (the renderer's value is not trusted). Show the view of `tabId` (TODO 530), creating it if absent
   * (if over the number kept alive, close the oldest view). If that view is alive and already showing `url`, it is not reloaded.
   */
  load(url: unknown, tabId: string | null = null, options?: { readonly user?: boolean }): boolean {
    if (this.closed) return false
    if (!this.loadable(url)) {
      log.warn('web.load.rejected', { protocol: protocolOf(url) })
      return false
    }
    this.cancelHiddenTimer()
    this.closedByPage = null
    const key = tabId ?? NO_TAB
    const kept = this.keptView(key, url)
    if (kept !== null) {
      // TODO 1564: the page is on its way there by itself (a link): the tab has the address now, so it must come back if no page comes.
      this.target.set(kept, url)
      this.showView(key, kept)
      log.info('web.load.kept', { host: webHostOf(url) })
      return true
    }
    const view = this.ensureView(key, url)
    // TODO 1376 (review): only a load the person started (the renderer saw a real input, `navigator.userActivation`) may lead to an external open.
    // The AI's `openUrl`, a restored tab and the AI's background reads do not pass `user`.
    // Never for a local page (its rule stays "one open per input in the view") and never for a background view (the AI's reading).
    this.userNavigation.delete(view)
    if (options?.user === true && !this.localEntry.has(view) && !this.background.has(view)) this.userNavigation.set(view, { at: this.nowMs(), from: url })
    // TODO 1388 (3.1): a person loaded another address in the AI's tab (the URL field, History): the AI is told once.
    if (options?.user === true && this.agentViews.has(view)) this.deps.onAgentTabTouched?.(key)
    // TODO 1427 item 10: the view's current page is being left: its last scroll is read while it is still there.
    this.flushPositionRead(view)
    this.pageInitiated.delete(view)
    this.failedLoad.delete(view)
    this.bandTakenOff(view)
    this.pending.delete(view)
    this.target.set(view, url)
    this.started.set(view, url)
    this.noteAgentBrowserLoad(view, url)
    this.startLoad(view, url).catch(() => {
      // A failure is reported by `did-fail-load` (this is only Promise cleanup).
    })
    log.info('web.load', { host: webHostOf(url) })
    return true
  }

  /** The live view of tab `key` already showing `url`: a load of it only brings that view to the front. Null if the page would be read again. */
  private keptView(key: string, url: string): WebViewLike | null {
    const view = this.views.get(key)
    if (view === undefined || view.webContents.isDestroyed() || !this.kindMatches(view, url, key) || this.failedLoad.has(view)) return null
    return (this.pending.get(view) ?? this.target.get(view)) === url ? view : null
  }

  /** TODO 1580: whether `load(url, tabId)` would only bring the page's live view to the front (no script starts anew). */
  keeps(url: string, tabId: string): boolean {
    return !this.closed && this.keptView(tabId, url) !== null
  }

  /**
   * TODO 1564: the renderer asked for `from`, but its tab `tabId` shows `url` (`WebTabs.takeUnreached`): that page is shown, and the renderer
   * takes the address back as if the load of `from` had ended without a page just now.
   */
  loadInstead(from: string, url: string, tabId: string | null): boolean {
    if (!this.load(url, tabId)) return false
    this.deps.send({ kind: 'reverted', from, url, tabId })
    return true
  }

  /** TODO 530: a tab was closed. If that tab has a view, close it (if it was the shown view, show nothing). */
  dropTab(tabId: unknown): void {
    if (typeof tabId !== 'string' || tabId === NO_TAB) return
    const view = this.views.get(tabId)
    if (view !== undefined) this.discard(tabId, view)
  }

  /**
   * TODO 1061 (1): the view being shown now (the tab id and webContents). Null while the pane is not showing the Web, while it is hidden by a cover (right-click menu,
   * dialog), and for a closed view. Screenshots capture **only the view visible to the user**
   * (a background view may not be drawn, and this must not become an entry point for capturing something not visible).
   */
  shownContents(): { readonly tabId: string | null; readonly contents: WebContentsLike } | null {
    const view = this.view
    if (this.closed || view === null || !this.wantVisible || view.webContents.isDestroyed()) return null
    let key: string = NO_TAB
    for (const [candidate, live] of this.views) if (live === view) key = candidate
    return { tabId: key === NO_TAB ? null : key, contents: view.webContents }
  }

  /**
   * TODO 1052: read the body of tab `tabId` (its URL is `url` = the URL of the tab badge). If that tab's view is alive, use it; for a tab dropped by the
   * LRU or one with no view yet, create a view **without showing it** and load it again (it is a tab the user opened, so this is not hidden
   * browsing, owner decision 2026-10-29). The shown view (`view`) is not replaced, and only views not being shown are evicted.
   * A view created while the Web pane is not showing (closed with the X, or not yet opened) is closed after reading.
   *
   * TODO 1580 (review): **an isolated local page is read only from its live view**, the person's and the AI's own alike. Making a view for it
   * would run scripts that may have been rewritten since the page was opened, with nobody asking for it; a read never does that.
   *
   * It waits for the load to finish (upper bound `PAGE_LOAD_WAIT_MS`) and the body to settle (an SPA draws after load), and then runs the app's fixed
   * JS (`PAGE_TEXT_SCRIPT`) in the isolated world. The body is only returned; it is neither kept here nor logged.
   */
  async readTabText(tabId: string, url: string): Promise<TabTextOutcome> {
    if (this.closed || tabId === NO_TAB) return { ok: false, reason: 'closed' }
    if (!this.loadable(url)) return { ok: false, reason: 'not-web' }
    let view = this.views.get(tabId)
    const usable = view !== undefined && !view.webContents.isDestroyed() && this.kindMatches(view, url, tabId)
    if (!usable && isLocalHtmlUrl(url)) {
      log.info('web.read.localNotLive', {})
      return { ok: false, reason: 'unreadable' }
    }
    if (view !== undefined && !usable) {
      this.discard(tabId, view)
      view = undefined
    }
    const createdHere = view === undefined
    let loadDone: Promise<void> | null = null
    if (view === undefined) {
      const created = this.backgroundView(tabId, url)
      if (created === null) return { ok: false, reason: 'closed' }
      view = created.view
      loadDone = created.loaded
      log.info('web.read.reload', { host: webHostOf(url) })
    }
    try {
      return await this.extractText(tabId, view, url, loadDone)
    } finally {
      // Whether to discard is decided when reading is done (while reading, the user may bring up the pane or open another tab).
      // Close only when the pane is not showing the Web (when it is hidden and the clock is running, the clock closes it later).
      const paneIdle = this.view === null && this.hiddenTimer === null
      if (createdHere && paneIdle && this.views.get(tabId) === view) this.discard(tabId, view)
    }
  }

  private async extractText(
    tabId: string,
    view: WebViewLike,
    url: string,
    loadDone: Promise<void> | null
  ): Promise<TabTextOutcome> {
    const contents = view.webContents
    const run = contents.executeJavaScriptInIsolatedWorld
    if (run === undefined) return { ok: false, reason: 'unreadable' }
    const evaluate = (code: string): Promise<unknown> => run.call(contents, PAGE_TEXT_WORLD_ID, [{ code }])
    const gone = (): boolean => this.closed || contents.isDestroyed() || this.views.get(tabId) !== view
    if (loadDone !== null) await Promise.race([loadDone, this.sleep(PAGE_LOAD_WAIT_MS)])
    for (let waited = 0; contents.isLoading?.() === true && waited < PAGE_LOAD_WAIT_MS; waited += PAGE_SETTLE_INTERVAL_MS) {
      if (gone()) return { ok: false, reason: 'closed' }
      await this.sleep(PAGE_SETTLE_INTERVAL_MS)
    }
    if (gone()) return { ok: false, reason: 'closed' }
    if (this.failedLoad.has(view)) return { ok: false, reason: 'failed' }
    // Wait until the body length is the same twice in a row (an empty page's 0 also counts as settled. A fix from the review of TODO 1055). Past the limit,
    // take the body at that point. If the length did not come back as a number (the evaluation threw, or a non-number), it cannot be said to be "changing", so treat it as settled and leave.
    let previous = -1
    let settled = false
    for (let probe = 0; probe < PAGE_SETTLE_PROBES; probe += 1) {
      let length: unknown
      try {
        length = await evaluate(PAGE_TEXT_PROBE)
      } catch {
        settled = true
        break
      }
      if (typeof length !== 'number') {
        settled = true
        break
      }
      if (length === previous) {
        settled = true
        break
      }
      previous = length
      await this.sleep(PAGE_SETTLE_INTERVAL_MS)
      if (gone()) return { ok: false, reason: 'closed' }
    }
    let raw: unknown
    try {
      raw = await evaluate(PAGE_TEXT_SCRIPT)
    } catch {
      return { ok: false, reason: 'unreadable' }
    }
    if (gone()) return { ok: false, reason: 'closed' }
    const parsed = parsePageText(raw)
    if (parsed === null) return { ok: false, reason: 'unreadable' }
    const current = contents.getURL()
    // TODO 1055 (3) / 1087: hit a login screen (by the URL table, or a visible password field).
    // The body (the login prompt) is not returned; the model is told "login required".
    if (isLoginPageUrl(current) || looksLikeLoginPage(parsed)) {
      log.info('web.read.loginRequired', { host: webHostOf(current) })
      return { ok: false, reason: 'login-required' }
    }
    return {
      ok: true,
      url: isWebViewerUrl(current) ? current : url,
      title: parsed.title,
      text: parsed.text,
      clipped: parsed.clipped,
      loading: contents.isLoading?.() === true,
      settled
    }
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms))
  }

  /**
   * TODO 1052: create a view without showing it and make it load the tab's URL. The shown view is neither replaced nor evicted.
   * The "open the default browser if it is a login screen" of TODO 857 is not attached (`started` is not written) — because it is not the user's action.
   */
  private backgroundView(key: string, url: string): { view: WebViewLike; loaded: Promise<void> } | null {
    for (const [oldKey, oldView] of [...this.views]) {
      if (this.views.size < WEB_LIVE_VIEWS) break
      if (oldView === this.view) continue
      this.discard(oldKey, oldView)
      log.info('web.view.evicted', {})
    }
    let view: WebViewLike
    try {
      view = this.makeView(url, key)
    } catch {
      return null
    }
    this.views.set(key, view)
    this.muteIfSilenced(view)
    this.background.add(view)
    this.wire(view, key)
    view.setVisible(false)
    // Make the drawn size the same as when shown (the width changes how wrapping and virtual lists are drawn).
    const size = this.deps.contentSize()
    const bounds =
      (this.lastBounds === null ? null : toViewBounds(this.lastBounds, this.deps.zoom(), size)) ??
      { x: 0, y: 0, width: Math.max(1, size.width), height: Math.max(1, size.height) }
    view.setBounds(bounds)
    this.target.set(view, url)
    this.noteAgentBrowserLoad(view, url)
    const loaded = this.startLoad(view, url).catch(() => undefined)
    return { view, loaded }
  }

  setShortcuts(raw: unknown): void {
    this.shortcuts = sanitizeWebShortcuts(raw)
  }

  setBounds(raw: unknown): void {
    // Remember a rectangle that arrives before the view is created (before the first `load`) too, and apply it when the view is created.
    this.lastBounds = raw
    if (this.view === null) return
    // TODO 1221: during fullscreen only remember the pane's rectangle (where to restore it on exit).
    if (this.fullscreen !== null && this.fullscreen.view === this.view) {
      this.applyFullscreenBounds()
      return
    }
    const bounds = toViewBounds(raw, this.deps.zoom(), this.deps.contentSize())
    if (bounds !== null) this.view.setBounds(bounds)
  }

  /**
   * Show / hide (hidden during a renderer cover — right-click menu, dialog, bubble, divider drag).
   * If `snapshot`, before hiding, capture the page as a JPEG and return it as a data URL (the renderer places it in its stead).
   */
  async setVisible(visible: boolean, snapshot: boolean): Promise<string | null> {
    this.wantVisible = visible
    if (visible) this.cancelHiddenTimer()
    // TODO 1221: a cover (dialog, menu) appeared or the pane was hidden. If only the view were hidden while staying fullscreen, the renderer would appear with the window still
    // fullscreen, so exit fullscreen and then hide (Chrome also exits fullscreen when a dialog appears).
    if (!visible) this.exitFullscreen('covered')
    const view = this.view
    if (view === null) return null
    if (visible) {
      view.setVisible(true)
      return null
    }
    let image: string | null = null
    if (snapshot && !view.webContents.isDestroyed()) {
      try {
        const captured = await view.webContents.capturePage()
        if (!captured.isEmpty()) {
          image = `data:image/jpeg;base64,${Buffer.from(captured.toJPEG(SNAPSHOT_QUALITY)).toString('base64')}`
        }
      } catch {
        image = null
      }
    }
    // "Show" arrived during the capture, or it was closed: do not hide it.
    if (this.wantVisible || this.view !== view) return null
    view.setVisible(false)
    return image
  }

  reload(): void {
    const contents = this.alive()
    if (contents !== null) {
      if (this.view !== null) this.bandTakenOff(this.view)
      contents.reload()
      return
    }
    // TODO 1413 (12): the page closed its own view (`window.close()`): "reload" opens the same address in a new view.
    const closed = this.closedByPage
    this.closedByPage = null
    if (closed !== null && this.view === null && !this.closed && !this.views.has(closed.key)) this.load(closed.url, closed.key === NO_TAB ? null : closed.key)
  }

  /**
   * TODO 1575: reads the local page of tab `tabId` again in the view that is alive (shown or kept), only if that view is the page of the same
   * token as `url`. False if there is none: the next load makes the view and reads the file then.
   */
  reloadLocalPage(tabId: string, url: string): boolean {
    const view = this.views.get(tabId)
    if (this.closed || view === undefined || view.webContents.isDestroyed()) return false
    const entry = this.localEntry.get(view)
    if (entry === undefined || localHtmlTokenOf(entry) !== localHtmlTokenOf(url)) return false
    this.bandTakenOff(view)
    view.webContents.reload()
    return true
  }

  stop(): void {
    // A stopped navigation has no download to come.
    if (this.view !== null) this.userNavigation.delete(this.view)
    this.alive()?.stop()
  }

  focus(): void {
    this.alive()?.focus()
  }

  find(raw: unknown): void {
    const contents = this.alive()
    if (contents === null || typeof raw !== 'object' || raw === null) return
    const r = raw as Record<string, unknown>
    const text = r['text']
    if (typeof text !== 'string' || text.length === 0 || text.length > 1000) return
    contents.findInPage(text, { forward: r['forward'] !== false, findNext: r['findNext'] === true })
  }

  stopFind(): void {
    this.alive()?.stopFindInPage('clearSelection')
  }

  /**
   * TODO 580: the pane went away but was not closed (switched to a file, etc.). Hide the view being shown, keep the live views
   * alive, and close all after `WEB_HIDDEN_VIEWS_TTL_MS`. If `load` (returning to the Web pane) arrives before that, stop the clock and
   * show live tabs without reloading.
   */
  hide(): void {
    if (this.closed) return
    this.exitFullscreen('hide')
    this.closedByPage = null
    this.wantVisible = false
    const view = this.view
    this.flushPositionRead(view)
    this.releasePageDialog(view)
    this.view = null
    if (view !== null && !view.webContents.isDestroyed()) {
      // TODO 1327: a hidden page must not keep the keyboard (typed characters would go to a page nobody sees).
      const hadFocus = view.webContents.isFocused?.() === true
      view.setVisible(false)
      // The search field disappears with the pane, so the page's highlighting is not left either.
      view.webContents.stopFindInPage('clearSelection')
      if (hadFocus) this.deps.focusRenderer?.()
    }
    this.cancelHiddenTimer()
    if (this.views.size === 0) {
      this.noteCurrentPage()
      return
    }
    const setTimer = this.deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    this.hiddenTimer = setTimer(() => {
      this.hiddenTimer = null
      log.info('web.hidden.expired', { count: this.views.size })
      this.close()
    }, WEB_HIDDEN_VIEWS_TTL_MS)
    log.info('web.hidden', { count: this.views.size })
    this.noteCurrentPage()
  }

  /** The renderer was reloaded / the hidden views expired (the window's own end is `dispose`). Close all views, including those kept alive. */
  close(): void {
    this.exitFullscreen('close')
    this.closedByPage = null
    this.cancelHiddenTimer()
    this.wantVisible = false
    const count = this.views.size
    for (const [key, view] of [...this.views]) this.discard(key, view)
    this.view = null
    if (count > 0) log.info('web.closed', { count })
    this.noteCurrentPage()
  }

  /** The window was closed. Nothing is created afterwards. */
  dispose(): void {
    this.close()
    this.closed = true
    this.noteCurrentPage()
  }

  /**
   * TODO 1327: whether the window's viewer is on screen (the renderer's report, re-checked by the caller). One rule: **while it is
   * not, every Web view of the window is silent; when it is again, each plays as it did before** — whatever the viewer shows then
   * (a file too). Only the change matters, so a view switched away from while the viewer is shown keeps playing (TODO 580) as before.
   * Nothing else in aios mutes a page, so unmuting gives back exactly what this muted.
   */
  setViewerShown(shown: boolean): void {
    if (this.closed || this.silenced === !shown) return
    this.silenced = !shown
    for (const view of this.views.values()) {
      if (!view.webContents.isDestroyed()) view.webContents.setAudioMuted?.(this.silenced)
    }
    this.noteCurrentPage()
  }

  /** TODO 1327: a view made while the viewer is off the screen (a tab loaded meanwhile, a read for the AI) starts as silent as the others. */
  private muteIfSilenced(view: WebViewLike): void {
    if (this.silenced) view.webContents.setAudioMuted?.(true)
  }

  /** Whether the live views are muted because the viewer is off the screen (for tests). */
  get muted(): boolean {
    return this.silenced
  }

  private cancelHiddenTimer(): void {
    if (this.hiddenTimer === null) return
    const clear = this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    clear(this.hiddenTimer)
    this.hiddenTimer = null
  }

  /** TODO 1221: enter fullscreen (a page request / Ctrl+Cmd+F). Requests from views that are not shown (background reading, hidden tabs) are refused. */
  private enterFullscreen(view: WebViewLike, mode: WebFullscreenMode): void {
    if (this.closed || view !== this.view || !this.wantVisible || view.webContents.isDestroyed()) {
      if (mode === 'page') this.exitPageFullscreen(view)
      log.info('web.fullscreen.refused', { mode })
      return
    }
    const current = this.fullscreen
    if (current !== null && current.view === view) {
      if (mode === 'page') current.page = true
      else current.content = true
      this.deps.send({ kind: 'fullscreen', mode: this.fullscreenMode })
      return
    }
    if (current !== null) this.exitFullscreen('switch')
    const restoreWindow = this.deps.isWindowFullScreen?.() !== true
    this.fullscreen = { view, page: mode === 'page', content: mode === 'content', restoreWindow }
    if (restoreWindow) this.deps.setWindowFullScreen?.(true)
    this.applyFullscreenBounds()
    view.webContents.focus()
    this.showHint()
    log.info('web.fullscreen.enter', { mode, restoreWindow })
    this.deps.send({ kind: 'fullscreen', mode })
  }

  /** TODO 1221: the page left its own fullscreen. If the Ctrl+Cmd+F fullscreen remains, go back to that; if not, leave everything. */
  private pageLeftFullscreen(view: WebViewLike): void {
    const state = this.fullscreen
    if (state === null || state.view !== view || !state.page) return
    state.page = false
    if (!state.content) {
      this.exitFullscreen('page')
      return
    }
    this.deps.send({ kind: 'fullscreen', mode: 'content' })
  }

  /**
   * TODO 1221: exit fullscreen (from any path). Undo the page's fullscreen, restore a window that was not fullscreen before entering, and
   * return the view to the pane's rectangle. If not fullscreen, do nothing (it may be called any number of times).
   */
  private exitFullscreen(reason: string): void {
    const state = this.fullscreen
    if (state === null) return
    this.fullscreen = null
    this.hideHint()
    if (state.page) this.exitPageFullscreen(state.view)
    if (state.restoreWindow) {
      try {
        this.deps.setWindowFullScreen?.(false)
      } catch {
        // If the window was destroyed first, there is nothing to restore.
      }
    }
    if (this.view === state.view && !state.view.webContents.isDestroyed()) {
      const bounds =
        this.lastBounds === null ? null : toViewBounds(this.lastBounds, this.deps.zoom(), this.deps.contentSize())
      // If the pane's rectangle is not known (it has not arrived yet), hide the view so it is not left over the whole window.
      if (bounds !== null) state.view.setBounds(bounds)
      else state.view.setVisible(false)
    }
    log.info('web.fullscreen.exit', { reason })
    this.deps.send({ kind: 'fullscreen', mode: null })
  }

  /** TODO 1221: make the page exit its fullscreen (call the page's `document.exitFullscreen` from the isolated world). */
  private exitPageFullscreen(view: WebViewLike): void {
    const contents = view.webContents
    const run = contents.executeJavaScriptInIsolatedWorld
    if (run === undefined || contents.isDestroyed()) return
    try {
      void run.call(contents, PAGE_TEXT_WORLD_ID, [{ code: EXIT_PAGE_FULLSCREEN_SCRIPT }]).catch(() => undefined)
    } catch {
      // A view about to break: do nothing (the view will be closed).
    }
  }

  /** TODO 1221: during fullscreen, fit the view to the whole content area of the window. */
  private applyFullscreenBounds(): void {
    const state = this.fullscreen
    if (state === null || state.view.webContents.isDestroyed()) return
    const size = this.deps.contentSize()
    state.view.setBounds({ x: 0, y: 0, width: Math.max(1, size.width), height: Math.max(1, size.height) })
  }

  /** TODO 1221: show the bubble and hide it after `FULLSCREEN_HINT_MS`. */
  private showHint(): void {
    this.clearHintTimer()
    this.deps.fullscreenHint?.(true)
    const setTimer = this.deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    this.hintTimer = setTimer(() => {
      this.hintTimer = null
      this.deps.fullscreenHint?.(false)
    }, FULLSCREEN_HINT_MS)
  }

  /** TODO 1221: when fullscreen exits, the bubble goes too (it is shown only while the clock is running). */
  private hideHint(): void {
    if (this.hintTimer === null) return
    this.clearHintTimer()
    this.deps.fullscreenHint?.(false)
  }

  private clearHintTimer(): void {
    if (this.hintTimer === null) return
    const clear = this.deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    clear(this.hintTimer)
    this.hintTimer = null
  }

  /** TODO 1367: a Web page URL, or a local HTML page URL main issued. */
  private loadable(url: unknown): url is string {
    if (isWebViewerUrl(url)) return true
    return isLocalHtmlUrl(url) && this.deps.isLocalPage?.(url) === true
  }

  /** TODO 1367: whether `view` can show `url` (a Web view for a Web page; the view of the same token for a local page). */
  private kindMatches(view: WebViewLike, url: string, key: string): boolean {
    const entry = this.localEntry.get(view)
    // TODO 1388: the AI's tab lives in the AI's session, a person's tab in the person's: never mixed in one view.
    if (entry === undefined) return !isLocalHtmlUrl(url) && this.agentViews.has(view) === this.wantsAgent(key)
    return localHtmlTokenOf(entry) === localHtmlTokenOf(url)
  }

  /**
   * TODO 1367: create the view for `url` (in the local session for a local page) and remember its kind. TODO 1388: a Web page of the AI's
   * tab is made in the AI's session.
   */
  private makeView(url: string, key: string): WebViewLike {
    if (!isLocalHtmlUrl(url)) {
      const agent = this.wantsAgent(key)
      const view = agent ? this.deps.createView(undefined, true) : this.deps.createView()
      if (agent) this.agentViews.add(view)
      return view
    }
    const view = this.deps.createView({ url })
    this.localEntry.set(view, url)
    return view
  }

  /** How a navigation of `view`'s main frame to `url` is handled (TODO 1367: a local page stays on its document). */
  private decide(view: WebViewLike, url: unknown): WebNavigationDecision {
    const entry = this.localEntry.get(view)
    return entry === undefined ? navigationDecision(url) : localNavigationDecision(entry, url)
  }

  /**
   * Review of TODO 1367 / TODO 1376 (15): a page (a local page or a normal Web page) asks to hand `url` to the OS (a link, `location.href`,
   * a redirect, `window.open`, a download). Opened only for the shown view right after the user's own input there, and that input is
   * used up (`localExternalOpenDecision`, one shared decision); otherwise logged and dropped. The TODO 857 login hand-off is not here
   * (one open per navigation, decided by the host rather than the page).
   */
  private openGatedExternal(
    view: WebViewLike,
    url: string,
    via: 'navigate' | 'redirect' | 'window-open' | 'download',
    mainFrame = true,
    /** A download: every address it went through, the first one asked for first (`DownloadItem.getURLChain()`). */
    chain: readonly string[] = [url]
  ): boolean {
    const now = this.deps.now?.() ?? Date.now()
    const shown = this.view === view && this.wantVisible && !this.background.has(view)
    // TODO 1575: a page the AI opened by itself never opens the person's browser (their cookies, the local network) on an input in the page, which
    // the page can invite. The band shows where it leads and the person presses there; nothing at all once the conversation stopped it.
    const contentsId = view.webContents.id
    const handOff = contentsId === undefined ? null : (this.deps.agentPageMayHandOff?.(contentsId) ?? null)
    if (handOff !== null) {
      log.warn('web.external.blocked', { via, reason: handOff ? 'agent-page' : 'conversation', protocol: protocolOf(url), local: true })
      if (handOff && shown) this.deps.send({ kind: 'external-blocked', url })
      return false
    }
    let decision = localExternalOpenDecision({ shown, activatedAt: this.activatedAt.get(view) ?? null, now })
    // TODO 1376 (review): a navigation the user started (a typed address, a link in an answer, a click in the page) is tied to that navigation, not to
    // a clock: the one open it leads to (a redirect to an app, a download) passes until the navigation settles, however slow the server is.
    // Web pages only (a local page keeps "one open per input in the view"), and only within the same window of time as an input.
    // Security review: the grant covers only what that navigation itself leads to - a redirect of the main frame, or the download of
    // the navigation's own destination. A `window.open`, a script's `location = 'mailto:…'` or a download of some other URL comes from
    // the page, not from the person, and needs an input in the view like any other.
    // TODO 1569 (14): a download is the navigation's own when it went from the address the navigation started at to the one it came to. It is
    // told after the navigation is over (`ended`); a redirect is not, so one that comes later belongs to something else.
    const navigation = this.userNavigation.get(view)
    const ownResult =
      navigation !== undefined &&
      ((via === 'redirect' && mainFrame && navigation.ended === undefined) ||
        (via === 'download' &&
          canonicalUrl(url) === canonicalUrl(navigation.ended ?? this.pending.get(view) ?? this.target.get(view)) &&
          chain.some((step) => canonicalUrl(step) === canonicalUrl(navigation.from))))
    const byNavigation =
      decision === 'no-gesture' &&
      ownResult &&
      !this.localEntry.has(view) &&
      now - navigation.at >= 0 &&
      now - navigation.at <= LOCAL_EXTERNAL_ACTIVATION_MS
    if (byNavigation) decision = 'open'
    if (decision !== 'open') {
      log.warn('web.external.blocked', { via, reason: decision, protocol: protocolOf(url), local: this.localEntry.has(view) })
      // The page is in front and the user did nothing: say so in the tab, with a button (the user's press is the gesture).
      if (decision === 'no-gesture' && this.view === view) this.deps.send({ kind: 'external-blocked', url })
      return false
    }
    // One user action, one open: both the input and the navigation it started are used up.
    this.userNavigation.delete(view)
    this.activatedAt.delete(view)
    this.deps.openExternal(url)
    return true
  }

  /**
   * TODO 1376 (15): the Web session's `will-download` hands the download's URL to the OS browser. The same gate as a link: only after
   * the user's input in the page that started it, or as the result of the navigation the person started. `chain`: `getURLChain()` of the
   * download. Returns 'no-view' if no view of this host has `contentsId`.
   */
  openDownloadExternal(contentsId: number, url: string, chain?: readonly string[]): 'opened' | 'blocked' | 'no-view' {
    for (const view of this.views.values()) {
      if (view.webContents.isDestroyed() || view.webContents.id !== contentsId) continue
      return this.openGatedExternal(view, url, 'download', true, chain) ? 'opened' : 'blocked'
    }
    return 'no-view'
  }

  private alive(): WebContentsLike | null {
    const contents = this.view?.webContents ?? null
    return contents === null || contents.isDestroyed() ? null : contents
  }

  /** Make a live view the shown view (the previously shown view is hidden and kept alive). */
  private showView(key: string, view: WebViewLike): void {
    // LRU: move the used one to the end.
    this.views.delete(key)
    this.views.set(key, view)
    this.background.delete(view) // Once shown it is the user's action (back to being a target of 857)
    if (this.view === view) return
    this.exitFullscreen('switch') // TODO 1221: moved to another tab (Chrome also exits fullscreen when you switch tabs)
    const previous = this.view
    this.flushPositionRead(previous)
    this.releasePageDialog(previous)
    this.view = view
    previous?.setVisible(false)
    if (this.lastBounds !== null) this.setBounds(this.lastBounds)
    view.setVisible(this.wantVisible)
    this.tryRestore(view)
    // Align the renderer's "loading" with the swapped-in view (so the previous view's value does not remain).
    this.deps.send({ kind: 'loading', loading: view.webContents.isLoading?.() === true })
    this.noteCurrentPage()
  }


  // ---- TODO 1404 (4 / 5): page dialogs. Every view has a resident answerer (see `page-dialog.ts`) ----

  private dialogAudience(view: WebViewLike): PageDialogAudience {
    if (this.agentViews.has(view)) return 'agent'
    return this.view === view && this.wantVisible && !this.background.has(view) ? 'person' : 'hidden'
  }

  private answerCdpDialog(view: WebViewLike, accept: boolean): void {
    const cdp = view.webContents.debugger
    if (cdp === undefined || view.webContents.isDestroyed()) return
    cdp.sendCommand('Page.handleJavaScriptDialog', { accept }).catch(() => undefined)
  }

  /** `Page.javascriptDialogOpening` of a view: ask the person (tab in front) or answer at once. The page's text is never logged. */
  private onPageDialogOpening(view: WebViewLike, params: unknown): void {
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
    const type = pageDialogTypeOf(p['type'])
    // `beforeunload` is decided in `will-prevent-unload` (Electron has already closed this one).
    if (type === 'beforeunload') return
    const audience = this.dialogAudience(view)
    if (asksPerson(type, audience) && !this.pageDialogs.has(view)) {
      const now = this.deps.now?.() ?? Date.now()
      let flood = this.dialogFlood.get(view)
      if (flood === undefined) {
        flood = new DialogFlood()
        this.dialogFlood.set(view, flood)
      }
      if (!flood.record(now)) {
        const id = `dlg-${++this.dialogSeq}`
        this.pageDialogs.set(view, { id, type: type as 'alert' | 'confirm', kind: 'cdp' })
        this.deps.send({
          kind: 'dialog',
          dialog: {
            id,
            type: type as 'alert' | 'confirm',
            host: webHostOf(view.webContents.getURL()),
            message: sanitizeDialogMessage(p['message'])
          }
        })
        return
      }
      log.warn('web.dialog.auto', { type, audience, reason: 'flood' })
      this.answerCdpDialog(view, autoAnswer(type, audience))
      return
    }
    log.info('web.dialog.auto', { type, audience })
    this.answerCdpDialog(view, autoAnswer(type, audience))
  }

  /**
   * TODO 1569 (15): a move the page starts (`location = …`, a link) runs its `beforeunload` before electron hears of it: there is no
   * `will-navigate`, and no event of electron has the address. `Page.frameRequestedNavigation` has it, just before `will-prevent-unload`
   * (measured). It is taken back when the move is given up (`frameClearedScheduledNavigation`) or under way (then `will-navigate` came).
   * A form sent with POST and a reload are not remembered: loading their address would be something else.
   */
  private onFrameEvent(view: WebViewLike, method: unknown, params: unknown): void {
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
    if (method === 'Page.frameNavigated') {
      const frame = p['frame'] as { id?: unknown; parentId?: unknown } | undefined
      if (typeof frame?.id !== 'string' || frame.parentId !== undefined) return
      this.mainFrame.set(view, frame.id)
      this.pageMove.delete(view)
      return
    }
    if (p['frameId'] === undefined || p['frameId'] !== this.mainFrame.get(view)) return
    if (method === 'Page.frameRequestedNavigation') {
      const { url, reason, disposition } = p
      if (typeof url === 'string' && disposition === 'currentTab' && reason !== 'formSubmissionPost' && reason !== 'reload') this.pageMove.set(view, url)
      else this.pageMove.delete(view)
    } else if (method === 'Page.frameStartedNavigating' || method === 'Page.frameClearedScheduledNavigation') this.pageMove.delete(view)
  }

  /**
   * `will-prevent-unload`: the page asked to stay (`beforeunload`). Synchronous: `preventDefault()` = leave. The AI's tab always leaves, a tab
   * nobody sees stays, and the tab in front stays and asks - "Leave" repeats the navigation with `leaveOnce` set.
   */
  private onPreventUnload(view: WebViewLike, event: { preventDefault(): void }): void {
    const audience = this.dialogAudience(view)
    if (this.leaveOnce.delete(view) || autoAnswer('beforeunload', audience)) {
      event.preventDefault()
      log.info('web.dialog.auto', { type: 'beforeunload', audience, leave: true })
      return
    }
    if (!asksPerson('beforeunload', audience)) {
      log.info('web.dialog.auto', { type: 'beforeunload', audience, leave: false })
      return
    }
    // The navigation the page held back: a load()'s address is `target` (set at once), a page's own navigation is `pageMove`, or `pending`
    // once it is under way. While a load this host was asked for is on its way, the question is about that one, whatever the page tries.
    // The person's back / forward go through load() too (the renderer owns that history), so there is nothing else to repeat.
    const target = this.target.get(view)
    const asked = target !== (this.broken.get(view)?.url ?? this.committed.get(view))
    const move = asked ? undefined : this.pageMove.get(view)
    const navigation = this.userNavigation.get(view)
    const dest = move ?? this.pending.get(view) ?? target
    const held = {
      type: 'beforeunload',
      kind: 'unload',
      seq: this.loadSeq.get(view) ?? 0,
      byPage: move !== undefined,
      moveHeld: this.pageMove.has(view),
      byPerson: asked && navigation !== undefined && navigation.ended === undefined,
      ...(dest === undefined ? {} : { dest })
    } as const
    // A dialog is already open on this view (a confirm the page is stopped on): keep it; this one stays without asking.
    const open = this.pageDialogs.get(view)
    if (open !== undefined) {
      // TODO 1564: the same question for another address (the person asked for another page while the band was up): the band is now about it.
      if (open.kind === 'unload') this.pageDialogs.set(view, { ...held, id: open.id })
      log.info('web.dialog.auto', { type: 'beforeunload', audience, leave: false, reason: 'busy' })
      return
    }
    const id = `dlg-${++this.dialogSeq}`
    this.pageDialogs.set(view, { ...held, id })
    this.deps.send({
      kind: 'dialog',
      dialog: { id, type: 'beforeunload', host: webHostOf(view.webContents.getURL()), message: '' }
    })
  }

  /** The band's answer. Re-checked here: it must be the dialog of the tab in front, by id. */
  answerDialog(id: string, accept: boolean): boolean {
    const view = this.view
    const pending = view === null ? undefined : this.pageDialogs.get(view)
    if (view === null || pending === undefined || pending.id !== id || view.webContents.isDestroyed()) return false
    this.pageDialogs.delete(view)
    this.deps.send({ kind: 'dialog', dialog: null })
    log.info('web.dialog.answered', { type: pending.type, accept })
    if (pending.kind === 'cdp') {
      this.answerCdpDialog(view, accept)
      return true
    }
    const current = pending.seq === (this.loadSeq.get(view) ?? 0)
    if (accept && current && pending.byPage === true && pending.dest !== undefined) this.leaveForPage(view, pending.dest)
    else if (accept) {
      // "Leave": the page has already refused once, so repeat the navigation with this one let through.
      this.leaveOnce.add(view)
      // Another address asked for since the question (its own answer from the page not in yet) is the one to go to.
      const dest = current ? pending.dest : this.target.get(view)
      // The press on "Leave" is the person's input for the load they had asked for.
      if (current && pending.byPerson === true && dest !== undefined) this.userNavigation.set(view, { at: this.nowMs(), from: dest })
      if (dest !== undefined) {
        this.target.set(view, dest)
        this.startLoad(view, dest).catch(() => undefined)
      } else view.webContents.reload()
    } else this.stayed(view, pending)
    return true
  }

  /**
   * TODO 1569 (15): "Leave" for a move of the page itself: the page is asked to make the move again, with this one let through. The address is the
   * page's choice, so it is judged like any other move of the page; one that is not a page leaves this one as it is.
   */
  private leaveForPage(view: WebViewLike, url: string): void {
    this.userNavigation.delete(view)
    const decision = this.decide(view, url)
    if (decision !== 'allow') {
      log.warn('web.navigate.blocked', { kind: 'leave', protocol: protocolOf(url) })
      if (decision === 'external') this.openGatedExternal(view, url, 'navigate')
      return
    }
    // The page repeats its own move, so the request reaches the server as the page's (a load started from here would be the browser's own:
    // SameSite=Strict cookies and `Sec-Fetch-Site: none`, also behind a redirect). `will-navigate` then treats it like any move of the page.
    this.leaveOnce.add(view)
    const run = view.webContents.executeJavaScriptInIsolatedWorld
    if (run === undefined) {
      view.webContents.reload()
      return
    }
    run.call(view.webContents, PAGE_TEXT_WORLD_ID, [{ code: `location.href = ${JSON.stringify(url)}` }]).catch(() => undefined)
  }

  /** TODO 1564: the page stays after its `beforeunload`: the load it held back is over (unless another one was asked for since, or it was the page's own move and no load). */
  private stayed(view: WebViewLike, dialog: PendingPageDialog, leaving = false): void {
    this.settle(view, { force: dialog.moveHeld !== true && dialog.seq === (this.loadSeq.get(view) ?? 0), leaving })
  }

  /** Drops the pending dialog of `view`: answered the way an unseen tab would be (so the page is never left stopped), and the band cleared. */
  private releasePageDialog(view: WebViewLike | null): void {
    if (view === null) return
    const pending = this.pageDialogs.get(view)
    if (pending === undefined) return
    this.pageDialogs.delete(view)
    this.deps.send({ kind: 'dialog', dialog: null })
    if (pending.kind === 'cdp') this.answerCdpDialog(view, autoAnswer(pending.type, 'hidden'))
    else this.stayed(view, pending, true)
  }

  /** The page's dialog went away by itself (the page moved or crashed): forget it without answering. */
  private forgetPageDialog(view: WebViewLike): void {
    if (this.pageDialogs.delete(view) && this.view === view) this.deps.send({ kind: 'dialog', dialog: null })
  }


  /** Remove the view and close it. */
  private discard(key: string, view: WebViewLike): void {
    if (this.fullscreen?.view === view) this.exitFullscreen('discard')
    this.dropPositionRead(view)
    this.views.delete(key)
    this.forgetPageDialog(view)
    if (this.view === view) this.view = null
    try {
      this.deps.removeView(view)
    } catch {
      // If the window was destroyed first, there is nothing to remove.
    }
    if (!view.webContents.isDestroyed()) view.webContents.close()
    this.noteCurrentPage()
  }

  private ensureView(key: string, url: string): WebViewLike {
    const kept = this.views.get(key)
    if (kept !== undefined && !kept.webContents.isDestroyed() && this.kindMatches(kept, url, key)) {
      this.showView(key, kept)
      return kept
    }
    if (kept !== undefined) this.discard(key, kept)
    // Close those over the number kept alive, oldest first (make room for the one about to be created).
    for (const [oldKey, oldView] of [...this.views]) {
      if (this.views.size < WEB_LIVE_VIEWS) break
      this.discard(oldKey, oldView)
      log.info('web.view.evicted', {})
    }
    this.exitFullscreen('switch') // TODO 1221: the shown view changes
    const view = this.makeView(url, key)
    this.views.set(key, view)
    this.muteIfSilenced(view)
    this.wire(view, key)
    const previous = this.view
    this.flushPositionRead(previous)
    this.releasePageDialog(previous)
    this.view = view
    previous?.setVisible(false)
    if (this.lastBounds !== null) this.setBounds(this.lastBounds)
    view.setVisible(this.wantVisible)
    this.noteCurrentPage()
    return view
  }

  private wire(view: WebViewLike, key: string): void {
    const contents = view.webContents
    const tabId = key === NO_TAB ? null : key
    const send = (event: WebViewEvent): void => {
      if (this.view === view) this.deps.send(event)
    }
    /** Whether the view is still alive (notifications from closed or evicted views are not attached to a tab). */
    const live = (): boolean => this.views.get(key) === view

    // A navigation started from inside the page. Only http(s) passes (the same single decision as 5.1.1).
    const local = this.localEntry.has(view)
    const guard = (kind: 'navigate' | 'redirect') => (event: NavigateEventLike, legacyUrl?: string) => {
      const url = event.url ?? legacyUrl
      // Review of TODO 1367: a local page holds only its main frame to its document. A child frame (an embedded http(s) iframe and
      // its redirects) passes; its requests are checked by the session's `localRequestDecision`. The Web view is unchanged.
      if (local && !localGuardApplies(event.isMainFrame)) return
      const decision = this.decide(view, url)
      if (decision === 'allow') {
        // TODO 1427 item 10: the page is being left; its last scroll is read while it is still there.
        if (event.isMainFrame !== false) this.flushPositionRead(view)
        if (kind === 'navigate') {
          // A link clicked in the page right after the user's input is a user navigation (tied to it, not to the clock).
          const stamp = this.activatedAt.get(view)
          const at = this.deps.now?.() ?? Date.now()
          // The grant keeps the time of the input itself (not of this navigation), so a late navigation cannot stretch the window;
          // a navigation the page started on its own takes over the view and inherits nothing.
          if (!local && stamp !== undefined && at - stamp >= 0 && at - stamp <= LOCAL_EXTERNAL_ACTIVATION_MS && typeof url === 'string') this.userNavigation.set(view, { at: stamp, from: url })
          else this.userNavigation.delete(view)
          this.pageInitiated.add(view)
          if (typeof url === 'string' && !isEmbedRefusedLogin(url)) this.started.set(view, url)
        }
        // A redirect of a child frame (`isMainFrame` is false) is not the view's destination. Until it settles it is `pending`.
        if (typeof url === 'string' && event.isMainFrame !== false) this.pending.set(view, url)
        return
      }
      event.preventDefault()
      log.warn('web.navigate.blocked', { kind, protocol: protocolOf(url) })
      if (decision !== 'external' || typeof url !== 'string') return
      this.openGatedExternal(view, url, kind, event.isMainFrame !== false)
    }
    contents.on('will-navigate', guard('navigate') as never)
    contents.on('will-redirect', guard('redirect') as never)
    // Review of TODO 1367 / TODO 1376 (15): electron's navigation events carry no user-gesture flag, so every view records its own
    // presses and keys (`input-event`) as the gesture that lets one link go to the OS.
    // TODO 1388 (7.): the AI's own input (the debugger's, stage 2) is not a person's: it neither opens the gate nor counts as a touch.
    contents.on('input-event', ((_event: unknown, input: unknown) => {
      // TODO 1427 item 10: the person's own scrolling (a wheel, keys, the scroll bar) is what the display position follows. The AI's input is not.
      if (mayScrollPage(input) && !this.agentInputActive(view)) {
        this.touchedAt.set(view, this.nowMs())
        if (this.view === view && this.restoreWant !== null) this.restoreWant = null
        this.schedulePositionRead(view)
      }
      if (!isActivationInput(input) || this.agentInputActive(view)) return
      this.activatedAt.set(view, this.deps.now?.() ?? Date.now())
      if (this.agentViews.has(view) && tabId !== null && live()) this.deps.onAgentTabTouched?.(tabId)
    }) as never)

    // No new windows are created. A plain target=_blank goes to the same view, and Cmd / shift / window.open windows go to the OS browser.
    // TODO 1367: a local page never opens a window or replaces itself: http(s) goes to the OS browser, everything else is stopped.
    contents.setWindowOpenHandler(({ url, disposition, referrer }) => {
      const navigation = this.decide(view, url)
      if (local) {
        // Review of TODO 1367: the same rule as a link (the shown view, right after the user's input); everything else is stopped.
        if (navigation === 'external') this.openGatedExternal(view, url, 'window-open')
        else log.warn('web.windowOpen.blocked', { protocol: protocolOf(url) })
        return { action: 'deny' }
      }
      const decision = windowOpenDecision(navigation, disposition)
      if (decision === 'same-view') {
        // TODO 1413 (4), security review: the opener is the frame that called `window.open` (its referrer), never the main frame's URL
        // (an outside frame inside a consented page must not pass as that page); no referrer is opaque.
        if (this.agentViews.has(view) && contents.id !== undefined) this.deps.onAgentPageChoseLoad?.(contents.id, referrer?.url ?? '', url)
        this.pageInitiated.add(view)
        this.pending.delete(view)
        this.target.set(view, url)
        if (!isEmbedRefusedLogin(url)) this.started.set(view, url)
        this.startLoad(view, url).catch(() => undefined)
      } else if (decision === 'external') {
        this.openGatedExternal(view, url, 'window-open')
      } else {
        log.warn('web.windowOpen.blocked', { protocol: protocolOf(url) })
      }
      return { action: 'deny' }
    })

    // TODO 1404 (4 / 5): the resident answerer of page dialogs. `Page.enable` is on for every Web view, so nobody else would answer.
    contents.debugger?.on?.('message', (_event: unknown, method: unknown, params: unknown) => {
      if (method === 'Page.javascriptDialogOpening') this.onPageDialogOpening(view, params)
      // The band of a `beforeunload` has no open dialog behind it (see `onPreventUnload`): the end of another dialog is not its end.
      else if (method === 'Page.javascriptDialogClosed' && this.pageDialogs.get(view)?.kind === 'cdp') this.forgetPageDialog(view)
      else this.onFrameEvent(view, method, params)
    })
    contents.on('will-prevent-unload', ((event: { preventDefault(): void }) => this.onPreventUnload(view, event)) as never)

    contents.on('did-navigate', ((_event: unknown, url: string) => {
      if (url === 'about:blank') return // The chrome-shim preparation
      this.forgetPageDialog(view)
      const replace = !this.pageInitiated.has(view)
      this.pageInitiated.delete(view)
      this.pending.delete(view)
      // The navigation committed: from here the page's own scripts run, and they must not spend the person's grant.
      this.userNavigation.delete(view)
      this.target.set(view, url)
      this.committed.set(view, url)
      this.failedLoad.delete(view)
      this.broken.delete(view)
      log.info('web.navigated', { host: webHostOf(url), replace })
      send({ kind: 'navigated', url, replace })
      // TODO 857: a Google login screen appeared = login is not possible in this Web view (721). Open the URL the navigation started from
      // (including `#compose=…`) in the default browser just once. If already logged in the screen does not appear (822 stays as it is).
      const origin = this.started.get(view)
      if (origin !== undefined && isEmbedRefusedLogin(url) && (this.background.has(view) || this.agentViews.has(view))) {
        // Background view (the AI's reading) or the AI's tab (TODO 1388): do not open. The reading side returns `login-required`
        this.started.delete(view)
      } else if (origin !== undefined && isEmbedRefusedLogin(url)) {
        this.started.delete(view)
        log.info('web.login.external', { host: webHostOf(origin) })
        this.deps.openExternal(origin)
      }
      if (live()) this.deps.onNavigated?.(url, true, tabId)
    }) as never)
    // In-page navigation (#heading, pushState) is not made a step (it replaces). Even if an SPA hammers replaceState, the history does not fill up.
    contents.on('did-navigate-in-page', ((_event: unknown, url: string, isMainFrame: boolean) => {
      if (!isMainFrame) return
      this.target.set(view, url)
      this.committed.set(view, url)
      const broken = this.broken.get(view)
      if (broken !== undefined) broken.url = url
      send({ kind: 'navigated', url, replace: true })
      if (live()) this.deps.onNavigated?.(url, false, tabId)
    }) as never)
    // TODO 522: the tab badge (title, favicon) and the history title. The title text is not logged.
    // TODO 530: also attach hidden views' events to that tab.
    contents.on('page-title-updated', ((_event: unknown, title: string) => {
      if (live() && typeof title === 'string') this.deps.onTitle?.(title, tabId)
    }) as never)
    contents.on('page-favicon-updated', ((_event: unknown, favicons: unknown) => {
      if (!live() || !Array.isArray(favicons)) return
      this.deps.onFavicon?.(
        favicons.filter((url): url is string => typeof url === 'string'),
        tabId
      )
    }) as never)
    contents.on('did-start-loading', (() => send({ kind: 'loading', loading: true })) as never)
    // TODO 1569 (14): a navigation of the person that is over waits for its download. The next one of the main frame (a reload, back) ends the
    // wait, and so does a frame that goes to the same address: that download would be the page's. Any other frame does not count: a page
    // whose frame keeps reloading starts one between the end of the load and `will-download` (measured).
    const otherNavigation = (event: NavigateEventLike & { readonly isSameDocument?: boolean }): void => {
      const navigation = this.userNavigation.get(view)
      if (navigation?.ended === undefined || event.isSameDocument === true) return
      if (event.isMainFrame !== false || canonicalUrl(event.url) === canonicalUrl(navigation.from)) this.userNavigation.delete(view)
    }
    contents.on('did-start-navigation', otherNavigation as never)
    contents.on('did-redirect-navigation', otherNavigation as never)
    contents.on('did-stop-loading', (() => {
      this.leaveOnce.delete(view)
      // TODO 1569 (14): the person's navigation is over without a page (a commit has taken the grant off already). If it is a download, that
      // comes next. Not the end of the preparation's `about:blank`, nor of an earlier load.
      const navigation = this.userNavigation.get(view)
      if (navigation !== undefined && !this.preparing.has(view) && contents.isLoading?.() !== true) {
        navigation.ended ??= this.pending.get(view) ?? this.target.get(view)
      }
      // Drop the destination of a navigation that ended unsettled (a download, 204). `settle` does the same for `target`.
      this.pending.delete(view)
      send({ kind: 'loading', loading: false })
      this.settle(view)
      this.tryRestore(view)
    }) as never)
    contents.on('did-fail-load', ((
      _event: unknown,
      code: number,
      _description: string,
      url: string,
      isMainFrame: boolean
    ) => {
      if (!isMainFrame) return
      // Drop the destination of a failed navigation (ERR_ABORTED too). Only when the URL matches, so that the ABORTED of a previous navigation
      // overtaken by the next one does not erase the next destination.
      if (this.pending.get(view) === url) this.pending.delete(view)
      if (code === ABORTED) return
      this.failedLoad.add(view)
      log.warn('web.failed', { host: webHostOf(url), code })
      // The address stays the one that was asked for (a link that failed keeps the address of the page it was in).
      const broken: BrokenPage = { url: this.target.get(view) ?? url, event: { kind: 'failed', code, url }, announced: false }
      this.broken.set(view, broken)
      if (this.view === view) this.announceBroken(broken)
      if (live() && typeof url === 'string') this.deps.onFailed?.(url, tabId)
    }) as never)
    contents.on('found-in-page', ((
      _event: unknown,
      result: { matches: number; activeMatchOrdinal: number; finalUpdate: boolean }
    ) => {
      if (!result.finalUpdate) return
      send({ kind: 'found', matches: result.matches, active: result.activeMatchOrdinal })
    }) as never)
    // TODO 1221: a fullscreen the page asked for (Fullscreen API). The window is not left to electron (`disableHtmlFullscreenWindowResize`);
    // we decide the window and view rectangles ourselves (to gather the exit paths in one place).
    contents.on('enter-html-full-screen', (() => this.enterFullscreen(view, 'page')) as never)
    contents.on('leave-html-full-screen', (() => this.pageLeftFullscreen(view)) as never)
    contents.on('before-input-event', ((event: { preventDefault(): void }, input: WebViewInput) => {
      // TODO 1221: during fullscreen, Esc is used to exit fullscreen and is not passed to the page (as Chrome does).
      if (this.fullscreen?.view === view && isFullscreenExitKey(input)) {
        event.preventDefault()
        this.exitFullscreen('escape')
        return
      }
      const id = matchWebShortcut(input, this.shortcuts)
      if (id === null) return
      event.preventDefault()
      // TODO 1221: for keys that focus a renderer field (URL field, search), exit fullscreen first so the field is visible.
      if (webShortcutFocusesRendererInput(id)) this.exitFullscreen('shortcut')
      send({ kind: 'shortcut', id })
      // TODO 588: for a send-back that focuses a field (Cmd+L / Cmd+T / Cmd+F / Cmd+Shift+F, etc.), return the native focus left in the page
      // to the window's renderer. Otherwise only the renderer's `activeElement` becomes the field, and physical keystrokes go to the page.
      if (webShortcutFocusesRendererInput(id)) this.deps.focusRenderer?.()
    }) as never)
    // TODO 1413 (12): `window.close()` destroys the view's contents (spike 47) without going through `discard`. Forget the view and tell the tab
    // the page is gone; "Reload" then opens the same address again (`reload`). `discard` removes the view from `views` first, so its own
    // `close()` does not come here.
    contents.on('destroyed', (() => {
      if (!live()) return
      const url = this.committed.get(view) ?? ''
      this.forgetPageDialog(view)
      this.views.delete(key)
      const shown = this.view === view
      if (shown) {
        this.view = null
        this.closedByPage = url === '' ? null : { key, url }
        this.deps.send({ kind: 'gone' })
      }
      log.info('web.view.closedByPage', { shown })
      this.noteCurrentPage()
    }) as never)
    contents.on('render-process-gone', (() => {
      log.warn('web.gone', {})
      this.forgetPageDialog(view)
      if (this.fullscreen?.view === view) this.exitFullscreen('gone') // TODO 1221
      // A hidden view crashed: discard it (reload it the next time that tab is shown).
      if (this.view !== view) {
        if (live()) this.discard(key, view)
        return
      }
      // TODO 1567: the shown view stays with nothing in it. The band says so now; if the tab is left and shown again, the page is loaded again
      // (the same mark as a failed load, taken off when a page commits).
      this.failedLoad.add(view)
      const url = this.broken.get(view)?.url ?? this.committed.get(view) ?? this.target.get(view)
      const broken: BrokenPage = { url, event: { kind: 'gone' }, announced: false }
      this.broken.set(view, broken)
      this.settle(view)
      this.announceBroken(broken)
    }) as never)
  }
}
