/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10 6.): the person's consent to let the AI operate a site in its own browser tabs.
 *
 * - `agentHostKeyOf(url)`: the key of a page - its registrable domain (`tldts` with private suffixes, the same function as the login
 *   sites of 697), or, for an IP address, `localhost` or a single-label host, the exact host with its port. So a consent to a public
 *   domain never covers an address inside the network, and a redirect into one asks again. A name that resolves (or connected) to an
 *   address inside the network is keyed exactly too (`agent-address.ts`, the DNS rebinding review).
 * - `AgentHostConsents`: the remembered list (`web.agentHosts`, one per app). Granting happens only in the gateway's tool stage after the
 *   person answered the approval card; revoking only from Settings. Neither electron nor the DB is touched here (tests pass fakes).
 * - TODO 1407 (3) (7.6.10 13.): two levels per site. `read` (snapshot, screenshot, navigate, scroll) and `operate` (press, type, pick, key -
 *   it includes reading). An entry without `operate: true` (every entry stored by stage 1) is read only. Granting never lowers a level;
 *   revoking `operate` keeps reading, revoking without a level forgets the site.
 */
import { isIP } from 'node:net'
import {
  MAX_AGENT_HOSTS,
  agentHostLevelOf,
  isAgentHostKey,
  sanitizeAgentHostConsents,
  type AgentHostConsent,
  type AgentHostLevel
} from '../../shared/agent-browser.js'
import { isWebViewerUrl } from '../../shared/open-external.js'
import { registrableDomainOf } from '../../shared/web-login-sites.js'
import { isBlockedAddress } from '../capability/net-policy.js'

/**
 * Whether a host name is consented by its exact host and port, never by its registrable domain: an address, `localhost` or a single
 * label (an intranet name). `hostname` is lowercase, IPv6 with or without brackets.
 */
export function isExactAgentHost(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return isIP(bare) !== 0 || hostname === 'localhost' || hostname.endsWith('.localhost') || !hostname.includes('.')
}

/**
 * The host name and port of `url`, with one trailing dot of a fully qualified name dropped (review X-4: `localhost.:3000`,
 * `intranet.:8080` and `example.com.` are the same hosts as without the dot, and must meet the same rules). Null for anything that is
 * not a page the Web view may show.
 */
export function agentHostPartsOf(url: unknown): AgentHostParts | null {
  return isWebViewerUrl(url) ? agentRequestPartsOf(url) : null
}

/** The host of a page or request: lowercase, one trailing dot dropped, `port` as `URL` writes it ('' for the scheme's default). */
export interface AgentHostParts {
  readonly hostname: string
  readonly port: string
  readonly secure: boolean
}

const REQUEST_PROTOCOLS: Readonly<Record<string, boolean>> = { 'http:': false, 'https:': true, 'ws:': false, 'wss:': true }

/**
 * TODO 1388 (security review): **the one reading of a host** for the keys and for the AI session's request gate
 * (`agent-request-gate.ts`). Any http(s) or ws(s) URL, **ignoring the user info** (`http://a@inner.example:8080/` is the host
 * `inner.example`, port 8080 - Chromium requests that host, so the gate must judge it). `ws:` / `wss:` are the same hosts and default
 * ports as `http:` / `https:`. `agentHostPartsOf` is this for a page the Web view may show (no user info). Null for anything else.
 */
export function agentRequestPartsOf(url: unknown): AgentHostParts | null {
  if (typeof url !== 'string') return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const secure = REQUEST_PROTOCOLS[parsed.protocol]
  if (secure === undefined) return null
  const raw = parsed.hostname.toLowerCase()
  const hostname = raw.endsWith('.') ? raw.slice(0, -1) : raw
  if (hostname === '' || hostname.endsWith('.')) return null
  return { hostname, port: parsed.port, secure }
}

/**
 * The port of a host **always written**: `URL` leaves out the scheme's default port, so `http://10.0.0.5/` and `https://10.0.0.5/` would
 * otherwise share one key. TODO 1413 (7) (R5): the default port of the scheme is written (`:80` / `:443`), so a consent to plain `http:`
 * never covers `https:` of the same host and the other way round - the same as a name's inner key has always been.
 */
function writtenPortOf(parts: AgentHostParts): string {
  return parts.port !== '' ? parts.port : parts.secure ? '443' : '80'
}

/** The exact key of a host (`exactAgentHostKeyOf`) from its parts: the host with its port always written. */
export function exactAgentHostKeyOfParts(parts: AgentHostParts): string | null {
  return keptKey(`${parts.hostname}:${writtenPortOf(parts)}`)
}

/** The inner key of a host (`innerAgentHostKeyOf`) from its parts: the host with its port always written (address-like or a name). */
export function innerAgentHostKeyOfParts(parts: AgentHostParts): string | null {
  return exactAgentHostKeyOfParts(parts)
}

/**
 * TODO 1413 (7): whether a stored key is an exact host (an address, `localhost`, a single label) **without a port** - the shape stored
 * before the default port was written. Such a key stood for both `http:` and `https:` of the host and cannot be told which the person
 * meant, so it is no longer in force (asked again; the next write drops it).
 */
export function isPortlessExactAgentHostKey(key: string): boolean {
  const bracketed = key.startsWith('[')
  const hasPort = bracketed ? key.includes(']:') : key.includes(':')
  return !hasPort && isExactAgentHost(key)
}

/**
 * Whether two URLs are on the same host (the same canonical name as the keys use - lowercase, without the trailing dot, IDN as
 * punycode, IPv6 in brackets - the same port and the same scheme). False when either is not a page the Web view may show.
 * Security review (3rd): every host comparison of the operate path goes through this, never through a raw `URL.host`.
 */
export function sameAgentHost(a: unknown, b: unknown): boolean {
  const left = agentHostPartsOf(a)
  const right = agentHostPartsOf(b)
  return left !== null && right !== null && left.hostname === right.hostname && left.port === right.port && left.secure === right.secure
}

/**
 * Whether the consent of `url` is by its exact host (an address, `localhost`, a single label), judged on the canonical name. True for
 * anything that is not a page the Web view may show (the caller then asks, never lets it pass as a public site).
 */
export function isExactAgentHostUrl(url: unknown): boolean {
  const parts = agentHostPartsOf(url)
  return parts === null || isExactAgentHost(parts.hostname)
}

/** A key that the stored list would keep (`isAgentHostKey`), else null - a key that is dropped on saving would be asked about every time. */
function keptKey(key: string | null): string | null {
  return key !== null && isAgentHostKey(key) ? key : null
}

/**
 * The exact key of `url` (its host with the port, lowercase, without a trailing dot): the key of an address-like host, and of a name that
 * resolves to an address inside the network (`agent-address.ts`). Null for anything that is not a page the Web view may show.
 */
export function exactAgentHostKeyOf(url: unknown): string | null {
  const parts = agentHostPartsOf(url)
  return parts === null ? null : exactAgentHostKeyOfParts(parts)
}

/**
 * The key of `url` when its host turned out to be inside the network (`agent-address.ts`): an address-like host keeps its exact key; a
 * name gets its host **with the port always written** (`shop.example:443`), so it can never equal the registrable-domain key of a public
 * consent (`shop.example`) even for the apex of that domain.
 */
export function innerAgentHostKeyOf(url: unknown): string | null {
  const parts = agentHostPartsOf(url)
  return parts === null ? null : innerAgentHostKeyOfParts(parts)
}

/**
 * The consent key of `url` by its name alone (null for anything that is not a page the Web view may show). The gateway asks
 * `AgentAddressBook.siteOf`, which also looks at the address the name resolves to; this is its first step.
 */
export function agentHostKeyOf(url: unknown): string | null {
  const parts = agentHostPartsOf(url)
  if (parts === null) return null
  // An address, `localhost` or a single label (an intranet name): the exact host and port, never merged with anything else.
  if (isExactAgentHost(parts.hostname)) return exactAgentHostKeyOf(url)
  return keptKey(registrableDomainOf(parts.hostname))
}

/**
 * TODO 1388 (owner decision 2026-12-11, 7.6.10 13.): whether a consent key stands for a host **inside the network** - the one decision of
 * "inner" for the consent gate, made from the very key that is asked about, granted and looked up (never from a second reading of the
 * URL). Inner:
 *  - an IP literal that the Broker's network policy blocks (`isBlockedAddress`: loopback, RFC 1918, link-local, ULA, unspecified, and
 *    an IPv4 address embedded in IPv6 - mapped, NAT64, 6to4). `URL` has already turned decimal / hex / octal / short IPv4 forms into
 *    the dotted form and IPv6 into its canonical form, so the key is the address the request goes to;
 *  - `localhost`, `*.localhost` and a single label (an intranet name; whatever it resolves to, it is not a public site);
 *  - a name keyed **with its port** - only `innerAgentHostKeyOf` writes a port on a name (a name found to resolve, connect or answer
 *    from inside the network), a public name's key is its registrable domain without a port.
 * Not inner: a registrable domain (a public name) and a public IP literal. Anything that is not a key is inner (the closed side).
 */
export function isInnerAgentHostKey(key: unknown): boolean {
  if (!isAgentHostKey(key)) return true
  const bracketed = key.startsWith('[')
  const portAt = bracketed ? key.indexOf(']:') + 1 : key.lastIndexOf(':')
  const host = portAt > 0 ? key.slice(0, portAt) : key
  const bare = bracketed && host.endsWith(']') ? host.slice(1, -1) : host
  if (isIP(bare) !== 0) return isBlockedAddress(bare)
  if (isExactAgentHost(host)) return true
  return portAt > 0
}

/** Whether `url` is plain `http:` (the consent card says the connection is not encrypted). */
export function isPlainHttp(url: string): boolean {
  try {
    return new URL(url).protocol === 'http:'
  } catch {
    return false
  }
}

export interface AgentHostConsentsDeps {
  read(): readonly AgentHostConsent[]
  write(list: readonly AgentHostConsent[]): void
  now?(): number
  /**
   * TODO 1388 (review of bundle E): keep the list in memory after the first read (the AI session's request gate asks on every request
   * to an inner host; main must not read the database each time). Only for the one instance that is the list's only writer: its grant
   * and revoke drop the copy, so a revoke takes effect on the next request (every window's revoke goes through that instance).
   */
  cache?: boolean
}

/** The remembered sites (read on every question unless `cache`, so a revoke in Settings takes effect on the next operation). */
export class AgentHostConsents {
  constructor(private readonly deps: AgentHostConsentsDeps) {}

  /**
   * The stored consents in force. TODO 1388 (owner decision 2026-12-11): a key inside the network (`isInnerAgentHostKey`) counts only with
   * the person's answer on it (`asked`, or `operate`, which full delegation never answered). An older inner entry without either may
   * have been passed by full delegation alone and cannot be told from the person's, so it is left out (the closed side: asked again
   * once; the next write drops it).
   */
  list(): readonly AgentHostConsent[] {
    if (this.cached !== null) return this.cached
    let stored: readonly AgentHostConsent[]
    try {
      stored = sanitizeAgentHostConsents(this.deps.read())
    } catch {
      return []
    }
    const list = stored.filter(
      (entry) =>
        // TODO 1413 (7): an exact key stored without its port (both schemes at once) is not in force.
        !isPortlessExactAgentHostKey(entry.domain) &&
        (entry.asked === true || entry.operate === true || !isInnerAgentHostKey(entry.domain))
    )
    if (this.deps.cache === true) this.cached = list
    return list
  }

  /** TODO 1388 (review of bundle E): the list kept in memory (`deps.cache`); dropped by every grant and revoke of this instance. */
  private cached: readonly AgentHostConsent[] | null = null

  /**
   * Whether `key` has a consent of at least `level` (TODO 1407 (3)): any consent reads; only an `operate` one presses and types.
   */
  has(key: string | null, level: AgentHostLevel = 'read'): boolean {
    if (key === null) return false
    const entry = this.list().find((item) => item.domain === key)
    if (entry === undefined) return false
    return level === 'read' || agentHostLevelOf(entry) === 'operate'
  }

  /**
   * Records `key` at `level` (after the person allowed it). Granting `read` never lowers an existing `operate`. The oldest entry is dropped
   * past `MAX_AGENT_HOSTS`. A key inside the network is marked `asked`: the gateway grants one only after the person answered its card
   * (`askConsent` asks it even in full delegation and refuses an answer that was not the person's).
   */
  grant(key: string, level: AgentHostLevel = 'read'): void {
    const current = this.list()
    const operate = level === 'operate' || current.some((entry) => entry.domain === key && agentHostLevelOf(entry) === 'operate')
    const kept = current.filter((entry) => entry.domain !== key)
    const entry: AgentHostConsent = {
      domain: key,
      grantedAt: this.deps.now?.() ?? Date.now(),
      ...(operate ? { operate: true as const } : {}),
      ...(isInnerAgentHostKey(key) ? { asked: true as const } : {})
    }
    const next = sanitizeAgentHostConsents([...kept, entry])
    this.cached = null
    this.deps.write(next.slice(-MAX_AGENT_HOSTS))
  }

  /**
   * Removes `key` (Settings). With `level` `operate` only the operate level is taken back (the site stays readable); anything else removes
   * the whole consent. Returns the list after the change. Anything that is not a stored key (or a level that is not stored) changes nothing.
   */
  revoke(key: unknown, level?: unknown): readonly AgentHostConsent[] {
    const current = this.list()
    if (typeof key !== 'string' || !current.some((entry) => entry.domain === key)) return current
    const next =
      level === 'operate'
        ? current.map((entry) =>
            // An inner key keeps the person's answer (its operate level was always asked), so taking back operating leaves it readable.
            entry.domain === key
              ? { domain: entry.domain, grantedAt: entry.grantedAt, ...(isInnerAgentHostKey(key) ? { asked: true as const } : {}) }
              : entry
          )
        : current.filter((entry) => entry.domain !== key)
    this.cached = null
    this.deps.write(next)
    return next
  }
}

/**
 * Review X-1: what the AI's own session forgets when the person revokes `key` in Settings, so a revoked site is also signed out of the
 * AI's tabs (a later consent starts from a signed-out page). The cookie filter (`cookies.get({ domain })` matches the domain and every
 * subdomain; cookies have no port, so an exact `localhost:3000` signs out every port of `localhost`) and the origins whose stored data
 * (local storage, IndexedDB, service workers, cache) is cleared. Null for anything that is not a key.
 */
export function agentSiteForgetPlan(key: unknown): { readonly cookieDomain: string; readonly origins: readonly string[] } | null {
  if (!isAgentHostKey(key)) return null
  const portAt = key.startsWith('[') ? key.indexOf(']:') + 1 : key.lastIndexOf(':')
  const host = portAt > 0 ? key.slice(0, portAt) : key
  const hosts = isExactAgentHost(host) ? [key] : [key, `www.${key}`]
  return { cookieDomain: host, origins: hosts.flatMap((item) => [`https://${item}`, `http://${item}`]) }
}

/** The URL `cookies.remove` needs for a stored cookie (its own scheme, domain without the leading dot, and path). Null without a domain. */
export function agentCookieUrlOf(cookie: { readonly domain?: string; readonly path?: string; readonly secure?: boolean }): string | null {
  const domain = (cookie.domain ?? '').replace(/^\./, '')
  if (domain === '') return null
  return `${cookie.secure === true ? 'https' : 'http'}://${domain}${cookie.path ?? '/'}`
}
