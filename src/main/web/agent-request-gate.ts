/**
 * TODO 1388 (security review of the owner decision 2026-12-11, ARCHITECTURE 7.6.10 13.1): the check **at request time** in the AI's own
 * session (`persist:aios-agent-web`), so a host inside the network is not reached without the person's consent even when the gateway's
 * check before a move judged another address than the one Chromium connects to.
 *
 * The gateway asks before a move (`siteOf`: the name resolved now) and after it (`after`: the responses the page received). Between the
 * two, Chromium resolves the name again and follows redirects and the page's own sub-requests on its own. Two hooks of the session close
 * that gap (spike in `docs/notes/wave119.md`, bundle E, Electron 44.4.3):
 *
 *  1. `beforeRequest` (`webRequest.onBeforeRequest`, every request of the session: main frame, sub frame, sub-resource, `fetch`, a
 *     WebSocket handshake, a service worker's request, **and every redirect target before it is requested**). The host is read by the
 *     one function the keys use (`agentRequestPartsOf`, user info ignored); a network scheme whose host cannot be read is refused.
 *     Inside: an address literal the Broker blocks, `localhost`, a single label; a name found inside during this launch on any port or
 *     scheme (`AgentAddressBook.isKnownInnerHost`); **any other name is resolved now** (`pickAddress` over every answer: one inner
 *     answer is enough; a public answer is reused for `PUBLIC_ANSWER_MS`, an inner one is remembered for the launch). Inside without the
 *     person's consent for that exact key, or a name that cannot be resolved now: refused - the request never leaves.
 *  2. `atHeaders` (`webRequest.onHeadersReceived`, with `ip` = the address Chromium really connected to, also for a 3xx): a response
 *     from an inner address without the person's consent is cancelled **before its body reaches the page** (the page sees a failed
 *     request; the main frame shows an error), and the name is inside from then on (so its next request is refused by 1.).
 *
 * The limit (not closed, 7.6.10 13.1): a name that resolves public for this check and inside for Chromium's own lookup a moment later
 * (DNS rebinding timed between the two lookups, or a resolver that answers Chromium differently) is caught only by 2. - that one request
 * has reached the inner host (a GET or a form POST with its side effects); only its response is withheld. A WebSocket handshake has no
 * address at 2., so such a WebSocket stays open (the page's own script can talk to it; the gateway refuses to read the page).
 *
 * Only a response cancelled at its headers (the request **reached** the inner host) is counted as one of the page's inner hosts
 * (`AgentAddressBook.refused`), so the gateway's next look at the page asks the person (the same card, even in a fully delegated
 * conversation). A request refused before it left brought nothing back and is only logged (review of bundle E: counting it would let a
 * page that probes local ports push the person toward allowing, and a service worker's probes close every AI page).
 *
 * Name lookups are bounded (review of bundle E): at most `MAX_LOOKUPS` at a time (they share libuv's thread pool with main's file
 * reads), at most `MAX_QUEUED_LOOKUPS` waiting (each for `QUEUE_WAIT_MS`), each lookup at most `LOOKUP_TIMEOUT_MS`, and at most
 * `MAX_NAMES_PER_PAGE` names looked up per page. Past any of them the request is refused (not counted).
 *
 * Neither electron nor the network is touched here: `register.ts` wires the hooks and passes the consent list and the resolver; tests
 * pass fakes.
 */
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

/** Why a request was refused (for the log only). */
export type RefusalReason = 'inside' | 'unresolved' | 'busy' | 'too-many-names' | 'unreadable'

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
}

/** One request of the AI's session as the hooks see it. `contentsId`: the page's `webContents` (null for a service worker's request). */
export interface AgentRequestFacts {
  readonly contentsId: number | null
  readonly url: string
}

export interface AgentResponseFacts extends AgentRequestFacts {
  /** The address Chromium connected to (`details.ip`; absent for a WebSocket handshake). */
  readonly ip: string | undefined
  readonly mainFrame: boolean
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

  constructor(private readonly deps: AgentRequestGateDeps) {}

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
      const reason = await this.judgeRequest(facts.contentsId, parts)
      if (reason === null) return false
      this.noteRefusal(facts.url, hostname, 'request', reason)
      return true
    } catch {
      this.noteRefusal(facts.url, hostname, 'request', 'unreadable')
      return true
    }
  }

  /** Null: let the request out; else why it is refused. Nothing is counted for the page (the request brought nothing back). */
  private async judgeRequest(contentsId: number | null, parts: AgentHostParts): Promise<RefusalReason | null> {
    const { hostname } = parts
    let place: Place
    if (isExactAgentHost(hostname)) place = exactHostInside(hostname) ? 'inside' : 'public'
    else if (this.deps.book.isKnownInnerHost(hostname)) place = 'inside'
    else if (!this.countName(contentsId, hostname)) return 'too-many-names'
    else place = await this.placeOf(hostname)
    if (place === 'public') return null
    if (place === 'busy') return 'busy'
    if (place === 'unknown') return 'unresolved'
    const key = innerAgentHostKeyOfParts(parts)
    if (key !== null && isInnerAgentHostKey(key) && this.deps.allowed(key)) return null
    return 'inside'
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

  /** The page went away (its `webContents` was destroyed). */
  forget(contentsId: number): void {
    this.namesOf.delete(contentsId)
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
      if (isInnerAgentHostKey(key) && this.deps.allowed(key)) {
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
