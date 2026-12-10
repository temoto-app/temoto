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
export function agentHostPartsOf(url: unknown): { readonly hostname: string; readonly port: string; readonly secure: boolean } | null {
  if (!isWebViewerUrl(url)) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const raw = parsed.hostname.toLowerCase()
  const hostname = raw.endsWith('.') ? raw.slice(0, -1) : raw
  if (hostname === '' || hostname.endsWith('.')) return null
  return { hostname, port: parsed.port, secure: parsed.protocol === 'https:' }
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
  if (parts === null) return null
  return keptKey(parts.port === '' ? parts.hostname : `${parts.hostname}:${parts.port}`)
}

/**
 * The key of `url` when its host turned out to be inside the network (`agent-address.ts`): an address-like host keeps its exact key; a
 * name gets its host **with the port always written** (`shop.example:443`), so it can never equal the registrable-domain key of a public
 * consent (`shop.example`) even for the apex of that domain.
 */
export function innerAgentHostKeyOf(url: unknown): string | null {
  const parts = agentHostPartsOf(url)
  if (parts === null) return null
  if (isExactAgentHost(parts.hostname)) return exactAgentHostKeyOf(url)
  const port = parts.port !== '' ? parts.port : parts.secure ? '443' : '80'
  return keptKey(`${parts.hostname}:${port}`)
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
}

/** The remembered sites (read on every question, so a revoke in Settings takes effect on the next operation). */
export class AgentHostConsents {
  constructor(private readonly deps: AgentHostConsentsDeps) {}

  list(): readonly AgentHostConsent[] {
    try {
      return sanitizeAgentHostConsents(this.deps.read())
    } catch {
      return []
    }
  }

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
   * past `MAX_AGENT_HOSTS`.
   */
  grant(key: string, level: AgentHostLevel = 'read'): void {
    const current = this.list()
    const operate = level === 'operate' || current.some((entry) => entry.domain === key && agentHostLevelOf(entry) === 'operate')
    const kept = current.filter((entry) => entry.domain !== key)
    const entry: AgentHostConsent = { domain: key, grantedAt: this.deps.now?.() ?? Date.now(), ...(operate ? { operate: true as const } : {}) }
    const next = sanitizeAgentHostConsents([...kept, entry])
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
        ? current.map((entry) => (entry.domain === key ? { domain: entry.domain, grantedAt: entry.grantedAt } : entry))
        : current.filter((entry) => entry.domain !== key)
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
