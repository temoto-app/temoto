/**
 * TODO 1388 stage 1, review fix (DNS rebinding, ARCHITECTURE 7.6.10 12.): which addresses the AI's pages really talk to.
 *
 * A consent is keyed by the registrable domain (`agentHostKeyOf`). A name under a consented public domain that resolves to an address
 * inside the network (loopback, RFC 1918, link-local, ULA ... - the one decision of the Broker's network policy, `isBlockedAddress` /
 * `pickAddress`) would otherwise let the AI read an inner service under the public consent. So such a name is keyed by its **exact host and
 * port**, the same as an IP literal, and needs its own consent.
 *
 * Where the address comes from, in this order:
 *  1. the responses the AI's session really received (`webRequest.onResponseStarted` of `persist:aios-agent-web`, `details.ip`; TODO
 *     1410 (14): when the session goes through main's own proxy, `details.ip` is the proxy's address and `register.ts` passes the
 *     address the proxy connected that host and port to instead - so a WebSocket's address is known there too): any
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
import { registrableDomainOf } from '../../shared/web-login-sites.js'
import {
  agentHostKeyOf,
  agentHostPartsOf,
  agentRequestPartsOf,
  exactAgentHostKeyOf,
  innerAgentHostKeyOf,
  isExactAgentHost,
  isInnerAgentHostKey
} from './agent-hosts.js'

export type AgentAddressClass = 'public' | 'private' | 'unknown'

/**
 * The key the gateway asks the person about, or why there is none. `inner`: the key stands for a host inside the network
 * (`isInnerAgentHostKey` of `key`) - asked even in a fully delegated conversation.
 */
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

/**
 * How many names (and whole registrable domains) found inside the network the book remembers for the launch (`isKnownInnerHost`).
 * Nothing is ever dropped (security review: a page making up names must not push a known inner name out). Past the limit **every**
 * name counts as inside (the closed side: each needs the person's consent until the app is restarted).
 */
export const MAX_AGENT_INNER_NAMES = 4096

/**
 * Inner names of one registrable domain remembered one by one; one more and the whole registrable domain counts as inside (so names
 * made up under one domain cannot fill the memory).
 */
export const MAX_AGENT_INNER_NAMES_PER_DOMAIN = 16

export interface AgentAddressDeps {
  /** Every address of `hostname` (the real one is `dns.lookup` with all). Throws when it cannot be resolved. */
  resolve(hostname: string): Promise<readonly { readonly address: string; readonly family: number }[]>
  /** The clock (tests pass a fake). */
  now?(): number
}

/**
 * TODO 1388 (review of bundle E): how long the inner hosts whose responses were **cancelled** for a request no page could be named for
 * (a service worker's) count for every AI page. Counted from the first one; later ones do not extend it. Only those expire: nothing of
 * them reached any page, and their names stay inside for the launch (`isKnownInnerHost`), so forgetting the count opens nothing. What
 * reached a worker (a response let through, a WebSocket whose address cannot be checked - `unknown`) is kept for the launch: the
 * connection may still be open, and when it ends cannot be known for sure (security review of the review fix: an expiring mark failed open).
 */
export const UNATTRIBUTED_INNER_MS = 5 * 60_000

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
export function keyableUrl(url: string): { readonly url: string; readonly socket: boolean } {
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
  /**
   * What reached requests no page could be named for (a service worker's): inner hosts of responses let through and `unknown`
   * (a WebSocket to a name, a keyless inner response). Counted for every page for the launch (closed side; never expires).
   */
  private readonly unattributed: PageRecord = { main: null, inner: new Set(), unknown: false }
  /** Inner keys of such requests whose responses were cancelled at their headers (`refused`): counted for every page for a while. */
  private readonly unattributedRefused = new Set<string>()
  /** More cancelled keys than `MAX_AGENT_INNER_HOSTS` came within the while: every page counts as `unknown` until it ends. */
  private unattributedRefusedOverflow = false
  /** When the cancelled keys stop counting (`UNATTRIBUTED_INNER_MS` from the first of them). */
  private unattributedUntil = 0
  /**
   * TODO 1388 (security review, owner decision 2026-12-11): the **host names** found inside the network by any page or check of the AI's
   * session (a response from an inner address, a name resolution that answered inside). From then on the name is inside on every port
   * and scheme: its requests are refused before they are made without the person's consent for that exact key (`AgentRequestGate`),
   * and `siteOf` keys it exactly. Memory only (a launch); never dropped (`MAX_AGENT_INNER_NAMES`).
   */
  private readonly innerNames = new Set<string>()
  /** Registrable domains whose every name counts as inside (more than `MAX_AGENT_INNER_NAMES_PER_DOMAIN` of them were found inside). */
  private readonly innerDomains = new Set<string>()
  private readonly namesPerDomain = new Map<string, number>()
  /** The memory is full: every name counts as inside. */
  private innerOverflow = false

  constructor(private readonly deps: AgentAddressDeps) {}

  /** The cancelled unattributed keys, emptied once their time is over (only these expire). */
  private currentUnattributedRefused(): ReadonlySet<string> {
    const now = this.deps.now?.() ?? Date.now()
    if (now >= this.unattributedUntil) {
      this.unattributedRefused.clear()
      this.unattributedRefusedOverflow = false
    }
    return this.unattributedRefused
  }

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
      // A host the gate can still name (a URL with user info): inside from now on.
      if (address !== null && isBlockedAddress(address)) this.noteInnerHost(agentRequestPartsOf(url)?.hostname ?? '')
      return
    }
    const record = this.recordOf(contentsId)
    if (mainFrame && contentsId !== null) record.main = { url: withoutHash(url), ip: address }
    let place: AgentAddressClass
    if (address !== null) place = isBlockedAddress(address) ? 'private' : 'public'
    else if (!target.socket) return
    else place = socketHostClass(agentHostPartsOf(target.url)?.hostname ?? '')
    if (place === 'unknown') record.unknown = true
    if (place === 'private') this.noteInnerHost(agentHostPartsOf(target.url)?.hostname ?? '')
    if (place !== 'private' || record.inner.has(key)) return
    if (record.inner.size >= MAX_AGENT_INNER_HOSTS) record.unknown = true
    else record.inner.add(key)
  }

  /**
   * Remembers that the host name `hostname` (`agentRequestPartsOf`: lowercase, no trailing dot) is inside the network. An address-like
   * host (`isExactAgentHost`) is judged by itself and needs no memory.
   */
  noteInnerHost(hostname: string): void {
    if (hostname === '' || isExactAgentHost(hostname) || this.isKnownInnerHost(hostname)) return
    const domain = registrableDomainOf(hostname) ?? hostname
    const count = (this.namesPerDomain.get(domain) ?? 0) + 1
    if (count > MAX_AGENT_INNER_NAMES_PER_DOMAIN) this.innerDomains.add(domain)
    else {
      this.namesPerDomain.set(domain, count)
      this.innerNames.add(hostname)
    }
    if (this.innerNames.size + this.innerDomains.size >= MAX_AGENT_INNER_NAMES) this.innerOverflow = true
  }

  /** Whether the host name `hostname` was found inside the network during this launch (its own name, its whole domain, or a full memory). */
  isKnownInnerHost(hostname: string): boolean {
    if (this.innerOverflow || this.innerNames.has(hostname)) return true
    return this.innerDomains.size > 0 && this.innerDomains.has(registrableDomainOf(hostname) ?? hostname)
  }

  /**
   * TODO 1388 (security review): a request of page `contentsId` (null: no page could be named, a service worker's) **reached** the
   * inner host `key` and its response was cancelled before it reached the page (`AgentRequestGate.atHeaders`). Counted as one of the
   * page's inner hosts, so the gateway's next look at the page asks the person about it - even in a fully delegated conversation.
   * A request refused before it left is not counted (review of bundle E: it brought nothing back, so there is nothing to ask about).
   */
  refused(contentsId: number | null, key: string): void {
    if (contentsId === null) {
      const current = this.currentUnattributedRefused()
      if (current.size === 0 && !this.unattributedRefusedOverflow) this.unattributedUntil = (this.deps.now?.() ?? Date.now()) + UNATTRIBUTED_INNER_MS
      if (current.has(key)) return
      if (current.size >= MAX_AGENT_INNER_HOSTS) this.unattributedRefusedOverflow = true
      else this.unattributedRefused.add(key)
      return
    }
    const record = this.recordOf(contentsId)
    if (record.inner.has(key)) return
    if (record.inner.size >= MAX_AGENT_INNER_HOSTS) record.unknown = true
    else record.inner.add(key)
  }

  /** The look-back sweep (wave 122 bundle A): a response whose address cannot be known closes the page's reads (`unknown`). */
  markUnknown(contentsId: number | null): void {
    this.recordOf(contentsId).unknown = true
  }

  /** The page went away (its `webContents` was destroyed). */
  forget(contentsId: number): void {
    this.pages.delete(contentsId)
  }

  /** The exact keys of the inner hosts page `contentsId` received responses from (plus the unattributed ones). */
  innerHosts(contentsId: number | null): AgentInnerHosts {
    const page = contentsId === null ? undefined : this.pages.get(contentsId)
    const refused = this.currentUnattributedRefused()
    const keys = new Set([...(page?.inner ?? []), ...this.unattributed.inner, ...refused])
    return { keys: [...keys], unknown: page?.unknown === true || this.unattributed.unknown || this.unattributedRefusedOverflow }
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
    // TODO 1388 (owner decision 2026-12-11): `inner` is decided from the key itself (`isInnerAgentHostKey`), the same function the
    // consent gate and the stored list use, so what was judged inside is exactly what is asked about and granted.
    if (isExactAgentHost(hostname)) return { ok: true, key: exactKey, inner: isInnerAgentHostKey(exactKey) }
    const address = await this.addressOf(contentsId, innerKey, hostname, url)
    if (address === 'unknown') return { ok: false, reason: 'address-unknown' }
    if (address === 'private') this.noteInnerHost(hostname)
    const key = address === 'private' ? innerKey : domainKey
    return { ok: true, key, inner: isInnerAgentHostKey(key) }
  }

  private async addressOf(contentsId: number | null, innerKey: string, hostname: string, url: string): Promise<AgentAddressClass> {
    const page = contentsId === null ? undefined : this.pages.get(contentsId)
    if (
      page?.inner.has(innerKey) === true ||
      this.unattributed.inner.has(innerKey) ||
      this.currentUnattributedRefused().has(innerKey) ||
      this.isKnownInnerHost(hostname)
    ) {
      return 'private'
    }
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
