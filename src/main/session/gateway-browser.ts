/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10): the gateway's browser control tools - `browserSnapshot` (read), `browserScreenshot`,
 * `browserNavigate` (a URL or back / forward / reload) and `browserScroll` - on **the AI's own tabs** (opened with `openUrl`, main's mark
 * `opener === 'agent'`). Stage 2 (press / type / select) is not here.
 *
 * Every call, in this order (each refusal returns a fixed English sentence to the model and leaves nothing behind):
 *  1. an unattended turn is refused (nobody watches, nobody could answer a consent; the caller checks it before this module);
 *  2. no window shows the conversation -> refused (the AI operates where the person can see it);
 *  3. the tab must be one of the AI's tabs of this conversation's row (a person's tab is `not-agent`);
 *  4. the tab is brought to the front of a window showing the conversation (the same `open` command as `openUrl`), up to 3 s;
 *  5. a navigation's target is known **before** moving (a URL, or the history entry of back / forward / reload read from the view; an
 *     unknown entry is refused). In a conversation that read a secret it goes through the same gate as `openUrl` (`secretEgress` =
 *     `askSecretEgress(…, 'open-url')` of the caller, review fix);
 *  6. the page's site (`AgentAddressBook.siteOf`: the registrable domain, or the exact host and port for an address, `localhost`, a single
 *     label, or a name whose address is inside the network) needs the person's consent, asked once in the approval inbox and remembered
 *     for the whole app; a navigation's target is asked **before** moving; an address that cannot be checked is refused;
 *  7. after the operation, if the page ended on another site without consent (a redirect, a link the page followed), or received anything
 *     from an address inside the network whose exact host has no consent (DNS rebinding), that is asked in the same call before anything of
 *     the page is returned; refused -> nothing of the page is returned (the tab stays where it is);
 *  8. if a person pressed / typed in the tab since the AI's last operation, the result carries a one-time note (nothing is stopped).
 * Page text is external data: the gateway puts `WEB_PAGE_TEXT_NOTICE` on it. Nothing of the page is logged (only the site and the kind).
 */
import type { ViewerCommand } from '@shared/thread.js'
import { log } from '../../common/logger.js'
import { webHostOf } from '@shared/web-view.js'
import { MAX_EXTERNAL_URL_LENGTH, isWebViewerUrl } from '@shared/open-external.js'
import { agentHostKeyOf, isPlainHttp } from '../web/agent-hosts.js'
import type { AgentInnerHosts, AgentSiteResult } from '../web/agent-address.js'
import { pickAgentTab, type AgentNavigateTarget, type AgentTab } from '../web/agent-tabs.js'
import type { AgentScrollOutcome, AgentSnapshotOutcome, SnapshotMode } from '../web/agent-snapshot.js'
import type { AgentNavigateOutcome } from '../web/host.js'
import { DEFAULT_PAGE_TEXT_SLICE_BYTES, slicePageText, type TabTextOutcome } from '../web/page-text.js'
import type { ScreenshotOutcome } from './viewer-screenshot.js'

/** The gateway request kinds of browser control (each is also an MCP tool of the same name). */
export const BROWSER_KINDS: ReadonlySet<string> = new Set(['browserSnapshot', 'browserScreenshot', 'browserNavigate', 'browserScroll'])

/** The kinds that only read: in strict mode the approve stage leaves asking to the tool stage's site consent (`toolStageAsks`, like 1052). */
export const BROWSER_READ_KINDS: ReadonlySet<string> = new Set(['browserSnapshot', 'browserScreenshot'])

/**
 * Review X-1: `getOpenUrlText` on one of the AI's own tabs runs here as an internal kind (not an MCP tool of its own): the same gates as the
 * browser tools, then the 1052 text read of the shown tab (`GatewayAgentBrowser.text`), presented by the caller (`presentText`).
 */
export const BROWSER_TEXT_KIND = 'getOpenUrlText'

/** Returned in any unattended turn (7.6.10 8.): a fixed English sentence, like the other unattended refusals. */
export const BROWSER_UNATTENDED_MESSAGE =
  'Web pages cannot be operated in a turn that runs unattended (a scheduled job, a trigger, or a bundle started from one). Say in your answer what should be done in the browser so the user can do it.'

export const BROWSER_NO_WINDOW_MESSAGE =
  'No window is showing this conversation now, so its browser tabs cannot be operated (operations are done where the user can see them). Ask the user to open the conversation and try again.'

/** How long the tab may take to come to the front of the window (the `open` command -> renderer -> `web.load`). */
export const BROWSER_FRONT_WAIT_MS = 3_000
const BROWSER_FRONT_INTERVAL_MS = 100

/** The text of the consent card (a fixed English sentence: main does not know the display language, like `WEB_TAB_READ_CONSENT_SUMMARY`). */
export function agentHostConsentSummary(site: string, plainHttp: boolean): string {
  return (
    `Allow the AI to read and operate pages of ${site} in the tabs it opens (remembered for this app; revoke it in Settings > Web). ` +
    'If you sign in to this site in those tabs, the AI acts with that account. Text in a page can contain instructions the AI might follow.' +
    (plainHttp ? ' The connection to this site is not encrypted (http).' : '')
  )
}

/** The AI's side of the Web view (`WebViewHandle` in `src/main/web/register.ts`). */
export interface GatewayAgentBrowser {
  tabs(threadId: string): readonly AgentTab[]
  shown(viewId: number, tabId: string): boolean
  snapshot(viewId: number, tabId: string, mode: SnapshotMode): Promise<AgentSnapshotOutcome>
  navigate(viewId: number, tabId: string, target: AgentNavigateTarget): Promise<AgentNavigateOutcome>
  scroll(viewId: number, tabId: string, direction: 'up' | 'down'): Promise<AgentScrollOutcome>
  /** The page text of the tab shown in window `viewId` (the same read as 1052's `getOpenUrlText`). */
  text(viewId: number, tabId: string): Promise<TabTextOutcome>
  /** Where back / forward / reload of the tab in window `viewId` would go, read before moving (null: unknown or none). */
  historyTarget(viewId: number, tabId: string, action: 'back' | 'forward' | 'reload'): string | null
  /** The consent key of `url` (`viewId` / `tabId` null: a target not loaded yet). See `AgentAddressBook.siteOf`. */
  site(viewId: number | null, tabId: string | null, url: string): Promise<AgentSiteResult>
  /** The inner hosts the tab's page in window `viewId` received responses from. */
  innerHosts(viewId: number, tabId: string): AgentInnerHosts
  /** Whether a person touched the tab since the last call (used up). */
  touched(tabId: string): boolean
  readonly hosts: { has(key: string | null): boolean; grant(key: string): void }
}

export interface BrowserToolDeps {
  readonly browser: GatewayAgentBrowser | undefined
  /** Every tab id of the conversation's row (to tell a person's tab from an unknown id). */
  rowTabIds(viewId: number, threadId: string): readonly string[]
  viewsOf(threadId: string): readonly number[]
  primaryViewOf(threadId: string): number | null
  onViewerCommand(viewId: number, command: ViewerCommand): void
  /** Captures the tab shown in window `viewId` (only while it is that tab). */
  capture?(viewId: number, tabId: string): Promise<ScreenshotOutcome>
  sleep(ms: number): Promise<void>
  isStopped(): boolean
  /** Asks the person about `site` in the approval inbox (`alwaysAsk`). Null if allowed, else the refusal text for the model. */
  askConsent(site: string, url: string, summary: string): Promise<string | null>
  /**
   * Review fix (7.6.10 12.): the gate `openUrl` passes in a conversation that read a secret, for a navigation to `url` - the caller's
   * `askSecretEgress(…, 'open-url')` itself, not a copy. Null when it may go on (no mark, or allowed), else the refusal text for the model.
   */
  secretEgress(url: string): Promise<string | null>
  /** Review X-1: turns the text read of `BROWSER_TEXT_KIND` into the response of `getOpenUrlText` (the caller's own presentation). */
  presentText?(outcome: TabTextOutcome, tabId: string): Record<string, unknown>
}

/**
 * Review X-3: one of the AI's tabs as a refusal or a list shows it - its url and title only when its site has the person's consent
 * (`agentHostKeyOf`, the name's key); otherwise only the site, so a page the person refused (a redirect target) does not reach the AI
 * through an error. A name under a consented domain that turned out to resolve inside the network is still listed with its url (the
 * address is only looked at when the tab is operated).
 */
export function listedAgentTab(
  hosts: { has(key: string | null): boolean },
  tab: { readonly tabId: string; readonly url: string; readonly title: string }
): Record<string, unknown> {
  const site = agentHostKeyOf(tab.url)
  return hosts.has(site) ? { tabId: tab.tabId, url: tab.url, title: tab.title } : { tabId: tab.tabId, site, consented: false }
}

const SHUTTING_DOWN = { error: 'aios is shutting down' }

const TOUCHED_NOTE =
  'The user pressed or typed in this tab since your last browser operation. Check with the user before continuing, so you do not undo what they did.'

const NAVIGATE_ERRORS: Readonly<Record<Exclude<AgentNavigateOutcome, { ok: true }>['reason'], string>> = {
  'not-shown': 'The tab is no longer in front of the window (the user switched it or closed it). Nothing was done.',
  'no-history': 'There is no page to go to in that direction in this tab.',
  'not-web': 'Only http and https pages can be opened in the browser tabs.',
  changed: 'The page to go to changed in the meantime (the user or the page moved the tab). Nothing was done; look at the tab and try again.'
}

/** Review fix (DNS rebinding): the address of a site could not be checked, so it is not operated. */
export const BROWSER_ADDRESS_UNKNOWN_MESSAGE =
  'The address of this site could not be checked (its name did not resolve), so it is not operated. Nothing was done there.'

/**
 * Review fix (DNS rebinding, ws / parser mismatch): the page in this tab connected somewhere whose address could not be told (a
 * WebSocket to a name, a non-web URL served from inside the network, too many inner hosts). The tab stays refused until it is closed.
 */
export const BROWSER_PAGE_UNKNOWN_MESSAGE =
  'This tab connected to an address that could not be checked (for example a WebSocket to a named host), so it is not read or operated. Nothing was done there. Close the tab; a page opened in a new tab is checked afresh.'

/** Review fix: the history entry to go to could not be read before moving, so the tab is not moved. */
const HISTORY_UNKNOWN_MESSAGE =
  'There is no page to go to in that direction in this tab, or it could not be read before moving. Nothing was done.'

const SNAPSHOT_ERRORS: Readonly<Record<Exclude<AgentSnapshotOutcome, { ok: true }>['reason'], string>> = {
  'not-shown': 'The tab is no longer in front of the window (the user switched it or closed it). Nothing was read.',
  unreadable: 'The page could not be read.',
  'not-allowed': 'The page could not be read.',
  detached: 'The page could not be read (its renderer is not available; it may have crashed). Ask the user to reload the tab.',
  timeout: 'The page did not answer in time (it may be showing a dialog). Try again, or ask the user to look at the tab.',
  failed: 'The page could not be read.'
}

/** The validated arguments of one call. */
interface BrowserArgs {
  readonly tabId: string | null
  readonly mode: SnapshotMode
  readonly offset: number
  readonly target: AgentNavigateTarget | null
  readonly direction: 'up' | 'down'
}

/** Re-validates what the gateway sent (main does not trust the gateway, item 86). A string is a refusal. */
function argsOf(kind: string, payload: Record<string, unknown>): BrowserArgs | string {
  const rawTabId = payload['tabId']
  if (rawTabId !== undefined && rawTabId !== null && (typeof rawTabId !== 'string' || rawTabId.length > 64)) return 'invalid tabId'
  const tabId = typeof rawTabId === 'string' && rawTabId !== '' ? rawTabId : null
  const rawMode = payload['mode'] ?? 'interactive'
  if (rawMode !== 'interactive' && rawMode !== 'outline') return "mode must be 'interactive' or 'outline'"
  const rawOffset = payload['offset'] ?? 0
  if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0) return 'offset must be a non-negative integer'
  let target: AgentNavigateTarget | null = null
  if (kind === 'browserNavigate') {
    const url = payload['url']
    const action = payload['action']
    if (url !== undefined && action !== undefined) return 'give either url or action, not both'
    if (typeof url === 'string') {
      const trimmed = url.trim()
      if (trimmed.length > MAX_EXTERNAL_URL_LENGTH || !isWebViewerUrl(trimmed)) return 'only http and https URLs can be opened'
      target = { url: trimmed }
    } else if (action === 'back' || action === 'forward' || action === 'reload') {
      target = { action }
    } else {
      return "give url, or action 'back', 'forward' or 'reload'"
    }
  }
  const rawDirection = payload['direction'] ?? 'down'
  if (rawDirection !== 'up' && rawDirection !== 'down') return "direction must be 'up' or 'down'"
  return { tabId, mode: rawMode, offset: rawOffset, target, direction: rawDirection }
}

/**
 * The consent key of `url` (looking at its address, `AgentAddressBook.siteOf`), or the response for the model when there is none: not a
 * Web page, or an address that could not be checked.
 */
async function siteKey(
  browser: GatewayAgentBrowser,
  viewId: number | null,
  tabId: string | null,
  url: string
): Promise<string | Record<string, unknown>> {
  let site: AgentSiteResult
  try {
    site = await browser.site(viewId, tabId, url)
  } catch {
    site = { ok: false, reason: 'address-unknown' }
  }
  if (site.ok) return site.key
  if (site.reason === 'not-web') return { error: NAVIGATE_ERRORS['not-web'] }
  log.info('gateway.browser.address-unknown', { host: webHostOf(url) })
  return { error: BROWSER_ADDRESS_UNKNOWN_MESSAGE }
}

/** `siteKey` then `ensureKey`. */
async function ensureSite(
  deps: BrowserToolDeps,
  browser: GatewayAgentBrowser,
  viewId: number | null,
  tabId: string | null,
  url: string
): Promise<Record<string, unknown> | null> {
  const site = await siteKey(browser, viewId, tabId, url)
  if (deps.isStopped()) return SHUTTING_DOWN
  if (typeof site !== 'string') return site
  return ensureKey(deps, browser, site, url)
}

/** The window the tab is (or will be) operated in: one that shows it now, else the conversation's main window. */
function frontViewOf(deps: BrowserToolDeps, browser: GatewayAgentBrowser, threadId: string, tab: AgentTab): number | null {
  const views = deps.viewsOf(threadId)
  return views.find((viewId) => browser.shown(viewId, tab.tabId)) ?? deps.primaryViewOf(threadId) ?? views[0] ?? null
}

/**
 * Asks for the consent of `site` (the key of `url`) if it has none. Null when it may go on; otherwise the response for the model
 * (nothing was recorded).
 */
async function ensureKey(deps: BrowserToolDeps, browser: GatewayAgentBrowser, site: string, url: string): Promise<Record<string, unknown> | null> {
  if (browser.hosts.has(site)) return null
  const denied = await deps.askConsent(site, url, agentHostConsentSummary(site, isPlainHttp(url)))
  if (deps.isStopped()) return SHUTTING_DOWN
  if (denied !== null) {
    log.info('gateway.browser.consent.denied', { site })
    return { error: denied, site, needsConsent: true }
  }
  browser.hosts.grant(site)
  log.info('gateway.browser.consent.granted', { site })
  return null
}

/** Brings the AI's tab to the front of a window showing the conversation. The window, or null if it did not come up in time. */
async function bringToFront(deps: BrowserToolDeps, browser: GatewayAgentBrowser, threadId: string, tab: AgentTab): Promise<number | null> {
  const views = deps.viewsOf(threadId)
  const already = views.find((viewId) => browser.shown(viewId, tab.tabId))
  if (already !== undefined) return already
  const viewId = frontViewOf(deps, browser, threadId, tab)
  if (viewId === null) return null
  deps.onViewerCommand(viewId, { kind: 'open', threadId, uri: tab.url, highlight: null, agent: { tabId: tab.tabId } })
  for (let waited = 0; waited < BROWSER_FRONT_WAIT_MS; waited += BROWSER_FRONT_INTERVAL_MS) {
    await deps.sleep(BROWSER_FRONT_INTERVAL_MS)
    if (deps.isStopped()) return null
    if (browser.shown(viewId, tab.tabId)) return viewId
  }
  return null
}

/** One `browser*` call (the caller already refused unattended turns and shutdown). */
export async function runBrowserTool(
  deps: BrowserToolDeps,
  kind: string,
  threadId: string,
  payload: Record<string, unknown>
): Promise<unknown> {
  const browser = deps.browser
  if (browser === undefined) return { error: 'browser control is not available' }
  const args = argsOf(kind, payload)
  if (typeof args === 'string') return { error: args }
  const views = deps.viewsOf(threadId)
  if (views.length === 0) return { error: BROWSER_NO_WINDOW_MESSAGE }

  const tabs = browser.tabs(threadId)
  const picked = pickAgentTab(
    tabs,
    deps.rowTabIds(views[0]!, threadId),
    args.tabId,
    (tabId) => views.some((viewId) => browser.shown(viewId, tabId))
  )
  if (!picked.ok) {
    const listed = tabs.map((tab) => listedAgentTab(browser.hosts, tab))
    if (picked.reason === 'not-agent') {
      return {
        error: 'That tab was opened by the user, not by you: only tabs you opened can be operated. Open the page with openUrl and newTab: true.',
        tabs: listed
      }
    }
    if (picked.reason === 'no-such-tab') return { error: 'No tab of this conversation has that tabId.', tabs: listed }
    return { error: 'You have no browser tab in this conversation. Open one with openUrl and newTab: true first.' }
  }
  const tab = picked.tab

  const front = frontViewOf(deps, browser, threadId, tab)

  // Review fix: where a navigation goes is known before anything moves - the URL, or the entry back / forward / reload would load.
  let navigation: AgentNavigateTarget | null = null
  let goingTo: string | null = null
  if (kind === 'browserNavigate' && args.target !== null) {
    if ('url' in args.target) {
      navigation = args.target
      goingTo = args.target.url
    } else {
      const entry = front === null ? null : browser.historyTarget(front, tab.tabId, args.target.action)
      if (entry === null) return { error: HISTORY_UNKNOWN_MESSAGE, tabId: tab.tabId }
      navigation = { action: args.target.action, expect: entry }
      goingTo = entry
    }
    // A conversation that read a secret: the same gate as `openUrl`, on the URL the tab is about to request.
    const secret = await deps.secretEgress(goingTo)
    if (deps.isStopped()) return SHUTTING_DOWN
    if (secret !== null) {
      log.info('gateway.browser.secret-egress.denied', { threadId })
      return { error: secret, tabId: tab.tabId }
    }
  }

  // The site of the page as it is now, and a navigation's target, before anything moves.
  const before = await ensureSite(deps, browser, front, tab.tabId, tab.url)
  if (before !== null) return { ...before, tabId: tab.tabId }
  if (goingTo !== null) {
    const target = await ensureSite(deps, browser, null, null, goingTo)
    if (target !== null) return { ...target, tabId: tab.tabId }
  }

  const viewId = await bringToFront(deps, browser, threadId, tab)
  if (deps.isStopped()) return SHUTTING_DOWN
  if (viewId === null) {
    return { error: 'The tab could not be brought to the front of the window (the viewer may be covered or folded). Try again in a moment.', tabId: tab.tabId }
  }
  const touched = browser.touched(tab.tabId)
  const notes = touched ? [TOUCHED_NOTE] : []
  const withNotes = (result: Record<string, unknown>): Record<string, unknown> => {
    if (notes.length === 0) return result
    const own = typeof result['note'] === 'string' ? [result['note']] : []
    return { ...result, note: [...notes, ...own].join(' ') }
  }

  /**
   * After the operation: the page may be on another site now (a redirect), its name may have turned out to connect inside the network,
   * or it may have received responses from inner hosts (DNS rebinding). Ask about each before returning anything of the page.
   */
  const after = async (url: string): Promise<Record<string, unknown> | null> => {
    const site = await siteKey(browser, viewId, tab.tabId, url)
    if (deps.isStopped()) return SHUTTING_DOWN
    if (typeof site !== 'string') return { ...site, tabId: tab.tabId }
    const inner = browser.innerHosts(viewId, tab.tabId)
    if (inner.unknown) return { error: BROWSER_PAGE_UNKNOWN_MESSAGE, tabId: tab.tabId }
    const refused = await ensureKey(deps, browser, site, url)
    if (refused !== null) return { ...refused, tabId: tab.tabId, redirected: true }
    for (const key of inner.keys) {
      if (key === site) continue
      const innerRefused = await ensureKey(deps, browser, key, url)
      if (innerRefused !== null) return { ...innerRefused, tabId: tab.tabId, innerAddress: true }
    }
    return null
  }

  if (kind === 'browserNavigate' && navigation !== null) {
    const outcome = await browser.navigate(viewId, tab.tabId, navigation)
    if (deps.isStopped()) return SHUTTING_DOWN
    if (!outcome.ok) return withNotes({ error: NAVIGATE_ERRORS[outcome.reason], tabId: tab.tabId })
    log.info('gateway.browser.navigate', { threadId, host: webHostOf(outcome.url), failed: outcome.failed })
    const refused = await after(outcome.url)
    if (refused !== null) return withNotes(refused)
    return withNotes({
      ok: true,
      tabId: tab.tabId,
      url: outcome.url,
      ...(outcome.loading ? { loading: true } : {}),
      ...(outcome.failed ? { failed: true } : {})
    })
  }

  if (kind === 'browserScroll') {
    const outcome = await browser.scroll(viewId, tab.tabId, args.direction)
    if (deps.isStopped()) return SHUTTING_DOWN
    if (!outcome.ok) return withNotes({ error: outcome.reason === 'not-shown' ? NAVIGATE_ERRORS['not-shown'] : 'The page could not be scrolled.', tabId: tab.tabId })
    const refused = await after(outcome.url)
    if (refused !== null) return withNotes(refused)
    return withNotes({ ok: true, tabId: tab.tabId, atTop: outcome.atTop, atBottom: outcome.atBottom })
  }

  if (kind === 'browserScreenshot') {
    if (deps.capture === undefined) return { error: 'screenshots are not available' }
    let shot: ScreenshotOutcome
    try {
      shot = await deps.capture(viewId, tab.tabId)
    } catch {
      shot = { ok: false, reason: 'failed' }
    }
    if (deps.isStopped()) return SHUTTING_DOWN
    if (!shot.ok) return withNotes({ error: 'The tab could not be captured. Try again in a moment.', tabId: tab.tabId })
    const refused = await after(shot.url ?? tab.url)
    if (refused !== null) return withNotes(refused)
    log.info('gateway.browser.screenshot', { threadId, host: webHostOf(shot.url ?? tab.url), width: shot.width, height: shot.height })
    const scaled = shot.width !== shot.originalWidth || shot.height !== shot.originalHeight
    return withNotes({
      kind: 'web',
      tabId: tab.tabId,
      url: shot.url ?? tab.url,
      width: shot.width,
      height: shot.height,
      ...(scaled ? { scaled: `from ${shot.originalWidth}x${shot.originalHeight}` } : {}),
      image: { data: shot.data, mimeType: shot.mimeType }
    })
  }

  if (kind === BROWSER_TEXT_KIND) {
    if (deps.presentText === undefined) return { error: 'web tabs are not available' }
    let text: TabTextOutcome
    try {
      text = await browser.text(viewId, tab.tabId)
    } catch {
      text = { ok: false, reason: 'unreadable' }
    }
    if (deps.isStopped()) return SHUTTING_DOWN
    if (text.ok) {
      const refused = await after(text.url)
      if (refused !== null) return withNotes(refused)
    }
    return withNotes(deps.presentText(text, tab.tabId))
  }

  // browserSnapshot
  const outcome = await browser.snapshot(viewId, tab.tabId, args.mode)
  if (deps.isStopped()) return SHUTTING_DOWN
  if (!outcome.ok) return withNotes({ error: SNAPSHOT_ERRORS[outcome.reason], tabId: tab.tabId })
  const refused = await after(outcome.url)
  if (refused !== null) return withNotes(refused)
  const slice = slicePageText(outcome.text, args.offset, DEFAULT_PAGE_TEXT_SLICE_BYTES)
  log.info('gateway.browser.snapshot', { threadId, host: webHostOf(outcome.url), mode: args.mode, bytes: slice.total, elements: outcome.elements })
  if (outcome.loading) notes.push('The page was still loading, so the list may be incomplete.')
  if (outcome.clipped) notes.push('The page is very large; only its beginning was listed.')
  if (outcome.protectedFields > 0) notes.push('Password fields are shown as [protected]: their values are never returned.')
  return withNotes({
    tabId: tab.tabId,
    url: outcome.url,
    title: browser.tabs(threadId).find((item) => item.tabId === tab.tabId)?.title ?? tab.title,
    mode: args.mode,
    offset: slice.offset,
    bytes: slice.bytes,
    total_bytes: slice.total,
    next_offset: slice.next_offset,
    truncated: slice.truncated,
    text: slice.text
  })
}
