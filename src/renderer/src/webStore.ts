/**
 * The renderer-side record of web tabs, history, Favorites, and the collapse state of the Sidebar's three windows (TODO 522, ARCHITECTURE 5.2.1).
 *
 * **Main is the source of truth** (tabs are main's per-conversation rows, TODO 1329; history and Favorites are in the DB, collapse is in
 * `app_settings`). This only receives notifications and mirrors them, and does not write history (the writer is main, from `did-navigate`).
 *
 * TODO 1329: `tabs` is the row of the conversation this window shows (`WebTabsState.threadId`; null = none, the window's own row). The
 * window tells main which conversation it shows (`web.setThread`) synchronously from the `activeThreadId` subscription, so it reaches main
 * before any `web.load` the switch causes. Rows of other conversations seen in this window are kept (`rowCache`) so a switch shows a
 * conversation's row at once; main's reply replaces it.
 *
 * Showing a page is still `select(url)` (TODO 400: the URL is `selectedUri`). A tab operation goes in the order "move main's tab ->
 * `select`", and when `WebViewerPane` calls `web.load` after `select`, main copies the URL to the current tab.
 * IPC arrives in the order called, so it is fine to `select` without awaiting the tab operation.
 */
import { create } from 'zustand'
import { clearUserLoad, markUserLoad, takeUserLoad } from './user-load.js'
import {
  DEFAULT_WEB_SECTIONS,
  EMPTY_WEB_TABS,
  MAX_WEB_FAVORITES,
  isWebPaneUri,
  isWebPageUrl,
  persistableWebUrl,
  type ChromeImportProfile,
  type ChromeImportResult,
  type WebFavicons,
  type WebFavorite,
  type WebHistoryEntry,
  type WebSectionsLayout,
  type WebTab,
  type WebTabsState,
  webPageKey
} from '@shared/web-tabs.js'
import { isWebViewerUrl } from '@shared/open-external.js'
import { isLocalHtmlUrl, type LocalHtmlRefusal } from '@shared/local-html.js'
import type { AgentOpenSpec } from '@shared/thread.js'
import { parseReason } from '@shared/reason.js'
import type { Translate } from './i18n/index.js'
import { useStore } from './store.js'
import { useThreads } from './threadStore.js'
import { EMPTY_HISTORY, replaceSteps } from './viewer-history.js'
import { dropClosedTabSteps, planViewerClose } from './viewer-close.js'
import { withNavigating } from './navigating.js'

export interface WebState {
  readonly tabs: WebTabsState
  readonly history: readonly WebHistoryEntry[]
  readonly favorites: readonly WebFavorite[]
  /** Code review (TODO 722): a map of host -> favicon data URL (everything at once, not carried per row). */
  readonly favicons: WebFavicons
  readonly sections: WebSectionsLayout
  /** The signal to put focus in the URL field (new tab). Applied only once each time it increases. */
  readonly focusAddress: number
  /** TODO 676: the result of "Import from Chrome" (disappears after a few seconds, per the no-dialog policy). */
  readonly chromeImportMessage: string | null
}

export const useWeb = create<WebState>(() => ({
  tabs: EMPTY_WEB_TABS,
  history: [],
  favorites: [],
  favicons: {},
  sections: DEFAULT_WEB_SECTIONS,
  chromeImportMessage: null,
  focusAddress: 0
}))

let initialized = false

/** The row key of a conversation (null = the window's own row). */
function rowKey(threadId: string | null | undefined): string {
  return threadId ?? ''
}

/** Rows of conversations seen in this window, newest last (TODO 1329): shown at once on a switch, until main's reply. */
const rowCache = new Map<string, WebTabsState>()
const ROW_CACHE_LIMIT = 64

function cacheRow(state: WebTabsState): void {
  if (state.threadId === undefined) return
  const key = rowKey(state.threadId)
  rowCache.delete(key)
  rowCache.set(key, state)
  if (rowCache.size > ROW_CACHE_LIMIT) rowCache.delete(rowCache.keys().next().value as string)
}

/** The conversation this window shows (as told to main). */
function shownThread(): string | null {
  return useThreads.getState().activeThreadId
}

/**
 * Takes a row from main (a notice or a reply). Only the row of the conversation shown now reaches the screen; any other is kept in the
 * cache (a notice that left main before it learned of the switch). A state without `threadId` (older callers, tests) is taken as is,
 * and no state at all is ignored.
 */
export function acceptWebTabs(next: WebTabsState | undefined): void {
  // A bridge that answers with nothing (tests' stand-ins): the start page starts this store on every mount, so every viewer test gets here.
  if (next === undefined) return
  cacheRow(next)
  if (next.threadId !== undefined && rowKey(next.threadId) !== rowKey(shownThread())) return
  const previous = useWeb.getState().tabs
  useWeb.setState({ tabs: next })
  followTabClosedElsewhere(previous, next)
}

/**
 * TODO 1329: the row is shared by every window showing the conversation. When another window closes the tab this window has in front, main
 * drops that tab's views here too and this window's current tab becomes none: move on the same way as closing it here (`closeViewerUri`).
 * Not while this window closes its own shown tab (`closeWebTab` does that itself).
 */
function followTabClosedElsewhere(previous: WebTabsState, next: WebTabsState): void {
  if (previous.activeId === null || isClosingShownWebTab()) return
  if (rowKey(previous.threadId) !== rowKey(next.threadId)) return
  if (next.tabs.some((tab) => tab.id === previous.activeId)) return
  const closed = previous.tabs.find((tab) => tab.id === previous.activeId)
  const shown = useStore.getState().selectedUri
  if (closed === undefined || shown === null || shown !== closed.url) return
  closeViewerUri(shown)
}

/** TODO 1329: the window now shows `threadId`: show that conversation's row (from the cache, no current tab) and tell main. */
function switchRow(threadId: string | null): void {
  const cached = rowCache.get(rowKey(threadId))
  useWeb.setState({ tabs: { tabs: cached?.tabs ?? [], activeId: null, threadId } })
  void window.aios.web.setThread(threadId).then(acceptWebTabs)
}

/** What `initWebRows` subscribed to (undone by `resetWebForTest`). */
let rowsTeardown: (() => void)[] | null = null

/**
 * TODO 1329: once per window, before the Web pane's first load (the Sidebar's `initWeb` and the Web pane call it). Tells main the
 * conversation shown and follows `activeThreadId` - synchronously on purpose: `selectThread` sets it before the effects that load the
 * restored page run, so main always knows the row first. Subscribes to the tab notices.
 */
export function initWebRows(): void {
  if (rowsTeardown !== null || typeof window === 'undefined' || window.aios?.web?.setThread === undefined) return
  const web = window.aios.web
  rowsTeardown = [
    web.onTabsChanged(acceptWebTabs),
    useThreads.subscribe((state, previous) => {
      if (state.activeThreadId !== previous.activeThreadId) switchRow(state.activeThreadId)
    })
  ]
  switchRow(shownThread())
}

/** Once per window (the Sidebar calls it at startup). Follows this window's tab row and subscribes to notifications. */
export function initWeb(): void {
  if (initialized || typeof window === 'undefined' || window.aios?.web?.tabs === undefined) return
  initialized = true
  const web = window.aios.web
  if (web.setThread !== undefined) initWebRows()
  else {
    web.onTabsChanged(acceptWebTabs)
    void web.tabs().then(acceptWebTabs)
  }
  web.onDataChanged((change) => {
    if (change === 'history') void web.history().then((history) => useWeb.setState({ history }))
    else if (change === 'favorites') void web.favorites().then((favorites) => useWeb.setState({ favorites }))
    // Code review (TODO 722): for a favicon-only change, re-fetch just the map (the list is not re-read).
    else void web.favicons().then((favicons) => useWeb.setState({ favicons }))
  })
  void web.history().then((history) => useWeb.setState({ history }))
  void web.favorites().then((favorites) => useWeb.setState({ favorites }))
  void web.favicons().then((favicons) => useWeb.setState({ favicons }))
  void web.sections().then((sections) => useWeb.setState({ sections }))
}

/**
 * Has main load `url` for the Web pane. TODO 1580: main refuses an isolated local page that is no longer open in this conversation or would not be
 * served now; its file is shown in Preview instead. Nothing here opens a page: main alone decides what a local page URL shows.
 */
export async function loadWebPage(url: string): Promise<void> {
  const threadId = shownThread()
  const loaded = await window.aios.web.load(url, takeUserLoad(url))
  if (loaded !== false || !isLocalHtmlUrl(url)) return
  const file = await window.aios.web.localFile(url).catch(() => null)
  if (shownThread() !== threadId || useStore.getState().selectedUri !== url) return
  const store = useStore.getState()
  const history = threadId === null ? undefined : store.viewerHistories[threadId]
  if (threadId !== null && history !== undefined && file !== null) store.setViewerHistory(threadId, replaceSteps(history, url, file))
  withNavigating(() => store.select(file, { keepTransient: true }))
}

/**
 * Shows `url` in ViewerPane. If the same URL is already `selectedUri`, `select` does not reload it, so make it load directly
 * (so that main's current tab gets the URL when switching tabs / opening the same page in a new tab).
 */
function show(url: string): void {
  const state = useStore.getState()
  if (state.selectedUri === url) {
    if (isWebPageUrl(url) && !state.viewerDeferred) void loadWebPage(url)
    // Still a request to show: a folded viewer opens (TODO 1297 review).
    state.noteViewerOpen()
    return
  }
  state.select(url)
}

/**
 * TODO 1329: the restore on a conversation switch kept `selectedUri` because the new conversation's page is the same URL as the one on
 * screen (or the handoff kept the screen). The view still shows the previous conversation's tab, and no `select` happens, so load it
 * here: main picks this conversation's tab showing it (or makes one) and only swaps a live view in. Nothing for files or blank tabs.
 */
export function loadShownWebPage(): void {
  const { selectedUri, viewerDeferred } = useStore.getState()
  if (selectedUri === null || !isWebPageUrl(selectedUri) || viewerDeferred) return
  void loadWebPage(selectedUri)
}

/** A row of the tab list was pressed: make that tab the current tab and show it. */
export function showWebTab(tab: WebTab): void {
  void window.aios.web.activateTab(tab.id)
  useWeb.setState((state) => ({ tabs: { ...state.tabs, activeId: tab.id } }))
  show(tab.url)
}

/**
 * Takes `closedUri` (the view that was in front) out of a conversation's viewer history and shows what comes next there
 * (TODO 1297 / 1326, ARCHITECTURE 5.5): the nearest earlier step that can still be shown, else the nearest later one, else the empty
 * state (`planViewerClose`). A Web step counts only while a tab of this window still shows it. One rule for files and Web tabs
 * (⌘W, the Sidebar's tab close, and a closed tab met on a conversation switch). The move is not a new history step, so it runs
 * under the `navigating` marker. `threadId` defaults to the conversation being shown.
 */
export function closeViewerUri(closedUri: string, threadId?: string): void {
  const store = useStore.getState()
  const owner = threadId ?? useThreads.getState().activeThreadId
  if (owner === null) {
    store.select(null)
    return
  }
  // TODO 1329: `tabs` is this conversation's row (the one the window shows).
  const plan = planViewerClose(store.viewerHistories[owner] ?? EMPTY_HISTORY, closedUri, useWeb.getState().tabs)
  store.setViewerHistory(owner, plan.history)
  const target = plan.target
  withNavigating(() => {
    if (target.kind === 'tab') showWebTab(target.tab)
    else if (target.kind === 'file')
      store.select(target.uri, {
        ...(target.highlight === null ? {} : { highlight: target.highlight }),
        ...(target.position === null ? {} : { restore: target.position })
      })
    else store.select(null)
  })
}

/** For tests: forget the rows seen and let `initWeb` run again. */
export function resetWebForTest(): void {
  for (const off of rowsTeardown ?? []) off()
  rowsTeardown = null
  rowCache.clear()
  initialized = false
}

/**
 * TODO 1329 / 1334: the handoff to a lighter conversation copies the source's tab row (`thread-workspace.ts`). Main copies it only into an
 * empty row, with new tab ids. The source keeps its own row.
 */
export async function copyWebTabsTo(fromId: string, toId: string): Promise<void> {
  if (window.aios.web.copyTabs === undefined) return
  await window.aios.web.copyTabs(fromId, toId)
}

/**
 * Closes a tab (the Sidebar's open tabs, ⌘W). If it is the tab in front (the current tab, with ViewerPane showing it), the
 * conversation's viewer history decides what comes next, the same way as closing a file (`closeViewerUri`, TODO 1326 owner decision
 * 2026-11-23): an earlier step that is still open, else a later one, else the empty state. **Never the window's neighbor tab** - main
 * leaves no current tab after the close (`removeTab`), so its pick cannot reach the screen. Closing a tab that is not in front
 * changes nothing on screen.
 */
export async function closeWebTab(id: string): Promise<void> {
  const before = useWeb.getState().tabs
  const wasActive = before.activeId === id
  const closedUrl = before.tabs.find((tab) => tab.id === id)?.url ?? null
  // What was shown before closing (it can change during the await, so note it first).
  const shownBefore = useStore.getState().selectedUri
  const closingShown = wasActive && shownBefore !== null && isWebPaneUri(shownBefore)
  if (closingShown) closingShownWebTabs += 1
  let next: WebTabsState
  try {
    next = await window.aios.web.closeTab(id)
  } finally {
    if (closingShown) closingShownWebTabs -= 1
  }
  acceptWebTabs(next)
  if (!closingShown) {
    // TODO 1329 (3): a tab that was not in front leaves no blank step behind (what is shown does not change).
    const owner = useThreads.getState().activeThreadId
    if (owner !== null && closedUrl !== null) {
      const histories = useStore.getState().viewerHistories
      const source = histories[owner]
      const dropped = dropClosedTabSteps(source, closedUrl, next)
      if (dropped !== (source ?? EMPTY_HISTORY)) useStore.getState().setViewerHistory(owner, dropped)
    }
    return
  }
  // Something else was opened while main closed the tab (a file, a History row): that wins. The closing tab's own late
  // navigation cannot get here (`isClosingShownWebTab`).
  if (useStore.getState().selectedUri !== shownBefore) return
  closeViewerUri(shownBefore)
}

/**
 * TODO 1388 stage 2: the AI badge's "Stop" - the AI's tab becomes the person's (main checks the tab is the AI's, closes the AI's view and
 * reloads the page in the person's own session if it is shown). The AI can no longer read or operate it.
 */
export async function releaseAgentWebTab(id: string): Promise<void> {
  acceptWebTabs(await window.aios.web.releaseAgentTab(id))
}

/**
 * Closes of the shown tab waiting for main (TODO 1326 review Y3). While one is in flight, a `navigated` from the view can only be the
 * closing tab's own (a redirect or pushState that main sent just before it dropped the view - main forwards events from the shown
 * view only, and that view is the closing tab's). Taking it would `select` the closing page's new URL, so `closeWebTab` would
 * think something else had been opened and stop, leaving a Web pane with no current tab and nothing to load. `WebViewerPane`
 * drops such events. After main's reply the view is gone and sends nothing more.
 */
let closingShownWebTabs = 0

export function isClosingShownWebTab(): boolean {
  return closingShownWebTabs > 0
}

/**
 * Opens a URL. With `newTab`, in a new tab (a link in an answer, Cmd+click); if false, in the current tab (a plain click on a row of History / Favorite,
 * same as Chrome).
 */
export function openWebUrl(url: string, newTab: boolean, user = false): void {
  if (!isWebViewerUrl(url)) return
  // The default is false: only a human handler passes `user` true (a viewer's iframe message, the AI's `openAgentWebUrl` and anything
  // undecided stay false, and a false open drops any earlier mark for this URL).
  if (user) markUserLoad(url)
  else clearUserLoad(url)
  if (newTab) void window.aios.web.newTab(url)
  show(url)
}

/**
 * TODO 560: the tab that is showing `url` right now (exact match excluding `#`). A tab that navigated after being opened has a different URL, so it is a different one.
 * Only the row this window shows is looked at (TODO 1329: this conversation's tabs; it never jumps to another conversation or window). The current tab is checked first.
 */
export function findOpenWebTab(tabs: WebTabsState, url: string): WebTab | null {
  const key = webPageKey(url)
  if (key === null) return null
  const same = (tab: WebTab): boolean => webPageKey(tab.url) === key
  const active = tabs.tabs.find((tab) => tab.id === tabs.activeId)
  if (active !== undefined && same(active)) return active
  return tabs.tabs.find(same) ?? null
}

/**
 * TODO 560: open from a row of History / Favorite. If a tab for the same page is already open, just move to it (no reload).
 * If not, as before (with `newTab` a new tab, otherwise the current tab). Cmd+click and "Open in new tab" are
 * an explicit new tab, so they open a new tab even if one is already open.
 */
export function openSavedWebUrl(url: string, newTab: boolean, user = false): void {
  if (!isWebViewerUrl(url)) return
  const existing = newTab ? null : findOpenWebTab(useWeb.getState().tabs, url)
  if (existing === null) {
    openWebUrl(url, newTab, user)
    return
  }
  const state = useStore.getState()
  // If it is already the current tab being shown, do nothing (a `show` of the same URL would be a reload) beyond
  // opening a folded viewer (TODO 1297 review).
  if (existing.id === useWeb.getState().tabs.activeId && state.selectedUri === existing.url) {
    state.noteViewerOpen()
    return
  }
  showWebTab(existing)
}

/**
 * TODO 822: the AI (the gateway's `openUrl`) opens it. If a tab for the same page exists, just move to it; otherwise a new tab
 * (does not overwrite the tab the user is looking at, and does not add a tab on every request).
 * TODO 1329 / 1388: `agent` is what main put on the command. Its ticket goes back with the `web.newTab`, which is the only way a tab
 * becomes the AI's (main checks it; a second window with the same ticket gets the first one's tab). `newTab` always opens a new tab;
 * `tabId` loads the page into that tab of this conversation's row (an AI tab main checked) and does nothing if this window lacks it.
 */
export function openAgentWebUrl(url: string, agent?: AgentOpenSpec): void {
  if (!isWebViewerUrl(url)) return
  clearUserLoad(url)
  if (agent?.tabId !== undefined) {
    const tab = useWeb.getState().tabs.tabs.find((item) => item.id === agent.tabId)
    if (tab === undefined) return
    void window.aios.web.activateTab(tab.id)
    useWeb.setState((state) => ({ tabs: { ...state.tabs, activeId: tab.id } }))
    show(url)
    return
  }
  const existing = agent?.newTab === true ? null : findOpenWebTab(useWeb.getState().tabs, url)
  if (existing !== null) {
    openSavedWebUrl(url, false, false)
    return
  }
  void window.aios.web.newTab(url, agent?.ticket)
  show(url)
}

/**
 * TODO 1367: the HTML viewer's "Open in Web view". main re-validates `fileUri` (the file the host is displaying) and issues the page URL of
 * an isolated local page; it opens in a new tab, or the tab already showing that file comes to the front (no reload - the heading's
 * reload reads the file again). Returns why main refused, or null.
 */
export async function openLocalHtmlInWebView(fileUri: string, pluginId: string): Promise<LocalHtmlRefusal | null> {
  const result = await window.aios.web.openLocal(fileUri, pluginId)
  if (!result.ok) return result.reason
  showLocalHtmlPage(result.url)
  return null
}

/**
 * Shows a local page main issued (the button above, or the AI's `openFile`, TODO 1575): the tab already showing that file comes to the front,
 * else a new tab. For the AI's call main has the page read again itself, so nothing is reloaded from here.
 */
export function showLocalHtmlPage(url: string): void {
  const existing = findOpenWebTab(useWeb.getState().tabs, url)
  if (existing === null) {
    void window.aios.web.newTab(url)
    show(url)
  } else showWebTab(existing)
}

/**
 * Puts focus in the URL field (TODO 554. The Cmd+L wiring - TODO 531 - only needs to call this). If ViewerPane is not showing
 * web, nothing happens (the signal is only counted).
 */
export function focusWebAddress(): void {
  useWeb.setState((state) => ({ focusAddress: state.focusAddress + 1 }))
}

/** Whether `url` is already registered as a Favorite. Favorite rows are held in the form passed through `persistableWebUrl`, so convert to the same form before comparing. */
export function isFavoriteUrl(favorites: readonly WebFavorite[], url: string): boolean {
  const stored = persistableWebUrl(url)
  return stored !== null && favorites.some((favorite) => favorite.url === stored)
}

/** The star was pressed: remove it if registered, add it if not. */
export function toggleFavorite(url: string, title: string): void {
  if (!isWebViewerUrl(url)) return
  const stored = persistableWebUrl(url)
  const existing = useWeb.getState().favorites.find((favorite) => favorite.url === stored)
  if (existing !== undefined) void window.aios.web.removeFavorite(existing.id)
  else void window.aios.web.addFavorite(url, title)
}

/** From the message of main's exception (`aios-reason:<code>`), tells whether it is `chrome-import-blocked`. */
function isChromeImportBlocked(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return parseReason(message)?.code === 'chrome-import-blocked'
}

/**
 * TODO 676: the list of profiles selectable in "Import from Chrome" (with display name and count). null if Chrome is not found, and an
 * empty array if found but no profile has Bookmarks. Main just re-reads it, and it is not kept in the record.
 *
 * Code review of TODO 687: when launched with a non-default userData, main refuses by throwing `chrome-import-blocked`
 * (`reasonError`). It is rethrown as is - `runChromeImport` tells it apart and picks the message.
 */
export function chromeImportProfiles(): Promise<readonly ChromeImportProfile[] | null> {
  return window.aios.web.chromeProfiles()
}

/** TODO 676: imports the chosen profile. If something was added, the Favorite list is re-fetched via `onDataChanged`. */
export function importChromeFavorites(profileDir: string): Promise<ChromeImportResult | null> {
  return window.aios.web.importChrome(profileDir)
}

/**
 * TODO 723: the icon (data URL) of the user's Chrome.app. Asks main only once and returns the same Promise afterwards
 * (the same simplification as main's cache). null if it cannot be read or is not installed (the caller falls back to a generic icon).
 */
let chromeIconCache: Promise<string | null> | null = null
export function chromeAppIconUrl(): Promise<string | null> {
  if (chromeIconCache === null) {
    chromeIconCache = window.aios.web.chromeIcon().catch(() => null)
  }
  return chromeIconCache
}

/**
 * TODO 676: the sentence for the import result ("Imported N (M already existed) (K could not be imported because of the limit of 500)").
 * A pure function, kept outside so it is easy to test.
 * **Code review fix**: the number skipped because of the limit (`skippedOverLimit`) is also shown - before the fix it was counted
 * (`ChromeImportResult.skippedOverLimit`) but appeared nowhere in the message, and the entries that could not be imported silently vanished.
 */
export function chromeImportResultMessage(t: Translate, result: ChromeImportResult): string {
  const parts = [
    t(result.imported === 1 ? 'web.favorites.chromeImport.done.one' : 'web.favorites.chromeImport.done.other', {
      imported: result.imported
    })
  ]
  if (result.alreadyPresent > 0) {
    parts.push(
      t(
        result.alreadyPresent === 1
          ? 'web.favorites.chromeImport.existing.one'
          : 'web.favorites.chromeImport.existing.other',
        { existing: result.alreadyPresent }
      )
    )
  }
  if (result.skippedOverLimit > 0) {
    parts.push(
      t(
        result.skippedOverLimit === 1
          ? 'web.favorites.chromeImport.skipped.one'
          : 'web.favorites.chromeImport.skipped.other',
        { skipped: result.skippedOverLimit, limit: MAX_WEB_FAVORITES }
      )
    )
  }
  return parts.join(' ')
}

/** How long the result sentence is shown (no dialog; it just disappears). */
export const CHROME_IMPORT_MESSAGE_MS = 6000

let chromeImportMessageTimer: ReturnType<typeof setTimeout> | null = null

/** Puts the import result (or a reason such as "not found") in the record, and clears it after a while. */
export function setChromeImportMessage(message: string | null): void {
  useWeb.setState({ chromeImportMessage: message })
  if (chromeImportMessageTimer !== null) clearTimeout(chromeImportMessageTimer)
  chromeImportMessageTimer = message === null ? null : setTimeout(() => setChromeImportMessage(null), CHROME_IMPORT_MESSAGE_MS)
}

/**
 * The whole flow after pressing "Import from Chrome". If there is one profile it goes ahead without asking, and if several it uses
 * `openMenu` (ContextMenu) to let the user choose (per the no-dialog policy).
 */
export async function runChromeImport(
  t: Translate,
  openMenu: (
    event: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number },
    items: readonly { readonly key: string; readonly label: string; readonly onSelect: () => void }[]
  ) => void,
  point: { readonly clientX: number; readonly clientY: number }
): Promise<void> {
  let profiles: readonly ChromeImportProfile[] | null
  try {
    profiles = await chromeImportProfiles()
  } catch (err) {
    // Code review of TODO 687: main refuses when launched with a non-default userData. Tell it apart with a different message.
    setChromeImportMessage(t(isChromeImportBlocked(err) ? 'reason.chrome-import-blocked' : 'web.favorites.chromeImport.unavailable'))
    return
  }
  if (profiles === null) {
    setChromeImportMessage(t('web.favorites.chromeImport.unavailable'))
    return
  }
  if (profiles.length === 0) {
    setChromeImportMessage(t('web.favorites.chromeImport.noProfiles'))
    return
  }
  const importOne = async (dir: string): Promise<void> => {
    let result: ChromeImportResult | null
    try {
      result = await importChromeFavorites(dir)
    } catch (err) {
      setChromeImportMessage(t(isChromeImportBlocked(err) ? 'reason.chrome-import-blocked' : 'web.favorites.chromeImport.unavailable'))
      return
    }
    setChromeImportMessage(
      result === null ? t('web.favorites.chromeImport.unavailable') : chromeImportResultMessage(t, result)
    )
  }
  const only = profiles.length === 1 ? profiles[0] : undefined
  if (only !== undefined) {
    await importOne(only.dir)
    return
  }
  openMenu(
    { preventDefault: () => {}, stopPropagation: () => {}, clientX: point.clientX, clientY: point.clientY },
    profiles.map((profile) => ({
      key: profile.dir,
      label: t('web.favorites.chromeImport.profileLabel', { name: profile.name, count: profile.count }),
      onSelect: () => void importOne(profile.dir)
    }))
  )
}

/** The collapse / height of the Sidebar's three windows was changed (the record is replaced immediately and main is made to write it). */
export function setWebSections(sections: WebSectionsLayout): void {
  useWeb.setState({ sections })
  void window.aios.web.setSections(sections)
}

/** The current tab's title (the name used when registering with the star). Empty if the URL differs. */
export function activeTabTitle(state: WebState, url: string): string {
  const tab = state.tabs.tabs.find((item) => item.id === state.tabs.activeId)
  return tab !== undefined && tab.url === url ? tab.title : ''
}
