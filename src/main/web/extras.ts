/**
 * The wiring to the real electron and the IPC for the additions to the Web view (TODO 400 / 522) (wave 27 bundle B).
 * Kept apart from `register.ts` (since in the same wave bundles A / E touch `register.ts` / `host.ts`).
 *
 * - TODO 553: remember Slack workspace "name -> ID" from Web view navigations (`SlackTeams`), and rewrite links in answers
 *   before showing them in the ViewerPane (`web.resolveLink`). Only webContents of the page session (`persist:aios-web`) are watched
 *   (chosen by looking at the session in `web-contents-created`).
 * - TODO 547: certificate exceptions for internal https (self-signed, internal CA). Receives `app`'s `certificate-error` and decides **only for webContents of the page
 *   session** (it does not interfere with other webContents; electron's default = refuse stays).
 *   It does not apply to main's default session or the plugin network (CapabilityBroker).
 *   - 598-2 (the 32nd proxy verification): at first exceptions were accepted with `setCertificateVerifyProc`, but the proc's result is cached by the network service
 *     (a note in electron.d.ts), and on Electron 44 re-applying the proc did not drop the cache — right after trusting, even after
 *     a reload, a re-load, and `closeAllConnections`, the proc was not called and it stayed -202. Conversely the accepted result also stays, so
 *     revocation did not work either. `certificate-error` comes on every load (measured), so deciding on the spot makes adding / removing take effect immediately.
 *     The favicon fetched in the same session (`ses.fetch`) is outside the exception (favicons of internal servers do not show). Revocation also closes connections left open.
 * - TODO 697: the entry point that clears the Web view's login data (cookies and site storage). When clearing only one site, that row's
 *   cookies are removed one at a time with `cookies.remove`, and storage is cleared with `clearStorageData` for each origin seen (including the port)
 *   (`origins` of `clearData` clears only the storage of the origins passed — a fix from code-review, `login-sites.ts`).
 *   Origins seen = open tabs, places navigated to in this launch (`seenOrigins`, memory only), and history. "Clear all" is
 *   `clearData` (no origins). After clearing, the webContents showing that domain (only those of the page session) are
 *   reloaded. The certificate exceptions of 547, the Slack memory of 553, history, Favorites, and the tab memory are not touched (a different app_settings key / DB table).
 *   TODO 1388 stage 2: the same list and clearing for the AI's own session (`persist:aios-agent-web`, the "AI's browser" section of
 *   Settings) - its own seen origins, never mixed with the person's; the history is the person's, so it is not used there.
 * - TODO 1435: the person's session cookies are kept across a restart in the encrypted DB and the cookie store is flushed at quit and after
 *   changes (`WebSessionCookieKeeper`, `session-cookies.ts`). Clearing in "Logged-in sites" drops the kept copy too. Not for the AI's session.
 */
import { app, ipcMain, session, webContents as allWebContents, type Session, type WebContents } from 'electron'
import { IpcChannel } from '@shared/ipc.js'
import type { AppSettingsStore } from '../../common/settings.js'
import {
  WEB_SESSION_COOKIES,
  WEB_SLACK_TEAMS,
  WEB_TAB_READ_CONSENT,
  WEB_TRUSTED_CERTIFICATES
} from '../../common/settings-keys.js'
import { log } from '../../common/logger.js'
import { registrableDomainOf } from '../../shared/web-login-sites.js'
import { AGENT_WEB_PARTITION, WEB_PARTITION } from './register.js'
import { SlackTeams } from './slack.js'
import { CERT_ACCEPT, WebCertificateTrust, certErrorCodeOf } from './certificates.js'
import { LOGIN_DATA_TYPES, LOGIN_STORAGE_TYPES, WebLoginSites } from './login-sites.js'
import { WebSessionCookieKeeper } from './session-cookies.js'

/** The entry point called before closing the DB at `before-quit` (12.9). */
export interface WebExtrasHandle {
  /** TODO 1435: takes the last copy of the session cookies and flushes the cookie store, then writes nothing more. */
  shutdown(): Promise<void>
  /**
   * TODO 1435: resolves when the kept session cookies are back in `persist:aios-web` (or after a short bound). The web view's page views
   * wait for it before their first load.
   */
  readonly sessionCookiesReady: Promise<void>
}

export interface WebExtrasOptions {
  /** The history URLs (material for the "seen origins" of TODO 697). Empty if there is no history table. */
  readonly historyUrls?: () => readonly string[]
}

/** Upper bound on origins seen in this launch (memory only. The oldest are dropped first). */
const MAX_SEEN_ORIGINS = 500

export function registerWebExtras(settings: AppSettingsStore | null, options: WebExtrasOptions = {}): WebExtrasHandle {
  let stopped = false
  const webSession = session.fromPartition(WEB_PARTITION)

  const slack = new SlackTeams({
    read: () => settings?.readTyped(WEB_SLACK_TEAMS) ?? {},
    write: (teams) => {
      // After quit (after the DB is closed) nothing is written (12.9). What was remembered stays only in memory.
      if (stopped || settings === null) return
      settings.writeTyped(WEB_SLACK_TEAMS, teams)
    }
  })

  // TODO 697: the origins seen in this launch (including the port). The targets for clearing storage when clearing only one site.
  const seenOrigins = new Set<string>()
  // TODO 1388 stage 2: the same for the AI's own session (kept apart: clearing one session never looks at the other's pages).
  const agentSeenOrigins = new Set<string>()
  const agentSession = session.fromPartition(AGENT_WEB_PARTITION)
  const noteOrigin = (seenOrigins: Set<string>, url: unknown): void => {
    if (typeof url !== 'string') return
    try {
      const { origin, protocol } = new URL(url)
      if (protocol !== 'https:' && protocol !== 'http:') return
      seenOrigins.delete(origin)
      seenOrigins.add(origin)
      if (seenOrigins.size > MAX_SEEN_ORIGINS) {
        const oldest = seenOrigins.values().next().value
        if (oldest !== undefined) seenOrigins.delete(oldest)
      }
    } catch {
      // A broken URL is not remembered.
    }
  }

  // ---- TODO 1435: keep the session cookies across a restart, and flush the cookie store ----
  // Only the person's Web view. Without a settings store (no DB) only the flushing is done.
  const cookieKeeper = new WebSessionCookieKeeper({
    listCookies: () => webSession.cookies.get({}),
    setCookie: async (details) => {
      await webSession.cookies.set({ ...details })
    },
    removeCookie: (url, name) => webSession.cookies.remove(url, name),
    flush: () => webSession.cookies.flushStore(),
    read: () => settings?.readTyped(WEB_SESSION_COOKIES) ?? null,
    write: (value) => {
      if (stopped || settings === null) return
      if (value === null) settings.removeTyped(WEB_SESSION_COOKIES)
      else settings.writeTyped(WEB_SESSION_COOKIES, value)
    },
    now: () => Date.now(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
  })
  const sessionCookiesReady = cookieKeeper.ready()
  webSession.cookies.on('changed', () => cookieKeeper.noteChanged())

  const watch = (contents: WebContents): void => {
    if (contents.session === agentSession) {
      contents.on('did-navigate', (_event, url) => noteOrigin(agentSeenOrigins, url))
      contents.on('did-frame-navigate', (_event, url) => noteOrigin(agentSeenOrigins, url))
      return
    }
    if (contents.session !== webSession) return
    const id = contents.id
    const seen = (url: unknown): void => {
      if (typeof url === 'string') slack.observe(id, url)
    }
    contents.on('did-navigate', (_event, url) => {
      seen(url)
      noteOrigin(seenOrigins, url)
      // TODO 1435 review R2: the site's kept session cookies are in use.
      cookieKeeper.noteUsed(url)
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) seen(url)
    })
    // The origin of an embedded frame (such as a login iframe) also has storage (TODO 697).
    contents.on('did-frame-navigate', (_event, url) => {
      noteOrigin(seenOrigins, url)
      cookieKeeper.noteUsed(url)
    })
    contents.once('destroyed', () => slack.forget(id))
  }
  app.on('web-contents-created', (_event, contents) => {
    try {
      watch(contents)
    } catch (err) {
      log.warn('web.extras.watchFailed', { message: err instanceof Error ? err.message : String(err) })
    }
  })

  ipcMain.handle(IpcChannel.webResolveLink, (_event, url: unknown) => slack.rewrite(url))

  // ---- TODO 547: certificate exceptions (only for the page session, moved to certificate-error in 598-2) ----
  const certificates = new WebCertificateTrust({
    read: () => settings?.readTyped(WEB_TRUSTED_CERTIFICATES) ?? [],
    write: (list) => {
      if (stopped || settings === null) return
      settings.writeTyped(WEB_TRUSTED_CERTIFICATES, list)
    }
  })
  // TODO 1388 (7.6.10 9.): the AI's own session too - a host whose certificate the person trusted is the same host in the AI's tab.
  app.on('certificate-error', (event, contents, url, error, certificate, callback) => {
    // If it is not a Web view's session, do not interfere (electron's default = refuse. There is no other listener either).
    if (contents.session !== webSession && contents.session !== agentSession) return
    event.preventDefault()
    let accept = false
    try {
      const errorCode = certErrorCodeOf(error)
      accept =
        errorCode !== null &&
        certificates.verify({ hostname: new URL(url).hostname, errorCode, certificatePem: certificate.data }) === CERT_ACCEPT
    } catch (err) {
      log.warn('web.cert.verifyFailed', { message: err instanceof Error ? err.message : String(err) })
    }
    callback(accept)
  })
  ipcMain.handle(IpcChannel.webCertificateStatus, (_event, url: unknown) => certificates.status(url))
  ipcMain.handle(IpcChannel.webTrustCertificate, (_event, url: unknown, fingerprint: unknown) => certificates.trust(url, fingerprint))
  ipcMain.handle(IpcChannel.webTrustedCertificates, () => certificates.trusted())
  ipcMain.handle(IpcChannel.webRevokeCertificate, async (_event, host: unknown) => {
    const before = certificates.trusted().length
    const after = certificates.revoke(host)
    // Close the connections left open with the revoked certificate (the next load starts over from verification).
    if (after.length !== before) await webSession.closeAllConnections().catch(() => undefined)
    return after
  })

  // ---- TODO 1055 (2): checking and revoking consent for the AI to read a Web tab's body (the one obtained once, the first time, through the approval inbox) ----
  // Revocation can only write (false). The only entry point that grants consent is in the gateway's read stage (`grant` in `index.ts`).
  ipcMain.handle(IpcChannel.webTabReadConsentGet, () => {
    try {
      return settings?.readTyped(WEB_TAB_READ_CONSENT) === true
    } catch {
      return false
    }
  })
  ipcMain.handle(IpcChannel.webTabReadConsentRevoke, () => {
    if (!stopped && settings !== null) settings.writeTyped(WEB_TAB_READ_CONSENT, false)
    return false
  })

  // ---- TODO 697: clear login data (cookies and site storage) ----
  // TODO 1388 stage 2: one list per session - the person's Web view and the AI's own browser.

  const loginSitesOf = (
    ses: Session,
    seen: ReadonlySet<string>,
    historyUrls: () => readonly string[],
    forgetKept?: (domain: string | null) => Promise<void>
  ): WebLoginSites => {
    const pages = (): WebContents[] => allWebContents.getAllWebContents().filter((contents) => contents.session === ses && !contents.isDestroyed())
    const reload = (domain: string | null): void => {
      for (const contents of pages()) {
        if (domain === null) {
          contents.reload()
          continue
        }
        try {
          if (registrableDomainOf(new URL(contents.getURL()).hostname) === domain) contents.reload()
        } catch {
          // There is no URL (a blank tab), etc. — do not reload.
        }
      }
    }
    return new WebLoginSites({
      listCookies: async () =>
        (await ses.cookies.get({})).map((cookie) => ({
          domain: cookie.domain ?? '',
          name: cookie.name,
          path: cookie.path ?? '/',
          secure: cookie.secure === true
        })),
      removeCookie: (url, name) => ses.cookies.remove(url, name),
      clearOriginStorage: (origin) => ses.clearStorageData({ origin, storages: [...LOGIN_STORAGE_TYPES] }),
      knownUrls: () => [...pages().map((contents) => contents.getURL()), ...seen, ...historyUrls()],
      clearAll: () => ses.clearData({ dataTypes: [...LOGIN_DATA_TYPES] }),
      reload,
      ...(forgetKept === undefined ? {} : { forgetKept })
    })
  }
  const loginSites = loginSitesOf(webSession, seenOrigins, () => {
    try {
      return options.historyUrls?.() ?? []
    } catch (err) {
      log.warn('web.login.historyUnavailable', { message: err instanceof Error ? err.message : String(err) })
      return []
    }
  }, (domain) => cookieKeeper.forget(domain))
  ipcMain.handle(IpcChannel.webLoginSitesList, () => loginSites.list())
  ipcMain.handle(IpcChannel.webLoginSitesClear, (_event, domain: unknown) => loginSites.clear(domain))
  ipcMain.handle(IpcChannel.webLoginSitesClearAll, () => loginSites.clearAll())
  const agentLoginSites = loginSitesOf(agentSession, agentSeenOrigins, () => [])
  ipcMain.handle(IpcChannel.webAgentLoginSitesList, () => agentLoginSites.list())
  ipcMain.handle(IpcChannel.webAgentLoginSitesClear, (_event, domain: unknown) => agentLoginSites.clear(domain))
  ipcMain.handle(IpcChannel.webAgentLoginSitesClearAll, () => agentLoginSites.clearAll())

  return {
    sessionCookiesReady,
    shutdown: async () => {
      await cookieKeeper.shutdown()
      stopped = true
    }
  }
}
