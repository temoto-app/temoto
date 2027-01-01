/**
 * Where a local page the AI opened by itself may connect (TODO 1575, ARCHITECTURE 5.2.1 "local HTML"): any public host, nothing inside the
 * network. `openUrl` asks a person about an inner address; such a page has nobody to ask, so there is no consent here at all.
 *
 * The same two parts as the AI's tabs (7.6.10 13.4 / 13.5), as **separate instances** that share no memory with them: main's loopback proxy
 * (`AgentProxy`) resolves every name and connects to the very address it checked, so an answer that changes between the check and the connection
 * (DNS rebinding) reaches nothing; and the request gate refuses what is inside by its name alone, and everything until the proxy is set.
 *
 * One thing more than the AI's tabs: the proxy connects only where a request was let out a moment ago (`requested`). WebRTC over TCP goes through
 * the proxy but never through the session's request hooks, so without this it would be a way out that nobody judged.
 *
 * Which conversation a page belongs to, and whether that conversation still may, is not decided here (`register.ts`, every request).
 * Does not import electron: the session is handed in.
 */
import { randomBytes } from 'node:crypto'
import { AgentAddressBook } from './agent-address.js'
import { agentRequestPartsOf } from './agent-hosts.js'
import { AGENT_PROXY_USER, AgentProxy, type AgentProxyDeps, type AgentProxyTarget } from './agent-proxy.js'
import { AgentRequestGate, type AgentRequestFacts } from './agent-request-gate.js'

/** How long a request let out allows a connection to its host and port (a request may wait for a free socket before it connects). */
export const REQUESTED_MS = 60_000
/** Hosts remembered as requested; past it the oldest is dropped (its next connection is refused until it is requested again). */
const MAX_REQUESTED = 4096

/** The part of electron's `Session` used here. */
export interface ProxiedSession {
  setProxy(config: { mode: 'fixed_servers'; proxyRules: string; proxyBypassRules: string }): Promise<void>
  closeAllConnections(): Promise<void>
}

export interface AgentPageNetDeps extends Pick<AgentProxyDeps, 'resolve' | 'upstreamOf' | 'localAddresses' | 'systemEndpoints' | 'dial' | 'now'> {
  /** URLs whose system rule is read before the first page (their upstreams become never-destinations). */
  readonly probeUrls: readonly string[]
  log(level: 'info' | 'warn', event: string, fields: Record<string, string | number | boolean | null>): void
}

export class AgentPageNet {
  private readonly token = randomBytes(24).toString('hex')
  private readonly gate: AgentRequestGate
  private readonly requested = new Map<string, number>()
  private state: 'pending' | 'proxy' | 'failed' = 'pending'
  private proxy: AgentProxy | null = null
  private port: number | null = null
  private closed = false
  private setUp: Promise<void> = Promise.resolve()

  constructor(private readonly deps: AgentPageNetDeps) {
    this.gate = new AgentRequestGate({
      // Nothing is remembered as inner: the proxy judges each connection, so a network that changes does not close a host for the launch.
      book: new AgentAddressBook({ resolve: deps.resolve }),
      allowed: () => false,
      resolve: deps.resolve,
      viaProxy: () => this.state === 'proxy',
      unavailable: () => this.state !== 'proxy',
      ...(deps.localAddresses === undefined ? {} : { localAddresses: deps.localAddresses }),
      logRefusal: (entry) => deps.log('warn', 'web.local.agentPage.innerRefused', { ...entry })
    })
  }

  /** Puts the session behind its own proxy. Once; never throws (`ready` rejects if it failed, and every request is refused). */
  attach(session: ProxiedSession): void {
    this.setUp = this.start(session)
  }

  /** Resolves once the session goes through the proxy; rejects if it cannot (the page is not loaded then). */
  async ready(): Promise<void> {
    await this.setUp
    if (this.state !== 'proxy') throw new Error('the page session has no proxy')
  }

  /** True: refuse the request. `stillAllowed` is asked last, after everything that takes time. */
  async refuses(facts: AgentRequestFacts, stillAllowed: () => boolean): Promise<boolean> {
    if ((await this.gate.beforeRequest(facts)) || !stillAllowed()) return true
    const parts = agentRequestPartsOf(facts.url)
    if (parts !== null) this.noteRequested(parts.hostname, parts.port !== '' ? Number(parts.port) : parts.secure ? 443 : 80)
    return false
  }

  /** The credentials of the proxy's own port, or null for any other login. */
  credentials(authInfo: { readonly isProxy: boolean; readonly host: string; readonly port: number }): { user: string; password: string } | null {
    const ours = authInfo.isProxy && this.port !== null && authInfo.port === this.port && authInfo.host === '127.0.0.1'
    return ours ? { user: AGENT_PROXY_USER, password: this.token } : null
  }

  /** The page's view went away. */
  forget(contentsId: number): void {
    this.gate.forget(contentsId)
  }

  /** Closes the proxy and every connection through it (12.9). Nothing is started after this. */
  async close(): Promise<void> {
    this.closed = true
    await this.setUp
    this.state = 'failed'
    await this.proxy?.close()
  }

  private async start(session: ProxiedSession): Promise<void> {
    const { deps } = this
    const proxy = new AgentProxy({
      token: this.token,
      resolve: deps.resolve,
      allowInner: () => false,
      requested: (target) => this.wasRequested(target),
      ...(deps.upstreamOf === undefined ? {} : { upstreamOf: deps.upstreamOf }),
      ...(deps.localAddresses === undefined ? {} : { localAddresses: deps.localAddresses }),
      ...(deps.systemEndpoints === undefined ? {} : { systemEndpoints: deps.systemEndpoints }),
      ...(deps.dial === undefined ? {} : { dial: deps.dial }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      logRefusal: (entry) => deps.log('warn', 'web.local.agentPage.proxyRefused', { ...entry })
    })
    try {
      const port = await proxy.listen()
      await proxy.learnUpstreams(deps.probeUrls)
      // `<-loopback>`: loopback and `localhost` go through the proxy too (Chromium bypasses them by default).
      await session.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' })
      await session.closeAllConnections()
      if (this.closed) throw new Error('shutdown')
      this.proxy = proxy
      this.port = port
      this.state = 'proxy'
      deps.log('info', 'web.local.agentPage.proxyStarted', {})
    } catch (error) {
      this.state = 'failed'
      await proxy.close().catch(() => undefined)
      if (!this.closed) deps.log('warn', 'web.local.agentPage.proxyFailed', { reason: error instanceof Error ? error.name : 'unknown' })
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private noteRequested(hostname: string, port: number): void {
    const key = `${hostname}:${port}`
    this.requested.delete(key)
    this.requested.set(key, this.now() + REQUESTED_MS)
    if (this.requested.size <= MAX_REQUESTED) return
    const oldest = this.requested.keys().next()
    if (oldest.done !== true) this.requested.delete(oldest.value)
  }

  private wasRequested(target: AgentProxyTarget): boolean {
    return (this.requested.get(`${target.hostname}:${target.port}`) ?? 0) > this.now()
  }
}
