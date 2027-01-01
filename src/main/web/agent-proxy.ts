/**
 * TODO 1410 (14) stage 1 (owner decision 2026-12-13, ARCHITECTURE 7.6.10 13.4): the loopback HTTP proxy the AI's own session
 * (`persist:aios-agent-web`) is put behind, so **one lookup decides and connects**: the proxy resolves a name itself, judges every answer
 * with the Broker's one decision (`isBlockedAddress`; one inner answer makes the name inner), and connects to **the very address it
 * checked**. Chromium never resolves a name of the AI's session, so a name that answers public to the check and inside to a second
 * lookup (DNS rebinding) cannot reach an inner host - for a frame, a sub-resource, `fetch`, a form, a redirect target, a WebSocket, a
 * worker, a service worker and a service that does not speak HTTP alike (spike 46, notes wave120 bundle C).
 *
 *  - `CONNECT host:port` (https, wss, and plain ws) opens a tunnel: TLS stays end to end (nothing is decrypted or re-signed).
 *  - An absolute-form plain `http:` request is forwarded on a fresh connection per request (`keepAlive: false` agent with the socket
 *    handed in: a pooled socket must never carry a request to another, unchecked address).
 *  - Basic proxy authentication with a random token per launch (`register.ts` answers electron's `login` for this port only), so
 *    another process or page on this Mac cannot use the port. A request without it gets 407.
 *  - Inside: an address literal the Broker blocks, an address-like host (`localhost`, a single label - `isExactAgentHost`), and a name
 *    with an inner answer. Refused unless `allowInner` says the person consented to that key and the request gate let a request to it
 *    out just now (`AgentRequestGate.innerApproved`, TODO 1413 (4): only that page itself and the AI's own move use a consent).
 *  - Bounded: lookups (`MAX_LOOKUPS` at a time, `MAX_QUEUED_LOOKUPS` waiting for `QUEUE_WAIT_MS`, each `LOOKUP_TIMEOUT_MS`; a public
 *    answer is reused for `PUBLIC_ANSWER_MS` - it is the address connected to, so reuse checks nothing twice), open connections
 *    (`MAX_PROXY_CONNECTIONS`), connect time (`CONNECT_TIMEOUT_MS`). Past any of them the request is refused (the closed side).
 *  - `close()` refuses everything new, destroys every open socket and resolves once the server is closed (12.9).
 *  - Stage 2 (TODO 1410 (14), owner decision 2026-12-15, ARCHITECTURE 7.6.10 13.5): where to connect is asked of the system's proxy
 *    settings per request (`upstreamOf`, a PAC script evaluated by Chromium). `DIRECT` connects the checked address itself; an upstream
 *    proxy is asked for a tunnel to **the checked address** (`agent-upstream.ts`, `by-ip`), never for the name. A loopback address always
 *    goes direct (as Chromium's own implicit bypass). The upstream's own `host:port` is never a destination of the AI's pages, even with
 *    a consent (`upstream`). A rule that cannot be resolved or used refuses the request (`no-route`); an upstream that says no refuses
 *    it (`upstream-refused`).
 *
 * Neither electron nor the database is touched here: `register.ts` passes the consent check, the resolver and the log; tests pass fakes
 * and a fake `dial`.
 */
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as netConnect, isIP, type Socket } from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { isBlockedAddress } from '../capability/net-policy.js'
import { agentRequestPartsOf, isExactAgentHost } from './agent-hosts.js'
import { isThisMacAddress, MAX_ROUTES, normalAddress, openUpstreamTunnel, parseUpstreamRule, type UpstreamRoute } from './agent-upstream.js'

export { isLoopbackAddress, isThisMacAddress } from './agent-upstream.js'
import { LOOKUP_TIMEOUT_MS, MAX_LOOKUPS, MAX_QUEUED_LOOKUPS, PUBLIC_ANSWER_MS, QUEUE_WAIT_MS, REFUSAL_LOG_MS } from './agent-request-gate.js'

/** The user name of the proxy's Basic authentication (the password is the per-launch token). */
export const AGENT_PROXY_USER = 'aios'
/** Open connections through the proxy (tunnels and plain requests in flight); one more is refused. */
export const MAX_PROXY_CONNECTIONS = 256
/** How long one connect to a checked address may take (each address of a name is tried in turn, at most `MAX_DIAL_ADDRESSES`). */
export const CONNECT_TIMEOUT_MS = 10_000
/** Addresses of one name tried in turn when a connect fails (an unreachable IPv6 answer before an IPv4 one). */
export const MAX_DIAL_ADDRESSES = 4
/** How many `host:port` -> connected address records are kept (`addressOf`); past it no new one is kept (`recordsOverflowed`). */
export const MAX_PROXY_RECORDS = 4096
/** Public answers kept for reuse; past it the oldest is dropped (it is only resolved again). */
const MAX_PUBLIC_ANSWERS = 1024
/** Connect attempts for one request at most (addresses x the rule's entries), each up to `CONNECT_TIMEOUT_MS`. */
export const MAX_DIAL_ATTEMPTS = 6
/** How long a resolved rule of the system's proxy settings is reused for the same scheme, host and port. */
export const ROUTE_REUSE_MS = 5_000
/** How long an upstream name's addresses are reused for matching destinations against it (review A-5). */
export const UPSTREAM_NAME_REUSE_MS = 5_000
/** How old a system's list of upstreams may be for a decision on an inner destination (security review 5). */
export const INNER_SYSTEM_FRESH_MS = 1_000
/** How long the system's list of upstreams (`systemEndpoints`) is reused before it is read again. */
export const SYSTEM_ENDPOINTS_MS = 30_000
/** Rules kept for reuse; past it the oldest is dropped (it is only asked again). */
const MAX_ROUTE_ANSWERS = 1024
/**
 * Upstream endpoints (`address:port`) remembered as never-destinations. Past it no more are added and every request is refused
 * (`upstream`): an endpoint forgotten would become a destination again.
 */
export const MAX_UPSTREAM_ENDPOINTS = 256

/** Why the proxy refused a request (for the log and the tests). */
export type AgentProxyRefusal =
  | 'auth'
  | 'malformed'
  | 'inside'
  | 'unresolved'
  | 'busy'
  | 'unreachable'
  | 'closed'
  | 'upstream'
  | 'no-route'
  | 'upstream-refused'
  | 'upstream-unknown'
  | 'not-requested'

/** A target as the proxy reads it: the canonical host (`agentRequestPartsOf`: lowercase, no trailing dot, IPv6 in brackets) and port. */
export interface AgentProxyTarget {
  readonly hostname: string
  readonly port: number
}

export interface AgentProxyDeps {
  /** The token of the Basic authentication (random per launch). */
  readonly token: string
  /** Every address of `hostname` (the real one is `dns.lookup` with all). Throws when it cannot be resolved. */
  resolve(hostname: string): Promise<readonly { readonly address: string; readonly family: number }[]>
  /**
   * Whether an inner target may be connected: true when one of `keys` (the consent keys the target can stand for, `agentProxyConsentKeys`)
   * has the person's consent and the request gate let a request to it out just now. False when shutting down.
   */
  allowInner(keys: readonly string[]): boolean
  /**
   * TODO 1575: whether the session let a request to this target out just now. Absent: not asked (the AI's tabs). A connection nobody requested
   * (WebRTC over TCP, a preconnect) is refused (`not-requested`).
   */
  requested?(target: AgentProxyTarget): boolean
  /** A name answered from inside the network (the address book remembers it for the launch). */
  onInnerName?(hostname: string): void
  /** Connects to a checked address (tests pass a fake that maps made-up addresses to local fixtures). */
  dial?(address: string, port: number): Socket
  /**
   * Stage 2: the system's proxy rule for `url` (`scheme://host[:port]/`, the name as the page wrote it), as Chromium resolves it
   * (`PROXY host:port; DIRECT`, a PAC script evaluated). Absent: every request goes direct. Throws or times out: the request is refused.
   */
  upstreamOf?(url: string): Promise<string>
  /**
   * This Mac's own interface addresses (the real one reads `os.networkInterfaces`): another name of this Mac, like loopback and the
   * unspecified addresses (security review 2). Absent: none besides those.
   */
  localAddresses?(): readonly string[]
  /**
   * Security review 1: every upstream the system's settings name (the real one reads `scutil --proxy`, `src/main/os/system-proxy.ts`),
   * so none has to appear in a resolved rule first. `complete: false` (a PAC script or discovery is on, the read failed): an upstream
   * may be missing, so every inner destination is refused (`upstream-unknown`). Absent: nothing beyond the rules (tests of stage 1).
   */
  systemEndpoints?(): Promise<{ readonly complete: boolean; readonly endpoints: readonly { readonly host: string; readonly port: number }[] }>
  /** Connects to an upstream proxy (tests pass a fake; the real one is `net.connect`). */
  dialUpstream?(host: string, port: number): Socket
  /** A refusal to log, thinned to one per host and reason per `REFUSAL_LOG_MS` (`more` = how many were not logged since). */
  logRefusal?(entry: { readonly host: string; readonly reason: AgentProxyRefusal; readonly more: number }): void
  now?(): number
}

type Lookup = { readonly ok: true; readonly addresses: readonly string[] } | { readonly ok: false; readonly reason: 'unresolved' | 'busy' }

type Decision =
  | { readonly ok: true; readonly addresses: readonly string[]; readonly inner: boolean; readonly local: ReadonlySet<string> }
  | { readonly ok: false; readonly reason: AgentProxyRefusal }

function bare(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/**
 * The host of an upstream as compared (review low 3): an address in any form the URL parser reads as one (`127.1`, `0x7f.1`) becomes
 * that address, normalized; a name stays a lowercase name.
 */
function endpointHostOf(host: string): string {
  const raw = bare(host).toLowerCase()
  if (isIP(raw) !== 0) return normalAddress(raw)
  try {
    const parsed = bare(new URL(`http://${raw}/`).hostname)
    return isIP(parsed) !== 0 ? normalAddress(parsed) : raw
  } catch {
    return raw
  }
}

/** The URL the system's rule is asked for (`scheme://host[:port]/`): the name as the page wrote it, never a path. */
export function routeUrlOf(target: AgentProxyTarget, scheme: 'http' | 'https'): string {
  const fallback = scheme === 'https' ? 443 : 80
  return `${scheme}://${target.hostname}${target.port === fallback ? '' : `:${target.port}`}/`
}

/** The target of a `CONNECT` authority (`host:port`, the port required). Null for anything else. */
export function agentProxyConnectTarget(authority: string | undefined): AgentProxyTarget | null {
  if (typeof authority !== 'string' || !/^[^\s/?#@\\]+:\d{1,5}$/.test(authority)) return null
  const parts = agentRequestPartsOf(`http://${authority}/`)
  if (parts === null) return null
  const port = parts.port === '' ? 80 : Number(parts.port)
  return port > 0 && port <= 65_535 ? { hostname: parts.hostname, port } : null
}

/** The target of an absolute-form plain request (`http:` only). Null for anything else. */
export function agentProxyPlainTarget(
  url: string | undefined
): { readonly target: AgentProxyTarget; readonly path: string; readonly host: string } | null {
  if (typeof url !== 'string' || !/^http:\/\//i.test(url)) return null
  const parts = agentRequestPartsOf(url)
  if (parts === null) return null
  let path: string
  let host: string
  try {
    const parsed = new URL(url)
    path = `${parsed.pathname}${parsed.search}`
    host = parsed.host
  } catch {
    return null
  }
  return { target: { hostname: parts.hostname, port: parts.port === '' ? 80 : Number(parts.port) }, path, host }
}

/**
 * The consent keys a target can stand for (`AgentHostConsents` keys): its host with its port (`10.0.0.5:443`, `nas.example:80`).
 * TODO 1413 (7): every exact or inner key writes its port, including the scheme's default, so a tunnel's target names one key.
 */
export function agentProxyConsentKeys(target: AgentProxyTarget): readonly string[] {
  return [`${target.hostname}:${target.port}`]
}

/** Headers that belong to one hop only (never forwarded either way), plus the ones named in `Connection`. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

function forwardedHeaders(raw: readonly string[], drop: readonly string[] = []): string[] {
  const named = new Set<string>()
  for (let at = 0; at + 1 < raw.length; at += 2) {
    if (raw[at]!.toLowerCase() === 'connection') for (const token of raw[at + 1]!.split(',')) named.add(token.trim().toLowerCase())
  }
  const out: string[] = []
  for (let at = 0; at + 1 < raw.length; at += 2) {
    const name = raw[at]!.toLowerCase()
    if (HOP_BY_HOP.has(name) || named.has(name) || drop.includes(name)) continue
    out.push(raw[at]!, raw[at + 1]!)
  }
  return out
}

export class AgentProxy {
  private readonly server: Server
  private readonly sockets = new Set<Duplex>()
  private readonly records = new Map<string, string>()
  private recordsFull = false
  /** Review A-4: name:port keys connected both inside and outside (no single address: `addressUncertain`). Never dropped. */
  private readonly mixed = new Set<string>()
  private readonly upstreamNames = new Map<string, { readonly until: number; readonly addresses: readonly string[] }>()
  private readonly publicAnswers = new Map<string, { readonly until: number; readonly addresses: readonly string[] }>()
  private readonly lookups = new Map<string, Promise<Lookup>>()
  private readonly waiting: (() => void)[] = []
  private readonly logged = new Map<string, { readonly at: number; more: number }>()
  private readonly routes = new Map<string, { readonly until: number; readonly rule: string }>()
  private readonly routeLookups = new Map<string, Promise<string>>()
  /** Upstream proxies and main's own port (`address:port`, `name:port`): never a destination (`upstream`). */
  private readonly endpoints = new Set<string>()
  private endpointsOverflow = false
  /**
   * Review mid 1: public addresses an upstream's name was connected at (`remoteAddress`), kept apart from `endpoints` (a round-robin
   * name would otherwise fill it and refuse everything), newest `MAX_UPSTREAM_ENDPOINTS`. This Mac's and inner ones go to `endpoints`.
   */
  private readonly learned = new Set<string>()
  /** Ports of upstreams whose connected addresses did not fit in `learned`: every destination on them is refused. */
  private readonly learnedOverflowPorts = new Set<number>()
  private system: { readonly readAt: number; readonly complete: boolean } | null = null
  private systemReading: { readonly generation: number; readonly promise: Promise<boolean> } | null = null
  /** The `host:port` entries of the system's list as last read (normalized), to see a rule naming an upstream the list lacks. */
  private systemListed = new Set<string>()
  /** Bumped when the list is found stale: a read started before is not kept as fresh. */
  private systemGeneration = 0
  private readonly expected: Buffer
  private running = 0
  private open = 0
  private closed = false
  private closing: Promise<void> | null = null
  /** Counts for the tests and the log (never a host or a path). */
  readonly stats = { tunnels: 0, plain: 0, refused: 0, upstream: 0 }

  constructor(private readonly deps: AgentProxyDeps) {
    this.expected = Buffer.from(`Basic ${Buffer.from(`${AGENT_PROXY_USER}:${deps.token}`).toString('base64')}`)
    this.server = createServer((req, res) => void this.onPlain(req, res))
    this.server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.onConnect(req, socket, head))
    this.server.on('upgrade', (_req: IncomingMessage, socket: Duplex) => {
      // Chromium sends a WebSocket through a proxy as CONNECT; an upgrade on a plain request is not ours to carry.
      socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    })
    this.server.on('clientError', (_error, socket: Duplex) => socket.destroy())
    this.server.on('connection', (socket: Socket) => this.track(socket))
  }

  /** Starts listening on `127.0.0.1` (a free port); resolves with the port. */
  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject)
        const address = this.server.address()
        if (address === null || typeof address === 'string') reject(new Error('no port'))
        else {
          // A page asking main's proxy to connect to itself would only loop: never a destination.
          for (const host of ['127.0.0.1', '::1', 'localhost']) this.noteEndpoint(host, address.port)
          resolve(address.port)
        }
      })
    })
  }

  /**
   * The address the proxy last connected `host:port` to (`hostname` canonical as `agentRequestPartsOf` reads it; an address literal is
   * itself). Null when it has not connected there (or the record was dropped). `register.ts` gives it to the address book in place of
   * Chromium's `details.ip`, which is always the proxy's own address.
   */
  addressOf(hostname: string, port: number): string | null {
    if (isIP(bare(hostname)) !== 0) return bare(hostname)
    if (this.mixed.has(`${hostname}:${port}`)) return null
    return this.records.get(`${hostname}:${port}`) ?? null
  }

  /**
   * Whether a response of `host:port` may have come from an address the proxy cannot name: the name was connected both inside and
   * outside within the launch (review A-4), or it was not recorded past the limit. The caller marks the page `unknown`.
   */
  addressUncertain(hostname: string, port: number): boolean {
    if (isIP(bare(hostname)) !== 0) return false
    const key = `${hostname}:${port}`
    return this.mixed.has(key) || (this.recordsFull && !this.records.has(key))
  }

  /**
   * Stage 2: asks the system's settings for the rules of `urls` (the start-up probes) so their upstreams are known as never-destinations
   * before the first page asks. Bounded by the rule's timeout; a failure reads as '' (each request asks again, and refuses when it
   * cannot be answered). Resolves with the rules in order (for the start-up log).
   */
  async learnUpstreams(urls: readonly string[]): Promise<readonly string[]> {
    await this.systemComplete()
    const rules: string[] = []
    for (const url of urls) rules.push(await this.routeOf(url).catch(() => ''))
    return rules
  }

  /** Refuses everything new, destroys every open connection and resolves once the server is closed. Idempotent. */
  close(): Promise<void> {
    if (this.closing !== null) return this.closing
    this.closed = true
    for (const turn of this.waiting.splice(0)) turn()
    this.closing = new Promise<void>((resolve) => {
      this.server.close(() => resolve())
      for (const socket of this.sockets) socket.destroy()
      this.sockets.clear()
    })
    return this.closing
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private track(socket: Duplex): void {
    if (this.closed) {
      socket.destroy()
      return
    }
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }

  private authorized(req: IncomingMessage): boolean {
    const got = Buffer.from(String(req.headers['proxy-authorization'] ?? ''))
    return got.length === this.expected.length && timingSafeEqual(got, this.expected)
  }

  private async onConnect(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    client.on('error', () => client.destroy())
    if (!this.authorized(req)) {
      client.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="${AGENT_PROXY_USER}"\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    const target = agentProxyConnectTarget(req.url)
    if (target === null) {
      this.refuse(null, 'malformed')
      client.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    const upstream = await this.connectChecked(target, 'https')
    if (typeof upstream === 'string') {
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      return
    }
    if (this.closed || client.destroyed) {
      upstream.destroy()
      client.destroy()
      this.release()
      return
    }
    this.stats.tunnels += 1
    this.track(upstream)
    let released = false
    const end = (): void => {
      if (!released) {
        released = true
        this.release()
      }
      client.destroy()
      upstream.destroy()
    }
    upstream.on('error', end)
    upstream.once('close', end)
    client.once('close', end)
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    client.pipe(upstream)
    upstream.pipe(client)
  }

  private async onPlain(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      res.writeHead(407, { 'Proxy-Authenticate': `Basic realm="${AGENT_PROXY_USER}"`, 'Content-Length': '0' })
      res.end()
      return
    }
    const plain = agentProxyPlainTarget(req.url)
    if (plain === null) {
      this.refuse(null, 'malformed')
      res.writeHead(400, { 'Content-Length': '0', Connection: 'close' })
      res.end()
      return
    }
    // Review 6: a body framed by Transfer-Encoding alone is not passed on (the header is hop-by-hop and dropped, and a GET is not
    // re-chunked: the body would reach the server unframed, as a second request). Chromium sends a length for every body it frames.
    if (req.headers['transfer-encoding'] !== undefined && req.headers['content-length'] === undefined) {
      this.refuse(plain.target, 'malformed')
      res.writeHead(400, { 'Content-Length': '0', Connection: 'close' })
      res.end()
      return
    }
    const upstream = await this.connectChecked(plain.target, 'http')
    if (typeof upstream === 'string') {
      res.writeHead(403, { 'Content-Length': '0', 'Cache-Control': 'no-store', Connection: 'close' })
      res.end()
      return
    }
    if (this.closed || res.destroyed) {
      upstream.destroy()
      this.release()
      res.destroy()
      return
    }
    this.stats.plain += 1
    this.track(upstream)
    let released = false
    const done = (): void => {
      if (released) return
      released = true
      this.release()
      upstream.destroy()
    }
    upstream.once('close', done)
    res.once('close', done)
    // One agent per request, handed the checked socket (`agent: false` would ignore `createConnection` and dial the default host itself).
    const agent = new Agent({ keepAlive: false })
    ;(agent as unknown as { createConnection: () => Socket }).createConnection = () => upstream
    const outgoing = httpRequest(
      {
        method: req.method,
        path: plain.path,
        // The Host is the one of the URL the proxy checked (RFC 9112 3.2.2: a proxy replaces it for an absolute-form request).
        headers: ['Host', plain.host, ...forwardedHeaders(req.rawHeaders, ['host'])] as unknown as Record<string, string>,
        agent,
        setHost: false
      },
      (answer) => {
        if (!res.headersSent) {
          res.writeHead(answer.statusCode ?? 502, answer.statusMessage, forwardedHeaders(answer.rawHeaders) as unknown as Record<string, string>)
        }
        answer.pipe(res)
        answer.on('error', () => res.destroy())
      }
    )
    // A tunnel through an upstream is handed over paused (its first bytes may have been put back): the client's reader is attached now.
    outgoing.once('socket', (socket) => socket.resume())
    outgoing.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Length': '0', Connection: 'close' })
        res.end()
      } else res.destroy()
      done()
    })
    req.pipe(outgoing)
  }

  /**
   * Decides and connects; the connected socket (counted as open), or why it was refused. `scheme` is what the system's rule is asked
   * for: a tunnel is asked as `https:` (it carries https, wss and plain ws alike; Chromium asks a PAC for ws as http - the one difference).
   */
  private async connectChecked(target: AgentProxyTarget, scheme: 'http' | 'https'): Promise<Socket | AgentProxyRefusal> {
    if (this.closed) return this.refuse(target, 'closed')
    if (this.deps.requested?.(target) === false) return this.refuse(target, 'not-requested')
    if (this.open >= MAX_PROXY_CONNECTIONS) return this.refuse(target, 'busy')
    this.open += 1
    let decision: Decision
    try {
      decision = await this.decide(target)
    } catch {
      decision = { ok: false, reason: 'unresolved' }
    }
    let routes: readonly UpstreamRoute[] = [{ kind: 'direct' }]
    // This Mac itself always goes direct (Chromium's implicit bypass of loopback, which applies to a PAC script too).
    const local = decision.ok ? decision.local : this.localSet()
    const thisMac = (address: string): boolean => isThisMacAddress(address, local)
    if (decision.ok && this.deps.upstreamOf !== undefined && !decision.addresses.every(thisMac)) {
      try {
        routes = parseUpstreamRule(await this.routeOf(routeUrlOf(target, scheme)))
      } catch {
        routes = []
      }
      if (routes.length === 0) decision = { ok: false, reason: 'no-route' }
    }
    // Security reviews 1 / 4: every decision reads the system's list (again once it is stale) before the never-destinations are matched;
    // an inner destination is refused while the list may miss an upstream.
    if (decision.ok && this.deps.systemEndpoints !== undefined) {
      // Security review 5: an inner destination is decided on a list read within `INNER_SYSTEM_FRESH_MS` (a 30-second-old list could
      // miss an upstream configured just now); a public one may use the list for `SYSTEM_ENDPOINTS_MS`.
      const complete = await this.systemComplete(decision.inner ? INNER_SYSTEM_FRESH_MS : SYSTEM_ENDPOINTS_MS)
      if (decision.ok && decision.inner && !complete) decision = { ok: false, reason: 'upstream-unknown' }
    }
    // Checked after the rule and the system's list were read: an upstream named only by this very rule is known by now.
    if (decision.ok && (await this.isEndpoint(target, decision.addresses, local))) decision = { ok: false, reason: 'upstream' }
    if (this.closed) decision = { ok: false, reason: 'closed' }
    if (!decision.ok) {
      this.release()
      return this.refuse(target, decision.reason)
    }
    const outcome = await this.dialRoutes(target, decision.addresses, routes, thisMac)
    if (typeof outcome !== 'string') return outcome
    this.release()
    return this.refuse(target, this.closed ? 'closed' : outcome)
  }

  /**
   * Tries the checked addresses through the rule's entries in order: an entry that cannot be reached passes to the next entry (as
   * Chromium does), an address the entry cannot reach passes to the next address, an entry that says no ends the request. A loopback
   * address is only ever connected directly (an upstream would read it as its own host): a rule without `DIRECT` skips it. At most
   * `MAX_DIAL_ATTEMPTS` attempts.
   */
  private async dialRoutes(
    target: AgentProxyTarget,
    addresses: readonly string[],
    routes: readonly UpstreamRoute[],
    thisMac: (address: string) => boolean
  ): Promise<Socket | 'unreachable' | 'upstream-refused'> {
    let attempts = 0
    let sawTarget = false
    const tried = addresses.slice(0, MAX_DIAL_ADDRESSES)
    for (const route of routes.slice(0, MAX_ROUTES)) {
      for (const address of tried) {
        if (this.closed || attempts >= MAX_DIAL_ATTEMPTS) return 'unreachable'
        if (route.kind !== 'direct' && thisMac(address)) continue
        attempts += 1
        if (route.kind === 'direct') {
          const socket = await this.dialOnce(address, target.port)
          if (this.closed) {
            socket?.destroy()
            return 'unreachable'
          }
          if (socket !== null) {
            this.remember(target, address)
            return socket
          }
          continue
        }
        const tunnel = await openUpstreamTunnel(route, address, target.port, {
          timeoutMs: CONNECT_TIMEOUT_MS,
          ...(this.deps.dialUpstream !== undefined ? { dial: this.deps.dialUpstream } : {})
        })
        if (this.closed) {
          if (typeof tunnel !== 'string') tunnel.destroy()
          return 'unreachable'
        }
        if (typeof tunnel !== 'string') {
          // The upstream's own address as connected (a name in the settings resolves to it): never a destination either.
          if (typeof tunnel.remoteAddress === 'string') this.noteLearned(tunnel.remoteAddress, route.port)
          this.stats.upstream += 1
          this.remember(target, address)
          return tunnel
        }
        if (tunnel === 'refused') return 'upstream-refused'
        if (tunnel === 'down') break
        sawTarget = true
      }
      // Review low 1: the upstream was reached and could not reach any checked address - the next entry (a DIRECT) is not tried.
      if (sawTarget) return 'unreachable'
    }
    return 'unreachable'
  }

  /** The system's rule for `url`, reused for `ROUTE_REUSE_MS`; its upstreams become never-destinations. Rejects when it cannot be read. */
  private routeOf(url: string): Promise<string> {
    const ask = this.deps.upstreamOf
    if (ask === undefined) return Promise.resolve('DIRECT')
    const cached = this.routes.get(url)
    if (cached !== undefined && cached.until > this.now()) return Promise.resolve(cached.rule)
    const running = this.routeLookups.get(url)
    if (running !== undefined) return running
    let timer: ReturnType<typeof setTimeout> | null = null
    const lookup = Promise.race([
      ask(url),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), LOOKUP_TIMEOUT_MS)
        timer.unref?.()
      })
    ])
      .then((rule) => {
        if (typeof rule !== 'string') throw new Error('not a rule')
        for (const route of parseUpstreamRule(rule)) {
          if (route.kind === 'direct') continue
          this.noteEndpoint(route.host, route.port)
          // Security review 4: an upstream the system's list did not have - the list is stale: read it again before the next decision.
          if (!this.systemListed.has(`${endpointHostOf(route.host)}:${route.port}`)) this.markSystemStale()
        }
        this.routes.delete(url)
        if (this.routes.size >= MAX_ROUTE_ANSWERS) {
          const oldest = this.routes.keys().next()
          if (oldest.done !== true) this.routes.delete(oldest.value)
        }
        this.routes.set(url, { until: this.now() + ROUTE_REUSE_MS, rule })
        return rule
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer)
        this.routeLookups.delete(url)
      })
    this.routeLookups.set(url, lookup)
    return lookup
  }

  /**
   * Security reviews 1 / 4: reads the system's list of upstreams (reused for `SYSTEM_ENDPOINTS_MS`; read again at once when a rule names
   * an upstream it lacks) into the never-destinations - a name also by its addresses, each name looked up once - and says whether the
   * list is complete. The whole read (lookups included) is limited to `LOOKUP_TIMEOUT_MS`; a failure or the limit reads as incomplete.
   */
  private systemComplete(maxAgeMs: number = SYSTEM_ENDPOINTS_MS): Promise<boolean> {
    const read = this.deps.systemEndpoints
    if (read === undefined) return Promise.resolve(true)
    if (this.system !== null && this.system.readAt + maxAgeMs > this.now()) return Promise.resolve(this.system.complete)
    // Review A-3: only a read started in this generation is shared (one started before the list was found stale is not).
    if (this.systemReading !== null && this.systemReading.generation === this.systemGeneration) return this.systemReading.promise
    let timer: ReturnType<typeof setTimeout> | null = null
    const generation = this.systemGeneration
    const startedAt = this.now()
    const work = async (): Promise<boolean> => {
      const listed = await read()
      let complete = listed.complete === true
      this.systemListed = new Set(listed.endpoints.map(({ host, port }) => `${endpointHostOf(host)}:${port}`))
      const named = new Map<string, number[]>()
      for (const { host, port } of listed.endpoints) {
        const name = endpointHostOf(host)
        this.noteEndpoint(name, port)
        if (isIP(name) !== 0 || name === 'localhost' || name.endsWith('.localhost')) continue
        named.set(name, [...(named.get(name) ?? []), port])
      }
      for (const [name, ports] of named) {
        const answer = await this.lookup(name)
        // A named upstream whose addresses are not known cannot be matched by address: incomplete.
        if (!answer.ok) complete = false
        else for (const address of answer.addresses) for (const port of ports) this.noteEndpoint(address, port)
      }
      return complete
    }
    const reading = Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), LOOKUP_TIMEOUT_MS)
        timer.unref?.()
      })
    ])
      .catch(() => false)
      .then((complete) => {
        this.system = generation === this.systemGeneration ? { readAt: startedAt, complete } : null
        return complete
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer)
        if (this.systemReading?.promise === reading) this.systemReading = null
      })
    this.systemReading = { generation, promise: reading }
    return reading
  }

  /**
   * Review mid 1 / security review 5: an upstream as connected. Inner or this Mac's: a fixed never-destination; public: the `learned`
   * list, kept apart so it never trips `endpointsOverflow` - and never dropped: past `MAX_UPSTREAM_ENDPOINTS` its port is closed instead
   * (every destination on that port is refused).
   */
  private noteLearned(address: string, port: number): void {
    const normal = normalAddress(address)
    if (isIP(normal) === 0) return
    if (isBlockedAddress(normal) || isThisMacAddress(normal, this.localSet())) {
      this.noteEndpoint(normal, port)
      return
    }
    const key = `${normal}:${port}`
    if (this.learned.has(key)) return
    if (this.learned.size >= MAX_UPSTREAM_ENDPOINTS) {
      this.learnedOverflowPorts.add(port)
      return
    }
    this.learned.add(key)
  }

  /** The system's list is stale (a rule named an upstream it lacks): the next decision reads it again, sharing no earlier read. */
  private markSystemStale(): void {
    this.system = null
    this.systemGeneration += 1
  }

  private noteEndpoint(host: string, port: number): void {
    const key = `${endpointHostOf(host)}:${port}`
    if (this.endpoints.has(key)) return
    if (this.endpoints.size >= MAX_UPSTREAM_ENDPOINTS) {
      this.endpointsOverflow = true
      return
    }
    this.endpoints.add(key)
  }

  /**
   * This Mac's interface addresses, normalized - read for every decision (review A-1: an address this Mac took just now, a temporary
   * IPv6 one, must not read as another host; this undoes the 2-second reuse of review low 5).
   */
  private localSet(): ReadonlySet<string> {
    let list: readonly string[] = []
    try {
      list = this.deps.localAddresses?.() ?? []
    } catch {
      list = []
    }
    return new Set(list.map((address) => normalAddress(address.replace(/%.*$/, ''))))
  }


  /**
   * Whether the target is an upstream proxy (or main's own port) by its name or by any checked address. An endpoint on any name of this
   * Mac (security review 2) matches every name of this Mac on its port: `localhost`, loopback, unspecified, the interfaces' addresses.
   * Security review 5: a named upstream on the target's port is looked up now and matched by its addresses (no bounded list of its
   * addresses to fall out of); a look-up that fails refuses.
   */
  private async isEndpoint(target: AgentProxyTarget, addresses: readonly string[], local: ReadonlySet<string>): Promise<boolean> {
    if (this.endpointsOverflow || this.learnedOverflowPorts.has(target.port)) return true
    if (this.endpoints.has(`${endpointHostOf(target.hostname)}:${target.port}`)) return true
    const normals = addresses.map(normalAddress)
    if (normals.some((address) => this.endpoints.has(`${address}:${target.port}`) || this.learned.has(`${address}:${target.port}`))) return true
    const named = bare(target.hostname)
    const targetIsThisMac = named === 'localhost' || named.endsWith('.localhost') || normals.some((address) => isThisMacAddress(address, local))
    const upstreamNames: string[] = []
    for (const key of this.endpoints) {
      const at = key.lastIndexOf(':')
      if (Number(key.slice(at + 1)) !== target.port) continue
      const host = key.slice(0, at)
      const hostIsThisMac = host === 'localhost' || host.endsWith('.localhost') || (isIP(host) !== 0 && isThisMacAddress(host, local))
      if (targetIsThisMac && hostIsThisMac) return true
      if (isIP(host) === 0 && !hostIsThisMac) upstreamNames.push(host)
    }
    for (const name of upstreamNames) {
      const answer = await this.upstreamNameAddresses(name)
      if (answer === null) return true
      if (answer.some((address) => normals.includes(normalAddress(address)))) return true
    }
    return false
  }

  /**
   * Review A-5: the addresses of an upstream's name, for matching destinations against it only (never to connect), reused for
   * `UPSTREAM_NAME_REUSE_MS` so requests on the upstream's port do not each take a lookup slot. Null when it cannot be looked up (the
   * caller refuses); a failure is not reused.
   */
  private async upstreamNameAddresses(name: string): Promise<readonly string[] | null> {
    const cached = this.upstreamNames.get(name)
    if (cached !== undefined && cached.until > this.now()) return cached.addresses
    const answer = await this.lookup(name)
    if (!answer.ok) return null
    this.upstreamNames.delete(name)
    // Bounded by the never-destinations (`MAX_UPSTREAM_ENDPOINTS`): a name gets here only as one of them.
    this.upstreamNames.set(name, { until: this.now() + UPSTREAM_NAME_REUSE_MS, addresses: answer.addresses })
    return answer.addresses
  }

  private release(): void {
    this.open = Math.max(0, this.open - 1)
  }

  /**
   * Records where `host:port` was connected. Never dropped (the look-back sweep of security review 5: a dropped record left a response
   * with no address, which the address book ignores); past `MAX_PROXY_RECORDS` new ones are not kept and `recordsOverflowed` says so.
   */
  private remember(target: AgentProxyTarget, address: string): void {
    const key = `${target.hostname}:${target.port}`
    const before = this.records.get(key)
    if (before === undefined && this.records.size >= MAX_PROXY_RECORDS) {
      this.recordsFull = true
      return
    }
    // Review A-4: one record per name:port is the last connection; an inner one and a public one of the same key cannot both be told
    // apart by a response, so the key is uncertain from then on (another public address of a round-robin name is not).
    if (before !== undefined && isBlockedAddress(before) !== isBlockedAddress(address)) this.mixed.add(key)
    this.records.set(key, address)
  }

  /** Whether a connection was not recorded (`addressOf` may then miss one the proxy made: the caller treats such a response as unknown). */
  recordsOverflowed(): boolean {
    return this.recordsFull
  }

  private dialOnce(address: string, port: number): Promise<Socket | null> {
    return new Promise((resolve) => {
      let socket: Socket
      try {
        socket = this.deps.dial?.(address, port) ?? netConnect({ host: address, port })
      } catch {
        resolve(null)
        return
      }
      let settled = false
      const settle = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('error', failed)
        if (!ok) socket.destroy()
        resolve(ok ? socket : null)
      }
      const failed = (): void => settle(false)
      const timer = setTimeout(failed, CONNECT_TIMEOUT_MS)
      timer.unref?.()
      socket.once('error', failed)
      if (socket.connecting) socket.once('connect', () => settle(true))
      else if (socket.destroyed) settle(false)
      else settle(true)
    })
  }

  /** One lookup decides: the addresses to connect to, in order, or why not. */
  private async decide(target: AgentProxyTarget): Promise<Decision> {
    const literal = bare(target.hostname)
    let addresses: readonly string[]
    let inner: boolean
    // Review A-1: this Mac's own addresses (a public IPv4, a global or temporary IPv6 of an interface) are inside like loopback - a
    // service listening on every address is reached by them. Read now, not reused.
    const local = this.localSet()
    const insideAddress = (address: string): boolean => isBlockedAddress(address) || isThisMacAddress(address, local)
    if (isIP(literal) !== 0) {
      addresses = [literal]
      inner = insideAddress(literal)
    } else {
      const answer = await this.lookup(target.hostname)
      if (!answer.ok) return answer
      addresses = answer.addresses
      // An address-like name (`localhost`, a single label) is inside whatever it resolves to (the same as its key).
      inner = isExactAgentHost(target.hostname) || addresses.some(insideAddress)
      if (inner && !isExactAgentHost(target.hostname)) this.deps.onInnerName?.(target.hostname)
    }
    if (inner && !this.deps.allowInner(agentProxyConsentKeys(target))) return { ok: false, reason: 'inside' }
    return { ok: true, addresses, inner, local }
  }

  /** Resolves a name (one lookup at a time per name; a public answer reused for `PUBLIC_ANSWER_MS`). */
  private lookup(hostname: string): Promise<Lookup> {
    const cached = this.publicAnswers.get(hostname)
    if (cached !== undefined && cached.until > this.now()) return Promise.resolve({ ok: true, addresses: cached.addresses })
    const running = this.lookups.get(hostname)
    if (running !== undefined) return running
    const lookup = this.lookupInTurn(hostname).finally(() => this.lookups.delete(hostname))
    this.lookups.set(hostname, lookup)
    return lookup
  }

  private async lookupInTurn(hostname: string): Promise<Lookup> {
    if (this.running >= MAX_LOOKUPS) {
      if (this.waiting.length >= MAX_QUEUED_LOOKUPS) return { ok: false, reason: 'busy' }
      const got = await new Promise<boolean>((resolve) => {
        const turn = (): void => {
          clearTimeout(timer)
          resolve(!this.closed)
        }
        const timer = setTimeout(() => {
          const at = this.waiting.indexOf(turn)
          if (at >= 0) this.waiting.splice(at, 1)
          resolve(false)
        }, QUEUE_WAIT_MS)
        timer.unref?.()
        this.waiting.push(turn)
      })
      if (!got) return { ok: false, reason: 'busy' }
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

  private async lookupOnce(hostname: string): Promise<Lookup> {
    let timer: ReturnType<typeof setTimeout> | null = null
    let answers: readonly { readonly address: string; readonly family: number }[]
    try {
      answers = await Promise.race([
        this.deps.resolve(hostname),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), LOOKUP_TIMEOUT_MS)
          timer.unref?.()
        })
      ])
    } catch {
      return { ok: false, reason: 'unresolved' }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
    const addresses = answers.map((entry) => entry.address).filter((address) => typeof address === 'string' && isIP(address) !== 0)
    // No answer, or an answer that is not an address: nothing checked to connect to.
    if (addresses.length === 0 || addresses.length !== answers.length) return { ok: false, reason: 'unresolved' }
    if (!addresses.some((address) => isBlockedAddress(address))) {
      if (this.publicAnswers.size >= MAX_PUBLIC_ANSWERS) {
        const oldest = this.publicAnswers.keys().next()
        if (oldest.done !== true) this.publicAnswers.delete(oldest.value)
      }
      this.publicAnswers.set(hostname, { until: this.now() + PUBLIC_ANSWER_MS, addresses })
    }
    return { ok: true, addresses }
  }

  /** Counts and logs a refusal (at most once per host and reason per `REFUSAL_LOG_MS`); returns the reason. */
  private refuse(target: AgentProxyTarget | null, reason: AgentProxyRefusal): AgentProxyRefusal {
    this.stats.refused += 1
    if (this.deps.logRefusal === undefined || reason === 'closed') return reason
    const host = target === null ? 'unknown' : target.hostname
    const key = `${reason} ${host}`
    const now = this.now()
    const seen = this.logged.get(key)
    if (seen !== undefined && now - seen.at < REFUSAL_LOG_MS) {
      seen.more += 1
      return reason
    }
    if (this.logged.size >= MAX_PUBLIC_ANSWERS) this.logged.clear()
    this.logged.set(key, { at: now, more: 0 })
    this.deps.logRefusal({ host, reason, more: seen?.more ?? 0 })
    return reason
  }
}
