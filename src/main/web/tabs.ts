/**
 * Web tabs in main (TODO 522 / 1329, ARCHITECTURE 5.2.1). **It does not import electron** (tests use plain objects).
 *
 * - **The tab row is per conversation** (TODO 1329, owner decision 2026-12-08). `WebTabRows` holds one row per conversation,
 *   shared by every window showing that conversation, and `WebTabRowsMemory` keeps it in `web.threadTabs`.
 * - `WebTabs` is one window's view of the rows: which conversation it shows, its current tab (per window, reset to none on a
 *   switch), the tab its view is loading (`viewTabId`) and **its own row while it shows no conversation** (the per-window row of
 *   522, still kept in `web.tabs` by `WebTabsMemory`; rows of earlier versions land there and are not split among conversations).
 * - When the tab changes, the renderer does `select(tab.url)` -> `web.load`. Views stay per window (`WebViewHost`, TODO 530:
 *   up to 3 live per window), keyed by tab id; tab ids are unique within a launch across all rows.
 * - `viewTabId` is "the tab the view is currently loading". It keeps navigation or titles coming from the view right after the tab
 *   changes (before the renderer's `load` arrives) from being attached to the new current tab.
 * - `AgentOpenTickets` lets main tell a tab the AI opened (`openUrl`) from one a person opened, from main's own evidence only.
 * - On shutdown (`shutdown`) pending writes are flushed and nothing is written afterwards (nothing is written after the DB is closed, 12.9).
 */
import { localHtmlTokenOf } from '@shared/local-html.js'
import {
  WEB_BLANK_URL,
  cleanWebTitle,
  insertTab,
  isWebPageUrl,
  isWebRowKey,
  patchTab,
  pickStoredTabSet,
  removeTab,
  toStoredTabs,
  upsertStoredTabRow,
  upsertStoredTabSet,
  webPageKey,
  type StoredWebTab,
  type StoredWebTabRow,
  type StoredWebTabSet,
  type WebTab,
  type WebTabOpener,
  storedWebTabOpener,
  type WebTabsState
} from '@shared/web-tabs.js'
import { isWebViewerUrl } from '@shared/open-external.js'

let nextTabSerial = 0

/** A tab id (unique within a launch across every row. Not written to the memory). */
function newTabId(): string {
  nextTabSerial += 1
  return `t${nextTabSerial}`
}

function fromStored(tab: StoredWebTab): WebTab {
  const opener = storedWebTabOpener(tab.opener)
  const requested = opener === 'released' && tab.requested === true
  const unverified = opener === 'released' && tab.unverified === true
  return {
    id: newTabId(),
    url: tab.url,
    title: tab.title,
    favicon: null,
    ...(opener !== null ? { opener } : {}),
    ...(requested ? { requested } : {}),
    ...(unverified ? { unverified } : {})
  }
}

/** The same page for the restore's check (`#` does not change what is loaded). */
function samePage(a: string, b: string): boolean {
  const cut = (url: string): string => (url.includes('#') ? url.slice(0, url.indexOf('#')) : url)
  return cut(a) === cut(b)
}

// ---------------------------------------------------------------------------
// The conversations' rows (TODO 1329)
// ---------------------------------------------------------------------------

export interface WebTabRowsDeps {
  /** The remembered row of a conversation, read the first time the row is used in this launch (null if none). */
  stored?(threadId: string): readonly StoredWebTab[] | null
  /** A conversation's row changed (the memory writes it). */
  save?(threadId: string, tabs: readonly WebTab[]): void
}

/** One tab row per conversation, shared by every window showing that conversation (TODO 1329). */
export class WebTabRows {
  private readonly rows = new Map<string, readonly WebTab[]>()
  private readonly listeners = new Set<(threadId: string) => void>()

  constructor(private readonly deps: WebTabRowsDeps = {}) {}

  /** The row of `threadId` (restored from the memory the first time). */
  tabs(threadId: string): readonly WebTab[] {
    const known = this.rows.get(threadId)
    if (known !== undefined) return known
    let stored: readonly StoredWebTab[] | null = null
    try {
      stored = this.deps.stored?.(threadId) ?? null
    } catch {
      stored = null
    }
    const restored = (stored ?? []).map(fromStored)
    this.rows.set(threadId, restored)
    return restored
  }

  /** Replaces a conversation's row. Every window showing it is told (`subscribe`). Nothing happens if it is the same array. */
  set(threadId: string, tabs: readonly WebTab[]): void {
    if (this.tabs(threadId) === tabs) return
    this.rows.set(threadId, tabs)
    this.deps.save?.(threadId, tabs)
    for (const listener of [...this.listeners]) listener(threadId)
  }

  /** The conversation whose row (among the rows used in this launch) holds tab `tabId`. */
  threadOf(tabId: string): string | null {
    for (const [threadId, tabs] of this.rows) if (tabs.some((tab) => tab.id === tabId)) return threadId
    return null
  }

  /**
   * TODO 1334 / 1329: the handoff to a lighter conversation copies the source's row to the new one (`thread-workspace.ts`). Only into an
   * empty row; new tab ids (views stay with the source's tabs); http(s) and blank tabs only (a local HTML page's token is per launch and
   * per file, so it is not carried). An AI tab (or one taken back from the AI) is copied as `'released'` (TODO 1388 review fix 1: the
   * AI's page is not loaded in the person's session and not read by the AI until the person loads it); other tabs are a person's.
   */
  copy(fromId: string, toId: string): boolean {
    if (fromId === toId || this.tabs(toId).length > 0) return false
    const source = this.tabs(fromId).filter((tab) => tab.url === WEB_BLANK_URL || isWebViewerUrl(tab.url))
    if (source.length === 0) return false
    this.set(
      toId,
      source.map((tab) => ({
        id: newTabId(),
        url: tab.url,
        title: tab.title,
        favicon: tab.favicon,
        ...(tab.opener !== undefined && tab.url !== WEB_BLANK_URL ? { opener: 'released' as const } : {}),
        ...(tab.opener === 'released' && tab.requested === true && tab.url !== WEB_BLANK_URL ? { requested: true as const } : {}),
        ...(tab.opener === 'released' && tab.unverified === true && tab.url !== WEB_BLANK_URL ? { unverified: true as const } : {})
      }))
    )
    return true
  }

  /**
   * TODO 1388 (owner decision 2026-12-11): the AI's `openUrl` of `url` while **no window shows** `threadId`. The page is not loaded by
   * anyone now, and not loaded by itself when the person comes back either: it waits in the conversation's row as a tab that only the
   * person's own load opens (`opener: 'released'`, `requested` for the line above "Load"; `WebTabs.willLoadBy` refuses every other
   * load of it, the gateway refuses to read or capture it). A tab of the row already waiting on the same URL is reused. False when
   * it cannot be placed (not a conversation, not an http(s) page, the row is full): the caller then remembers nothing.
   */
  hold(threadId: string, url: string): boolean {
    if (!isWebRowKey(threadId) || !isWebViewerUrl(url)) return false
    const tabs = this.tabs(threadId)
    if (tabs.some((tab) => tab.opener === 'released' && tab.url === url)) return true
    const tab: WebTab = { id: newTabId(), url, title: '', favicon: null, opener: 'released', requested: true }
    const next = insertTab({ tabs, activeId: null }, tab)
    if (next.tabs.length === tabs.length) return false
    this.set(threadId, next.tabs)
    return true
  }

  subscribe(listener: (threadId: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

// ---------------------------------------------------------------------------
// One window's view of the rows
// ---------------------------------------------------------------------------

export interface WebTabsDeps {
  /** What the window shows changed (send to this window's renderer). */
  onChange(state: WebTabsState): void
  /** The window's own row (shown while it shows no conversation) changed: the memory of `web.tabs` writes it. */
  onOwnChange?(state: WebTabsState): void
  /** The conversations' rows (one per app). Absent: a private one (tests of a single window). */
  rows?: WebTabRows
}

/** Where a tab lives: the window's own row or a conversation's row. */
type RowRef = { readonly own: true } | { readonly own: false; readonly threadId: string }

export class WebTabs {
  private readonly rows: WebTabRows
  /** The conversation this window shows (null = none: its own row is shown). */
  private threadId: string | null = null
  /** The window's own row (TODO 1329: only shown while no conversation is; the per-window row of 522). */
  private own: readonly WebTab[] = []
  /** The own row's current tab, kept for its memory (`active` of `web.tabs`) while another row is shown. */
  private ownActive: string | null = null
  /** This window's current tab in the row it shows (per window; none after a conversation switch). */
  private activeId: string | null = null
  /** The tab the view is currently loading. If null, notifications from the view are attached to no tab. */
  private viewTabId: string | null = null
  /**
   * Tabs whose URL was copied by `willLoad` (598-3). A "document navigation to the same URL" without this mark is a reload (Cmd+R, the button),
   * and Chromium does not emit `page-title-updated` when the title does not change, so the title is not emptied.
   */
  private readonly urlReplaced = new Set<string>()
  /**
   * TODO 1564: a load of `from` ended without a page while the window showed something else, so the tab shows `to` but the renderer was not
   * told. The conversation left in the middle of it remembers `from`; its restore is answered with this tab (`takeUnreached`).
   */
  private readonly unreached = new Map<string, { readonly from: string; readonly to: string }>()
  private lastSent: WebTabsState | null = null
  private lastOwnSaved: { tabs: readonly WebTab[]; active: string | null } | null = null
  private readonly unsubscribe: () => void

  constructor(private readonly deps: WebTabsDeps) {
    this.rows = deps.rows ?? new WebTabRows()
    this.unsubscribe = this.rows.subscribe((threadId) => {
      if (threadId === this.threadId) this.rowChanged()
    })
  }

  /** The conversation this window shows (null = none). */
  get thread(): string | null {
    return this.threadId
  }

  get current(): WebTabsState {
    return { tabs: this.rowTabs(), activeId: this.activeId, threadId: this.threadId }
  }

  /** The window's own row with its current tab (what `web.tabs` keeps). */
  get ownState(): WebTabsState {
    return { tabs: this.own, activeId: this.ownActive }
  }

  get activeTab(): WebTab | null {
    return this.rowTabs().find((tab) => tab.id === this.activeId) ?? null
  }

  /**
   * TODO 1329: the window now shows `threadId` (null, or anything that is not a conversation id, = none). Its current tab becomes none:
   * the restore's `load` then picks the tab showing the remembered page (`willLoad`). Returns what the window shows now.
   */
  setThread(threadId: unknown): WebTabsState {
    const next = isWebRowKey(threadId) ? threadId : null
    if (next === this.threadId) return this.current
    this.threadId = next
    this.activeId = null
    this.emit()
    return this.current
  }

  /** Restores the window's own row from the memory (only the first time). */
  restore(tabs: readonly StoredWebTab[], active: number): WebTabsState {
    this.own = tabs.map(fromStored)
    this.ownActive = this.own[active]?.id ?? this.own[0]?.id ?? null
    if (this.threadId === null) this.activeId = this.ownActive
    this.lastOwnSaved = { tabs: this.own, active: this.ownActive }
    return this.current
  }

  /**
   * A new tab in the row the window shows (to the right of the current tab, and it becomes the current tab). If `url` is not http(s)
   * or a local HTML page URL (TODO 1367, only a shape here; the view loads only one main issued), a blank tab. Null at the limit.
   * `opener` is main's own finding (`AgentOpenTickets`), never the renderer's.
   */
  open(url: unknown, opener?: WebTabOpener): WebTabsState | null {
    const tab: WebTab = {
      id: newTabId(),
      url: isWebPageUrl(url) ? url : WEB_BLANK_URL,
      title: '',
      favicon: null,
      ...(opener === 'agent' && isWebPageUrl(url) ? { opener } : {})
    }
    const next = insertTab({ tabs: this.rowTabs(), activeId: this.activeId }, tab)
    if (next.tabs.length === this.rowTabs().length) return null
    this.commit(next.tabs, next.activeId)
    return this.current
  }

  /** Changes the current tab (only within the row the window shows). False for an unknown id. */
  activate(id: unknown): boolean {
    if (typeof id !== 'string' || !this.rowTabs().some((tab) => tab.id === id)) return false
    if (this.activeId !== id) {
      this.activeId = id
      this.emit()
    }
    return true
  }

  /**
   * Closes a tab of the row the window shows (a tab of another row cannot be closed from here). If the view was showing the closed
   * tab, later notifications from the view are attached to no tab. Closing the current tab leaves no current tab (TODO 1326,
   * `removeTab`): the renderer picks what to show next. The caller closes that tab's views in every window.
   */
  close(id: unknown): boolean {
    if (typeof id !== 'string') return false
    const next = removeTab({ tabs: this.rowTabs(), activeId: this.activeId }, id)
    if (next.tabs.length === this.rowTabs().length) return false
    if (this.viewTabId === id) this.viewTabId = null
    this.urlReplaced.delete(id)
    this.unreached.delete(id)
    this.commit(next.tabs, next.activeId)
    return true
  }

  /**
   * Right before making the view load `url` (`web.load`). Copies the URL to the current tab and makes it the destination of the view's notifications.
   * If there is no current tab, a tab of the row already showing `url` becomes current (TODO 1326: closing the current tab leaves none,
   * and coming back to a conversation whose page is still open must not open it twice; TODO 1329: a conversation switch leaves none too);
   * else a new one is created. **A tab made here is never the AI's** (TODO 1329 review: the AI's `openUrl` always opens with `web.newTab`;
   * a load is a restore, History, the URL field or a tab that lost its current tab - when in doubt, no mark).
   */
  willLoad(url: string): string | null {
    let active = this.activeTab
    if (active === null) {
      const existing = this.rowTabs().find((tab) => tab.url === url)
      if (existing !== undefined) {
        this.activeId = existing.id
        this.emit()
      } else if (this.open(url) === null) return null
      active = this.activeTab
      if (active === null) return null
    }
    this.unreached.delete(active.id)
    if (active.url !== url) {
      this.urlReplaced.add(active.id)
      const patched = patchTab({ tabs: this.rowTabs(), activeId: this.activeId }, active.id, {
        url,
        title: active.url === WEB_BLANK_URL ? '' : active.title
      })
      this.commit(patched.tabs, this.activeId)
    }
    this.viewTabId = active.id
    return active.id
  }

  /**
   * TODO 1388 review fix 1: `willLoad` for the renderer's `web.load`. A tab taken back from the AI (`'released'`) loads only on a load
   * the person started (`person`: the "Load" button, the URL field) and then becomes a person's tab; anything else (a restore, a
   * conversation switch, a selection the renderer made by itself) is refused (false) and the tab is left as it is.
   */
  willLoadBy(url: string, person: boolean): string | null | false {
    if (!person && this.activeTab?.opener === 'released') return false
    if (!person && this.activeTab === null) {
      // With no current tab (a conversation switch, a restart), `willLoad` would pick the tab of the row already showing `url`. A
      // released one is not loaded, but it becomes the current tab (review fix 2-2), so the window shows its address and "Load" (a
      // person's load from there - the button, the URL field, reload - goes through as one).
      // TODO 1388 (owner decision 2026-12-11): a waiting tab of the URL wins over a person's tab of the same URL (the restore of a page
      // the AI asked for while nobody looked must not load the person's copy instead).
      const rows = this.rowTabs()
      const target = rows.find((tab) => tab.url === url && tab.opener === 'released') ?? rows.find((tab) => tab.url === url) ?? null
      if (target?.opener === 'released') {
        this.activeId = target.id
        this.emit()
        return false
      }
      // TODO 1388 (review of bundle E): a remembered page whose tab is not in the row - the row was dropped from the memory (its limit),
      // the memory could not be read in this launch, or the row never had it. Nothing says the person loaded it (the AI may have asked
      // for it while nobody looked, or it was taken back from the AI), so it is **not** loaded: it waits in a tab for the person's own
      // load. When unsure, do not open (the restore's memory carries no mark of its own; the row is the only evidence).
      if (this.thread !== null && !rows.some((tab) => tab.opener !== 'released' && samePage(tab.url, url)) && isWebViewerUrl(url)) {
        const tab: WebTab = { id: newTabId(), url, title: '', favicon: null, opener: 'released', unverified: true }
        const next = insertTab({ tabs: rows, activeId: null }, tab)
        if (next.tabs.length > rows.length) this.commit(next.tabs, tab.id)
        return false
      }
    }
    const tabId = this.willLoad(url)
    if (person && tabId !== null) this.clearReleased(tabId)
    return tabId
  }

  /**
   * TODO 1388 stage 2 (the badge's "Stop"): a tab of the row the window shows that the AI opened is taken back from the AI. Review
   * fix 1: it becomes `'released'`, not a plain person's tab - the AI's page is not loaded in the person's session (with the person's
   * logins) until the person loads it, and the AI reads nothing of it meanwhile. False if the window's row has no such tab of the AI.
   * The caller drops the tab's views (the AI's session) and what main kept for the AI about it.
   */
  releaseAgent(id: unknown): boolean {
    if (typeof id !== 'string') return false
    const tabs = this.rowTabs()
    const index = tabs.findIndex((tab) => tab.id === id)
    if (index < 0 || tabs[index]!.opener !== 'agent') return false
    const next = tabs.map((tab, at) => (at === index ? { ...tab, opener: 'released' as const } : tab))
    this.commit(next, this.activeId)
    return true
  }

  /**
   * TODO 1388 review fix 1: the person loaded something in a tab taken back from the AI (a load they started: the "Load" button, the
   * URL field). It is a person's tab from now on. False if the tab is not in the window's row or has no `'released'` mark.
   */
  clearReleased(id: string): boolean {
    const tabs = this.rowTabs()
    const index = tabs.findIndex((tab) => tab.id === id)
    if (index < 0 || tabs[index]!.opener !== 'released') return false
    const { opener: _opener, requested: _requested, unverified: _unverified, ...personal } = tabs[index]!
    this.commit(
      tabs.map((tab, at) => (at === index ? personal : tab)),
      this.activeId
    )
    return true
  }

  /** The tab with this id, in the window's own row or in any conversation's row (null if none). */
  tab(id: string | null | undefined): WebTab | null {
    if (id === null || id === undefined) return null
    const ref = this.locate(id)
    return ref === null ? null : (this.tabsOf(ref).find((item) => item.id === id) ?? null)
  }

  /**
   * The view's main frame navigated. `full` is a per-document navigation (`did-navigate`); false is in-page (`#`, pushState).
   * `tabId` is that view's tab (TODO 530: a view per tab; it may belong to a row the window no longer shows). If omitted, `viewTabId`.
   */
  navigated(url: string, full: boolean, tabId?: string | null): void {
    const id = tabId ?? this.viewTabId
    const tab = this.tab(id)
    if (id === null || tab === null) return
    const sameHost = hostOf(tab.url) === hostOf(url)
    // 598-3: a document navigation to the same URL (a reload) keeps the title. A navigation after `willLoad` changed the URL empties it.
    const reload = full && url === tab.url && !this.urlReplaced.has(id)
    const unreached = this.unreached.get(id)
    if (full) {
      this.urlReplaced.delete(id)
      this.unreached.delete(id)
    } else if (unreached !== undefined && unreached.to === tab.url) this.unreached.set(id, { from: unreached.from, to: url })
    this.patch(id, {
      url,
      // The title is empty (= show the host name) from when the document changes until the next `page-title-updated`. The favicon, from when the host changes.
      ...(full && !reload ? { title: '' } : {}),
      ...(full && !sameHost ? { favicon: null } : {})
    })
  }

  /** The page title. */
  titled(title: string, tabId?: string | null): void {
    const id = tabId ?? this.viewTabId
    if (id === null || this.tab(id) === null) return
    this.patch(id, { title: cleanWebTitle(title) })
  }

  /**
   * TODO 601: loading the tab's view failed. A failed navigation delivers no title, so the label's title becomes the host name of the
   * failed URL (owner decision 2026-10-10. The previous page's title is not kept).
   */
  failed(url: string, tabId?: string | null): void {
    this.titled(hostOf(url) ?? '', tabId)
  }

  /**
   * TODO 1564: a load of `from` ended without a page and the tab's view still shows `url`: the address `willLoad` copied is taken back. The
   * title and the favicon were not touched by `willLoad`. Nothing if the tab has another address by now (another window loaded one).
   * `told`: the renderer shows this tab and takes its own address back too.
   */
  reverted(from: string, url: string, tabId: string | null, told: boolean): void {
    const id = tabId ?? this.viewTabId
    if (id === null || this.tab(id)?.url !== from) return
    this.urlReplaced.delete(id)
    if (told) this.unreached.delete(id)
    else this.unreached.set(id, { from, to: url })
    this.patch(id, { url })
  }

  /**
   * TODO 1564: a load of `url` that no person started, with no current tab (a conversation switch): if the row's tab was on its way to `url`
   * when the conversation was left and never got there, that tab becomes the current one and its real address is returned. The caller shows
   * that page and tells the renderer; nothing is ever loaded over it. Null (the usual rules) if a tab shows `url`, or if the tab's address
   * has changed since (another window moved it). Good for one restore.
   */
  takeUnreached(url: string): { readonly tabId: string; readonly url: string } | null {
    if (this.activeTab !== null) return null
    const rows = this.rowTabs()
    if (rows.some((tab) => samePage(tab.url, url))) return null
    const tab = rows.find((item) => {
      const entry = this.unreached.get(item.id)
      return item.opener !== 'released' && entry?.from === url && entry.to === item.url
    })
    if (tab === undefined) return null
    this.unreached.delete(tab.id)
    this.activeId = tab.id
    this.emit()
    return { tabId: tab.id, url: tab.url }
  }

  /**
   * TODO 1580: the window's renderer was reloaded. A local page in front is not "the tab the person is on" for what the new renderer restores:
   * no current tab, as after a conversation switch. Other tabs stay current as before.
   */
  leaveLocalPage(): void {
    if (localHtmlTokenOf(this.activeTab?.url) === null) return
    this.activeId = null
    this.emit()
  }

  /** TODO 1580: the tab of the row the window shows that holds the local page of `token` (null if none). */
  localPageTab(token: string): WebTab | null {
    return this.rowTabs().find((tab) => localHtmlTokenOf(tab.url) === token) ?? null
  }

  /** The favicon (data URL). `forUrl` is the tab's URL at the time of fetching - dropped if the tab moved on while fetching. */
  favicon(tabId: string, forUrl: string, dataUrl: string | null): void {
    const tab = this.tab(tabId)
    if (tab === null || hostOf(tab.url) !== hostOf(forUrl)) return
    this.patch(tabId, { favicon: dataUrl })
  }

  /** The tab that is currently the destination of the view's notifications (the marker used when fetching a favicon). */
  get viewTab(): WebTab | null {
    return this.tab(this.viewTabId)
  }

  /** The window closed: stop following the rows. */
  dispose(): void {
    this.unsubscribe()
  }

  private rowTabs(): readonly WebTab[] {
    return this.threadId === null ? this.own : this.rows.tabs(this.threadId)
  }

  private locate(id: string): RowRef | null {
    if (this.own.some((tab) => tab.id === id)) return { own: true }
    const threadId = this.rows.threadOf(id)
    return threadId === null ? null : { own: false, threadId }
  }

  private tabsOf(ref: RowRef): readonly WebTab[] {
    return ref.own ? this.own : this.rows.tabs(ref.threadId)
  }

  private patch(id: string, patch: Partial<Omit<WebTab, 'id'>>): void {
    const ref = this.locate(id)
    if (ref === null) return
    const next = patchTab({ tabs: this.tabsOf(ref), activeId: null }, id, patch).tabs
    if (ref.own) this.writeOwn(next)
    else this.rows.set(ref.threadId, next)
  }

  /** Writes the row the window shows and its current tab, then tells the window (once). */
  private commit(tabs: readonly WebTab[], activeId: string | null): void {
    this.activeId = activeId
    if (this.threadId === null) this.writeOwn(tabs)
    else if (tabs !== this.rows.tabs(this.threadId)) this.rows.set(this.threadId, tabs)
    this.emit()
  }

  private writeOwn(tabs: readonly WebTab[]): void {
    this.own = tabs
    if (this.threadId === null) this.emit()
    else this.saveOwn()
  }

  /** A row this window shows changed (here or in another window): a current tab that is gone becomes none. */
  private rowChanged(): void {
    if (this.activeId !== null && !this.rowTabs().some((tab) => tab.id === this.activeId)) this.activeId = null
    this.emit()
  }

  private emit(): void {
    if (this.threadId === null) {
      this.ownActive = this.activeId
      this.saveOwn()
    }
    const state = this.current
    const last = this.lastSent
    if (last !== null && last.tabs === state.tabs && last.activeId === state.activeId && last.threadId === state.threadId) return
    this.lastSent = state
    this.deps.onChange(state)
  }

  private saveOwn(): void {
    const last = this.lastOwnSaved
    if (last !== null && last.tabs === this.own && last.active === this.ownActive) return
    this.lastOwnSaved = { tabs: this.own, active: this.ownActive }
    this.deps.onOwnChange?.(this.ownState)
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Who opened a tab: the AI's `openUrl` (TODO 1329, for TODO 1388)
// ---------------------------------------------------------------------------

/** How long a ticket of the AI's `openUrl` waits for a window to open its tab. */
export const AGENT_OPEN_TICKET_MS = 10_000
const MAX_AGENT_OPEN_TICKETS = 32

/** What a window's `web.newTab` with a ticket does (`AgentOpenTickets.redeem`). */
export type AgentTicketUse =
  /** No valid ticket: a person's tab (the default). */
  | { readonly kind: 'none' }
  /** The first window to use the ticket: a new tab, the AI's. */
  | { readonly kind: 'new' }
  /** Another window already made the AI's tab for this ticket (the row is shared, TODO 1329): bring that tab to the front instead. */
  | { readonly kind: 'existing'; readonly tabId: string }

interface AgentOpenTicket {
  readonly threadId: string
  readonly key: string
  readonly views: ReadonlySet<number>
  readonly until: number
  tabId: string | null
  readonly waiters: ((tabId: string | null) => void)[]
}

/**
 * Tickets of the gateway's `openUrl` (TODO 1329 (a)(b), replacing the per-window marks of wave 117). Main issues one per call and puts it
 * on the `open` command it sends to every window showing the conversation (`ViewerCommand.agent`); a window's renderer hands it back with
 * the `web.newTab` that command makes. Only a `web.newTab` carrying a live ticket can make the AI's tab, so a person's new tab of the same
 * page in between can never take it (b), and a second window showing the same conversation brings forward the tab the first one made
 * instead of making another (a: the row is shared). The renderer only echoes a value main sent; main checks the window, the
 * conversation and the page again. **When in doubt, no mark** (a person's tab marked as the AI's is worse than the reverse).
 */
export class AgentOpenTickets {
  private readonly tickets = new Map<string, AgentOpenTicket>()

  constructor(
    private readonly newId: () => string,
    private readonly now: () => number = Date.now,
    private readonly setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms)
  ) {}

  /** A ticket for the AI's `openUrl` of `url` in `threadId`, sent to windows `views`. Null for anything but an http(s) page. */
  issue(threadId: string, url: string, views: readonly number[]): string | null {
    const key = isWebViewerUrl(url) ? webPageKey(url) : null
    if (key === null || !isWebRowKey(threadId) || views.length === 0) return null
    this.prune()
    const id = this.newId()
    this.tickets.set(id, { threadId, key, views: new Set(views), until: this.now() + AGENT_OPEN_TICKET_MS, tabId: null, waiters: [] })
    while (this.tickets.size > MAX_AGENT_OPEN_TICKETS) {
      const oldest = this.tickets.keys().next().value
      if (oldest === undefined) break
      this.settle(oldest)
    }
    return id
  }

  /** Window `view`, showing `threadId`, makes a new tab of `url` with `ticket` (any value from the renderer). */
  redeem(ticket: unknown, view: number, threadId: string | null, url: unknown): AgentTicketUse {
    if (typeof ticket !== 'string' || typeof url !== 'string' || threadId === null) return { kind: 'none' }
    const entry = this.tickets.get(ticket)
    if (entry === undefined || entry.until <= this.now()) return { kind: 'none' }
    if (!entry.views.has(view) || entry.threadId !== threadId || entry.key !== webPageKey(url)) return { kind: 'none' }
    return entry.tabId === null ? { kind: 'new' } : { kind: 'existing', tabId: entry.tabId }
  }

  /** The AI's tab of `ticket` was made (by the first window). Wakes `waitTab`. */
  opened(ticket: string, tabId: string): void {
    const entry = this.tickets.get(ticket)
    if (entry === undefined || entry.tabId !== null) return
    entry.tabId = tabId
    for (const wake of entry.waiters.splice(0)) wake(tabId)
  }

  /** The tab made for `ticket`: resolves when a window makes it, or with null after `ms` (or for an unknown or expired ticket). */
  waitTab(ticket: string, ms: number): Promise<string | null> {
    const entry = this.tickets.get(ticket)
    if (entry === undefined || entry.until <= this.now()) return Promise.resolve(null)
    if (entry.tabId !== null) return Promise.resolve(entry.tabId)
    return new Promise((resolve) => {
      let done = false
      const finish = (tabId: string | null): void => {
        if (done) return
        done = true
        resolve(tabId)
      }
      entry.waiters.push(finish)
      this.setTimer(() => finish(null), ms)
    })
  }

  private prune(): void {
    const now = this.now()
    for (const [id, entry] of [...this.tickets]) if (entry.until <= now) this.settle(id)
  }

  private settle(id: string): void {
    const entry = this.tickets.get(id)
    this.tickets.delete(id)
    for (const wake of entry?.waiters.splice(0) ?? []) wake(entry?.tabId ?? null)
  }
}

/**
 * `web.newTab` of window `view` (TODO 1329): a ticket main issued makes the AI's tab, or brings to the front the one another window
 * already made for it; anything else is a person's tab. False at the tab limit.
 */
export function openTabWithTicket(tabs: WebTabs, tickets: AgentOpenTickets, view: number, url: unknown, ticket: unknown): boolean {
  // TODO 1575: one tab per local page in a row (the same file has one token). Two windows showing the conversation both get the AI's `openFile`.
  const token = localHtmlTokenOf(url)
  const same = token === null ? undefined : tabs.current.tabs.find((tab) => localHtmlTokenOf(tab.url) === token)
  if (same !== undefined) return tabs.activate(same.id)
  const use = tickets.redeem(ticket, view, tabs.thread, url)
  if (use.kind === 'existing' && tabs.activate(use.tabId)) return true
  const state = tabs.open(url, use.kind === 'new' ? 'agent' : undefined)
  if (state === null) return false
  if (use.kind === 'new' && typeof ticket === 'string' && state.activeId !== null) tickets.opened(ticket, state.activeId)
  return true
}

// ---------------------------------------------------------------------------
// Memory of the conversations' rows (`web.threadTabs`, TODO 1329)
// ---------------------------------------------------------------------------

export interface WebTabRowsMemoryDeps {
  read(): readonly StoredWebTabRow[]
  write(rows: readonly StoredWebTabRow[]): void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/**
 * The stored rows of every conversation. Read once (on the first use); main is the only writer, so later writes start from what
 * it holds. **If the read fails nothing is written in this launch** (writing would replace every stored row with the few changed
 * ones): the rows work in memory and the stored ones are read again at the next launch.
 */
export class WebTabRowsMemory {
  private rows: readonly StoredWebTabRow[] | null = null
  private unreadable = false
  private readonly pending = new Map<string, readonly WebTab[]>()
  private timer: unknown = null
  private stopped = false

  constructor(private readonly deps: WebTabRowsMemoryDeps) {}

  /** The stored row of `threadId` (null if none). */
  stored(threadId: string): readonly StoredWebTab[] | null {
    return this.load().find((row) => row.threadId === threadId)?.tabs ?? null
  }

  /** A conversation's row changed (written in batches). */
  save(threadId: string, tabs: readonly WebTab[]): void {
    if (this.stopped) return
    this.pending.set(threadId, tabs)
    if (this.timer !== null) return
    const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.timer = setTimer(() => {
      this.timer = null
      this.flush()
    }, WEB_TABS_SAVE_DELAY_MS)
  }

  /** Flushes pending writes. */
  flush(): void {
    if (this.stopped) return
    const entries = [...this.pending.entries()]
    this.pending.clear()
    if (entries.length === 0) return
    let rows = this.load()
    if (this.unreadable) return
    const now = (this.deps.now ?? Date.now)()
    for (const [threadId, tabs] of entries) {
      rows = upsertStoredTabRow(rows, threadId, toStoredTabs({ tabs, activeId: null }).tabs, now)
    }
    this.rows = rows
    try {
      this.deps.write(rows)
    } catch {
      // The rows stay in memory; the next change writes them all again.
    }
  }

  /** Shutdown (`before-quit`, before the DB is closed). Flushes pending writes and writes nothing afterwards. */
  shutdown(): void {
    if (this.timer !== null) {
      const clear = this.deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
      clear(this.timer)
      this.timer = null
    }
    this.flush()
    this.stopped = true
  }

  private load(): readonly StoredWebTabRow[] {
    if (this.rows !== null) return this.rows
    try {
      this.rows = this.deps.read()
    } catch {
      this.unreadable = true
      this.rows = []
    }
    return this.rows
  }
}

// ---------------------------------------------------------------------------
// Memory of the windows' own rows (`web.tabs`, TODO 522)
// ---------------------------------------------------------------------------

export interface WebTabsMemoryDeps {
  read(): readonly StoredWebTabSet[]
  write(sets: readonly StoredWebTabSet[]): void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/** Interval for batching writes. A tab's title and favicon change a few times on every load. */
export const WEB_TABS_SAVE_DELAY_MS = 500

/**
 * The per-window rows (TODO 522). Since TODO 1329 a window's own row is shown only while it shows no conversation; the shape, the key and the
 * take-over are unchanged (so an earlier version reads it as before). On its first query (`web.tabs` / `web.setThread`) a window takes over
 * one ownerless set (`pickStoredTabSet`). The set of a closed window stays with `closedAt` attached, and the next window opened takes it over.
 */
export class WebTabsMemory {
  private readonly live = new Set<string>()
  private readonly pending = new Map<string, WebTabsState>()
  private timer: unknown = null
  private stopped = false

  constructor(private readonly deps: WebTabsMemoryDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** Takes over the memory that window `owner` uses (null if none). The taken-over set belongs to that window from then on. */
  adopt(owner: string): StoredWebTabSet | null {
    if (this.stopped) return null
    this.live.add(owner)
    let sets: readonly StoredWebTabSet[]
    try {
      sets = this.deps.read()
    } catch {
      return null
    }
    const picked = pickStoredTabSet(sets, this.live)
    if (picked === null) return null
    const claimed: StoredWebTabSet = { ...picked, owner, closedAt: null }
    const rest = sets.filter((set) => set !== picked)
    this.writeSafely(upsertStoredTabSet(rest, owner, claimed, this.live))
    return claimed
  }

  /** The tabs changed (written in batches). */
  save(owner: string, state: WebTabsState): void {
    if (this.stopped) return
    this.live.add(owner)
    this.pending.set(owner, state)
    if (this.timer !== null) return
    const setTimer = this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.timer = setTimer(() => {
      this.timer = null
      this.flush()
    }, WEB_TABS_SAVE_DELAY_MS)
  }

  /** The window closed. Attaches the closing time to that window's set and writes at once (the next window opened takes it over). */
  release(owner: string, state: WebTabsState): void {
    if (this.stopped) return
    this.pending.delete(owner)
    this.live.delete(owner)
    this.writeSet(owner, state, this.now())
  }

  /** Flushes pending writes. */
  flush(): void {
    if (this.stopped) return
    const entries = [...this.pending.entries()]
    this.pending.clear()
    if (entries.length === 0) return
    let sets: readonly StoredWebTabSet[]
    try {
      sets = this.deps.read()
    } catch {
      return
    }
    for (const [owner, state] of entries) sets = this.apply(sets, owner, state, null)
    this.writeSafely(sets)
  }

  /** Shutdown (`before-quit`, before the DB is closed). Flushes pending writes and writes nothing afterwards. */
  shutdown(): void {
    if (this.timer !== null) {
      const clear = this.deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
      clear(this.timer)
      this.timer = null
    }
    this.flush()
    this.stopped = true
  }

  private writeSet(owner: string, state: WebTabsState, closedAt: number | null): void {
    let sets: readonly StoredWebTabSet[]
    try {
      sets = this.deps.read()
    } catch {
      return
    }
    this.writeSafely(this.apply(sets, owner, state, closedAt))
  }

  private apply(
    sets: readonly StoredWebTabSet[],
    owner: string,
    state: WebTabsState,
    closedAt: number | null
  ): readonly StoredWebTabSet[] {
    const stored = toStoredTabs(state)
    const set: StoredWebTabSet | null =
      stored.tabs.length === 0
        ? null
        : { owner, tabs: stored.tabs, active: stored.active, updatedAt: this.now(), closedAt }
    return upsertStoredTabSet(sets, owner, set, this.live)
  }

  private writeSafely(sets: readonly StoredWebTabSet[]): void {
    try {
      this.deps.write(sets)
    } catch {
      // Even if writing fails (the DB is unavailable), the tabs themselves are alive. They are written again on the next change.
    }
  }
}

