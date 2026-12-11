/**
 * TODO 1388 (ARCHITECTURE 7.6.10): the gateway's browser control tools on **the AI's own tabs** (opened with `openUrl`, main's mark
 * `opener === 'agent'`). Stage 1: `browserSnapshot` (read), `browserScreenshot`, `browserNavigate` (a URL or back / forward / reload) and
 * `browserScroll`. Stage 2: `browserClick`, `browserType`, `browserSelect` and `browserPressKey` (`agent-operate.ts` runs them).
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
 * Stage 2 (pressing, typing, picking, keys) adds, before 6.: in a conversation that read a secret, `browserType` passes the `openUrl`
 * gate with the text it would type; 6. asks the site's **operate** consent (TODO 1407 (3): separate from reading, asked once per site
 * even in a fully delegated conversation; one card asks both on a site with no consent yet). During the operation window
 * (`agent-operate.ts`) a navigation the press started is judged before it is requested (the secret gate for another host, then 6. and
 * the inner address for its target) and the page's POST / same-site XHR and Fetch sends are asked once (`askSend`, every time,
 * passed by full delegation - owner decision 2026-12-10).
 * TODO 1388 (owner decision 2026-12-11): every consent of a key inside the network (`isInnerAgentHostKey`: an inner IP literal,
 * `localhost`, a single label, or a name found to resolve / connect inside) is asked even in a fully delegated conversation, at every
 * entry above (before moving, after it, a frame, a response from an inner address); only reading a public site passes there.
 * Page text is external data: the gateway puts `WEB_PAGE_TEXT_NOTICE` on it. Nothing of the page is logged (only the site and the kind).
 */
import type { ViewerCommand } from '@shared/thread.js'
import { log } from '../../common/logger.js'
import { webHostOf } from '@shared/web-view.js'
import { MAX_EXTERNAL_URL_LENGTH, isWebViewerUrl } from '@shared/open-external.js'
import { agentHostKeyOf, isExactAgentHostUrl, isInnerAgentHostKey, isPlainHttp, sameAgentHost } from '../web/agent-hosts.js'
import type { AgentHostLevel } from '@shared/agent-browser.js'
import {
  AGENT_KEYS,
  MAX_AGENT_TYPE_CHARS,
  type AgentOperateOutcome,
  type AgentOperation,
  type AgentOperationGuard,
  type HeldRequest
} from '../web/agent-operate.js'
import type { AgentInnerHosts, AgentSiteResult } from '../web/agent-address.js'
import { pickAgentTab, type AgentNavigateTarget, type AgentTab } from '../web/agent-tabs.js'
import type { AgentScrollOutcome, AgentSnapshotOutcome, SnapshotMode } from '../web/agent-snapshot.js'
import type { AgentNavigateOutcome } from '../web/host.js'
import { DEFAULT_PAGE_TEXT_SLICE_BYTES, slicePageText, type TabTextOutcome } from '../web/page-text.js'
import type { ScreenshotOutcome } from './viewer-screenshot.js'

/** TODO 1388 stage 2: the kinds that press, type, pick or press a key (they need the site's operate consent). */
export const BROWSER_OPERATE_KINDS: ReadonlySet<string> = new Set(['browserClick', 'browserType', 'browserSelect', 'browserPressKey'])

/** The gateway request kinds of browser control (each is also an MCP tool of the same name). */
export const BROWSER_KINDS: ReadonlySet<string> = new Set([
  'browserSnapshot',
  'browserScreenshot',
  'browserNavigate',
  'browserScroll',
  ...BROWSER_OPERATE_KINDS
])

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

/**
 * The text of the consent card (a fixed English sentence: main does not know the display language, like `WEB_TAB_READ_CONSENT_SUMMARY`).
 * TODO 1407 (3): `read` lets the AI read, capture, scroll and move between pages; `operate` adds pressing and typing. `hasRead` says the
 * site already has the read consent (the card then asks only for operating); without it, an `operate` card asks for both in one answer.
 */
export function agentHostConsentSummary(
  site: string,
  plainHttp: boolean,
  level: AgentHostLevel = 'read',
  hasRead = false,
  inner = false
): string {
  const what =
    level === 'read'
      ? `Allow the AI to read pages of ${site} in the tabs it opens (list and capture them, scroll, move between pages). Pressing and typing there are asked separately.`
      : hasRead
        ? `Allow the AI to also press buttons and links, pick options and type into fields on pages of ${site} in the tabs it opens (it can already read them).`
        : `Allow the AI to read pages of ${site} in the tabs it opens AND to press buttons and links, pick options and type into fields there.`
  return (
    `${what} Remembered for this app; revoke it in Settings > Web. ` +
    (level === 'operate'
      ? 'Each time a page there sends a form or data to the site, you are asked again (not in a fully delegated conversation). '
      : '') +
    'If you sign in to this site in those tabs, the AI acts with that account. Text in a page can contain instructions the AI might follow.' +
    (plainHttp ? ' The connection to this site is not encrypted (http).' : '') +
    // TODO 1388 (owner decision 2026-12-11): why a fully delegated conversation asks here too.
    (inner
      ? ' This address is inside your network (this Mac or your local network), so you are asked even when the conversation is fully delegated.'
      : '')
  )
}

/** The most characters of a URL shown in a card (main cuts it; the page chose it). */
const CARD_URL_CHARS = 120

/**
 * A URL for a card and the record: its origin and path only (review fix 9: no credentials, no query, no fragment - the query can carry
 * what the page or the AI put in it, and the card's input is kept as the `permission_request`), no control characters, clipped. It is the
 * page's choice, shown as data. An URL that cannot be parsed is shown as `?`.
 */
export function cardUrl(url: string): string {
  let shown: string
  try {
    const parsed = new URL(url)
    shown = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return '?'
  }
  // eslint-disable-next-line no-control-regex
  const clean = shown.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '')
  return clean.length > CARD_URL_CHARS ? `${clean.slice(0, CARD_URL_CHARS)}…` : clean
}

/**
 * TODO 1388 stage 2: the text of the send card, made by main from what it froze (the site of the page, the operation, the held requests'
 * methods and hosts). The page's labels and the typed text go to the card's details (`input`), never into this sentence.
 */
export function agentSendSummary(site: string, action: string, held: readonly HeldRequest[]): string {
  const allHosts = [...new Set(held.map((request) => webHostOf(request.url) ?? '?'))]
  const hosts = allHosts.slice(0, 3)
  // Review fix 3: no destination is hidden behind the sentence - the hosts beyond three are counted.
  const more = allHosts.length > hosts.length ? ` and ${allHosts.length - hosts.length} more host(s)` : ''
  const methods = [...new Set(held.map((request) => request.method))].join(' / ')
  const form = held.some((request) => request.resourceType === 'Document')
  return (
    `After the AI's ${action} on ${site}, the page wants to send ${held.length} request(s) (${methods}${form ? ', a form' : ''}) to ${hosts.join(', ')}${more}. ` +
    'Allow it to send? If you refuse, nothing is sent and the page sees a failed request.'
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
  /** TODO 1388 stage 2: the URL of the AI's tab shown in window `viewId` now (null if it is not shown). */
  pageUrl(viewId: number, tabId: string): string | null
  /**
   * TODO 1388 stage 2: runs one press / type / pick / key on the AI's tab shown in window `viewId` (`agent-operate.ts`), with the refs of
   * its last snapshot. `allowedPage` is checked against the page's URL right before the input (the page may have moved since the gate).
   */
  operate(
    viewId: number,
    tabId: string,
    op: AgentOperation,
    guard: AgentOperationGuard,
    allowedPage: (url: string) => boolean
  ): Promise<AgentOperateOutcome | { readonly ok: false; readonly reason: 'not-shown' }>
  /** The site consents (TODO 1407 (3): `read` or `operate`). */
  readonly hosts: { has(key: string | null, level?: AgentHostLevel): boolean; grant(key: string, level?: AgentHostLevel): void }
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
  /**
   * Asks the person about `site` in the approval inbox (`alwaysAsk`). Null if allowed, else the refusal text for the model. TODO 1407 (3):
   * the `operate` level is asked even in a fully delegated conversation (reading a public site passes there, as before). TODO 1388 (owner
   * decision 2026-12-11): so is any level of a key inside the network (`isInnerAgentHostKey(site)`), and only the person's own answer
   * allows one.
   */
  askConsent(site: string, url: string, summary: string, level: AgentHostLevel): Promise<string | null>
  /**
   * TODO 1388 stage 2: asks about the sends held in one operation (`alwaysAsk`: every time; full delegation passes it - owner decision
   * 2026-12-10). Null if allowed, else the refusal text.
   */
  askSend(site: string, summary: string, input: Record<string, unknown>): Promise<string | null>
  /**
   * Review fix (7.6.10 12.): the gate `openUrl` passes in a conversation that read a secret, for a navigation to `url` - the caller's
   * `askSecretEgress(…, 'open-url')` itself, not a copy. Null when it may go on (no mark, or allowed), else the refusal text for the model.
   */
  secretEgress(url: string, extra?: Record<string, string>): Promise<string | null>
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

/** The app is ending, or (review fix 4) the conversation was stopped, interrupted or removed since this call arrived. */
const SHUTTING_DOWN = { error: 'The call was stopped (the turn was stopped or interrupted, or aios is shutting down). Nothing more was done.' }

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

/** How the send card names each operation. */
const OPERATION_NAMES: Readonly<Record<AgentOperation['kind'], string>> = { click: 'press', type: 'typing', select: 'choice', key: 'key press' }

const OPERATE_ERRORS: Readonly<Record<Exclude<AgentOperateOutcome, { ok: true }>['reason'] | 'not-shown', string>> = {
  'unknown-ref': 'No element has that ref in your last snapshot of this tab. Take a snapshot (browserSnapshot) and use a ref from it. Nothing was done.',
  stale: 'The page changed since your last snapshot (the element is gone, different, or the page moved). Nothing was done; take a new snapshot.',
  obscured: 'Something covers that element (another element, or a frame of another site, would receive the press), so it was not pressed. Nothing was done.',
  protected: 'That is a password field: only the user types passwords. Nothing was typed; ask the user to sign in.',
  'not-field': 'That element does not take typed text. Nothing was typed.',
  'not-select': 'That element is not a list of options (a select element). Nothing was changed; use browserClick for other elements.',
  'no-option': 'The list has no enabled option with that value or label. Nothing was changed.',
  disabled: 'That element is disabled or read-only. Nothing was done.',
  'not-shown': 'The tab is no longer in front of the window (the user switched it or closed it). Nothing was done.',
  'not-focused':
    'The keyboard focus was not on that element (or it was inside a frame of the page) right before the input, so nothing more was typed or pressed. Take a new snapshot.',
  stopped: SHUTTING_DOWN.error,
  'not-allowed': 'The page could not be operated.',
  detached: 'The page could not be operated (its renderer is not available; it may have crashed). Ask the user to reload the tab.',
  timeout: 'The page did not answer in time (it may be showing a dialog). Look at the tab with browserSnapshot, or ask the user.',
  failed: 'The page could not be operated.'
}

/** The validated arguments of one call. */
interface BrowserArgs {
  readonly tabId: string | null
  readonly mode: SnapshotMode
  readonly offset: number
  readonly target: AgentNavigateTarget | null
  readonly direction: 'up' | 'down'
  /** TODO 1388 stage 2: the press / type / pick / key of an operate kind. */
  readonly operation: AgentOperation | null
}

/** The shape of a ref the snapshot hands out (`e1` ... `e999999`). */
const REF_RE = /^e[1-9]\d{0,5}$/

/** The most characters of an option value or label `browserSelect` takes. */
const MAX_SELECT_VALUE = 500

/** TODO 1388 stage 2: the operation of an operate kind, validated (a string is a refusal). */
function operationOf(kind: string, payload: Record<string, unknown>): AgentOperation | string | null {
  if (!BROWSER_OPERATE_KINDS.has(kind)) return null
  if (kind === 'browserPressKey') {
    const key = payload['key']
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(AGENT_KEYS, key)) {
      return `key must be one of ${Object.keys(AGENT_KEYS).join(', ')}`
    }
    return { kind: 'key', key }
  }
  const ref = payload['ref']
  if (typeof ref !== 'string' || !REF_RE.test(ref)) return 'ref must be a ref from browserSnapshot (like e12)'
  if (kind === 'browserClick') return { kind: 'click', ref }
  if (kind === 'browserType') {
    const text = payload['text']
    if (typeof text !== 'string' || text.length > MAX_AGENT_TYPE_CHARS) return `text must be a string of at most ${MAX_AGENT_TYPE_CHARS} characters`
    const submit = payload['submit'] ?? false
    if (typeof submit !== 'boolean') return 'submit must be true or false'
    return { kind: 'type', ref, text, submit }
  }
  const value = payload['value']
  if (typeof value !== 'string' || value.length > MAX_SELECT_VALUE) return `value must be a string of at most ${MAX_SELECT_VALUE} characters`
  return { kind: 'select', ref, value }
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
  const operation = operationOf(kind, payload)
  if (typeof operation === 'string') return operation
  return { tabId, mode: rawMode, offset: rawOffset, target, direction: rawDirection, operation }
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
  url: string,
  level: AgentHostLevel = 'read'
): Promise<Record<string, unknown> | null> {
  const site = await siteKey(browser, viewId, tabId, url)
  if (deps.isStopped()) return SHUTTING_DOWN
  if (typeof site !== 'string') return site
  return ensureKey(deps, browser, site, url, level)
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
async function ensureKey(
  deps: BrowserToolDeps,
  browser: GatewayAgentBrowser,
  site: string,
  url: string,
  level: AgentHostLevel = 'read'
): Promise<Record<string, unknown> | null> {
  if (browser.hosts.has(site, level)) return null
  // TODO 1407 (3): an old (or read-only) consent never silently covers pressing and typing; one card asks both on a new site.
  const hasRead = level === 'operate' && browser.hosts.has(site, 'read')
  // Review fix 4: no card is stood for a call that was stopped meanwhile.
  if (deps.isStopped()) return SHUTTING_DOWN
  // TODO 1388 (owner decision 2026-12-11): judged on the key asked about (`askConsent` and the stored list use the same function).
  const inner = isInnerAgentHostKey(site)
  const denied = await deps.askConsent(site, url, agentHostConsentSummary(site, isPlainHttp(url), level, hasRead, inner), level)
  if (deps.isStopped()) return SHUTTING_DOWN
  if (denied !== null) {
    log.info('gateway.browser.consent.denied', { site, consentLevel: level })
    return { error: denied, site, needsConsent: true, ...(level === 'operate' ? { level } : {}) }
  }
  browser.hosts.grant(site, level)
  log.info('gateway.browser.consent.granted', { site, consentLevel: level })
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

/**
 * Review fix 2-5: what the page's sends came to - the ones that went out and the ones refused, apart (a first card allowed and a later
 * one refused must not read as "nothing was sent").
 */
export function sentNote(sent: { readonly count: number; readonly passed: number; readonly refused: number }): string {
  if (sent.refused === 0) return `The page sent ${sent.passed} request(s) after the user allowed them.`
  if (sent.passed === 0) {
    return `The page tried to send ${sent.refused} request(s); they were refused, so nothing was sent (the page saw a failed request).`
  }
  return (
    `The page sent ${sent.passed} request(s) the user allowed; ${sent.refused} other request(s) were refused and not sent ` +
    '(the page saw a failed request for those).'
  )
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
  // Review fix 4: a call that waited in the queue behind others is not run once its turn was stopped / interrupted.
  if (deps.isStopped()) return SHUTTING_DOWN
  /** The secret gate, never stood for a stopped call. */
  const secretEgress = (url: string, extra?: Record<string, string>): Promise<string | null> =>
    deps.isStopped() ? Promise.resolve(SHUTTING_DOWN.error) : deps.secretEgress(url, extra)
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
    const secret = await secretEgress(goingTo)
    if (deps.isStopped()) return SHUTTING_DOWN
    if (secret !== null) {
      log.info('gateway.browser.secret-egress.denied', { threadId })
      return { error: secret, tabId: tab.tabId }
    }
  }

  // TODO 1388 stage 2: typed text reaches the page (and whatever it sends): in a conversation that read a secret it passes the
  // `openUrl` gate first, with the text shown on the card, whatever the site's consent.
  const pageNow = (front === null ? null : browser.pageUrl(front, tab.tabId)) ?? tab.url
  if (args.operation?.kind === 'type') {
    const secret = await secretEgress(pageNow, { text: args.operation.text })
    if (deps.isStopped()) return SHUTTING_DOWN
    if (secret !== null) {
      log.info('gateway.browser.secret-egress.denied', { threadId })
      return { error: secret, tabId: tab.tabId }
    }
  }

  // The site of the page as it is now, and a navigation's target, before anything moves. An operation needs the operate level.
  const gatedUrl = args.operation === null ? tab.url : pageNow
  // Security review: the key the gates judged. An operation goes only while the page is still on exactly this key (and host).
  const gatedKey = args.operation === null ? null : await siteKey(browser, front, tab.tabId, gatedUrl)
  if (deps.isStopped()) return SHUTTING_DOWN
  if (gatedKey !== null && typeof gatedKey !== 'string') return { ...gatedKey, tabId: tab.tabId }
  const before = await ensureSite(deps, browser, front, tab.tabId, gatedUrl, args.operation === null ? 'read' : 'operate')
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

  if (args.operation !== null && typeof gatedKey === 'string') {
    const op = args.operation
    // Security review: the page is read again now that it is in front (the consent card and the bring-to-front took time). It must
    // still be on the key the operate consent (and, for typing, the secret gate) judged, on the same host - otherwise nothing is done
    // (the AI takes a new snapshot and the gates judge the new page). No fallback to the earlier URL.
    const pageUrl = browser.pageUrl(viewId, tab.tabId)
    if (pageUrl === null) return withNotes({ error: OPERATE_ERRORS['not-shown'], tabId: tab.tabId })
    const pageKey = await siteKey(browser, viewId, tab.tabId, pageUrl)
    if (deps.isStopped()) return SHUTTING_DOWN
    if (pageKey !== gatedKey || !sameAgentHost(pageUrl, gatedUrl)) {
      log.info('gateway.browser.operate.failed', { threadId, kind, reason: 'moved' })
      return withNotes({ error: OPERATE_ERRORS.stale, tabId: tab.tabId })
    }
    const pageSite = gatedKey
    const plainKey = agentHostKeyOf(pageUrl)
    const action = OPERATION_NAMES[op.kind]
    /** Review fix 2-4: the time this operation's window spent waiting for the person's answers (cards only; not name look-ups). */
    let personMs = 0
    const timed =
      <A extends unknown[], R>(ask: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const began = Date.now()
        try {
          return await ask(...args)
        } finally {
          personMs += Math.max(0, Date.now() - began)
        }
      }
    // Review fix 2-6: a URL the page chose is recorded on the consent card as scheme + host + path only (the secret gate still shows it
    // all: that is its job).
    const windowDeps: BrowserToolDeps = {
      ...deps,
      askConsent: timed((site: string, url: string, summary: string, level: AgentHostLevel) => deps.askConsent(site, cardUrl(url), summary, level)),
      askSend: timed(deps.askSend)
    }
    const windowSecret = timed(secretEgress)
    const guard: AgentOperationGuard = {
      // A navigation the operation started: judged before anything is requested from its target.
      navigation: async (url) => {
        if (deps.isStopped()) return false
        if (!sameAgentHost(url, pageUrl)) {
          // In a conversation that read a secret, leaving the host passes the `openUrl` gate (the URL is the way out).
          const secretDenied = await windowSecret(url)
          if (secretDenied !== null || deps.isStopped()) return false
        }
        const refused = await ensureSite(windowDeps, browser, null, null, url, 'read')
        if (refused !== null) log.info('gateway.browser.operate.navigation-refused', { threadId, host: webHostOf(url) })
        return refused === null
      },
      // Security review: a frame inside the page leaving its host (a link or form aimed at an iframe). The secret gate as for the page;
      // an address inside the network (or one that cannot be checked) needs that host's own consent, as a page there would. A public
      // site's frame needs none (stage 1 lets pages load their frames too).
      frameNavigation: async (url) => {
        if (deps.isStopped()) return false
        const secretDenied = await windowSecret(url)
        if (secretDenied !== null || deps.isStopped()) return false
        let site: AgentSiteResult
        try {
          site = await browser.site(null, null, url)
        } catch {
          site = { ok: false, reason: 'address-unknown' }
        }
        if (deps.isStopped() || !site.ok) return false
        const host = webHostOf(url)
        // Security review (3rd): judged on the canonical name the key is made from (an exact key always asks).
        if (!site.inner && !isExactAgentHostUrl(url) && site.key === agentHostKeyOf(url)) return true
        const refused = await ensureKey(windowDeps, browser, site.key, url, 'read')
        if (refused !== null) log.info('gateway.browser.operate.frame-refused', { threadId, host })
        return refused === null
      },
      send: async (held) => {
        if (deps.isStopped()) return false
        const denied = await windowDeps.askSend(pageSite ?? '?', agentSendSummary(pageSite ?? '?', action, held), {
          site: pageSite ?? '?',
          action,
          ...(op.kind === 'key' ? { key: op.key } : { ref: op.ref }),
          ...(op.kind === 'type' ? { text: op.text } : {}),
          ...(op.kind === 'select' ? { value: op.value } : {}),
          requests: held.map((request) => ({ method: request.method, url: cardUrl(request.url) }))
        })
        log.info('gateway.browser.send', { threadId, site: pageSite, count: held.length, allowed: denied === null })
        return denied === null && !deps.isStopped()
      },
      stopped: () => deps.isStopped(),
      personWaitMs: () => personMs
    }
    // Right before the input: the page must still be on the site the consent was checked for (it may have moved meanwhile).
    // Built from the key and host checked just above; a page whose key cannot be made is never allowed.
    const allowedPage = (url: string): boolean => plainKey !== null && agentHostKeyOf(url) === plainKey && sameAgentHost(url, pageUrl)
    let outcome: AgentOperateOutcome | { readonly ok: false; readonly reason: 'not-shown' }
    try {
      outcome = await browser.operate(viewId, tab.tabId, op, guard, allowedPage)
    } catch {
      outcome = { ok: false, reason: 'failed' }
    }
    if (deps.isStopped()) return SHUTTING_DOWN
    if (!outcome.ok) {
      log.info('gateway.browser.operate.failed', { threadId, kind, reason: outcome.reason })
      return withNotes({ error: OPERATE_ERRORS[outcome.reason], tabId: tab.tabId })
    }
    log.info('gateway.browser.operate', {
      threadId,
      kind,
      host: webHostOf(outcome.url),
      navigated: outcome.navigated,
      sent: outcome.sent?.count ?? 0,
      blocked: outcome.blocked.length
    })
    const refused = await after(outcome.url)
    if (refused !== null) return withNotes(refused)
    if (outcome.navigated) notes.push('The page changed: refs from earlier snapshots no longer apply; take a new snapshot before the next press.')
    if (outcome.sent !== null) notes.push(sentNote(outcome.sent))
    if (outcome.blocked.length > 0) notes.push('A navigation the press started (of the page or of a frame in it) was refused (no consent for that site, or the user refused it); it did not go there.')
    if (outcome.dialog !== null) notes.push('The page showed a dialog; it was closed without confirming anything (its text is page data).')
    if (outcome.fileChooser) notes.push('The page asked for a file: uploading files is not available. Ask the user to choose the file.')
    if (outcome.unsettled) notes.push('The page was still busy when the operation ended; take a snapshot to see where it is.')
    return withNotes({
      ok: true,
      tabId: tab.tabId,
      url: outcome.url,
      ...(outcome.navigated ? { navigated: true } : {}),
      ...(outcome.loading ? { loading: true } : {}),
      ...(outcome.sent === null ? {} : { sent: outcome.sent }),
      ...(outcome.blocked.length > 0 ? { blocked: outcome.blocked } : {}),
      ...(outcome.dialog === null ? {} : { dialog: outcome.dialog })
    })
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
