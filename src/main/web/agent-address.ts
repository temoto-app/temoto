/**
 * TODO 1388 stage 1, review fix (DNS rebinding, ARCHITECTURE 7.6.10 12.): which addresses the AI's pages really talk to.
 *
 * A consent is keyed by the registrable domain (`agentHostKeyOf`). A name under a consented public domain that resolves to an address
 * inside the network (loopback, RFC 1918, link-local, ULA ... - the one decision of the Broker's network policy, `isBlockedAddress` /
 * `pickAddress`) would otherwise let the AI read an inner service under the public consent. So such a name is keyed by its **exact host and
 * port**, the same as an IP literal, and needs its own consent.
 *
 * Where the address comes from, in this order:
 *  1. the responses the AI's session really received (`webRequest.onResponseStarted` of `persist:aios-agent-web`, `details.ip`): any
 *     response of a page from an inner address marks that host for the page (`innerKeys`), whatever the resource type - a page that
 *     rebinds its own name for a later `fetch` is caught here;
 *  2. the main frame's own response for the URL being judged (its connected address);
 *  3. otherwise (a target before it is loaded, a page restored from the cache, a URL changed by `pushState`), name resolution now
 *     (`pickAddress` over every answer: one inner answer is enough).
 * An address that cannot be found (resolution failed, no answer) is `unknown`, and the gateway refuses (it never guesses public).
 *
 * Neither electron nor the network is touched here (`register.ts` feeds `note` and passes the real resolver; tests pass fakes).
 */
import { isIP } from 'node:net'
import { NetDenied, isBlockedAddress, pickAddress } from '../capability/net-policy.js'
import { agentHostKeyOf, agentHostPartsOf, exactAgentHostKeyOf, innerAgentHostKeyOf, isExactAgentHost } from './agent-hosts.js'

export type AgentAddressClass = 'public' | 'private' | 'unknown'

/** The key the gateway asks the person about, or why there is none. */
export type AgentSiteResult =
  | { readonly ok: true; readonly key: string; readonly inner: boolean }
  | { readonly ok: false; readonly reason: 'not-web' | 'address-unknown' }

/**
 * The inner hosts a page received responses from. `unknown`: the page got something the book cannot key or place - more than
 * `MAX_AGENT_INNER_HOSTS` inner hosts, a response from an inner address whose URL has no web host key, or a WebSocket to a name (whose
 * address electron does not report, spike 45 (d2)). The gateway then refuses every read of the page (closed side).
 */
export interface AgentInnerHosts {
  readonly keys: readonly string[]
  readonly unknown: boolean
}

/** How many inner hosts one page may collect before every read of it is refused. */
export const MAX_AGENT_INNER_HOSTS = 64

export interface AgentAddressDeps {
  /** Every address of `hostname` (the real one is `dns.lookup` with all). Throws when it cannot be resolved. */
  resolve(hostname: string): Promise<readonly { readonly address: string; readonly family: number }[]>
}

interface PageRecord {
  main: { readonly url: string; readonly ip: string | null } | null
  readonly inner: Set<string>
  unknown: boolean
}

function withoutHash(url: string): string {
  const at = url.indexOf('#')
  return at === -1 ? url : url.slice(0, at)
}

const SOCKET_SCHEME = /^ws(s?):/i

/** A WebSocket URL keyed as the http(s) URL of the same host and port (`ws:` -> `http:`, `wss:` -> `https:`; default ports 80 / 443 match). */
function keyableUrl(url: string): { readonly url: string; readonly socket: boolean } {
  return SOCKET_SCHEME.test(url) ? { url: url.replace(SOCKET_SCHEME, 'http$1:'), socket: true } : { url, socket: false }
}

/**
 * Whether a WebSocket's host is inside the network when electron gave no address: an IP literal is its own address; `localhost` and a
 * single label are taken as inner; a name is `unknown` (resolving it now could be answered differently from the browser's own lookup).
 */
function socketHostClass(hostname: string): AgentAddressClass {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (isIP(bare) !== 0) return isBlockedAddress(bare) ? 'private' : 'public'
  return isExactAgentHost(hostname) ? 'private' : 'unknown'
}

export class AgentAddressBook {
  private readonly pages = new Map<number, PageRecord>()
  /** Inner hosts of responses no page could be named for (a service worker's fetch): counted for every page. */
  private readonly unattributed: PageRecord = { main: null, inner: new Set(), unknown: false }

  constructor(private readonly deps: AgentAddressDeps) {}

  private recordOf(contentsId: number | null): PageRecord {
    if (contentsId === null) return this.unattributed
    const existing = this.pages.get(contentsId)
    if (existing !== undefined) return existing
    const record: PageRecord = { main: null, inner: new Set(), unknown: false }
    this.pages.set(contentsId, record)
    return record
  }

  /**
   * One response of the AI's session (`onResponseStarted`). Never throws (a listener of the session must not break the page).
   *  - `ws:` / `wss:` are keyed as `http:` / `https:` of the same host and port. electron reports no `ip` for a WebSocket (spike 45
   *    (d2)), so its host is judged by `socketHostClass`, and a name marks the page `unknown`.
   *  - A response from an inner address whose URL has no web host key (another scheme the book cannot parse) marks the page `unknown`
   *    rather than being skipped (review fix: a parser mismatch must not get past the rebinding check).
   *  - A response without a key from a public address, or with no address at all (`data:`, `blob:`, a response a service worker made up
   *    - the worker's own fetches are counted, unattributed), cannot have reached an inner service through this response: ignored.
   *  - An http(s) response without `ip` is ignored as before (spike 45 (d) saw `ip` on every network and cached response).
   */
  note(contentsId: number | null, url: string, ip: string | undefined, mainFrame: boolean): void {
    const target = keyableUrl(url)
    const key = innerAgentHostKeyOf(target.url)
    const address = typeof ip === 'string' && ip !== '' ? ip : null
    if (key === null) {
      // No key to count it under. A response from an inner address, or a WebSocket (its handshake carries no address, and
      // here not even a host we can judge), closes the page instead of passing unseen.
      if (target.socket || (address !== null && isBlockedAddress(address))) this.recordOf(contentsId).unknown = true
      return
    }
    const record = this.recordOf(contentsId)
    if (mainFrame && contentsId !== null) record.main = { url: withoutHash(url), ip: address }
    let place: AgentAddressClass
    if (address !== null) place = isBlockedAddress(address) ? 'private' : 'public'
    else if (!target.socket) return
    else place = socketHostClass(agentHostPartsOf(target.url)?.hostname ?? '')
    if (place === 'unknown') record.unknown = true
    if (place !== 'private' || record.inner.has(key)) return
    if (record.inner.size >= MAX_AGENT_INNER_HOSTS) record.unknown = true
    else record.inner.add(key)
  }

  /** The page went away (its `webContents` was destroyed). */
  forget(contentsId: number): void {
    this.pages.delete(contentsId)
  }

  /** The exact keys of the inner hosts page `contentsId` received responses from (plus the unattributed ones). */
  innerHosts(contentsId: number | null): AgentInnerHosts {
    const page = contentsId === null ? undefined : this.pages.get(contentsId)
    const keys = new Set([...(page?.inner ?? []), ...this.unattributed.inner])
    return { keys: [...keys], unknown: page?.unknown === true || this.unattributed.unknown }
  }

  /**
   * The consent key of `url` shown (or about to be shown) in page `contentsId` (null: a target not loaded yet). An address-like host is
   * keyed exactly as before; a name is keyed by its registrable domain only when its address is known to be public.
   */
  async siteOf(contentsId: number | null, url: string): Promise<AgentSiteResult> {
    const domainKey = agentHostKeyOf(url)
    const exactKey = exactAgentHostKeyOf(url)
    const innerKey = innerAgentHostKeyOf(url)
    const parts = agentHostPartsOf(url)
    if (domainKey === null || exactKey === null || innerKey === null || parts === null) return { ok: false, reason: 'not-web' }
    const { hostname } = parts
    if (isExactAgentHost(hostname)) return { ok: true, key: exactKey, inner: false }
    const address = await this.addressOf(contentsId, innerKey, hostname, url)
    if (address === 'unknown') return { ok: false, reason: 'address-unknown' }
    return address === 'private' ? { ok: true, key: innerKey, inner: true } : { ok: true, key: domainKey, inner: false }
  }

  private async addressOf(contentsId: number | null, innerKey: string, hostname: string, url: string): Promise<AgentAddressClass> {
    const page = contentsId === null ? undefined : this.pages.get(contentsId)
    if (page?.inner.has(innerKey) === true || this.unattributed.inner.has(innerKey)) return 'private'
    if (page?.main !== null && page?.main !== undefined && page.main.ip !== null && page.main.url === withoutHash(url)) {
      return isBlockedAddress(page.main.ip) ? 'private' : 'public'
    }
    let addresses: readonly { readonly address: string; readonly family: number }[]
    try {
      addresses = await this.deps.resolve(hostname)
    } catch {
      return 'unknown'
    }
    try {
      pickAddress(addresses)
      return 'public'
    } catch (error) {
      return error instanceof NetDenied && error.reason === 'private-address' ? 'private' : 'unknown'
    }
  }
}
