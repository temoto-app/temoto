/**
 * TODO 1388 (security review of the owner decision 2026-12-11, ARCHITECTURE 7.6.10 13.1 / 13.4): the check **at request time** in the
 * AI's own session (`persist:aios-agent-web`), so a host inside the network is not reached without the person's consent even when the
 * gateway's check before a move judged another address than the one the session connects to.
 *
 * Two modes (TODO 1410 (14) stage 1, owner decision 2026-12-13):
 *  - **proxy** (`deps.viaProxy()` true): the session goes through main's own proxy (`agent-proxy.ts`), which resolves every name itself
 *    and connects only to the address it checked. This gate then resolves nothing: it refuses what is inside by its key alone (an
 *    address literal, `localhost`, a single label, a name found inside during this launch) and leaves every other name to the proxy.
 *    `atHeaders` does nothing (`details.ip` is always the proxy's own address).
 *  - **gate** (a system proxy is set, or the proxy could not be started - stage 1 keeps the earlier gate there): as before,
 *    1. `beforeRequest` (`webRequest.onBeforeRequest`, every request of the session, **and every redirect target before it is
 *       requested**). The host is read by the one function the keys use (`agentRequestPartsOf`, user info ignored); a network scheme
 *       whose host cannot be read is refused. Inside: an address literal the Broker blocks, `localhost`, a single label; a name found
 *       inside during this launch on any port or scheme (`AgentAddressBook.isKnownInnerHost`); **any other name is resolved now**
 *       (`pickAddress` over every answer: one inner answer is enough; a public answer is reused for `PUBLIC_ANSWER_MS`, an inner one is
 *       remembered for the launch). Inside without the person's consent for that exact key, or a name that cannot be resolved now: refused.
 *    2. `atHeaders` (`webRequest.onHeadersReceived`, with `ip` = the address Chromium really connected to, also for a 3xx): a response
 *       from an inner address without the person's consent is cancelled **before its body reaches the page**, and the name is inside
 *       from then on. The limit of this mode (7.6.10 13.1): a name that resolves public for 1. and inside for Chromium's own lookup a
 *       moment later reaches the inner host once (only its response is withheld), and a WebSocket handshake has no address at 2.
 *
 * TODO 1413 (4) (owner decision 2026-12-13): the person's consent to an inner key K counts only for **the page at K itself** (a request
 * whose initiator origin is keyed K) and for **a move of the main frame the browser started** (the AI's navigation, the person's address
 * bar, a reload, history) whose chain began at K or went to K directly. A request of another page to K - a sub-request, a frame, a form,
 * a navigation the page started, a redirect another server chose, a load main made for the page's own `window.open` (`pageChoseLoad`) -
 * is refused even with the consent (the CSRF shape: a public page posting to the person's NAS). Every request let out on a consent
 * marks the key for `INNER_APPROVAL_MS` (`innerApproved`); the proxy connects an inner key only while it is marked.
 *
 * Only a response cancelled at its headers (gate mode: the request **reached** the inner host) is counted as one of the page's inner
 * hosts (`AgentAddressBook.refused`), so the gateway's next look at the page asks the person. A request refused before it left brought
 * nothing back and is only logged (review of bundle E).
 *
 * Name lookups (gate mode) are bounded: at most `MAX_LOOKUPS` at a time, at most `MAX_QUEUED_LOOKUPS` waiting (each for
 * `QUEUE_WAIT_MS`), each lookup at most `LOOKUP_TIMEOUT_MS`, and at most `MAX_NAMES_PER_PAGE` names per page - **counted again when a move
 * the AI or the person started commits** (TODO 1413 (5); never for a navigation the page started itself), not for the tab's whole life. Past any of them the request is refused (not counted).
 *
 * Neither electron nor the network is touched here: `register.ts` wires the hooks and passes the consent list and the resolver; tests
 * pass fakes.
 */
import { isThisMacAddress, normalAddress } from './agent-upstream.js'
import { isIP } from 'node:net'
import { isBlockedAddress, NetDenied, pickAddress } from '../capability/net-policy.js'
import { agentRequestPartsOf, innerAgentHostKeyOfParts, isExactAgentHost, isInnerAgentHostKey, type AgentHostParts } from './agent-hosts.js'
import type { AgentAddressBook } from './agent-address.js'

/** How long a public answer of the resolver is reused for the same name (a page asks for one host many times in a burst). */
export const PUBLIC_ANSWER_MS = 5_000
/** How many public answers are kept (past it the oldest is dropped: it is only resolved again). */
export const MAX_PUBLIC_ANSWERS = 1024
/** Lookups running at once. */
export const MAX_LOOKUPS = 3
/** Lookups waiting for a slot; one more is refused at once. */
export const MAX_QUEUED_LOOKUPS = 64
/** How long a lookup waits for a slot before its request is refused. */
export const QUEUE_WAIT_MS = 2_000
/** How long one lookup may take before its request is refused. */
export const LOOKUP_TIMEOUT_MS = 3_000
/** Distinct names one page may have looked up; past it the page's requests to new names are refused. */
export const MAX_NAMES_PER_PAGE = 256
/** One refusal line per host and stage at most this often (the rest are counted into the next line). Also the service workers' window. */
export const REFUSAL_LOG_MS = 60_000
/** TODO 1413 (4): how long a request let out on an inner consent lets the proxy connect that key (`innerApproved`). */
export const INNER_APPROVAL_MS = 10_000
/**
 * Marks kept per page. Security review: one more never pushes a mark out (its load would then read as the AI's move); the page is
 * marked as overflowed instead, and from then on none of its browser-started loads uses a consent until it goes away (the closed side).
 */
export const MAX_PAGE_CHOSEN = 16
/**
 * Review 2: main-frame URLs another site chose, remembered per page (`chosenHistory`). Past it the page's browser-started loads are
 * opaque until it goes away (nothing is dropped into "the AI's move").
 */
export const MAX_CHOSEN_HISTORY = 256
/** Request chains remembered, of every request (a redirect hop is judged by the hop before it); past it the oldest is dropped. */
export const MAX_CHAINS = 4096

/** Why a request was refused (for the log only). */
export type RefusalReason = 'inside' | 'unresolved' | 'busy' | 'too-many-names' | 'unreadable' | 'other-page' | 'no-proxy'

export interface AgentRequestGateDeps {
  readonly book: AgentAddressBook
  /** Whether the person consented to the inner key (`AgentHostConsents.has(key, 'read')`; false when shutting down or not wired yet). */
  allowed(key: string): boolean
  /** Every address of `hostname` (the real one is `dns.lookup` with all). Throws when it cannot be resolved. */
  resolve(hostname: string): Promise<readonly { readonly address: string; readonly family: number }[]>
  /** The clock (tests pass a fake). */
  now?(): number
  /** Timers (tests pass fakes; the real ones are `setTimeout` / `clearTimeout`). */
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
  /** A refusal to log, thinned to one per host and stage per `REFUSAL_LOG_MS` (`more` = how many were not logged since). */
  logRefusal?(entry: { readonly host: string; readonly stage: 'request' | 'response'; readonly reason: RefusalReason; readonly more: number }): void
  /** TODO 1410 (14): whether the session goes through main's own proxy now (it resolves and decides; this gate resolves nothing). */
  viaProxy?(): boolean
  /** TODO 1427 (1): main's proxy could not be set up: every request to a host is refused (the closed side). */
  unavailable?(): boolean
  /** Review A-1: this Mac's own interface addresses (a literal of one is inside, as main's proxy judges it). Absent: none. */
  localAddresses?(): readonly string[]
}

/** One request of the AI's session as the hooks see it. `contentsId`: the page's `webContents` (null for a service worker's request). */
export interface AgentRequestFacts {
  readonly contentsId: number | null
  readonly url: string
  /** electron's `details.id`: the same for every redirect hop of one request (measured, wave121 bundle A). */
  readonly requestId?: number
  /** The request loads a main frame (`resourceType === 'mainFrame'`). */
  readonly mainFrame?: boolean
  /** electron's `details.initiatorOrigin`: the origin that issued it (`'null'` if opaque); absent when the browser started it. */
  readonly initiatorOrigin?: string
}

export interface AgentResponseFacts extends AgentRequestFacts {
  /** The address Chromium connected to (`details.ip`; absent for a WebSocket handshake). */
  readonly ip: string | undefined
  readonly mainFrame: boolean
}

/** The effective initiator of a request: an origin (`'null'` when opaque or unknown), or `browser` for a move the browser started. */
type Initiator = { readonly kind: 'browser' } | { readonly kind: 'origin'; readonly origin: string }

const OPAQUE: Initiator = { kind: 'origin', origin: 'null' }

/** A URL as the marks compare it (`URL`'s canonical form, without the fragment Chromium does not request). */
function comparableUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    return parsed.href
  } catch {
    return url
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return 'null'
  }
}

/** The inner key an origin stands for (`http://10.0.0.5` -> `10.0.0.5:80`, `https://nas.example` -> `nas.example:443`); null when none. */
function originKey(origin: string): string | null {
  const parts = agentRequestPartsOf(`${origin}/`)
  return parts === null ? null : innerAgentHostKeyOfParts(parts)
}

type Place = 'inside' | 'public' | 'unknown' | 'busy'

const NETWORK_SCHEMES = /^\s*(https?|wss?):/i

function bareAddress(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
}

/** An address-like host (`isExactAgentHost`) that is inside: an inner address literal, `localhost` (and `*.localhost`), a single label. */
function exactHostInside(hostname: string): boolean {
  const bare = bareAddress(hostname)
  return isIP(bare) !== 0 ? isBlockedAddress(bare) : true
}

/** The host for the log (never the path or the query). */
function hostForLog(url: string, hostname: string | null): string {
  if (hostname !== null) return hostname
  const scheme = /^\s*([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]
  return scheme === undefined ? 'unknown' : `${scheme.toLowerCase()}: (unreadable host)`
}

export class AgentRequestGate {
  private readonly publicAnswers = new Map<string, number>()
  private readonly lookups = new Map<string, Promise<Place>>()
  private running = 0
  private readonly waiting: (() => void)[] = []
  private readonly namesOf = new Map<number | null, { readonly names: Set<string>; readonly since: number }>()
  private readonly logged = new Map<string, { readonly at: number; more: number }>()
  /** TODO 1413 (4): inner keys a request was let out to on the person's consent, until when (`innerApproved`). */
  private readonly approved = new Map<string, number>()
  /** Request chains (`requestId` -> the origin of its latest hop), so a redirect hop is judged by the server that chose it. */
  private readonly chains = new Map<number, string>()
  /** The highest `requestId` dropped from `chains`: a hop of such a chain cannot be judged any more (the closed side). */
  private evictedUpTo = -1
  /** TODO 1413 (4): pages whose next browser-started main-frame load is one main made for the page itself (`pageChoseLoad`). */
  /** TODO 1413 (5): pages with a move the AI or the person started, let out and not committed yet. */
  private readonly movesPending = new Set<number>()
  /**
   * Security review: a mark is never turned into "the AI's move" by time - it is used up only by the load of its own URL, or cleared when
   * the page goes away (`forget`); while one waits, no other browser-started load of the page uses a consent.
   */
  private readonly pageChosen = new Map<number, { readonly origin: string; readonly url: string }[]>()
  /** Pages that chose more loads than `MAX_PAGE_CHOSEN` at once: their browser-started loads are opaque until the page goes away. */
  private readonly pageChosenOverflow = new Set<number>()
  /**
   * Review 2 (a)(c): main-frame URLs of page `contentsId` that another site chose (a page's link or `window.open`, a server's redirect), with
   * the origin that chose each. Its history entry (an error page if refused) is reloaded, or gone back / forward to, without an initiator
   * (Electron 44.4.3, measured - also the page's own `history.back()`), so such a load is judged as that origin's again, not as a move.
   */
  private readonly chosenHistory = new Map<number, Map<string, string>>()
  private readonly chosenHistoryOverflow = new Set<number>()
  /** Review 2: the URL main is about to load for the AI or the person, per page (`browserChoseLoad`). */
  private readonly browserChosen = new Map<number, string>()

  constructor(private readonly deps: AgentRequestGateDeps) {}

  /** Review A-1: an address literal of this Mac's own (an interface's public address, read now). */
  private isThisMacLiteral(hostname: string): boolean {
    const bare = bareAddress(hostname)
    if (isIP(bare) === 0) return false
    let local: readonly string[] = []
    try {
      local = this.deps.localAddresses?.() ?? []
    } catch {
      local = []
    }
    return isThisMacAddress(bare, new Set(local.map((address) => normalAddress(address.replace(/%.*$/, '')))))
  }

  private viaProxy(): boolean {
    return this.deps.viaProxy?.() === true
  }

  /**
   * TODO 1413 (4): main is about to load `url`, chosen by the page `contentsId` at `openerUrl` (the opener's own document - its
   * `window.open` / `target=_blank`, which `WebViewHost` loads in the same view with `loadURL`, so the request carries no initiator). That
   * load is judged as a request of the opener, not as a move of the AI or the person. Every mark is kept (a list per page) and is used up
   * only by the load of its own URL (security review: one mark per page could be overwritten, or lapse into "the AI's move").
   */
  pageChoseLoad(contentsId: number, openerUrl: string, url: string): void {
    const marks = this.pageChosen.get(contentsId) ?? []
    if (marks.length >= MAX_PAGE_CHOSEN) {
      this.pageChosenOverflow.add(contentsId)
      this.pageChosen.set(contentsId, marks)
      return
    }
    marks.push({ origin: originOf(openerUrl), url: comparableUrl(url) })
    this.pageChosen.set(contentsId, marks)
  }

  /**
   * The opener of a browser-started main-frame load of page `contentsId`: the origin of the mark of `url` (used up); opaque while any other
   * mark of the page waits (the load cannot be told apart from the page's); null (the AI's or the person's move) when none waits.
   */
  private chosenOpener(contentsId: number | null, url: string): Initiator | null {
    if (contentsId === null) return null
    const marks = this.pageChosen.get(contentsId) ?? []
    if (marks.length === 0) {
      this.pageChosen.delete(contentsId)
      return this.pageChosenOverflow.has(contentsId) ? OPAQUE : null
    }
    const target = comparableUrl(url)
    const at = marks.findIndex((mark) => mark.url === target)
    if (at < 0) {
      this.pageChosen.set(contentsId, marks)
      return OPAQUE
    }
    const [mark] = marks.splice(at, 1)
    if (marks.length === 0) this.pageChosen.delete(contentsId)
    else this.pageChosen.set(contentsId, marks)
    return { kind: 'origin', origin: mark!.origin }
  }

  /** TODO 1413 (4): whether a request to the inner key `key` was let out on the person's consent within `INNER_APPROVAL_MS`. */
  innerApproved(key: string): boolean {
    const until = this.approved.get(key)
    if (until === undefined) return false
    if (until > this.now()) return true
    this.approved.delete(key)
    return false
  }

  private approve(key: string): void {
    if (this.approved.size >= MAX_PUBLIC_ANSWERS && !this.approved.has(key)) {
      const oldest = this.approved.keys().next()
      if (oldest.done !== true) this.approved.delete(oldest.value)
    }
    this.approved.delete(key)
    this.approved.set(key, this.now() + INNER_APPROVAL_MS)
  }

  /**
   * Who a request is from, and whether it starts a new move of the page's main frame (a redirect hop does not). Records the chain of
   * every request (review 1); uses up the `pageChoseLoad` mark of a browser-started main-frame load's URL.
   */
  private initiatorOf(facts: AgentRequestFacts): { readonly initiator: Initiator; readonly newMove: boolean } {
    const id = facts.requestId
    const previous = id === undefined ? undefined : this.chains.get(id)
    const firstHop = previous === undefined && (id === undefined || id > this.evictedUpTo)
    // Review 1: the chain of every request (not only the main frame's) is kept, so a redirect hop is judged by who chose it.
    if (id !== undefined) this.noteChain(id, originOf(facts.url))
    const page: Initiator | null = facts.initiatorOrigin !== undefined ? { kind: 'origin', origin: facts.initiatorOrigin } : null
    // A hop of a chain that was dropped from memory: cannot be told (the closed side).
    if (!firstHop && previous === undefined) return { initiator: OPAQUE, newMove: false }
    if (previous !== undefined) {
      // A redirect hop: Chromium keeps the first request's initiator over every hop, but the server of the hop before chose this one.
      // It is the page's own only when both are the same site (a page's <img> or link to another server that redirects back is not).
      const chooser = previous
      if (facts.mainFrame === true) this.rememberChosen(facts.contentsId, facts.url, chooser)
      if (page === null) return { initiator: { kind: 'origin', origin: chooser }, newMove: false }
      const key = page.kind === 'origin' ? originKey(page.origin) : null
      const same = page.kind === 'origin' && (page.origin === chooser || (key !== null && key === originKey(chooser)))
      return { initiator: same ? page : OPAQUE, newMove: false }
    }
    if (page !== null) {
      if (facts.mainFrame === true) this.rememberChosen(facts.contentsId, facts.url, page.origin)
      return { initiator: page, newMove: facts.mainFrame === true }
    }
    if (facts.mainFrame !== true) return { initiator: OPAQUE, newMove: false }
    const opener = this.chosenOpener(facts.contentsId, facts.url)
    if (opener !== null) {
      if (opener !== OPAQUE) this.rememberChosen(facts.contentsId, facts.url, opener.kind === 'origin' ? opener.origin : 'null')
      return { initiator: opener, newMove: true }
    }
    // Review 2: the AI's or the person's own load of this URL (`browserChoseLoad`) is their move even if another site chose it before.
    if (this.takeBrowserChosen(facts.contentsId, facts.url)) return { initiator: { kind: 'browser' }, newMove: true }
    return { initiator: this.chosenBefore(facts.contentsId, facts.url) ?? { kind: 'browser' }, newMove: true }
  }

  /**
   * Review 2: main is about to load `url` in page `contentsId` for the AI or the person (`WebViewHost.load`: the AI's `browserNavigate`,
   * the address field, a restored tab). Only the latest is kept; used up by that URL's next browser-started load.
   */
  browserChoseLoad(contentsId: number, url: string): void {
    this.browserChosen.set(contentsId, comparableUrl(url))
  }

  private takeBrowserChosen(contentsId: number | null, url: string): boolean {
    if (contentsId === null || this.browserChosen.get(contentsId) !== comparableUrl(url)) return false
    this.browserChosen.delete(contentsId)
    return true
  }

  /** Who chose `url` for page `contentsId` before (review 2); opaque past the limit; null when no other site did. */
  private chosenBefore(contentsId: number | null, url: string): Initiator | null {
    if (contentsId === null) return null
    if (this.chosenHistoryOverflow.has(contentsId)) return OPAQUE
    const origin = this.chosenHistory.get(contentsId)?.get(comparableUrl(url))
    return origin === undefined ? null : { kind: 'origin', origin }
  }

  /** Remembers a main-frame URL that a site other than its own (`origin`) chose for page `contentsId` (review 2). */
  private rememberChosen(contentsId: number | null, url: string, origin: string): void {
    if (contentsId === null) return
    const parts = agentRequestPartsOf(url)
    const key = parts === null ? null : innerAgentHostKeyOfParts(parts)
    const chooser = originKey(origin)
    if (chooser !== null && chooser === key) return
    if (this.chosenHistoryOverflow.has(contentsId)) return
    const urls = this.chosenHistory.get(contentsId) ?? new Map<string, string>()
    const at = comparableUrl(url)
    if (!urls.has(at) && urls.size >= MAX_CHOSEN_HISTORY) {
      this.chosenHistory.delete(contentsId)
      this.chosenHistoryOverflow.add(contentsId)
      return
    }
    urls.set(at, origin)
    this.chosenHistory.set(contentsId, urls)
  }

  private noteChain(id: number, origin: string): void {
    this.chains.delete(id)
    if (this.chains.size >= MAX_CHAINS) {
      const oldest = this.chains.keys().next()
      if (oldest.done !== true) {
        this.chains.delete(oldest.value)
        this.evictedUpTo = Math.max(this.evictedUpTo, oldest.value)
      }
    }
    this.chains.set(id, origin)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** True: refuse the request before it is made. Never throws (a rejected check refuses). */
  async beforeRequest(facts: AgentRequestFacts): Promise<boolean> {
    let hostname: string | null = null
    try {
      const parts = agentRequestPartsOf(facts.url)
      if (parts === null) {
        // A network scheme whose host cannot be read (`http://localhost../`): refused (the closed side). Anything else (data:, blob:,
        // the browser's own schemes) reaches no host.
        if (!NETWORK_SCHEMES.test(facts.url)) return false
        this.noteRefusal(facts.url, null, 'request', 'unreadable')
        return true
      }
      hostname = parts.hostname
      if (this.deps.unavailable?.() === true) {
        this.noteRefusal(facts.url, hostname, 'request', 'no-proxy')
        return true
      }
      const { initiator, newMove } = this.initiatorOf(facts)
      // The first request of a move the AI or the person started belongs to the page it opens (counted from its commit), so a page at its
      // limit never holds up the next move.
      const browserMove = newMove && initiator.kind === 'browser'
      const reason = await this.judgeRequest(facts.contentsId, parts, initiator, !browserMove)
      if (reason === null) {
        // TODO 1413 (5): a move the AI or the person started, let out, starts a new page once it commits (`mainFrameCommitted`) - its
        // names are counted again then. Security review: never for a move the page started itself, nor for one that was refused.
        if (browserMove && facts.contentsId !== null) this.movesPending.add(facts.contentsId)
        return false
      }
      this.noteRefusal(facts.url, hostname, 'request', reason)
      return true
    } catch {
      this.noteRefusal(facts.url, hostname, 'request', 'unreadable')
      return true
    }
  }

  /** Null: let the request out; else why it is refused. Nothing is counted for the page (the request brought nothing back). */
  private async judgeRequest(
    contentsId: number | null,
    parts: AgentHostParts,
    initiator: Initiator,
    countable: boolean
  ): Promise<RefusalReason | null> {
    const { hostname } = parts
    // TODO 1413 (4): a consent to an inner key is used only by the page at that key itself and by a move the browser started.
    const key = innerAgentHostKeyOfParts(parts)
    const consented = key !== null && isInnerAgentHostKey(key) && this.deps.allowed(key)
    if (consented) {
      const own = initiator.kind === 'browser' || originKey(initiator.origin) === key
      if (!own) return 'other-page'
      this.approve(key)
    }
    let place: Place
    if (isExactAgentHost(hostname)) place = exactHostInside(hostname) || this.isThisMacLiteral(hostname) ? 'inside' : 'public'
    else if (this.deps.book.isKnownInnerHost(hostname)) place = 'inside'
    else if (countable && !this.countName(contentsId, hostname)) return 'too-many-names'
    // TODO 1410 (14): the proxy resolves the name and connects only to the address it checked (inside needs the same consent there).
    else if (this.viaProxy()) return null
    else place = await this.placeOf(hostname)
    if (place === 'public') return null
    if (place === 'busy') return 'busy'
    if (place === 'unknown') return 'unresolved'
    return consented ? null : 'inside'
  }

  /** Counts a name for its page; false past `MAX_NAMES_PER_PAGE` (a name already counted passes). */
  private countName(contentsId: number | null, hostname: string): boolean {
    const now = this.now()
    let entry = this.namesOf.get(contentsId)
    // The service workers' names (no page) are counted per `REFUSAL_LOG_MS` window, so they cannot close every page for the launch.
    if (entry === undefined || (contentsId === null && now - entry.since >= REFUSAL_LOG_MS)) {
      entry = { names: new Set(), since: now }
      this.namesOf.set(contentsId, entry)
    }
    if (entry.names.has(hostname)) return true
    if (entry.names.size >= MAX_NAMES_PER_PAGE) return false
    entry.names.add(hostname)
    return true
  }

  /**
   * TODO 1413 (5): page `contentsId` committed a main-frame navigation (`did-navigate`). If a move the AI or the person started was let
   * out since, the page is a new one: its names are counted again. A navigation the page started itself counts nothing.
   */
  mainFrameCommitted(contentsId: number): void {
    this.browserChosen.delete(contentsId)
    if (!this.movesPending.delete(contentsId)) return
    this.namesOf.delete(contentsId)
  }

  /**
   * Review 7: page `contentsId` stopped loading, or its main frame failed (`did-stop-loading` / `did-fail-load`). A move let out that has not
   * committed by now never will (204, a download, a redirect refused on the way - measured, Electron 44.4.3: none of them sends
   * `did-navigate`), so it does not start a new page at the page's own next commit. A move that committed was spent before (the commit comes
   * first).
   */
  mainFrameEnded(contentsId: number): void {
    this.movesPending.delete(contentsId)
    this.browserChosen.delete(contentsId)
  }

  /** The page went away (its `webContents` was destroyed). */
  forget(contentsId: number): void {
    this.namesOf.delete(contentsId)
    this.movesPending.delete(contentsId)
    this.pageChosen.delete(contentsId)
    this.pageChosenOverflow.delete(contentsId)
    this.chosenHistory.delete(contentsId)
    this.chosenHistoryOverflow.delete(contentsId)
    this.browserChosen.delete(contentsId)
  }

  /** Resolves a name (one lookup at a time per name; a public answer reused for `PUBLIC_ANSWER_MS`, an inner one remembered). */
  private placeOf(hostname: string): Promise<Place> {
    const until = this.publicAnswers.get(hostname)
    if (until !== undefined && until > this.now()) return Promise.resolve('public')
    const running = this.lookups.get(hostname)
    if (running !== undefined) return running
    const lookup = this.lookupInTurn(hostname).finally(() => this.lookups.delete(hostname))
    this.lookups.set(hostname, lookup)
    return lookup
  }

  /** Waits for one of the `MAX_LOOKUPS` slots (refused when the queue is full or the wait is too long), then looks the name up. */
  private async lookupInTurn(hostname: string): Promise<Place> {
    if (this.running >= MAX_LOOKUPS) {
      if (this.waiting.length >= MAX_QUEUED_LOOKUPS) return 'busy'
      const got = await new Promise<boolean>((resolve) => {
        let timer: unknown = null
        const turn = (): void => {
          if (timer !== null) this.clearTimer(timer)
          resolve(true)
        }
        timer = this.setTimer(() => {
          const at = this.waiting.indexOf(turn)
          if (at >= 0) this.waiting.splice(at, 1)
          resolve(false)
        }, QUEUE_WAIT_MS)
        this.waiting.push(turn)
      })
      if (!got) return 'busy'
    } else this.running += 1
    try {
      return await this.lookupOnce(hostname)
    } finally {
      // The slot passes to the next waiting lookup as it is (the count stays), else it is freed.
      const next = this.waiting.shift()
      if (next !== undefined) next()
      else this.running -= 1
    }
  }

  private setTimer(fn: () => void, ms: number): unknown {
    if (this.deps.setTimer !== undefined) return this.deps.setTimer(fn, ms)
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  }

  private clearTimer(handle: unknown): void {
    if (this.deps.clearTimer !== undefined) this.deps.clearTimer(handle)
    else clearTimeout(handle as ReturnType<typeof setTimeout>)
  }

  private async lookupOnce(hostname: string): Promise<Place> {
    let addresses: readonly { readonly address: string; readonly family: number }[]
    let timer: unknown = null
    try {
      addresses = await Promise.race([
        this.deps.resolve(hostname),
        new Promise<never>((_resolve, reject) => {
          timer = this.setTimer(() => reject(new Error('timeout')), LOOKUP_TIMEOUT_MS)
        })
      ])
    } catch {
      return 'unknown'
    } finally {
      if (timer !== null) this.clearTimer(timer)
    }
    try {
      pickAddress(addresses)
    } catch (error) {
      if (!(error instanceof NetDenied && error.reason === 'private-address')) return 'unknown'
      this.deps.book.noteInnerHost(hostname)
      return 'inside'
    }
    // The name may have been found inside while this lookup ran (a response, another check): that wins.
    if (this.deps.book.isKnownInnerHost(hostname)) return 'inside'
    if (this.publicAnswers.size >= MAX_PUBLIC_ANSWERS) {
      const oldest = this.publicAnswers.keys().next()
      if (oldest.done !== true) this.publicAnswers.delete(oldest.value)
    }
    this.publicAnswers.set(hostname, this.now() + PUBLIC_ANSWER_MS)
    return 'public'
  }

  /** True: cancel the response before its body reaches the page. Never throws (a failed check cancels an inner response). */
  atHeaders(facts: AgentResponseFacts): boolean {
    // TODO 1410 (14): through the proxy `ip` is always the proxy's own address; the proxy decided where it connected.
    if (this.viaProxy()) return false
    const address = typeof facts.ip === 'string' && facts.ip !== '' ? bareAddress(facts.ip) : null
    if (address === null || !isBlockedAddress(address)) return false
    let hostname: string | null = null
    try {
      const parts = agentRequestPartsOf(facts.url)
      const key = parts === null ? null : innerAgentHostKeyOfParts(parts)
      if (parts === null || key === null) {
        // Nothing to key it under: recorded as a response that reached (`unknown` for the page, kept), then cancelled.
        this.deps.book.note(facts.contentsId, facts.url, facts.ip, facts.mainFrame)
        this.noteRefusal(facts.url, parts?.hostname ?? null, 'response', 'unreadable')
        return true
      }
      hostname = parts.hostname
      this.deps.book.noteInnerHost(parts.hostname)
      this.publicAnswers.delete(parts.hostname)
      // TODO 1413 (4): only a consent the request gate just let out for this key (the page itself or the browser's move).
      if (isInnerAgentHostKey(key) && this.deps.allowed(key) && this.innerApproved(key)) {
        // Let through: recorded as a response that reached the page (`onResponseStarted` records it too).
        this.deps.book.note(facts.contentsId, facts.url, facts.ip, facts.mainFrame)
        return false
      }
      // It reached the inner host but its response is withheld: counted as a cancelled one for the page, so the gateway asks
      // before anything of the page is read (`onResponseStarted` does not come for a cancelled response).
      this.deps.book.refused(facts.contentsId, key)
      this.noteRefusal(facts.url, hostname, 'response', 'inside')
      return true
    } catch {
      this.noteRefusal(facts.url, hostname, 'response', 'unreadable')
      return true
    }
  }

  /** Logs a refusal, at most once per host and stage per `REFUSAL_LOG_MS` (the others are counted into `more` of the next line). */
  private noteRefusal(url: string, hostname: string | null, stage: 'request' | 'response', reason: RefusalReason): void {
    if (this.deps.logRefusal === undefined) return
    const host = hostForLog(url, hostname)
    const key = `${stage} ${host}`
    const now = this.now()
    const seen = this.logged.get(key)
    if (seen !== undefined && now - seen.at < REFUSAL_LOG_MS) {
      seen.more += 1
      return
    }
    if (this.logged.size >= MAX_PUBLIC_ANSWERS) this.logged.clear()
    this.logged.set(key, { at: now, more: 0 })
    this.deps.logRefusal({ host, stage, reason, more: seen?.more ?? 0 })
  }
}
