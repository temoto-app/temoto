/**
 * The IPC for the ViewerPane web view (TODO 400, ARCHITECTURE 5.2.1) and the real electron parts.
 * Kept apart from `handlers.ts` so as not to touch the same place as parallel bundles (the same practice as `paste/register.ts`).
 *
 * - **One `WebViewHost` per window** (up to the 3 most recent views per tab, TODO 530). The destination is only the view of the window that sent the IPC (`BrowserWindow.fromWebContents(event.sender)`),
 *   and notifications (`IpcEvent.webEvent`) go only to that window (T21 multiple windows). When the window closes or the renderer reloads,
 *   the views are detached and closed.
 * - **One session for pages** (`persist:aios-web`, owner decision 2026-10-04: kept on disk = logins
 *   persist across restarts). It is separate from the app's own session (which has the `aios-res:` / `aios-plugin:` entry points).
 *   Permission requests are refused (location, notifications, screen sharing, ...) except a page's own fullscreen (TODO 1221) and,
 *   per site and asked first, the microphone / camera (TODO 1370, `permissions.ts` / `media-permissions.ts`). Downloads are
 *   stopped and handed to the OS browser.
 * - View settings: `sandbox: true`, no preload, `nodeIntegration: false`, `contextIsolation: true`
 *   (the same shape as the third-party viewer in 7.8).
 * - TODO 1367: **a second, in-memory session for isolated local HTML pages** (`LOCAL_HTML_PARTITION`, `localHtmlSession`). Only it serves
 *   `aios-local:` (`protocol.handle` + `resolveLocalHtmlRequest`); its `onBeforeRequest` lets a page reach only its own token and the
 *   outside (`localRequestDecision`); every permission and every download is refused. The decisions are in `local-html.ts`.
 *   TODO 1575: the pages the AI opened by itself live in a third one (`AGENT_LOCAL_HTML_PARTITION`), where every request is also judged by what the
 *   conversation is at that moment and no address inside the network is reached.
 */
import { getSmokeSeams } from '../smoke-seams.js'
import {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  session,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents
} from 'electron'
import { IpcChannel, IpcEvent } from '@shared/ipc.js'
import { isFullscreenExitKey, plainUserAgent, webHostOf, type WebViewEvent } from '@shared/web-view.js'
import { isWebViewerUrl } from '@shared/open-external.js'
import {
  EMPTY_WEB_TABS,
  isWebRowKey,
  sanitizeWebSections,
  type WebDataChange,
  type WebTab,
  type WebTabsState
} from '@shared/web-tabs.js'
import { openExternalChecked } from '../open-external.js'
import { openUrlWithOs } from '../os/shell-open.js'
import { windowOfView } from '../viewer-capture.js'
import { log, errorFields } from '../../common/logger.js'
import { reasonError } from '@shared/reason.js'
import type { AppSettingsStore } from '../../common/settings.js'
import { UI_WEB_SECTIONS, WEB_AGENT_HOSTS, WEB_TABS, WEB_THREAD_TABS } from '../../common/settings-keys.js'
import { WebViewHost, type AgentNavigateOutcome, type WebViewLike } from './host.js'
import { AgentCdp, AgentCdpError, readAgentSnapshot, type AgentScrollOutcome, type AgentSnapshotOutcome, type SnapshotMode } from './agent-snapshot.js'
import { AgentPageNet } from './agent-page-net.js'
import { AgentRequestGate } from './agent-request-gate.js'
import { AgentHostConsents, agentCookieUrlOf, agentHostKeyOf, agentRequestPartsOf, agentSiteForgetPlan } from './agent-hosts.js'
import { AGENT_PROXY_USER, AgentProxy } from './agent-proxy.js'
import { readSystemProxyEndpoints } from '../os/system-proxy.js'
import {
  refPageUrl,
  runAgentOperation,
  type AgentOperateOutcome,
  type AgentOperation,
  type AgentOperationGuard,
  type AgentRefTable
} from './agent-operate.js'
import type { AgentHostLevel } from '@shared/agent-browser.js'
import {
  decideAgentLocalHtml,
  type AgentLocalHtmlReason,
  type AgentLocalHtmlRequest,
  type AgentPageAuthority
} from './agent-local-html.js'
import { AGENT_HTML_MAX_BYTES, sha256Of } from '../session/written-html.js'
import { AgentAddressBook, type AgentInnerHosts, type AgentSiteResult } from './agent-address.js'
import { agentTabsOf, type AgentTab, type AgentNavigateTarget } from './agent-tabs.js'
import type { ReadableWebTab, TabTextOutcome } from './page-text.js'
import { encodeScreenshot, type NativeImageLike, type ScreenshotOutcome } from '../session/viewer-screenshot.js'
import { installChromeShim } from './chrome-shim.js'
import { installNoPrintPreload } from './no-print.js'
import type { WebDataStore } from './data.js'
import {
  fetchFavicon as fetchFaviconWith,
  fetchFaviconForHost as fetchFaviconForHostWith,
  guardedFaviconFetch,
  type FaviconFetch
} from './favicon.js'
import { faviconHop, faviconResolve } from './favicon-hop.js'
import { AgentOpenTickets, WebTabRows, WebTabRowsMemory, WebTabs, WebTabsMemory, openTabWithTicket } from './tabs.js'
import { chromeBookmarksBaseDir, importChromeBookmarks, listChromeProfiles } from './chrome-import.js'
import { chromeAppBundlePath, loadChromeAppIcon } from './chrome-bookmarks.js'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import {
  LOCAL_HTML_SCHEME,
  isLocalHtmlUrl,
  localHtmlFileName,
  localHtmlTokenOf,
  type LocalHtmlOpenResult
} from '@shared/local-html.js'
import { isWebPageUrl } from '@shared/web-tabs.js'
import {
  AGENT_LOCAL_HTML_PARTITION,
  LOCAL_HTML_PARTITION,
  LocalHtmlGrants,
  checkLocalHtmlOpen,
  isBroadFolder,
  localRequestDecision,
  openForServe,
  readServed,
  resolveLocalHtmlRequest,
  type LocalHtmlFs,
  type LocalHtmlGrant
} from './local-html.js'
import type { Locale } from '@shared/locale.js'
import { nativeText } from '../i18n-native.js'
import { fullscreenHintBounds, fullscreenHintUrl } from './fullscreen-hint.js'
import { WEB_MEDIA_PERMISSIONS } from '../../common/settings-keys.js'
import { EMPTY_WEB_MEDIA_STATE, type StoredWebMediaSite } from '@shared/web-media.js'
import { WebMediaGate, WebMediaSites } from './media-permissions.js'
import { installWebPermissions, pageFacts, refuseAllPermissions } from './permissions.js'
import { ensureMediaAccess } from '../os/electron.js'

/** The name of the page session. It is `persist:`, so it stays under userData (under the copy for a duplicated `--user-data-dir`). */
export const WEB_PARTITION = 'persist:aios-web'

let configured: Session | null = null

/** TODO 1427 (8): the "no `window.print()`" preload on a page session. Never throws (a view without it still has the chrome shim's own line). */
function noPrint(ses: Session): void {
  try {
    installNoPrintPreload(ses, app.getAppPath())
  } catch (err) {
    log.warn('web.no-print.failed', errorFields(err))
  }
}

/** TODO 1376 (15): set by `registerWebViewHandlers`; hands a download's URL to the owning window's host ('no-view' if no host owns the page). */
let downloadHandoff: ((contentsId: number, url: string, chain: readonly string[]) => 'opened' | 'blocked' | 'no-view') | null = null

/**
 * TODO 1388 (7.6.10 9., owner decision 2026-12-09): the AI's own persistent session. Tabs the AI opened (`opener === 'agent'`) are shown
 * here, so what an instruction planted in a page can reach is only what a person signed in to **in the AI's tabs**, never the person's own
 * Web view logins. `persist:`, so a login made for the AI stays across launches.
 */
export const AGENT_WEB_PARTITION = 'persist:aios-agent-web'

let agentConfigured: Session | null = null

/**
 * TODO 1388 (review, DNS rebinding): the addresses the AI's pages really received responses from, fed by the AI's session below. The
 * resolver is the same `dns.lookup` (all answers) as the favicon guard; the decision is the Broker's (`pickAddress` / `isBlockedAddress`).
 */
const agentAddresses = new AgentAddressBook({ resolve: faviconResolve })

/**
 * TODO 1388 (security review): the person's consent for an inner key, set by `registerWebViewHandlers` (the consent list lives there).
 * Until then (and after quit) nothing inner is allowed.
 */
let agentInnerConsent: ((key: string) => boolean) | null = null

/**
 * TODO 1410 (14) (owner decisions 2026-12-13 / 2026-12-15, 7.6.10 13.4 / 13.5): main's own proxy for the AI's session (`agent-proxy.ts`).
 * `pending` until the session is set up; `proxy` once the session goes through it - with or without a system proxy (stage 2 chains to
 * it, `by-ip`); `failed` when the proxy could not be started (TODO 1427 (1): the AI's tabs do not open and every request of the session
 * is refused - the earlier gate alone would let WebRTC's TCP reach inside, so it is not fallen back to). Memory only.
 */
let agentProxyMode: 'pending' | 'proxy' | 'failed' = 'pending'
let agentProxy: AgentProxy | null = null
let agentProxyPort: number | null = null
/** The app is quitting: no proxy is started any more, and the running one is closed (12.9). */
let agentProxyShutdown = false
/** The AI's session is set up (the proxy set, or failed): every AI view's `ready` waits for it and fails unless the proxy is set. */
let agentSessionSetUp: Promise<void> = Promise.resolve()
/** The token of the proxy's Basic authentication (random per launch; given to Chromium only through `login` for the proxy's port). */
const agentProxyToken = randomBytes(24).toString('hex')

/** TODO 1388 (security review): refuses requests of the AI's session to inner hosts the person did not consent to (`agent-request-gate.ts`). */
const agentRequests = new AgentRequestGate({
  book: agentAddresses,
  allowed: (key) => agentInnerConsent?.(key) ?? false,
  resolve: faviconResolve,
  // One line per host and stage per minute at most (review of bundle E); the host only, never the rest of the URL.
  logRefusal: (entry) => log.warn('web.agent.request.refused', { ...entry }),
  viaProxy: () => agentProxyMode === 'proxy',
  // TODO 1427 (1): without the proxy nothing of the AI's session goes out - while it is being set up too (a service worker kept in the
  // session from an earlier launch, a reload) - and never after it failed.
  unavailable: () => agentProxyMode !== 'proxy',
  // Review A-1: this Mac's own addresses are inside here too (the same set as main's proxy).
  localAddresses: () => thisMacAddresses()
})

/** TODO 1427 (1): resolves once the AI's session goes through main's proxy; rejects when it could not be set (the AI tab stays empty). */
async function agentSessionReady(): Promise<void> {
  await agentSessionSetUp
  if (agentProxyMode !== 'proxy') throw new Error('the AI session has no proxy')
}

/**
 * The look-back sweep / review A-4: whether the proxy cannot name the address a response of `url` came from (not recorded past the
 * limit, or the name connected both inside and outside).
 */
function proxiedAddressUncertain(url: string): boolean {
  const parts = agentRequestPartsOf(url)
  if (parts === null || agentProxy === null) return false
  const port = parts.port !== '' ? Number(parts.port) : parts.secure ? 443 : 80
  return agentProxy.addressUncertain(parts.hostname, port)
}

/**
 * TODO 1410 (14): the address the proxy connected the host of `url` to (Chromium's `details.ip` is the proxy's own address there).
 * Undefined when the proxy has not connected it (the address book then treats the response as it treats one without an address).
 */
function proxiedAddressOf(url: string): string | undefined {
  const parts = agentRequestPartsOf(url)
  if (parts === null || agentProxy === null) return undefined
  const port = parts.port !== '' ? Number(parts.port) : parts.secure ? 443 : 80
  return agentProxy.addressOf(parts.hostname, port) ?? undefined
}

/** URLs whose system rule is read at start (their upstreams become never-destinations before the first page; the log's summary). */
const PROBE_URLS = ['https://example.com/', 'http://example.com/'] as const

/**
 * TODO 1410 (14) stage 2: the system's proxy rule for `url` (a PAC script evaluated) as Chromium resolves it for a request without a
 * session (`app.resolveProxy`): the AI's session cannot be asked once it is set to main's proxy, and the system network context is
 * never changed by aios (spike 48: it follows the system's settings and a PAC script, and is not changed by the session's `setProxy`).
 */
function systemProxyRuleOf(url: string): Promise<string> {
  return app.resolveProxy(url)
}

/** Security review 2: this Mac's own interface addresses (another name of this Mac for main's proxy). */
function thisMacAddresses(): readonly string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address))
}

/** Whether a resolved proxy rule points at this Mac (`PROXY 127.0.0.1:7890`, the ClashX shape - TODO 1413 (6)). For the log only. */
function isLoopbackProxyRule(rule: string): boolean {
  return /\b(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?\b/i.test(rule)
}

/**
 * TODO 1410 (14): puts the AI's session behind main's proxy. Stage 2: also when a system proxy (or a PAC script) is set - the proxy asks
 * the system's rule per request and goes through the upstream to the address it checked (`agent-upstream.ts`). Never throws.
 */
async function setUpAgentProxy(ses: Session): Promise<void> {
  let proxy: AgentProxy | null = null
  try {
    if (agentProxyShutdown) throw new Error('shutdown')
    proxy = new AgentProxy({
      token: agentProxyToken,
      resolve: faviconResolve,
      allowInner: (keys) => !agentProxyShutdown && keys.some((key) => (agentInnerConsent?.(key) ?? false) && agentRequests.innerApproved(key)),
      onInnerName: (hostname) => agentAddresses.noteInnerHost(hostname),
      upstreamOf: systemProxyRuleOf,
      localAddresses: thisMacAddresses,
      systemEndpoints: readSystemProxyEndpoints,
      logRefusal: (entry) => log.warn('web.agent.proxy.refused', { ...entry })
    })
    const port = await proxy.listen()
    if (agentProxyShutdown) throw new Error('shutdown')
    // Bounded (each rule times out): the quit waits for this set-up (`closeAgentProxy`).
    const [probe = ''] = await proxy.learnUpstreams(PROBE_URLS)
    agentProxy = proxy
    agentProxyPort = port
    // The look-back sweep (wave 122 bundle A): a response cached in an earlier launch has no record of the address it came from (it
    // could be an inner host whose consent was revoked since), so the AI's session starts with an empty cache.
    await ses.clearCache()
    // Review A-2: a service worker's Cache Storage answers a page without the network as well (no record of where it came from):
    // emptied with the registered workers. The AI's session only; the person's Web view keeps its own.
    await ses.clearStorageData({ storages: ['cachestorage', 'serviceworkers'] })
    // `<-loopback>`: loopback and `localhost` go through the proxy too (Chromium bypasses them by default, spike 46).
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' })
    await ses.closeAllConnections()
    agentProxyMode = 'proxy'
    // The upstream's host is not logged; only whether one is set and whether it is on this Mac.
    const upstream = probe.trim() !== '' && probe.trim().toUpperCase() !== 'DIRECT'
    log.info('web.agent.proxy.started', { upstream, loopback: upstream && isLoopbackProxyRule(probe) })
  } catch (error) {
    agentProxyMode = 'failed'
    agentProxy = null
    agentProxyPort = null
    await proxy?.close().catch(() => undefined)
    if (!agentProxyShutdown) log.warn('web.agent.proxy.failed', { reason: error instanceof Error ? error.name : 'unknown' })
  }
}

/** TODO 1410 (14): stops the AI session's proxy (12.9: before the database is closed; nothing is started after this). */
async function closeAgentProxy(): Promise<void> {
  agentProxyShutdown = true
  await agentSessionSetUp.catch(() => undefined)
  const proxy = agentProxy
  agentProxy = null
  await proxy?.close()
}

/**
 * Sets up the AI's session exactly once: every permission refused (no microphone / camera / fullscreen question can reach a person from
 * the AI's page), downloads dropped (the AI never downloads), the same plain user agent as the Web view.
 */
function agentWebSession(productName: string): Session {
  if (agentConfigured !== null) return agentConfigured
  const ses = session.fromPartition(AGENT_WEB_PARTITION)
  refuseAllPermissions(ses)
  noPrint(ses)
  ses.on('will-download', (event, item) => {
    event.preventDefault()
    log.warn('web.agent.download.refused', { host: webHostOf(item.getURL()) })
  })
  ses.setUserAgent(plainUserAgent(ses.getUserAgent(), productName))
  // TODO 1388 (review): every response's real address. Not blocking: it only records. electron's type for this event has no `ip`,
  // but spike 45 (d) saw it on every response here (main frame, XHR, redirect target, reload, and a cached one with its old address).
  // A WebSocket handshake does reach this event (resourceType `webSocket`, with `webContentsId`) but without `ip` (spike 45 (d2)):
  // `note` judges its host instead and marks the page unknown for a name.
  ses.webRequest.onResponseStarted((details) => {
    const ip = (details as { readonly ip?: unknown }).ip
    // TODO 1410 (14): through main's proxy `ip` is the proxy's own address; the proxy's record of where it connected stands in.
    const address = agentProxyMode === 'proxy' ? proxiedAddressOf(details.url) : typeof ip === 'string' ? ip : undefined
    // The look-back sweep (wave 122 bundle A): the proxy could not record every connection - a response it has no address for may have
    // come from inside, so the page is not read without asking.
    if (agentProxyMode === 'proxy' && proxiedAddressUncertain(details.url)) agentAddresses.markUnknown(details.webContentsId ?? null)
    agentAddresses.note(details.webContentsId ?? null, details.url, address, details.resourceType === 'mainFrame')
  })
  // TODO 1388 (security review): before every request of the AI's session (redirect targets included, spike in wave119 bundle E), a host
  // inside the network without the person's consent is refused, and an inner response is cancelled before its body reaches the page.
  // Only this session: the person's Web view (`persist:aios-web`) is not changed.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const facts = {
      contentsId: details.webContentsId ?? null,
      url: details.url,
      requestId: details.id,
      mainFrame: details.resourceType === 'mainFrame',
      // TODO 1413 (4): who issued it (absent for a load the browser started: the AI's move, the address bar, reload, history).
      ...(typeof details.initiatorOrigin === 'string' ? { initiatorOrigin: details.initiatorOrigin } : {})
    }
    void agentRequests.beforeRequest(facts).then((refuse) => {
      callback(refuse ? { cancel: true } : {})
    })
  })
  ses.webRequest.onHeadersReceived((details, callback) => {
    const ip = (details as { readonly ip?: unknown }).ip
    const refuse = agentRequests.atHeaders({
      contentsId: details.webContentsId ?? null,
      url: details.url,
      ip: typeof ip === 'string' ? ip : undefined,
      mainFrame: details.resourceType === 'mainFrame'
    })
    callback(refuse ? { cancel: true } : {})
  })
  // TODO 1410 (14): the proxy asks for its token; it is given only to the proxy's own port, for the AI's session (a request with no
  // page - a service worker's - can only be of a session that was set to this port, which only the AI's is). Anything else keeps
  // electron's default (cancelled).
  app.on('login', (event, contents, _details, authInfo, callback) => {
    const ours =
      authInfo.isProxy &&
      agentProxyPort !== null &&
      authInfo.port === agentProxyPort &&
      authInfo.host === '127.0.0.1' &&
      (contents === null || contents === undefined || contents.session === ses)
    if (!ours) return
    event.preventDefault()
    callback(AGENT_PROXY_USER, agentProxyToken)
  })
  agentSessionSetUp = setUpAgentProxy(ses)
  agentConfigured = ses
  return ses
}

/**
 * Review X-1: signs a revoked site out of the AI's session (`agentSiteForgetPlan`). Best effort: a failure is logged and the revoke
 * itself still stands (the consent list is what the gateway checks).
 */
async function forgetAgentSite(ses: Session, key: unknown): Promise<void> {
  const plan = agentSiteForgetPlan(key)
  if (plan === null) return
  try {
    const cookies = await ses.cookies.get({ domain: plan.cookieDomain })
    for (const cookie of cookies) {
      const url = agentCookieUrlOf(cookie)
      if (url !== null) await ses.cookies.remove(url, cookie.name)
    }
    await ses.clearData({
      origins: [...plan.origins],
      dataTypes: ['localStorage', 'indexedDB', 'serviceWorkers', 'cache', 'fileSystems', 'webSQL']
    })
    log.info('web.agent.siteForgotten', { cookies: cookies.length })
  } catch (error) {
    log.warn('web.agent.siteForget.failed', { reason: error instanceof Error ? error.name : 'unknown' })
  }
}

/**
 * TODO 1410 (17 / 18): whether a tab is the person's own. `WebTab.opener` is main's mark (`'agent'` = the AI's, `'released'` = the AI's tab the
 * person stopped and has not loaded yet; the person's own load clears it). No row (closed, evicted) cannot be told, so it is not personal:
 * what the AI chose never reaches the person's history, Favorites or session by a mark that could not be read.
 */
function isPersonalTab(tab: WebTab | null): tab is WebTab {
  return tab !== null && tab.opener === undefined
}

/** Sets up the page session exactly once. */
function webSession(productName: string): Session {
  if (configured !== null) return configured
  const ses = session.fromPartition(WEB_PARTITION)
  // TODO 1221: let through only the fullscreen the page asks for (a video's fullscreen button, `requestFullscreen()`). The window is not
  // left to electron (`disableHtmlFullscreenWindowResize`); `WebViewHost` decides the rectangles of the window and view. A request
  // from a view that is not being shown is refused by the host (it leaves fullscreen immediately).
  // TODO 1370: everything else is refused until `registerWebViewHandlers` installs the microphone / camera gate on this session
  // (`installWebPermissions`). The page fetch (`webPageSession`) needs no permission at all.
  refuseAllPermissions(ses, { fullscreen: true })
  // TODO 1427 (8): no `window.print()` even when the chrome shim could not be set up.
  noPrint(ses)
  ses.on('will-download', (event, item, contents) => {
    event.preventDefault()
    const url = item.getURL()
    // TODO 1376 (15): the hand-off to the OS browser goes through the owning window's host, which allows it only right after the
    // user's input in the page. Without an owner (or before `registerWebViewHandlers` sets the hook) the download is just dropped.
    let outcome: 'opened' | 'blocked' | 'no-view' = 'no-view'
    try {
      // `contents` can be null or already destroyed (the page went away): then there is no owner and the download is dropped.
      if (downloadHandoff !== null && contents !== null && contents !== undefined && !contents.isDestroyed()) {
        outcome = downloadHandoff(contents.id, url, item.getURLChain())
      }
    } catch {
      outcome = 'no-view'
    }
    // 'blocked' was already logged (and shown in the tab) by the host's gate; only a real hand-off is logged as redirected.
    log.warn(outcome === 'opened' ? 'web.download.redirected' : outcome === 'blocked' ? 'web.download.blocked' : 'web.download.refused', {
      host: webHostOf(url)
    })
  })
  const plainUa = plainUserAgent(ses.getUserAgent(), productName)
  ses.setUserAgent(plainUa)
  // Code-review of TODO 721 (owner decision 2026-10-11): the Google-brand rewrite of the
  // Sec-CH-UA headers was removed - it stayed inconsistent with the JS side (`navigator.userAgentData`), was unlikely to work, and
  // just hooked all traffic. Details in docs/notes/wave34.md.
  configured = ses
  return ses
}

/**
 * TODO 848: the page session used by `browser.fetchPage` (CapabilityBroker). Sets up exactly once and returns the same one as the web view (the same cookies,
 * the same user agent, all permission requests refused). Call it after the app is ready.
 */
export function webPageSession(productName: string): Session {
  return webSession(productName)
}

/**
 * TODO 687: an entry point that, only in a verification build (proxy verification), points the read location (`home`) of the Chrome import (676) at a fake place.
 * The name matches what it really does (replacing the HOME base) - the old name `AIOS_CHROME_BASE_DIR` is not used.
 *
 * **Always ignored in a distributed build (`app.isPackaged`)** - this is the only place that reads the env; `chrome-import.ts` /
 * `chrome-bookmarks.ts` (pure functions that take `home` as an argument) do not read the env. In the 36th proxy verification
 * (TODO 690), `os.homedir` (an ESM builtin) could not be replaced from main's inspector, and the owner's
 * real Chrome profile names and counts showed up on screen - the proxy verification procedure was added to
 * `docs/notes/parallel-work-and-verification.md`.
 */
export function chromeHomeOverride(): string | undefined {
  if (app.isPackaged) return undefined
  const raw = process.env['AIOS_CHROME_HOME_DIR']
  return typeof raw === 'string' && raw !== '' ? raw : undefined
}

/**
 * Code-review of TODO 687: in a launch where `userData` is not the default (with `--user-data-dir`, proxy verification or
 * `npm run dev:instance`), the Chrome import is refused by default unless `chromeHomeOverride()` is set
 * (owner decision 2026-10-11) - to prevent a repeat of the accident (TODO 690) in which the real `~/Library/Application Support/Google/Chrome`
 * was read with no replacement in place. A dev run with the default userData (`npm run dev`) and a distributed build have
 * `defaultUserData` true, so they read the real thing as before.
 */
export function chromeImportBlocked(defaultUserData: boolean): boolean {
  return !defaultUserData && chromeHomeOverride() === undefined
}

/** TODO 522: history, Favorites, the tab memory, and the folding of the 3 windows. When the DB is unavailable (memory-only) it is null and only the tabs work. */
export interface WebViewStores {
  readonly data: WebDataStore | null
  readonly settings: AppSettingsStore | null
  /** Whether `userData` is the default (code-review of TODO 687, the same check as `isDefaultUserData` in `index.ts`). */
  readonly defaultUserData: boolean
  /** TODO 1221: the current display language (the wording of the fullscreen hint). English if absent. */
  readonly locale?: () => Locale
  /**
   * TODO 1327: whether the window's viewer is on screen now (`WindowLayouts.viewerShown`, keyed by the renderer's `webContents.id`).
   * Read when a window's host is made, so a host made while the viewer is off the screen starts silent. Shown if absent.
   */
  readonly viewerShown?: (viewId: number) => boolean
  /**
   * TODO 1367: what opening a local HTML file needs - main's choke point (`FsAccess.assertAllowed(uri, false)`, returns the path or
   * throws) and whether a plugin is bundled (PluginHost). Absent = local pages are refused.
   */
  readonly localHtml?: {
    readonly assertAllowed: (uri: string) => string
    readonly isBundledPlugin: (pluginId: string) => boolean
    /** TODO 1575: what the AI's own pages are judged by. Absent = the AI opens none. */
    readonly agentPages?: AgentPageAuthority
  }
  /**
   * TODO 1435: resolves when the kept session cookies are back in the page session (`WebExtrasHandle.sessionCookiesReady`, bounded). A page
   * view's first load waits for it, so a restored tab is sent with its login. Absent = no wait.
   */
  readonly sessionCookiesReady?: Promise<void>
}

/** The real path of a folder, or the folder itself if it cannot be resolved. */
function realOr(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/** TODO 1575: the page main issued for the AI's `openFile`, or why the file stays in Preview. */
export type AgentLocalHtmlOutcome =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: AgentLocalHtmlReason }

/** An entry point to call in `before-quit`, before the DB is closed (12.9). */
export interface WebViewHandle {
  /**
   * TODO 1575: the AI's `openFile` of an HTML file. If main's conditions hold (`decideAgentLocalHtml`), issues the page URL and reads the page
   * again in the views of this conversation's row that already show it. Only the gateway's `openFile` calls this; no IPC reaches it.
   */
  openAgentLocalHtml(request: AgentLocalHtmlRequest): Promise<AgentLocalHtmlOutcome>
  /** TODO 1575: the URL of the local page of `fileUri` in `threadId`'s row (null if it has no such tab). */
  localPageUrl(threadId: string, fileUri: string): string | null
  /**
   * TODO 1580: what the local page `url` (from the renderer) is to `threadId`: its file, and whether the page is the conversation's own - in a tab
   * of its row, opened by a person or by this conversation's AI. Null if this launch did not issue it.
   */
  localPageOf(threadId: string, url: string): { readonly fileUri: string; readonly own: boolean } | null
  /**
   * TODO 761 (12.9): returns after waiting for a running background favicon backfill - `shutdownWithin`
   * (`src/main/shutdown.ts`) awaits the return value of `run()`, so returning a Promise here
   * follows the same practice as the other services' `stop()` (so nothing writes to a closed DB).
   */
  shutdown(): Promise<void>
  /**
   * TODO 1052: the labels of a window's web tabs (renderer `webContents.id`), only http(s) ones. Empty if there is no window or no tab yet.
   * TODO 1367: a local HTML tab is listed too, under its `file://` URI (the token of its page URL never leaves main).
   * TODO 1329: with `threadId`, the tabs of that conversation's row (`active` only when the window shows that conversation now);
   * without it, the row the window shows. Used by the gateway's `listOpenFiles` / `getOpenUrlText`.
   */
  listTabs(viewId: number, threadId?: string): readonly ReadableWebTab[]
  /**
   * TODO 1052: reads the body of tab `tabId` with window `viewId`'s views (if there is no view, it reloads without showing it,
   * `WebViewHost.readTabText`). TODO 1329: with `threadId`, only a tab of that conversation's row.
   */
  readTab(viewId: number, tabId: string, threadId?: string): Promise<TabTextOutcome>
  /**
   * TODO 1329 (a)(b): a ticket for the gateway's `openUrl` of `url` in `threadId`, put on the `open` command sent to windows `viewIds`. The new
   * tab a window makes with it is the AI's (`WebTab.opener`); a second window brings that tab forward instead of making another. Null for
   * anything but an http(s) page. Main's own evidence; see `AgentOpenTickets`.
   */
  agentTicket(threadId: string, url: string, viewIds: readonly number[]): string | null
  /** TODO 1329: the tab made for `ticket` (null if no window made one within `ms`). */
  agentTicketTab(ticket: string, ms: number): Promise<string | null>
  /**
   * TODO 1388 (owner decision 2026-12-11): the AI's `openUrl` of `url` while no window shows `threadId` - a tab waiting for the person's
   * own load in the conversation's row (`WebTabRows.hold`). False when it could not be placed (nothing is remembered then).
   */
  holdRequestedTab(threadId: string, url: string): boolean
  /** TODO 1388: the AI's own tabs (`opener === 'agent'`, http(s)) of `threadId`'s row, in row order. */
  agentTabs(threadId: string): readonly AgentTab[]
  /** TODO 1388: whether window `viewId` shows the AI's tab `tabId` now (pane on the Web, that tab in front, not covered). */
  agentShown(viewId: number, tabId: string): boolean
  /** TODO 1388: `browserSnapshot` on the AI's tab shown in window `viewId`. */
  agentSnapshot(viewId: number, tabId: string, mode: SnapshotMode): Promise<AgentSnapshotOutcome>
  /** TODO 1388: `browserNavigate` (a URL through `WebViewHost.load`, or back / forward / reload) on the AI's shown tab. */
  agentNavigate(viewId: number, tabId: string, target: AgentNavigateTarget): Promise<AgentNavigateOutcome>
  /** TODO 1388: `browserScroll` on the AI's shown tab. */
  agentScroll(viewId: number, tabId: string, direction: 'up' | 'down'): Promise<AgentScrollOutcome>
  /** TODO 1388 (review X-1): `getOpenUrlText` on the AI's shown tab (the 1052 text read, after the browser tools' gates). */
  agentText(viewId: number, tabId: string): Promise<TabTextOutcome>
  /** TODO 1388 (review): where back / forward / reload of the AI's tab in window `viewId` would go, before it moves (null: unknown). */
  agentHistoryTarget(viewId: number, tabId: string, action: 'back' | 'forward' | 'reload'): string | null
  /**
   * TODO 1388 (review, DNS rebinding): the consent key of `url`, looking at the address the AI's page really connected to (`viewId` /
   * `tabId` null: a target not loaded yet, judged by name resolution). See `AgentAddressBook`.
   */
  agentSite(viewId: number | null, tabId: string | null, url: string): Promise<AgentSiteResult>
  /** TODO 1388 (review): the inner hosts the AI's page in window `viewId` received responses from (each needs its exact consent). */
  agentInnerHosts(viewId: number, tabId: string): AgentInnerHosts
  /** TODO 1388 (3.1): whether a person touched the AI's tab since the last call (the mark is used up). */
  agentTouched(tabId: string): boolean
  /** TODO 1388 stage 2: the URL of the AI's tab shown in window `viewId` now (null if it is not shown). */
  agentPageUrl(viewId: number, tabId: string): string | null
  /** TODO 1388 stage 2: press / type / pick / key on the AI's tab shown in window `viewId` (`agent-operate.ts`). */
  agentOperate(
    viewId: number,
    tabId: string,
    op: AgentOperation,
    guard: AgentOperationGuard,
    allowedPage: (url: string) => boolean
  ): Promise<AgentOperateOutcome | { readonly ok: false; readonly reason: 'not-shown' }>
  /** TODO 1388 (6.): the sites the person let the AI operate (`web.agentHosts`). TODO 1407 (3): `read` or `operate`. */
  readonly agentHosts: { has(key: string | null, level?: AgentHostLevel): boolean; grant(key: string, level?: AgentHostLevel): void }
  /**
   * TODO 1061 (1): captures the rendering of the window's tab `tabId`. **Only when the view currently shown is that tab** (`WebViewHost.shownContents`).
   * For a background tab or while hidden it is `hidden`. The image is only returned, never kept.
   */
  captureTab(viewId: number, tabId: string): Promise<ScreenshotOutcome>
  /**
   * TODO 1221: the full-screen command (Ctrl+Cmd+F / the View menu). If the window is showing a web page, makes only the web content
   * fullscreen (or leaves it if already fullscreen) and returns true. If false, the caller toggles the window's fullscreen as before.
   */
  toggleFullscreen(window: BrowserWindow): boolean
  /**
   * TODO 1327: the window's viewer came on / went off the screen (the renderer's window layout report). While it is off, every Web
   * view of that window is muted (`WebViewHost.setViewerShown`). A window with no host yet reads it when one is made (`viewerShown`).
   */
  setViewerShown(viewId: number, shown: boolean): void
  /** TODO 1416: the window that shows this page now (its current tab, not covered), or null. Any kind of tab (a local page, the AI's tab). */
  windowShowing(contentsId: number): BrowserWindow | null
  /** TODO 1416: whether the page's current document was allowed to use the microphone or the camera (`WebMediaState.granted`). */
  mediaGranted(contentsId: number): boolean
}

/**
 * TODO 929: the entry point that fetches a favicon. Sends one step at a time with `net.request` of the page session (`persist:aios-web`, cookies live there too),
 * resolving the name at each step and refusing inner addresses (private / loopback) (`guardedFaviconFetch`). Inner addresses are let through only for
 * `trustedHost` (the host of a page the user opened or a Favorite).
 */
function faviconFetchFor(productName: string, trustedHost: string | null): FaviconFetch {
  return guardedFaviconFetch(faviconHop(() => webSession(productName)), { resolve: faviconResolve, trustedHost })
}

/**
 * Turns the first favicon candidate into a data URL (`favicon.ts`). The size is counted while reading (TODO 579).
 * TODO 929: an inner address is allowed only for the page's own host (`pageUrl`).
 */
function fetchFavicon(productName: string, pageUrl: string, urls: readonly string[]): Promise<string | null> {
  return fetchFaviconWith(faviconFetchFor(productName, webHostOf(pageUrl)), urls)
}

/** TODO 722 / 743: cap on how many to fetch in the background on a Chrome import (676), at launch, and when a Favorite is added. */
export const MAX_FAVICON_BACKFILL = 40

/**
 * TODO 722 / 743: fetches in the background (without making anyone wait for the result) for the hosts of Favorites that have no favicon -
 * called from 3 triggers: at launch, and when a Favorite is added (by hand with the star, or by the Chrome import) (inside register.ts).
 * `/favicon.ico` first, and if that fails the HTML `<link rel=icon>` (`fetchFaviconForHost`). What was fetched is
 * written to web_favicons and broadcast to all windows. A failed host has its time remembered by `markFaviconFailed` and for 7 days
 * is excluded from `hostsWithoutFavicon` (so the same failing host is not hit on every launch). If nothing changed it does not
 * broadcast. Once the window has closed and `shutdown()` has been called it does nothing (12.9, the same judgment as `guarded`).
 * **Exported for tests** (it depends only on `WebDataStore` and the fetch entry point `fetchFor`).
 */
export async function backfillFavoriteFavicons(
  data: WebDataStore,
  /** TODO 929: the fetch entry point for that host (the real one is `faviconFetchFor`, which lets inner addresses through for that host only). */
  fetchFor: (host: string) => FaviconFetch,
  broadcast: (change: WebDataChange) => void,
  stopped: () => boolean,
  now: () => number = Date.now
): Promise<void> {
  const hosts = data.hostsWithoutFavicon(MAX_FAVICON_BACKFILL, now())
  let changed = false
  let ok = 0
  let failed = 0
  for (const host of hosts) {
    if (stopped()) return
    const outcome = await fetchFaviconForHostWith(fetchFor(host), host)
    // TODO 761 (12.9): look again after the await and before writing - if shutdown (`db.close()`) came during the await,
    // we would end up writing to a closed DB.
    if (stopped()) return
    if (outcome.image !== null) {
      ok += 1
      if (data.setFaviconForHost(host, outcome.image)) changed = true
    } else {
      failed += 1
      // TODO 761 (a fix to 743): if network failures (network, timeout) were also written to markFaviconFailed,
      // a host that was just temporarily offline during the background backfill right after launch would not be retried for 7 days.
      // Record only when an HTTP response was obtained and "none" was established.
      if (!outcome.networkError) data.markFaviconFailed(host, now())
    }
  }
  if (hosts.length > 0 && !stopped()) log.info('web.favicons.backfill', { hosts: hosts.length, ok, failed })
  // Code-review (TODO 722): a favicon-only change is announced as 'favicons' (the host -> data URL map) -
  // 'favorites' is only for when the shape of the list (url/title/host) changes. This reduces how often all windows re-read the list.
  if (changed && !stopped()) broadcast('favicons')
}

/** TODO 1221: the fullscreen hint bubble for one window. */
interface FullscreenHint {
  show(): void
  hide(): void
  relayout(): void
  dispose(): void
}

/**
 * TODO 1221: a small `WebContentsView` that overlays the fullscreen hint bubble (the "press Esc to exit" message) at the very top of the window. Its contents are
 * the fixed HTML of `fullscreen-hint.ts` (no JS, sandbox, no preload). Created when shown and closed when dismissed (it is shown for
 * only a few seconds, so it is not kept alive). Hidden until it has finished loading (so a white background is not seen for a moment).
 */
function fullscreenHintFor(window: BrowserWindow, locale: () => Locale): FullscreenHint {
  let view: WebContentsView | null = null
  const relayout = (): void => {
    if (view === null || window.isDestroyed()) return
    const [width] = window.getContentSize()
    view.setBounds(fullscreenHintBounds(width ?? 0))
  }
  const hide = (): void => {
    const current = view
    view = null
    if (current === null) return
    if (!window.isDestroyed()) window.contentView.removeChildView(current)
    if (!current.webContents.isDestroyed()) current.webContents.close()
  }
  return {
    show: () => {
      hide()
      if (window.isDestroyed()) return
      const created = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, spellcheck: false }
      })
      created.setVisible(false)
      created.setBorderRadius(10)
      created.webContents.once('did-finish-load', () => {
        if (view === created) created.setVisible(true)
      })
      // There is no navigation inside the bubble (no links, no JS), but stop it just in case.
      created.webContents.on('will-navigate', (event) => event.preventDefault())
      created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      view = created
      // The view added last is on top (above the page view).
      window.contentView.addChildView(created)
      relayout()
      void created.webContents.loadURL(fullscreenHintUrl(nativeText(locale(), 'web.fullscreenHint'))).catch(() => undefined)
    },
    hide,
    relayout,
    dispose: hide
  }
}

export function registerWebViewHandlers(
  productName: string,
  stores: WebViewStores = { data: null, settings: null, defaultUserData: true }
): WebViewHandle {
  const hosts = new Map<number, WebViewHost>()
  const tabsByWindow = new Map<number, WebTabs>()
  const { data, settings, defaultUserData } = stores
  const currentLocale = (): Locale => stores.locale?.() ?? 'en'
  // The rows of windows that show no conversation (TODO 522's per-window rows, TODO 1329).
  const memory =
    settings === null
      ? null
      : new WebTabsMemory({
          read: () => settings.readTyped(WEB_TABS),
          write: (sets) => settings.writeTyped(WEB_TABS, sets)
        })
  // TODO 1329: one tab row per conversation, shared by every window showing it.
  const rowsMemory =
    settings === null
      ? null
      : new WebTabRowsMemory({
          read: () => settings.readTyped(WEB_THREAD_TABS),
          write: (rows) => settings.writeTyped(WEB_THREAD_TABS, rows)
        })
  const rows = new WebTabRows({
    stored: (threadId) => rowsMemory?.stored(threadId) ?? null,
    save: (threadId, tabs: readonly WebTab[]) => rowsMemory?.save(threadId, tabs)
  })
  const agentTickets = new AgentOpenTickets(() => randomBytes(12).toString('hex'))
  let stopped = false
  // ---- TODO 1388: the AI's browser control (its own tabs, its own session, the sites the person allowed) ----
  const agentHosts = new AgentHostConsents({
    read: () => settings?.readTyped(WEB_AGENT_HOSTS) ?? [],
    write: (list) => {
      // After quit (after the DB is closed) nothing is written (12.9).
      if (stopped || settings === null) return
      settings.writeTyped(WEB_AGENT_HOSTS, list)
    },
    // TODO 1388 (review of bundle E): this instance is the list's only writer (grant and revoke both go through it).
    cache: true
  })
  agentInnerConsent = (key) => !stopped && agentHosts.has(key, 'read')
  /** The AI's tabs a person pressed / typed in since the AI's last operation (memory only, used up by `agentTouched`). */
  const touchedAgentTabs = new Set<string>()
  /** TODO 1388 stage 2: the refs of each AI tab's last snapshot (memory only; dropped with the tab or when it goes back to the person). */
  const agentRefs = new Map<string, AgentRefTable>()
  ipcMain.handle(IpcChannel.webAgentHostsList, () => agentHosts.list())
  ipcMain.handle(IpcChannel.webAgentHostsRevoke, async (_event, domain: unknown, level: unknown) => {
    const before = agentHosts.list().length
    // TODO 1407 (3): only the literal 'operate' takes back pressing and typing alone; anything else from the renderer forgets the site.
    const operateOnly = level === 'operate'
    const after = operateOnly ? agentHosts.revoke(domain, 'operate') : agentHosts.revoke(domain)
    log.info('web.agent.hostRevoked', { count: after.length, operateOnly })
    // Review X-1: a revoked site is also signed out of the AI's own session (its cookies and stored data), so a revoke takes the AI out of
    // that account even if the person consents to the site again later. The person's own Web view is not touched.
    if (after.length < before) await forgetAgentSite(agentWebSession(productName), domain)
    return after
  })

  // ---- TODO 1367: isolated local HTML pages (their own in-memory session) ----
  const localAccess = stores.localHtml
  const localFs: LocalHtmlFs | null =
    localAccess === undefined
      ? null
      : {
          assertAllowed: (uri) => localAccess.assertAllowed(uri),
          realpath: (path) => realpathSync.native(path),
          lstat: (path) => lstatSync(path)
        }
  const home = homedir()
  const broadHomes = [home, realOr(home)]
  const broadExtra = [tmpdir(), realOr(tmpdir())]
  const isBroad = (dir: string): boolean => isBroadFolder(dir, broadHomes, broadExtra)
  const localGrants = new LocalHtmlGrants({
    newToken: () => randomBytes(16).toString('hex'),
    servesFolder: (dir) => !isBroad(dir)
  })
  /** The token of each local page view (`webContents.id` -> token): which token a request of that view may reach. */
  const localViewTokens = new Map<number, string>()
  /** TODO 1575: the views of the AI's own pages (`webContents.id`). */
  const agentPageViews = new Set<number>()
  /** What main knows about the conversations now. Unwired: every conversation is refused. */
  const agentPages: AgentPageAuthority = localAccess?.agentPages ?? { blocked: () => 'gone', written: () => null }
  const agentPageRefusals = new Set<string>()
  /**
   * TODO 1575: whether the page of an AI's grant may still run, asked for **every** request (its own files and the outside). Opening is not
   * enough: the page stays open, and the conversation may read a secret, or become strict or unattended, afterwards.
   */
  const agentPageAllowed = (grant: LocalHtmlGrant | null): boolean => {
    const threadId = grant?.agentThread ?? null
    const reason = threadId === null ? 'gone' : agentPages.blocked(threadId)
    if (reason === null) return true
    // Once per page and reason: a page that keeps asking does not fill the log.
    const key = `${grant?.token ?? ''} ${reason}`
    if (!agentPageRefusals.has(key)) {
      if (agentPageRefusals.size >= 1_000) agentPageRefusals.clear()
      agentPageRefusals.add(key)
      log.warn('web.local.agentPage.refused', { threadId, path: grant?.path ?? null, reason })
    }
    return false
  }
  /** TODO 1575: what an AI's page may connect to (`agent-page-net.ts`): its own proxy and gate, apart from the AI's tabs. */
  const agentPageNet = new AgentPageNet({
    resolve: faviconResolve,
    upstreamOf: systemProxyRuleOf,
    localAddresses: thisMacAddresses,
    systemEndpoints: readSystemProxyEndpoints,
    probeUrls: PROBE_URLS,
    log: (level, event, fields) => log[level](event, fields)
  })
  /** The body of one file of an AI's page, or the status to refuse with. The HTML must still be what the AI wrote, every time. */
  const agentPageBody = async (grant: LocalHtmlGrant, path: string): Promise<Uint8Array<ArrayBuffer> | number> => {
    if (!agentPageAllowed(grant)) return 403
    const entry = path === grant.path
    const body = await readServed(path, entry ? AGENT_HTML_MAX_BYTES : undefined)
    if (entry && agentPages.written(grant.agentThread ?? '', path) !== sha256Of(body)) {
      log.warn('web.local.agentPage.changed', { path })
      return 403
    }
    // Asked again after the read: what was written after a secret was read never leaves here.
    return agentPageAllowed(grant) ? body : 403
  }
  /**
   * TODO 1580: whether the page of `grant` would be served now: the same checks as the protocol handler's, which makes them again. Asked before a
   * page whose view is gone is read again, so that one that is refused shows its file in Preview instead of an empty page.
   */
  const localPageServable = async (grant: LocalHtmlGrant): Promise<boolean> => {
    const target = localFs === null ? null : resolveLocalHtmlRequest(grant, grant.url, localFs)
    if (target === null || !target.ok) return false
    try {
      if (grant.agentThread !== null) return typeof (await agentPageBody(grant, target.path)) !== 'number'
      await (await openForServe(target.path)).handle.close()
      return true
    } catch {
      return false
    }
  }
  const localSessions = new Map<string, Session>()
  /** The session of the person's local pages or of the AI's (TODO 1575), set up once on first use (after the app is ready). */
  const localHtmlSession = (agent: boolean): Session => {
    const partition = agent ? AGENT_LOCAL_HTML_PARTITION : LOCAL_HTML_PARTITION
    const existing = localSessions.get(partition)
    if (existing !== undefined) return existing
    const ses = session.fromPartition(partition)
    // No permission at all (not even fullscreen), and no microphone / camera question (TODO 1370's gate is not installed here).
    refuseAllPermissions(ses)
    // TODO 1427 (8): the local view has no chrome shim (no debugger), so this preload is its only way to turn `window.print()` off.
    noPrint(ses)
    ses.on('will-download', (event) => {
      event.preventDefault()
      log.warn('web.local.download.refused', {})
    })
    ses.setUserAgent(plainUserAgent(ses.getUserAgent(), productName))
    ses.webRequest.onBeforeRequest((details, callback) => {
      let frameOrigin: string | null = null
      try {
        frameOrigin = details.frame?.origin ?? null
      } catch {
        frameOrigin = null
      }
      const viewToken = details.webContentsId === undefined ? null : (localViewTokens.get(details.webContentsId) ?? null)
      const decision = localRequestDecision({ url: details.url, resourceType: details.resourceType, frameOrigin, viewToken })
      if (decision === 'cancel') log.warn('web.local.request.refused', { type: details.resourceType })
      if (!agent || decision === 'cancel') {
        callback({ cancel: decision === 'cancel' })
        return
      }
      // A request no view can be named for (a shared worker's) cannot be tied to a conversation: refused.
      const grant = localGrants.get(viewToken)
      if (!agentPageAllowed(grant)) {
        callback({ cancel: true })
        return
      }
      const facts = {
        contentsId: details.webContentsId ?? null,
        url: details.url,
        requestId: details.id,
        mainFrame: details.resourceType === 'mainFrame',
        ...(typeof details.initiatorOrigin === 'string' ? { initiatorOrigin: details.initiatorOrigin } : {})
      }
      void agentPageNet.refuses(facts, () => agentPageAllowed(grant)).then((refuse) => callback({ cancel: refuse }))
    })
    if (agent) {
      agentPageNet.attach(ses)
      app.on('login', (event, contents, _details, authInfo, callback) => {
        // A request with no page can only be of a session set to this port, which only this one is.
        if (contents !== null && contents !== undefined && contents.session !== ses) return
        const credentials = agentPageNet.credentials(authInfo)
        if (credentials === null) return
        event.preventDefault()
        callback(credentials.user, credentials.password)
      })
    }
    ses.protocol.handle(LOCAL_HTML_SCHEME, async (request) => {
      const issued = localGrants.forUrl(request.url)
      // Each session serves only its own side's pages.
      const grant = issued !== null && (issued.agentThread !== null) === agent ? issued : null
      const target = localFs === null ? null : resolveLocalHtmlRequest(grant, request.url, localFs)
      if (target === null || !target.ok) {
        const status = target === null ? 404 : target.status
        log.warn('web.local.refused', { status })
        return new Response(null, { status })
      }
      if (agent && grant !== null) {
        const body = await agentPageBody(grant, target.path).catch((err: unknown) => {
          const status = (err as { status?: unknown }).status
          return typeof status === 'number' ? status : 404
        })
        if (typeof body === 'number') {
          log.warn('web.local.refused', { path: target.path, status: body })
          return new Response(null, { status: body })
        }
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': target.contentType,
            'content-length': String(body.byteLength),
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store'
          }
        })
      }
      let served: Awaited<ReturnType<typeof openForServe>>
      try {
        served = await openForServe(target.path)
      } catch (err) {
        const status = (err as { status?: unknown }).status
        log.warn('web.local.refused', { path: target.path, status: typeof status === 'number' ? status : null })
        return new Response(null, { status: typeof status === 'number' ? status : 404 })
      }
      const headers = {
        'content-type': target.contentType,
        'content-length': String(served.size),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
      if (served.size === 0) {
        await served.handle.close().catch(() => undefined)
        return new Response(null, { status: 200, headers })
      }
      // Streamed from the opened fd (the 26 MB example is never read whole on main's thread). The stream closes it.
      const stream = served.handle.createReadStream({ start: 0, end: served.size - 1 })
      return new Response(Readable.toWeb(stream) as ReadableStream, { status: 200, headers })
    })
    localSessions.set(partition, ses)
    return ses
  }

  // ---- TODO 1370: microphone / camera per site (only the Web view's session) ----
  /** The Web view's views by `webContents.id` (which window owns a permission request). */
  const pageOwners = new Map<number, { readonly windowId: number; readonly contents: WebContents }>()
  const windowsById = new Map<number, BrowserWindow>()
  const mediaSites = new WebMediaSites({
    read: () => settings?.readTyped(WEB_MEDIA_PERMISSIONS) ?? [],
    write: (sites: readonly StoredWebMediaSite[]) => {
      // After quit (after the DB is closed) nothing is written (12.9). What changed stays only in memory.
      if (stopped || settings === null) return
      settings.writeTyped(WEB_MEDIA_PERMISSIONS, sites)
    }
  })
  const hostOfPage = (contentsId: number): WebViewHost | null => {
    const owner = pageOwners.get(contentsId)
    return owner === undefined ? null : (hosts.get(owner.windowId) ?? null)
  }
  /** Sends the media state of the window's current page (empty when there is none). */
  const sendMediaState = (windowId: number): void => {
    const window = windowsById.get(windowId)
    const host = hosts.get(windowId)
    if (window === undefined || window.isDestroyed()) return
    const page = host?.currentPageId() ?? null
    const event: WebViewEvent = { kind: 'media', state: page === null ? EMPTY_WEB_MEDIA_STATE : media.state(page) }
    window.webContents.send(IpcEvent.webEvent, event)
  }
  const media = new WebMediaGate({
    sites: mediaSites,
    windowOf: (contentsId) => pageOwners.get(contentsId)?.windowId ?? null,
    current: (contentsId) => hostOfPage(contentsId)?.currentPageId() === contentsId,
    visible: (contentsId) => hostOfPage(contentsId)?.isPageVisible(contentsId) ?? false,
    osAccess: (kind) => ensureMediaAccess(kind),
    publish: (contentsId) => {
      const owner = pageOwners.get(contentsId)
      if (owner !== undefined && hosts.get(owner.windowId)?.currentPageId() === contentsId) sendMediaState(owner.windowId)
    }
  })
  downloadHandoff = (contentsId, url, chain) => hostOfPage(contentsId)?.openDownloadExternal(contentsId, url, chain) ?? 'no-view'
  installWebPermissions(webSession(productName), media)
  /** The window's current page as main reads it (for the page info). Null if none. */
  const currentPageOf = (event: IpcMainInvokeEvent): ReturnType<typeof pageFacts> | null => {
    const window = windowOf(event)
    const page = window === null ? null : (hosts.get(window.id)?.currentPageId() ?? null)
    const owner = page === null ? undefined : pageOwners.get(page)
    if (owner === undefined || window === null || owner.windowId !== window.id) return null
    const facts = pageFacts(owner.contents)
    return facts.id === page ? facts : null
  }

  if (data !== null) {
    try {
      data.prune()
    } catch (err) {
      log.warn('web.history.pruneFailed', { message: err instanceof Error ? err.message : String(err) })
    }
  }

  /** History / Favorites changed: tell all windows (the contents are not carried). */
  const broadcast = (change: WebDataChange): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IpcEvent.webDataChanged, change)
    }
  }

  // TODO 761 (a fix to 743): called at launch, on the star, and on every Chrome import, but running them overlapped
  // fetches the same host in parallel (wasted traffic, and the log counts break). Run only one, and make a call
  // during a run just set a "one more round" mark, then replay once after it finishes.
  let backfillTask: Promise<void> | null = null
  let backfillAgain = false

  /**
   * TODO 722 / 743 / 761: calls the background favicon backfill (3 triggers: at launch, a Chrome import, and when a Favorite is
   * added by hand; none makes the entry wait). Never lets an exception out even on failure
   * (so it does not fail a test where `data` is a minimal fake - there should be no path that passes anything other than the real `WebDataStore`).
   * Do not run overlapped (`backfillTask` above).
   */
  const runFaviconBackfill = (): void => {
    if (data === null) return
    const store = data
    if (backfillTask !== null) {
      backfillAgain = true
      return
    }
    const once = (): Promise<void> =>
      backfillFavoriteFavicons(store, (host) => faviconFetchFor(productName, host), broadcast, () => stopped).catch((err: unknown) => {
        log.warn('web.favicons.backfillFailed', { message: err instanceof Error ? err.message : String(err) })
      })
    backfillTask = (async () => {
      await once()
      while (backfillAgain && !stopped) {
        backfillAgain = false
        await once()
      }
    })().finally(() => {
      backfillTask = null
    })
  }

  // TODO 743: backfill favicons in the background at launch (for hosts never fetched yet, such as Favorites imported
  // before 722). A failed host is recorded with `data.markFaviconFailed` and is not
  // retried for 7 days (the cutoff of `hostsWithoutFavicon`).
  runFaviconBackfill()

  /** Do not let the DB entry point fail with an exception (pages can still be viewed with a broken DB). After shutdown it does nothing (12.9). */
  const guarded = <T>(what: string, fn: () => T, fallback: T): T => {
    if (stopped) return fallback
    try {
      return fn()
    } catch (err) {
      log.warn('web.data.failed', { what, message: err instanceof Error ? err.message : String(err) })
      return fallback
    }
  }

  /** The window's tabs (the memory is taken over on the first query). */
  const tabsFor = (window: BrowserWindow): WebTabs => {
    const existing = tabsByWindow.get(window.id)
    if (existing !== undefined) return existing
    const windowId = window.id
    const owner = `w${windowId}-${Date.now().toString(36)}`
    // Do not write changes made after the window closed and returned to the memory (e.g. a favicon fetch that arrives late) - writing would put it back in `live`
    // and the next window could no longer take it over (code-review 2026-10-08).
    let released = false
    const tabs = new WebTabs({
      rows,
      onChange: (state: WebTabsState) => {
        if (released) return
        if (!window.isDestroyed()) window.webContents.send(IpcEvent.webTabsChanged, state)
      },
      // The window's own row (shown while it shows no conversation) keeps the per-window memory of 522 (TODO 1329).
      onOwnChange: (state: WebTabsState) => {
        if (!released) memory?.save(owner, state)
      }
    })
    const stored = memory?.adopt(owner) ?? null
    if (stored !== null) {
      tabs.restore(stored.tabs, stored.active)
      log.info('web.tabs.restored', { count: stored.tabs.length })
    }
    tabsByWindow.set(windowId, tabs)
    window.once('closed', () => {
      released = true
      memory?.release(owner, tabs.ownState)
      tabs.dispose()
      tabsByWindow.delete(windowId)
    })
    return tabs
  }

  const windowOf = (event: IpcMainInvokeEvent): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return window === null || window.isDestroyed() ? null : window
  }

  const hostFor = (event: IpcMainInvokeEvent, create: boolean): WebViewHost | null => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window === null || window.isDestroyed()) return null
    return hostForWindow(window, create)
  }

  /** The window's `WebViewHost` (in TODO 1052 the by-window lookup was split out so it can also be called from outside IPC - from the gateway's reads). */
  const hostForWindow = (window: BrowserWindow, create: boolean): WebViewHost | null => {
    const existing = hosts.get(window.id)
    if (existing !== undefined || !create) return existing ?? null
    const windowId = window.id
    const tabs = tabsFor(window)
    const hint = fullscreenHintFor(window, currentLocale)
    const host = new WebViewHost({
      createView: (local, agent) => {
        if (local === undefined && agent === true) {
          // TODO 1388: the AI's tab, in the AI's own session (no microphone / camera owner: every permission is refused there).
          const view = new WebContentsView({
            webPreferences: {
              session: agentWebSession(productName),
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              // TODO 1427 (8) review: runs the session's no-print preload in subframes too (measured: without it an iframe's own `print` stays native).
              nodeIntegrationInSubFrames: true,
              webSecurity: true,
              spellcheck: false,
              disableHtmlFullscreenWindowResize: true
            }
          })
          // TODO 1410 (14) (owner decision 2026-12-13): WebRTC's UDP does not go through a proxy, so a page could reach an inner host
          // with it (STUN to a loopback / LAN address, spike 46). Only UDP that goes through the proxy is allowed (none: an HTTP proxy
          // carries no UDP), so the AI's tab has no peer-to-peer call or data channel. Set before anything is loaded.
          view.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
          // TODO 1410 (14): the first load also waits for the session's proxy to be set; TODO 1427 (1): it never happens without it.
          const ready = Promise.all([installChromeShim(view.webContents), agentSessionReady()]).then(() => undefined)
          const agentContentsId = view.webContents.id
          // TODO 1413 (5): a committed move of the main frame (not a same-document change) may start a new page for the name count.
          view.webContents.on('did-navigate', () => agentRequests.mainFrameCommitted(agentContentsId))
          // Review 7: a move that never commits (204, a download, a refused redirect) ends with these, not with `did-navigate`.
          view.webContents.on('did-stop-loading', () => agentRequests.mainFrameEnded(agentContentsId))
          view.webContents.on('did-fail-load', ((_event: unknown, _code: number, _description: string, _url: string, isMainFrame: boolean) => {
            if (isMainFrame) agentRequests.mainFrameEnded(agentContentsId)
          }) as never)
          view.webContents.once('destroyed', () => {
            agentAddresses.forget(agentContentsId)
            agentRequests.forget(agentContentsId)
          })
          view.setVisible(false)
          window.contentView.addChildView(view)
          return Object.assign(view, { ready }) as unknown as WebViewLike
        }
        if (local !== undefined) {
          // TODO 1367: an isolated local HTML page. Its own session; no chrome shim, no microphone / camera owner.
          // TODO 1575: a page the AI opened by itself lives in its own session. An unknown token is not the person's page either.
          const ofAgent = localGrants.forUrl(local.url)?.agentThread !== null
          const view = new WebContentsView({
            webPreferences: {
              session: localHtmlSession(ofAgent),
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              // TODO 1427 (8) review: runs the session's no-print preload in subframes too (measured: without it an iframe's own `print` stays native).
              nodeIntegrationInSubFrames: true,
              webSecurity: true,
              spellcheck: false,
              disableHtmlFullscreenWindowResize: true
            }
          })
          const contentsId = view.webContents.id
          const token = localHtmlTokenOf(local.url)
          if (token !== null) localViewTokens.set(contentsId, token)
          if (ofAgent) agentPageViews.add(contentsId)
          // WebRTC's UDP goes through no proxy: off. Its TCP goes through the page's own proxy, which refuses it (`agent-page-net.ts`).
          if (ofAgent) view.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
          view.webContents.once('destroyed', () => {
            localViewTokens.delete(contentsId)
            agentPageNet.forget(contentsId)
            agentPageViews.delete(contentsId)
          })
          view.setVisible(false)
          window.contentView.addChildView(view)
          // The AI's page waits for its proxy, and is not loaded without it.
          if (!ofAgent) return view as unknown as WebViewLike
          const ready = agentPageNet.ready()
          // The host handles it at the load; a view nobody loads (quitting) must not leave it unhandled.
          ready.catch(() => undefined)
          return Object.assign(view, { ready }) as unknown as WebViewLike
        }
        const view = new WebContentsView({
          webPreferences: {
            session: webSession(productName),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            // TODO 1427 (8) review: runs the session's no-print preload in subframes too (measured: without it an iframe's own `print` stays native).
            nodeIntegrationInSubFrames: true,
            webSecurity: true,
            spellcheck: false,
            // TODO 1221: do not let electron make the window fullscreen on a page's fullscreen (`WebViewHost` decides the rectangles of the window and view).
            disableHtmlFullscreenWindowResize: true
          }
        })
        // TODO 1435: the first load also waits for the kept session cookies to be back in the session.
        const ready =
          stores.sessionCookiesReady === undefined
            ? installChromeShim(view.webContents)
            : Promise.all([installChromeShim(view.webContents), stores.sessionCookiesReady]).then(() => undefined)
        // TODO 1370: which window owns this view's permission requests; a new document drops its question and its mark.
        const contents = view.webContents
        const contentsId = contents.id
        pageOwners.set(contentsId, { windowId, contents })
        contents.on('did-navigate', () => media.navigated(contentsId))
        // TODO 1416: a crashed page records nothing any more (its mark would hold the idle restart for an update).
        contents.on('render-process-gone', () => media.navigated(contentsId))
        contents.once('destroyed', () => {
          media.destroyed(contentsId)
          pageOwners.delete(contentsId)
        })
        view.setVisible(false)
        window.contentView.addChildView(view)
        return Object.assign(view, { ready }) as unknown as WebViewLike
      },
      removeView: (view) => {
        if (!window.isDestroyed()) window.contentView.removeChildView(view as unknown as WebContentsView)
      },
      isLocalPage: (url) => localGrants.forUrl(url) !== null,
      agentPageMayHandOff: (contentsId) =>
        agentPageViews.has(contentsId) ? agentPageAllowed(localGrants.get(localViewTokens.get(contentsId) ?? null)) : null,
      // TODO 1388: the AI's tab is main's own mark (`opener`), wherever its row is.
      isAgentTab: (tabId) => tabs.tab(tabId)?.opener === 'agent',
      onAgentTabTouched: (tabId) => {
        touchedAgentTabs.add(tabId)
        log.info('web.agent.touched', {})
      },
      // TODO 1413 (4): a load the AI's page chose (`window.open` in the same view) uses no consent of the AI's or the person's moves.
      onAgentPageChoseLoad: (contentsId, openerUrl, url) => agentRequests.pageChoseLoad(contentsId, openerUrl, url),
      onAgentBrowserLoad: (contentsId, url) => agentRequests.browserChoseLoad(contentsId, url),
      openExternal: (url) => {
        void openExternalChecked(url, openUrlWithOs, 'window-open')
      },
      send: (payload: WebViewEvent) => {
        if (!window.isDestroyed()) window.webContents.send(IpcEvent.webEvent, payload)
      },
      // TODO 588: after echoing back Cmd+L / Cmd+T / Cmd+F / Cmd+Shift+F etc., return native focus to the window's renderer.
      focusRenderer: () => {
        if (!window.isDestroyed()) window.webContents.focus()
      },
      zoom: () => (window.isDestroyed() ? 1 : window.webContents.getZoomFactor()),
      contentSize: () => {
        if (window.isDestroyed()) return { width: 0, height: 0 }
        const [width, height] = window.getContentSize()
        return { width: width ?? 0, height: height ?? 0 }
      },
      // TODO 522: the tab labels and history. The only writer is main (the renderer does not write history).
      // TODO 530: views are per tab. Notifications are attached to that view's tab (`tabId`), including those of hidden views.
      onNavigated: (url, full, tabId) => {
        tabs.navigated(url, full, tabId)
        // TODO 1388 / 1410 (18): only the person's own tab is history. The AI's tab (and a tab whose mark cannot be read - no row) is not.
        const tab = tabId === null ? tabs.viewTab : tabs.tab(tabId)
        if (!isPersonalTab(tab)) return
        // TODO 1367: a local page is not history (nor a title / favicon of it).
        if (!full || isLocalHtmlUrl(url)) return
        if (guarded('visit', () => data?.recordVisit(url, tab.title) ?? false, false)) broadcast('history')
      },
      onTitle: (title, tabId) => {
        tabs.titled(title, tabId)
        const tab = tabId === null ? tabs.viewTab : tabs.tab(tabId)
        // TODO 1410 (18): the AI's page title does not retitle the person's history / Favorites rows either.
        if (!isPersonalTab(tab)) return
        const url = tab.url
        if (!isLocalHtmlUrl(url) && guarded('title', () => data?.updateTitle(url, title) ?? false, false)) {
          broadcast('history')
        }
      },
      onFavicon: (urls, tabId) => {
        const tab = tabId === null ? tabs.viewTab : tabs.tab(tabId)
        // TODO 1410 (17): the AI picks the favicon URL (the page names it). It is never fetched for the AI's tab: the person's session
        // (their cookies) would carry it, and the result would be written to the person's history / Favorites. The tab keeps the default icon.
        if (!isPersonalTab(tab) || isLocalHtmlUrl(tab.url)) return
        const forUrl = tab.url
        void fetchFavicon(productName, forUrl, urls).then((image) => {
          tabs.favicon(tab.id, forUrl, image)
          // TODO 722: write the favicon to the history / Favorite rows of the same host too (per host, web_favicons).
          if (image === null) return
          const host = webHostOf(forUrl)
          if (host === null) return
          // Code-review: every time a favicon arrived, both 'favorites' and 'history' were sent to all windows and made them
          // re-read the whole list (even though the URL/title/host had not changed). A favicon-only change is announced as
          // 'favicons' (the host -> data URL map, everything in one go).
          if (guarded('favicon', () => data?.setFaviconForHost(host, image) ?? false, false)) {
            broadcast('favicons')
          }
        })
      },
      // TODO 601: the title of a tab whose load failed is the host name (owner decision 2026-10-10). History is left untouched.
      onFailed: (url, tabId) => tabs.failed(url, tabId),
      // TODO 1564: a load that ended without a page ("Stay", 204, a download): the tab shows its page's address again.
      onReverted: (from, url, tabId, told) => tabs.reverted(from, url, tabId, told),
      // TODO 1221: fullscreen of the web content. The window's fullscreen in/out and the hint bubble.
      // The smoke test only remembers it (no real Space, `smoke-seams.ts`).
      isWindowFullScreen: () => !window.isDestroyed() && (getSmokeSeams()?.fullScreen.is(window.id) ?? window.isFullScreen()),
      setWindowFullScreen: (on) => {
        if (window.isDestroyed()) return
        const seams = getSmokeSeams()
        if (seams !== null) seams.fullScreen.set(window.id, on)
        else window.setFullScreen(on)
      },
      fullscreenHint: (show) => (show ? hint.show() : hint.hide()),
      // TODO 1370: the window's current page changed: send that page's microphone / camera state (the band and the mark).
      onCurrentPageChanged: () => sendMediaState(windowId)
    })
    if (stores.viewerShown?.(window.webContents.id) === false) host.setViewerShown(false)
    hosts.set(windowId, host)
    windowsById.set(windowId, window)
    window.once('closed', () => {
      media.windowClosed(windowId)
      host.dispose()
      hint.dispose()
      hosts.delete(windowId)
      windowsById.delete(windowId)
    })
    // The renderer was reloaded: the previous ViewerPane is gone.
    window.webContents.on('did-navigate', () => {
      tabs.leaveLocalPage()
      host.close()
    })
    // TODO 1221: the window's fullscreen was ended from outside (the green button, Mission Control) -> leave the web content's fullscreen too.
    // The window size changed (the transition into fullscreen is asynchronous) -> refit the fullscreen view to the whole window.
    window.on('leave-full-screen', () => host.windowLeftFullScreen())
    window.on('enter-full-screen', () => host.windowResized())
    window.on('resize', () => {
      host.windowResized()
      hint.relayout()
    })
    // TODO 1221: Esc while the renderer has focus also leaves fullscreen (the view covers the window and the renderer is not visible).
    window.webContents.on('before-input-event', (event, input) => {
      if (isFullscreenExitKey(input) && host.escapeFullscreen()) event.preventDefault()
    })
    return host
  }

  /** TODO 1580: per window, a number that rises with every `web.load` / `web.close`: a local page still being checked then is not shown. */
  const loadTurns = new Map<number, number>()
  const nextLoadTurn = (window: BrowserWindow | null): number => {
    if (window === null) return 0
    const turn = (loadTurns.get(window.id) ?? 0) + 1
    if (!loadTurns.has(window.id)) window.once('closed', () => loadTurns.delete(window.id))
    loadTurns.set(window.id, turn)
    return turn
  }
  /**
   * TODO 1580: `web.load` of a local page. With no current tab (a conversation switch, a handoff) it only brings forward the page in a tab of this
   * conversation's own row: a load never makes a tab for one (`web.newTab` after the button or the AI's `openFile` does), so coming back
   * cannot start a page that is not open there. A live view is shown as it is. Once its view is gone, an AI's page is read again only if it would be
   * served now; a page the person opened is not read again by coming back (review): its session has no gates, and the file or the scripts next
   * to it may have been rewritten since the person pressed the button. False: the renderer shows the file in Preview.
   */
  const loadLocalPage = (window: BrowserWindow, host: WebViewHost, url: string, person: boolean, turn: number): boolean | Promise<boolean> => {
    const tabs = tabsFor(window)
    const grant = localGrants.forUrl(url)
    if (grant === null || (grant.agentThread !== null && grant.agentThread !== tabs.thread)) return false
    const front = tabs.activeTab
    const tab = front ?? tabs.localPageTab(grant.token)
    if (tab === null) return false
    // The page may have moved within itself (`#...`) since it was remembered: the tab has its address now.
    const address = front === null ? tab.url : url
    const show = (): boolean => {
      tabs.activate(tab.id)
      const tabId = tabs.willLoadBy(address, person)
      if (tabId === false) {
        host.hide()
        return false
      }
      return address === url ? host.load(url, tabId, { user: person }) : host.loadInstead(url, address, tabId)
    }
    if (host.keeps(address, tab.id)) return show()
    if (front === null && grant.agentThread === null) {
      log.info('web.local.notReread', { path: grant.path })
      return false
    }
    const { thread } = tabs
    return localPageServable(grant).then((servable) => {
      // The window moved on meanwhile (another page, a file, another conversation, the tab was closed): nothing to show or to take back.
      if (stopped || window.isDestroyed() || loadTurns.get(window.id) !== turn || tabs.thread !== thread) return true
      if (tabs.activeTab?.id !== front?.id || !tabs.current.tabs.some((item) => item.id === tab.id)) return true
      if (servable) return show()
      log.info('web.local.notServed', { path: grant.path })
      return false
    })
  }

  ipcMain.handle(IpcChannel.webLoad, (event, url: unknown, user: unknown) => {
    const turn = nextLoadTurn(windowOf(event))
    // TODO 1367: a local page URL only if this launch issued it (checked before it is copied into a tab).
    if (isLocalHtmlUrl(url) && localGrants.forUrl(url) === null) return false
    const host = hostFor(event, true)
    const window = windowOf(event)
    if (host !== null && window !== null && isLocalHtmlUrl(url)) return loadLocalPage(window, host, url, user === true, turn)
    if (host === null || window === null || !isWebPageUrl(url)) return host?.load(url, null, { user: user === true }) ?? false
    // Copy the URL to the current tab, then load (create a tab if there is none, TODO 522). If that tab's view is alive and
    // has the same URL, swap the view in without reloading (TODO 530). TODO 1329 review: a load never makes the AI's tab.
    const person = user === true
    // TODO 1388 review fix 1: a tab taken back from the AI loads only on the person's own load (`willLoadBy`).
    // TODO 1564: the page a conversation was left on the way to, and that never came: its tab is shown as it is.
    const unreached = person ? null : tabsFor(window).takeUnreached(url)
    if (unreached !== null) return host.loadInstead(url, unreached.url, tabsFor(window).willLoad(unreached.url))
    const tabId = tabsFor(window).willLoadBy(url, person)
    if (tabId === false) {
      host.hide()
      return false
    }
    return host.load(url, tabId, { user: person })
  })
  ipcMain.handle(IpcChannel.webSetBounds, (event, bounds: unknown) => hostFor(event, false)?.setBounds(bounds))
  ipcMain.handle(IpcChannel.webSetVisible, async (event, visible: unknown, snapshot: unknown) => {
    const host = hostFor(event, false)
    return host === null ? null : host.setVisible(visible === true, snapshot === true)
  })
  ipcMain.handle(IpcChannel.webSetShortcuts, (event, table: unknown) => hostFor(event, true)?.setShortcuts(table))
  ipcMain.handle(IpcChannel.webReload, (event) => hostFor(event, false)?.reload())
  ipcMain.handle(IpcChannel.webStop, (event) => hostFor(event, false)?.stop())
  ipcMain.handle(IpcChannel.webFocus, (event) => hostFor(event, false)?.focus())
  ipcMain.handle(IpcChannel.webFind, (event, request: unknown) => hostFor(event, false)?.find(request))
  ipcMain.handle(IpcChannel.webStopFind, (event) => hostFor(event, false)?.stopFind())
  // TODO 1427 item 10: the host re-validates the URL and the position, and scrolls only the page committed at that URL.
  ipcMain.handle(
    IpcChannel.webRestorePosition,
    (event, url: unknown, position: unknown) => hostFor(event, false)?.restorePosition(url, position) ?? false
  )
  // The ViewerPane's web page came off (switched to a file, another conversation, the shown tab was closed): hide the views and keep
  // them alive for `WEB_HIDDEN_VIEWS_TTL_MS` (TODO 580). TODO 1326 removed the ViewerPane's close button, the only caller that asked
  // to close every view, so there is no reason argument any more (arguments are ignored). Muting while the viewer is off the
  // screen is not tied to this (TODO 1327): it follows the window layout report (`setViewerShown`).
  ipcMain.handle(IpcChannel.webClose, (event) => {
    nextLoadTurn(windowOf(event))
    hostFor(event, false)?.hide()
  })

  // ---- TODO 1367: open a local HTML file in the Web view (the HTML viewer's heading button) ----
  ipcMain.handle(IpcChannel.webOpenLocal, (_event, uri: unknown, pluginId: unknown): LocalHtmlOpenResult => {
    if (stopped || localAccess === undefined || localFs === null) return { ok: false, reason: 'not-allowed' }
    const checked = checkLocalHtmlOpen({ ...localFs, isBundledPlugin: localAccess.isBundledPlugin }, uri, pluginId)
    if (!checked.ok) {
      log.warn('web.local.openRefused', { reason: checked.reason })
      return checked
    }
    const grant = localGrants.issue(checked.path, checked.fileUri)
    log.info('web.local.open', { path: checked.path, resources: grant.resources })
    return { ok: true, url: grant.url }
  })
  ipcMain.handle(IpcChannel.webLocalFile, (_event, url: unknown) => localGrants.forUrl(url)?.fileUri ?? null)

  // ---- TODO 1370: the band's answer and the page info. Everything is re-validated against main's own view of the page ----
  ipcMain.handle(IpcChannel.webMediaAnswer, (event, id: unknown, answer: unknown) => {
    const window = windowOf(event)
    return window === null ? false : media.answer(window.id, id, answer)
  })
  // TODO 1404: the band's answer to a page dialog; the host re-checks the id against the dialog of the tab in front.
  ipcMain.handle(IpcChannel.webDialogAnswer, (event, id: unknown, accept: unknown) => {
    if (typeof id !== 'string' || typeof accept !== 'boolean') return false
    return hostFor(event, false)?.answerDialog(id, accept) ?? false
  })
  ipcMain.handle(IpcChannel.webMediaDismissNotice, (event) => {
    const page = hostFor(event, false)?.currentPageId() ?? null
    if (page !== null) media.dismissOsNotice(page)
  })
  ipcMain.handle(IpcChannel.webMediaSite, (event) => {
    const page = currentPageOf(event)
    return page === null ? null : media.siteInfo(page.topUrl, page.frameOrigin)
  })
  ipcMain.handle(IpcChannel.webMediaSetSite, (event, origin: unknown, kind: unknown, setting: unknown) => {
    const page = currentPageOf(event)
    return page === null ? null : media.setSite(page.topUrl, page.frameOrigin, origin, kind, setting)
  })

  // ---- wave 26 bundle A: tabs, history, Favorites, 3 windows (TODO 522) ----
  const tabsState = (event: IpcMainInvokeEvent): WebTabsState => {
    const window = windowOf(event)
    return window === null ? EMPTY_WEB_TABS : tabsFor(window).current
  }
  ipcMain.handle(IpcChannel.webTabs, (event) => tabsState(event))
  ipcMain.handle(IpcChannel.webNewTab, (event, url: unknown, ticket: unknown) => {
    const window = windowOf(event)
    // TODO 1329 (a)(b): the AI's tab only with a ticket main put on its `openUrl` command to this window and conversation; a second window
    // with the same ticket brings that tab forward instead of making another. The renderer's word alone never marks a tab.
    if (window !== null) openTabWithTicket(tabsFor(window), agentTickets, event.sender.id, url, ticket)
    return tabsState(event)
  })
  // TODO 1329: the conversation the window shows now (null = none). The window sees that conversation's row from here on.
  // A ticket stays bound to its conversation, so one sent before the switch cannot mark a tab of the next conversation.
  ipcMain.handle(IpcChannel.webSetThread, (event, threadId: unknown) => {
    const window = windowOf(event)
    return window === null ? EMPTY_WEB_TABS : tabsFor(window).setThread(threadId)
  })
  // TODO 1329 / 1334: the handoff to a lighter conversation copies the source's row (only into an empty row; `WebTabRows.copy`).
  ipcMain.handle(IpcChannel.webCopyTabs, (_event, fromId: unknown, toId: unknown) => {
    if (stopped || !isWebRowKey(fromId) || !isWebRowKey(toId)) return false
    return rows.copy(fromId, toId)
  })
  ipcMain.handle(IpcChannel.webActivateTab, (event, id: unknown) => {
    const window = windowOf(event)
    if (window !== null) tabsFor(window).activate(id)
    return tabsState(event)
  })
  ipcMain.handle(IpcChannel.webCloseTab, (event, id: unknown) => {
    const window = windowOf(event)
    // TODO 530: also close that tab's view. TODO 1329: in every window - another window showing the same conversation may have one.
    if (window !== null && tabsFor(window).close(id)) for (const host of hosts.values()) host.dropTab(id)
    if (typeof id === 'string') {
      touchedAgentTabs.delete(id)
      agentRefs.delete(id)
    }
    return tabsState(event)
  })
  // TODO 1388 stage 2 (owner decision 2026-12-10): the badge's "Stop". Only a tab of the calling window's own row that main itself marked
  // as the AI's; the renderer's id is only a name to look up. The AI's views of the tab (in its own session) are closed in every window,
  // and the window showing it loads the same address again in the person's session. From here on the gateway no longer sees the tab.
  ipcMain.handle(IpcChannel.webReleaseAgentTab, (event, id: unknown) => {
    const window = windowOf(event)
    if (stopped || window === null || typeof id !== 'string') return tabsState(event)
    const tabs = tabsFor(window)
    const url = tabs.tab(id)?.url ?? null
    if (!tabs.releaseAgent(id)) return tabsState(event)
    touchedAgentTabs.delete(id)
    agentRefs.delete(id)
    for (const host of hosts.values()) host.dropTab(id)
    // Review fix 1: not loaded again in the person's session (the AI chose the URL): the tab shows the URL and waits for the person.
    if (tabs.current.activeId === id) hostForWindow(window, false)?.hide()
    log.info('web.agent.tabReleased', { host: url === null ? null : webHostOf(url) })
    return tabsState(event)
  })
  ipcMain.handle(IpcChannel.webHistoryList, () => guarded('history', () => data?.listHistory() ?? [], []))
  ipcMain.handle(IpcChannel.webHistoryRemove, (_event, id: unknown) => {
    if (guarded('removeHistory', () => data?.removeHistory(id) ?? false, false)) broadcast('history')
  })
  ipcMain.handle(IpcChannel.webHistoryClear, () => {
    const removed = guarded('clearHistory', () => data?.clearHistory() ?? 0, 0)
    log.info('web.history.cleared', { removed })
    broadcast('history')
  })
  ipcMain.handle(IpcChannel.webFavoritesList, () => guarded('favorites', () => data?.listFavorites() ?? [], []))
  // Code-review (TODO 722): return the host -> favicon map in one go (the list rows no longer carry a favicon).
  ipcMain.handle(IpcChannel.webFaviconsList, () => guarded('favicons', () => data?.webFavicons() ?? {}, {}))
  ipcMain.handle(IpcChannel.webFavoriteAdd, (_event, url: unknown, title: unknown) => {
    const added = guarded('addFavorite', () => data?.addFavorite(url, title) ?? false, false)
    if (added) {
      broadcast('favorites')
      // TODO 743: a Favorite added by hand also backfills its favicon in the background with the same function (the entry does not wait).
      runFaviconBackfill()
    }
    return added
  })
  ipcMain.handle(IpcChannel.webFavoriteRemove, (_event, target: unknown) => {
    if (guarded('removeFavorite', () => data?.removeFavorite(target) ?? false, false)) broadcast('favorites')
  })
  ipcMain.handle(IpcChannel.webFavoriteMove, (_event, id: unknown, index: unknown) => {
    if (guarded('moveFavorite', () => data?.moveFavorite(id, index) ?? false, false)) broadcast('favorites')
  })
  ipcMain.handle(IpcChannel.webSectionsGet, () =>
    guarded(
      'sections',
      () => settings?.readTyped(UI_WEB_SECTIONS) ?? sanitizeWebSections(null),
      sanitizeWebSections(null)
    )
  )
  ipcMain.handle(IpcChannel.webSectionsSet, (_event, layout: unknown) => {
    guarded('setSections', () => settings?.writeTyped(UI_WEB_SECTIONS, sanitizeWebSections(layout)), undefined)
  })

  // TODO 676 (wave 31 bundle C): import Chrome bookmarks. Only main reads them; plugins are not involved.
  // Code-review of TODO 687: a verification build (userData is not the default) refuses by default unless the replacement (`AIOS_CHROME_HOME_DIR`) is
  // set (to prevent a repeat of the accident in which the real Chrome was read, TODO 690).
  ipcMain.handle(IpcChannel.webChromeProfiles, async () => {
    if (stopped) return null
    if (chromeImportBlocked(defaultUserData)) {
      log.warn('web.chrome.blocked', {})
      throw reasonError('chrome-import-blocked')
    }
    try {
      const home = chromeHomeOverride()
      // 687: so a proxy verification can see whether the replacement took effect, log only the path (not the body or counts).
      if (home !== undefined) log.info('web.chrome.baseDir', { path: chromeBookmarksBaseDir(home) })
      return await listChromeProfiles(home)
    } catch (err) {
      log.warn('web.favorites.chromeProfilesFailed', { message: err instanceof Error ? err.message : String(err) })
      return null
    }
  })
  ipcMain.handle(IpcChannel.webChromeImport, async (_event, profileDir: unknown) => {
    if (stopped || data === null || typeof profileDir !== 'string') return null
    if (chromeImportBlocked(defaultUserData)) {
      log.warn('web.chrome.blocked', {})
      throw reasonError('chrome-import-blocked')
    }
    try {
      const home = chromeHomeOverride()
      const result = await importChromeBookmarks(data, profileDir, home)
      if (result !== null && result.imported > 0) {
        broadcast('favorites')
        // TODO 722: fetch the favicons of what was imported in the background. Do not await (the entry does not wait).
        runFaviconBackfill()
      }
      return result
    } catch (err) {
      log.warn('web.favorites.chromeImportFailed', { message: err instanceof Error ? err.message : String(err) })
      return null
    }
  })

  // TODO 723: the Chrome icon on the "import from Chrome" button shown on an empty Favorite list (not bundled; the same
  // `app.getFileIcon` as 562). Fetch once and return the same Promise afterwards (the same compromise as 562's AppIconCache:
  // if Chrome is installed later during a run, it is not reflected until the next launch).
  let chromeIconPromise: Promise<string | null> | null = null
  ipcMain.handle(IpcChannel.webChromeIcon, () => {
    if (chromeIconPromise === null) {
      chromeIconPromise = loadChromeAppIcon(chromeAppBundlePath(), existsSync, (path) =>
        app.getFileIcon(path, { size: 'normal' })
      )
    }
    return chromeIconPromise
  })

  return {
    listTabs: (viewId, threadId) => {
      if (stopped) return []
      const window = windowOfView(viewId)
      const tabs = window === null ? undefined : tabsByWindow.get(window.id)
      if (tabs === undefined) return []
      const state = tabs.current
      // TODO 1329: the conversation's own row. The window's current tab counts only while the window shows that conversation.
      const listed = threadId === undefined ? state.tabs : rows.tabs(threadId)
      const activeId = threadId === undefined || tabs.thread === threadId ? state.activeId : null
      return listed.flatMap((tab) => {
        const active = tab.id === activeId
        if (isWebViewerUrl(tab.url)) {
          return [
            {
              tabId: tab.id,
              url: tab.url,
              title: tab.title,
              active,
              ...(tab.opener === 'agent' ? { agent: true } : tab.opener === 'released' ? { released: true } : {})
            }
          ]
        }
        // TODO 1367: a local page is listed by its `file:` URI (the token URL is never shown to the AI).
        const grant = localGrants.forUrl(tab.url)
        if (grant === null) return []
        return [{ tabId: tab.id, url: grant.fileUri, title: tab.title || localHtmlFileName(tab.url), active }]
      })
    },
    readTab: async (viewId, tabId, threadId) => {
      if (stopped) return { ok: false, reason: 'closed' }
      const window = windowOfView(viewId)
      const tabs = window === null ? undefined : tabsByWindow.get(window.id)
      // TODO 1329: only a tab of the conversation's row (or, without `threadId`, of the row the window shows).
      const listed = tabs === undefined ? [] : threadId === undefined ? tabs.current.tabs : rows.tabs(threadId)
      const tab = listed.find((item) => item.id === tabId) ?? null
      if (window === null || tab === null) return { ok: false, reason: 'closed' }
      // TODO 1388 (review X-1): the AI's own tab is never read here (in the background, without its site consent); the gateway reads
      // it through `agentText` after the browser tools' gates. A second line under the gateway's routing.
      // Review fix 1: a tab taken back from the AI is not read either, until the person loads it.
      if (tab.opener === 'agent' || tab.opener === 'released') return { ok: false, reason: 'unreadable' }
      const host = hostForWindow(window, true)
      if (host === null) return { ok: false, reason: 'closed' }
      const outcome = await host.readTabText(tab.id, tab.url)
      // TODO 1367: a local page answers with its `file:` URI, not the token URL.
      const local = isLocalHtmlUrl(tab.url) ? localGrants.forUrl(tab.url) : null
      return outcome.ok && local !== null ? { ...outcome, url: local.fileUri } : outcome
    },
    captureTab: async (viewId, tabId) => {
      if (stopped) return { ok: false, reason: 'closed' }
      const window = windowOfView(viewId)
      const host = window === null ? null : hostForWindow(window, false)
      if (host === null || window === null) return { ok: false, reason: 'closed' }
      // Review fix 1: a tab taken back from the AI is not captured until the person loads it.
      if (tabsFor(window).tab(tabId)?.opener === 'released') return { ok: false, reason: 'hidden' }
      const shown = host.shownContents()
      if (shown === null || shown.tabId !== tabId) return { ok: false, reason: 'hidden' }
      try {
        const image = (await shown.contents.capturePage()) as unknown as NativeImageLike
        const encoded = encodeScreenshot(image)
        if (encoded === null) return { ok: false, reason: 'empty' }
        const url = shown.contents.getURL()
        const local = isWebViewerUrl(url) ? null : localGrants.forUrl(url)
        return { ok: true, ...encoded, ...(isWebViewerUrl(url) ? { url } : local !== null ? { url: local.fileUri } : {}) }
      } catch {
        return { ok: false, reason: 'failed' }
      }
    },
    toggleFullscreen: (window) => {
      if (window.isDestroyed()) return false
      return hostForWindow(window, false)?.toggleContentFullscreen() ?? false
    },
    openAgentLocalHtml: async (request) => {
      if (stopped || localFs === null) return { ok: false, reason: 'not-allowed' }
      const decision = await decideAgentLocalHtml(
        {
          ...localFs,
          blocked: (threadId) => agentPages.blocked(threadId),
          written: (threadId, path) => agentPages.written(threadId, path),
          isBroadFolder: isBroad,
          read: (path) => readServed(path, AGENT_HTML_MAX_BYTES)
        },
        request
      )
      if (!decision.ok) return decision
      if (stopped) return { ok: false, reason: 'not-allowed' }
      const grant = localGrants.issue(decision.path, decision.fileUri, request.threadId)
      let reloaded = 0
      for (const tab of rows.tabs(request.threadId)) {
        if (localHtmlTokenOf(tab.url) !== grant.token) continue
        for (const host of hosts.values()) if (host.reloadLocalPage(tab.id, grant.url)) reloaded += 1
      }
      log.info('web.local.openByAgent', { path: decision.path, resources: grant.resources, reloaded })
      return { ok: true, url: grant.url }
    },
    localPageUrl: (threadId, fileUri) => {
      if (stopped || localFs === null) return null
      // By the real path: the page may have been opened under another name (a symlink).
      let path: string
      try {
        path = localFs.realpath(localFs.assertAllowed(fileUri))
      } catch {
        return null
      }
      const pages = rows.tabs(threadId).flatMap((tab) => {
        const grant = localGrants.forUrl(tab.url)
        return grant !== null && grant.path === path ? [{ url: tab.url, own: grant.agentThread === threadId }] : []
      })
      // The tab's own URL: the page may have moved within itself (`#...`). The AI's own page before the one a person opened.
      return (pages.find((page) => page.own) ?? pages[0])?.url ?? null
    },
    localPageOf: (threadId, url) => {
      const grant = stopped ? null : localGrants.forUrl(url)
      if (grant === null) return null
      const mine = grant.agentThread === null || grant.agentThread === threadId
      return { fileUri: grant.fileUri, own: mine && rows.tabs(threadId).some((tab) => localHtmlTokenOf(tab.url) === grant.token) }
    },
    agentTicket: (threadId, url, viewIds) => (stopped ? null : agentTickets.issue(threadId, url, viewIds)),
    agentTicketTab: (ticket, ms) => agentTickets.waitTab(ticket, ms),
    holdRequestedTab: (threadId, url) => {
      if (stopped) return false
      const held = rows.hold(threadId, url)
      log.info('web.agent.tabHeld', { host: webHostOf(url), held })
      return held
    },
    agentTabs: (threadId) => (stopped || !isWebRowKey(threadId) ? [] : agentTabsOf(rows.tabs(threadId))),
    agentShown: (viewId, tabId) => {
      const window = windowOfView(viewId)
      return !stopped && window !== null && (hostForWindow(window, false)?.agentContents(tabId) ?? null) !== null
    },
    agentSnapshot: async (viewId, tabId, mode) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      const contents = host === null ? null : await host.agentReady(tabId)
      if (contents === null) return { ok: false, reason: 'not-shown' }
      const outcome = await readAgentSnapshot(contents, mode)
      if (!outcome.ok) return outcome
      // TODO 1388 stage 2: the refs stay in main (the latest snapshot of the tab only); the gateway gets the text.
      const { refs, loaderId, ...shown } = outcome
      agentRefs.set(tabId, { loaderId: loaderId ?? null, url: refPageUrl(outcome.url), refs: refs ?? new Map() })
      return shown
    },
    agentPageUrl: (viewId, tabId) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      return host?.agentContents(tabId)?.getURL() ?? null
    },
    agentOperate: async (viewId, tabId, op, guard, allowedPage) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      const contents = host === null ? null : await host.agentReady(tabId)
      if (host === null || contents === null) return { ok: false, reason: 'not-shown' }
      const target = contents.debugger
      if (target === undefined || target.on === undefined || target.removeListener === undefined) return { ok: false, reason: 'detached' }
      // The page may have moved to another site between the gateway's consent check and now.
      if (!allowedPage(contents.getURL())) return { ok: false, reason: 'stale' }
      const on = target.on.bind(target)
      const off = target.removeListener.bind(target)
      return runAgentOperation(
        {
          cdp: new AgentCdp(target),
          onEvent: (listener) => {
            const forward = (_event: unknown, method: unknown, params: unknown): void => {
              if (typeof method !== 'string') return
              try {
                listener(method, typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {})
              } catch (err) {
                log.warn('web.agent.event.failed', { reason: err instanceof Error ? err.name : 'unknown' })
              }
            }
            on('message', forward)
            return () => off('message', forward)
          },
          getURL: () => (contents.isDestroyed() ? '' : contents.getURL()),
          isLoading: () => !contents.isDestroyed() && contents.isLoading?.() === true,
          withInput: async (fn) => {
            const done = await host.withAgentInput(tabId, async () => ({ value: await fn() }))
            if (done === null) throw new AgentCdpError('detached')
            return done.value
          },
          sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
          now: () => Date.now(),
          sameSite: (url, pageUrl) => {
            const key = agentHostKeyOf(url)
            return key !== null && key === agentHostKeyOf(pageUrl)
          }
        },
        agentRefs.get(tabId) ?? null,
        op,
        guard
      )
    },
    agentNavigate: async (viewId, tabId, target) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      if (host === null) return { ok: false, reason: 'not-shown' }
      return 'url' in target ? host.agentLoad(tabId, target.url) : host.agentNavigate(tabId, target.action, target.expect)
    },
    agentScroll: async (viewId, tabId, direction) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      return host === null ? { ok: false, reason: 'not-shown' } : host.agentScroll(tabId, direction)
    },
    agentText: async (viewId, tabId) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      const contents = host === null ? null : await host.agentReady(tabId)
      if (host === null || contents === null) return { ok: false, reason: 'closed' }
      return host.readTabText(tabId, contents.getURL())
    },
    agentHistoryTarget: (viewId, tabId, action) => {
      const window = windowOfView(viewId)
      const host = stopped || window === null ? null : hostForWindow(window, false)
      return host?.agentHistoryTarget(tabId, action) ?? null
    },
    agentSite: (viewId, tabId, url) => {
      const window = viewId === null ? null : windowOfView(viewId)
      const contentsId = window === null || tabId === null ? null : (hostForWindow(window, false)?.agentContentsId(tabId) ?? null)
      return agentAddresses.siteOf(contentsId, url)
    },
    agentInnerHosts: (viewId, tabId) => {
      const window = windowOfView(viewId)
      return agentAddresses.innerHosts(window === null ? null : (hostForWindow(window, false)?.agentContentsId(tabId) ?? null))
    },
    agentTouched: (tabId) => touchedAgentTabs.delete(tabId),
    agentHosts: {
      has: (key, level) => !stopped && agentHosts.has(key, level),
      grant: (key, level) => agentHosts.grant(key, level)
    },
    setViewerShown: (viewId, shown) => {
      const window = windowOfView(viewId)
      if (window !== null) hostForWindow(window, false)?.setViewerShown(shown)
    },
    windowShowing: (contentsId) => {
      for (const [windowId, host] of hosts) if (host.isPageVisible(contentsId)) return windowsById.get(windowId) ?? null
      return null
    },
    mediaGranted: (contentsId) => media.state(contentsId).granted.length > 0,
    shutdown: async () => {
      // Before closing the DB (12.9). From here on neither history nor the tab memory is written (including the `closed` of windows that `app.quit()` closes).
      memory?.shutdown()
      rowsMemory?.shutdown()
      stopped = true
      media.shutdown()
      // TODO 1410 (14): the AI session's proxy (it writes nothing; closed here so no connection outlives the quit).
      await Promise.all([closeAgentProxy(), agentPageNet.close()])
      // Wait for the running favicon backfill. If we returned without waiting, the caller's next write would
      // go to a closed DB (12.9) - since `stopped` is set, the while inside `backfillTask` does not go around again
      // and ends with just the one round now running.
      await backfillTask?.catch(() => {})
    }
  }
}
