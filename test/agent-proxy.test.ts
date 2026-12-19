/**
 * TODO 1410 (14) stage 1 / TODO 1413 (3)-(6) (ARCHITECTURE 7.6.10 13.4): main's own proxy for the AI's session, on real loopback
 * sockets. Names resolve through a fake resolver to made-up addresses (`203.0.113.x` public, `10.0.0.x` inside), and a fake `dial` maps
 * them to local fixtures, so a request that reaches the inner fixture means the proxy connected somewhere it did not check. The request
 * gate in proxy mode is driven the way Chromium drives it (`beforeRequest` first, then the proxy). Neither the model nor Electron is used.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http'
import { connect, createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net'
import {
  AGENT_PROXY_USER,
  AgentProxy,
  agentProxyConnectTarget,
  agentProxyConsentKeys,
  agentProxyPlainTarget,
  type AgentProxyDeps
} from '../src/main/web/agent-proxy.js'
import { AgentRequestGate, INNER_APPROVAL_MS, MAX_CHOSEN_HISTORY, MAX_NAMES_PER_PAGE, MAX_QUEUED_LOOKUPS, MAX_LOOKUPS, MAX_PAGE_CHOSEN } from '../src/main/web/agent-request-gate.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'

const TOKEN = 'test-token'
const AUTH = `Basic ${Buffer.from(`${AGENT_PROXY_USER}:${TOKEN}`).toString('base64')}`

/** What the fake resolver answers. */
const ANSWERS: Readonly<Record<string, readonly string[]>> = {
  'public.test': ['203.0.113.10'],
  'rebind.test': ['10.0.0.9'],
  'mixed.test': ['203.0.113.10', '10.0.0.9'],
  'nas.test': ['10.0.0.9'],
  localhost: ['203.0.113.10'],
  intranet: ['203.0.113.10']
}

interface Fixtures {
  readonly publicHttp: Server
  readonly innerHttp: Server
  /** A service inside that does not speak HTTP (Redis-like): counts connections and bytes. */
  readonly innerRaw: TcpServer
  readonly innerHits: string[]
  readonly rawSeen: { connections: number; bytes: number }
  readonly publicHits: string[]
  readonly ports: { publicHttp: number; innerHttp: number; innerRaw: number }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

function listen(server: Server | TcpServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(typeof address === 'object' && address !== null ? address.port : 0)
    })
  })
}

function closeServer(server: Server | TcpServer): Promise<void> {
  return new Promise((resolve) => {
    ;(server as Server).closeAllConnections?.()
    server.close(() => resolve())
  })
}

async function fixtures(): Promise<Fixtures> {
  const innerHits: string[] = []
  const publicHits: string[] = []
  const rawSeen = { connections: 0, bytes: 0 }
  const publicHttp = createHttpServer((req, res) => {
    publicHits.push(`${req.method} ${req.url} host=${req.headers.host}`)
    res.setHeader('Set-Cookie', ['a=1', 'b=2'])
    res.setHeader('X-Seen-Proxy-Auth', String(req.headers['proxy-authorization'] ?? ''))
    res.end(`public ${req.url}`)
  })
  publicHttp.on('upgrade', (req, socket) => {
    publicHits.push(`UPGRADE ${req.url}`)
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  })
  const innerHttp = createHttpServer((req, res) => {
    innerHits.push(`${req.method} ${req.url}`)
    res.end('inner')
  })
  innerHttp.on('upgrade', (req, socket) => {
    innerHits.push(`UPGRADE ${req.url}`)
    socket.destroy()
  })
  const innerRaw = createTcpServer((socket) => {
    rawSeen.connections += 1
    socket.on('data', (chunk) => (rawSeen.bytes += chunk.length))
    socket.on('error', () => undefined)
  })
  const ports = { publicHttp: await listen(publicHttp), innerHttp: await listen(innerHttp), innerRaw: await listen(innerRaw) }
  cleanup.push(async () => {
    await closeServer(publicHttp)
    await closeServer(innerHttp)
    await closeServer(innerRaw)
  })
  return { publicHttp, innerHttp, innerRaw, innerHits, publicHits, rawSeen, ports }
}

/** The fake network: made-up public addresses reach the public fixture, inner ones the inner fixtures (6379 = the raw service). */
function dialer(f: Fixtures): (address: string, port: number) => Socket {
  return (address, port) => {
    if (address.startsWith('203.0.113.')) return connect({ host: '127.0.0.1', port: f.ports.publicHttp })
    if (address.startsWith('10.') || address === '127.0.0.1' || address === '::1') {
      return connect({ host: '127.0.0.1', port: port === 6379 ? f.ports.innerRaw : f.ports.innerHttp })
    }
    return connect({ host: '127.0.0.1', port: 1 })
  }
}

async function startProxy(f: Fixtures, deps: Partial<AgentProxyDeps> = {}): Promise<{ proxy: AgentProxy; port: number; inner: string[] }> {
  const inner: string[] = []
  const proxy = new AgentProxy({
    token: TOKEN,
    resolve: async (hostname) => {
      const answers = ANSWERS[hostname]
      if (answers === undefined) throw new Error('ENOTFOUND')
      return answers.map((address) => ({ address, family: 4 }))
    },
    allowInner: () => false,
    onInnerName: (hostname) => void inner.push(hostname),
    dial: dialer(f),
    ...deps
  })
  const port = await proxy.listen()
  cleanup.push(() => proxy.close())
  return { proxy, port, inner }
}

/** Sends a CONNECT and returns the status line and the open socket (destroyed by the caller or the cleanup). */
function connectThrough(port: number, authority: string, auth: string | null = AUTH): Promise<{ status: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    cleanup.push(async () => void socket.destroy())
    let head = ''
    socket.on('error', reject)
    socket.on('connect', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth === null ? '' : `Proxy-Authorization: ${auth}\r\n`}\r\n`)
    })
    const onData = (chunk: Buffer): void => {
      head += chunk.toString('latin1')
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.off('data', onData)
      resolve({ status: head.split('\r\n')[0] ?? '', socket })
    }
    socket.on('data', onData)
    socket.on('close', () => resolve({ status: head.split('\r\n')[0] ?? '', socket }))
  })
}

/** Sends `text` through an open tunnel and collects what comes back until the other side closes (or `ms`). */
function exchange(socket: Socket, text: string, ms = 1_000): Promise<string> {
  return new Promise((resolve) => {
    let got = ''
    socket.on('data', (chunk) => (got += chunk.toString('latin1')))
    const done = (): void => resolve(got)
    socket.once('close', done)
    setTimeout(done, ms)
    socket.write(text)
  })
}

/** A plain absolute-form request through the proxy. */
function plainThrough(
  port: number,
  url: string,
  auth: string | null = AUTH,
  method = 'GET'
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path: url, headers: { ...(auth === null ? {} : { 'Proxy-Authorization': auth }), Connection: 'close' } },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += String(chunk)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }))
      }
    )
    req.on('error', reject)
    req.end(method === 'POST' ? 'FLUSHALL' : undefined)
  })
}

const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('main\'s proxy for the AI session: one lookup decides and connects (TODO 1410 (14))', () => {
  it('reads a CONNECT authority and an absolute-form URL with the keys\' canonical host', () => {
    expect(agentProxyConnectTarget('Example.COM.:443')).toEqual({ hostname: 'example.com', port: 443 })
    expect(agentProxyConnectTarget('[::1]:8080')).toEqual({ hostname: '[::1]', port: 8080 })
    expect(agentProxyConnectTarget('0x7f.1:80')).toEqual({ hostname: '127.0.0.1', port: 80 })
    for (const bad of ['example.com', 'a@b:443', 'example.com:0', 'example.com:99999', 'http://x:1', '', undefined]) {
      expect(agentProxyConnectTarget(bad), String(bad)).toBeNull()
    }
    expect(agentProxyPlainTarget('http://a.example:8080/p?q=1#h')).toEqual({ target: { hostname: 'a.example', port: 8080 }, path: '/p?q=1', host: 'a.example:8080' })
    expect(agentProxyPlainTarget('https://a.example/')).toBeNull()
    expect(agentProxyPlainTarget('/relative')).toBeNull()
  })

  it('a tunnel stands for the one consent key of its host and port (the default port is part of every key, TODO 1413 (7))', () => {
    expect(agentProxyConsentKeys({ hostname: 'nas.example', port: 443 })).toEqual(['nas.example:443'])
    expect(agentProxyConsentKeys({ hostname: '10.0.0.5', port: 443 })).toEqual(['10.0.0.5:443'])
    expect(agentProxyConsentKeys({ hostname: '10.0.0.5', port: 8080 })).toEqual(['10.0.0.5:8080'])
    expect(agentProxyConsentKeys({ hostname: 'localhost', port: 80 })).toEqual(['localhost:80'])
  })

  it('without the token: 407 for a tunnel and for a plain request; nothing is resolved or connected', async () => {
    const f = await fixtures()
    let resolved = 0
    const { port } = await startProxy(f, { resolve: async () => (resolved++, [{ address: '203.0.113.10', family: 4 }]) })
    expect((await connectThrough(port, 'public.test:443', null)).status).toContain('407')
    expect((await connectThrough(port, 'public.test:443', 'Basic d3Jvbmc6d3Jvbmc=')).status).toContain('407')
    expect((await plainThrough(port, 'http://public.test/', null)).status).toBe(407)
    expect(resolved).toBe(0)
    expect(f.publicHits).toEqual([])
  })

  it('a public name: the tunnel reaches the address the proxy checked; a WebSocket handshake goes the same way', async () => {
    const f = await fixtures()
    const { proxy, port } = await startProxy(f)
    const tunnel = await connectThrough(port, 'public.test:443')
    expect(tunnel.status).toContain('200')
    const answer = await exchange(tunnel.socket, 'GET /through HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n')
    expect(answer).toContain('public /through')
    const socket = await connectThrough(port, 'public.test:80')
    const upgraded = await exchange(socket.socket, 'GET /ws HTTP/1.1\r\nHost: public.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n', 300)
    expect(upgraded).toContain('101')
    expect(f.publicHits).toEqual(['GET /through host=public.test', 'UPGRADE /ws'])
    expect(proxy.addressOf('public.test', 443)).toBe('203.0.113.10')
    expect(proxy.addressOf('never.test', 443)).toBeNull()
    expect(proxy.addressOf('[::1]', 1)).toBe('::1')
  })

  it('a plain request is forwarded without the proxy headers, with the Host of the checked URL; duplicate response headers are kept', async () => {
    const f = await fixtures()
    const { port } = await startProxy(f)
    const answer = await plainThrough(port, 'http://public.test/p?q=1')
    expect(answer.status).toBe(200)
    expect(answer.body).toBe('public /p?q=1')
    expect(answer.headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect(answer.headers['x-seen-proxy-auth']).toBe('')
    expect(f.publicHits).toEqual(['GET /p?q=1 host=public.test'])
  })

  it('review 6: a plain request framed by Transfer-Encoding alone is refused (400) before anything is resolved or sent', async () => {
    const f = await fixtures()
    const { port } = await startProxy(f)
    const socket = connect({ host: '127.0.0.1', port })
    await new Promise((resolve) => socket.once('connect', resolve))
    const answer = await exchange(
      socket,
      `GET http://public.test/x HTTP/1.1\r\nHost: public.test\r\nProxy-Authorization: ${AUTH}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n`
    )
    socket.destroy()
    expect(answer.split('\r\n')[0]).toContain('400')
    await settle()
    expect(f.publicHits).toEqual([])
  })

  it('DNS rebinding: a name answering inside is refused for every way in, and the inner hosts see nothing (TODO 1413 (3))', async () => {
    const f = await fixtures()
    const { port, inner } = await startProxy(f)
    // HTTPS / WebSocket tunnels, a service that does not speak HTTP (a POST body like Redis's FLUSHALL), and a plain request.
    expect((await connectThrough(port, 'rebind.test:443')).status).toContain('403')
    expect((await connectThrough(port, 'rebind.test:6379')).status).toContain('403')
    expect((await connectThrough(port, 'mixed.test:443')).status).toContain('403')
    expect((await plainThrough(port, 'http://rebind.test:6379/', AUTH, 'POST')).status).toBe(403)
    expect((await plainThrough(port, 'http://rebind.test/admin')).status).toBe(403)
    await settle()
    expect(f.innerHits).toEqual([])
    expect(f.rawSeen).toEqual({ connections: 0, bytes: 0 })
    // The names are remembered as inside (the address book then refuses them before the request and keys them exactly).
    expect(new Set(inner)).toEqual(new Set(['rebind.test', 'mixed.test']))
  })

  it('literals, localhost and a single label are inside whatever they resolve to; a name that does not resolve is refused', async () => {
    const f = await fixtures()
    const { port } = await startProxy(f)
    for (const authority of ['127.0.0.1:6379', '[::1]:6379', '10.0.0.9:443', 'localhost:6379', 'intranet:6379']) {
      expect((await connectThrough(port, authority)).status, authority).toContain('403')
    }
    expect((await connectThrough(port, 'nowhere.test:443')).status).toContain('403')
    await settle()
    expect(f.rawSeen.connections).toBe(0)
  })

  it("the person's consent (as the gate approved it) lets exactly that key through", async () => {
    const f = await fixtures()
    const asked: string[][] = []
    const { port } = await startProxy(f, {
      allowInner: (keys) => {
        asked.push([...keys])
        return keys.includes('rebind.test:6379') || keys.includes('10.0.0.9:443')
      }
    })
    const allowed = await connectThrough(port, 'rebind.test:6379')
    expect(allowed.status).toContain('200')
    await exchange(allowed.socket, 'PING\r\n', 100)
    expect(f.rawSeen.bytes).toBeGreaterThan(0)
    expect((await connectThrough(port, 'rebind.test:6380')).status).toContain('403')
    expect((await connectThrough(port, '10.0.0.9:443')).status).toContain('200')
    expect((await connectThrough(port, '10.0.0.9:8443')).status).toContain('403')
    expect(asked).toContainEqual(['10.0.0.9:443'])
  })

  it('lookups are bounded: a full queue is refused at once; close() ends the waiting ones and every open tunnel (12.9)', async () => {
    const f = await fixtures()
    const { proxy, port } = await startProxy(f, { resolve: () => new Promise(() => undefined) })
    const open = await connectThrough(port, '203.0.113.10:443')
    expect(open.status).toContain('200')
    const hung = Array.from({ length: MAX_LOOKUPS + MAX_QUEUED_LOOKUPS }, (_, at) => connectThrough(port, `hang${at}.test:443`))
    await settle(100)
    const over = await connectThrough(port, 'one-more.test:443')
    expect(over.status).toContain('403')
    const closedTunnel = new Promise<void>((resolve) => open.socket.once('close', () => resolve()))
    await proxy.close()
    await closedTunnel
    const statuses = await Promise.all(hung)
    expect(statuses.every((entry) => !entry.status.includes('200'))).toBe(true)
    // Nothing new after close.
    await expect(connectThrough(port, 'public.test:443')).rejects.toThrow()
    expect(proxy.stats.tunnels).toBe(1)
  })
})

describe('the request gate in proxy mode, driven as Chromium drives it', () => {
  /** The gate, the book and the proxy wired as `register.ts` wires them; `consents` is the person's list. */
  async function wired(consents: string[] = []) {
    const f = await fixtures()
    let now = 1_000
    // The gateway's own lookup (before a move) answers public: Chromium never resolves through the proxy, so it does not matter.
    const book = new AgentAddressBook({ resolve: async () => [{ address: '203.0.113.10', family: 4 }], now: () => now })
    let gateResolves = 0
    const gate = new AgentRequestGate({
      book,
      allowed: (key) => consents.includes(key),
      resolve: async () => (gateResolves++, [{ address: '203.0.113.10', family: 4 }]),
      viaProxy: () => true,
      now: () => now
    })
    const { proxy, port } = await startProxy(f, {
      allowInner: (keys) => keys.some((key) => consents.includes(key) && gate.innerApproved(key)),
      onInnerName: (hostname) => book.noteInnerHost(hostname),
      now: () => now
    })
    /** One request: the gate first (refused -> never sent), then the proxy. Returns the tunnel's status line, or 'refused'. */
    const send = async (facts: Parameters<AgentRequestGate['beforeRequest']>[0], authority: string): Promise<string> => {
      if (await gate.beforeRequest(facts)) return 'refused'
      return (await connectThrough(port, authority)).status
    }
    return { f, book, gate, proxy, send, advance: (ms: number) => void (now += ms), gateResolves: () => gateResolves }
  }

  it('the gate resolves nothing and atHeaders does nothing (every ip is the proxy\'s own address - TODO 1413 (6))', async () => {
    const w = await wired()
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://public.test/', mainFrame: true, requestId: 1 })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://rebind.test/', mainFrame: false, initiatorOrigin: 'https://public.test' })).toBe(false)
    expect(w.gateResolves()).toBe(0)
    expect(w.gate.atHeaders({ contentsId: 1, url: 'https://public.test/', ip: '127.0.0.1', mainFrame: true })).toBe(false)
    expect(w.book.isKnownInnerHost('public.test')).toBe(false)
  })

  it('a rebinding name gets through the gate (it does not resolve) and is refused by the proxy; from then on the gate refuses it itself', async () => {
    const w = await wired()
    const page = { contentsId: 1, initiatorOrigin: 'https://public.test' }
    expect(await w.send({ ...page, url: 'https://rebind.test/x' }, 'rebind.test:443')).toContain('403')
    expect(w.book.isKnownInnerHost('rebind.test')).toBe(true)
    expect(await w.send({ ...page, url: 'wss://rebind.test/socket' }, 'rebind.test:443')).toBe('refused')
    expect(await w.send({ ...page, url: 'http://rebind.test:6379/' }, 'rebind.test:6379')).toBe('refused')
    await settle()
    expect(w.f.innerHits).toEqual([])
    expect(w.f.rawSeen.connections).toBe(0)
    // The gateway keys the page exactly (inner), so its next look asks the person.
    expect(await w.book.siteOf(null, 'https://rebind.test/')).toEqual({ ok: true, key: 'rebind.test:443', inner: true })
  })

  it("TODO 1413 (4): a consent counts for the page at that address itself and for the browser's own move, not for another page", async () => {
    const w = await wired(['nas.test:443', '10.0.0.9:8080'])
    // The AI's move (no initiator) and the page's own requests pass, through the gate and the proxy.
    expect(await w.send({ contentsId: 1, url: 'https://nas.test/', mainFrame: true, requestId: 1 }, 'nas.test:443')).toContain('200')
    expect(await w.send({ contentsId: 1, url: 'https://nas.test/api', initiatorOrigin: 'https://nas.test' }, 'nas.test:443')).toContain('200')
    // A public page's fetch, frame, form or WebSocket to the consented address: refused before it leaves.
    for (const url of ['https://nas.test/delete', 'wss://nas.test/socket', 'http://10.0.0.9:8080/reboot']) {
      expect(await w.send({ contentsId: 2, url, initiatorOrigin: 'https://public.test' }, 'nas.test:443'), url).toBe('refused')
    }
    // An opaque initiator (a sandboxed frame, a data: page) and a sub-request without one are not the page itself either.
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/x', initiatorOrigin: 'null' })).toBe(true)
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/x' })).toBe(true)
    // A navigation the public page started (a link, `location`), and a redirect another server chose for the AI's move.
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/', mainFrame: true, requestId: 5, initiatorOrigin: 'https://public.test' })).toBe(true)
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://public.test/go', mainFrame: true, requestId: 6 })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/', mainFrame: true, requestId: 6 })).toBe(true)
    // A redirect inside the consented address itself goes on.
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/login', mainFrame: true, requestId: 1 })).toBe(false)
    // The page's own `window.open` that main loads in the same view: the page's request, not the AI's move.
    w.gate.pageChoseLoad(2, 'https://public.test/page', 'https://nas.test/')
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/', mainFrame: true, requestId: 7 })).toBe(true)
    // ...used up once by its own load. A browser-started load of the URL the page chose stays the page's (a reload of its error page -
    // review 2); the AI's own load of it (main's `load`, `browserChoseLoad`) goes again.
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/', mainFrame: true, requestId: 8 })).toBe(true)
    w.gate.browserChoseLoad(2, 'https://nas.test/')
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/', mainFrame: true, requestId: 81 })).toBe(false)
    // A mark waiting for its load (another URL) keeps the page's other browser-started loads off the consent - however long it waits.
    w.gate.pageChoseLoad(3, 'https://public.test/page', 'https://public.test/x')
    w.advance(24 * 60 * 60_000)
    expect(await w.gate.beforeRequest({ contentsId: 3, url: 'https://nas.test/', mainFrame: true, requestId: 9 })).toBe(true)
    await settle()
    expect(w.f.innerHits).toEqual([])
  })

  it('security review 1: every load the page chose is kept and matched by its URL; none of them, nor a stale one, reads as the AI\'s move', async () => {
    const w = await wired(['nas.test:443'])
    // Two window.opens before either load starts: the second must not overwrite the first.
    w.gate.pageChoseLoad(2, 'https://public.test/page', 'https://nas.test/a')
    w.gate.pageChoseLoad(2, 'https://public.test/page', 'https://public.test/b')
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://public.test/b', mainFrame: true, requestId: 20 })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/a', mainFrame: true, requestId: 21 })).toBe(true)
    // A mark whose time is over still is not the AI's move for its URL (the load can come late; the closed side).
    w.gate.pageChoseLoad(3, 'https://public.test/page', 'https://nas.test/late')
    w.advance(5_001)
    expect(await w.gate.beforeRequest({ contentsId: 3, url: 'https://nas.test/late', mainFrame: true, requestId: 22 })).toBe(true)
    // While a mark of the page waits, a browser-started load of another URL to the consented key cannot be told apart: refused.
    w.gate.pageChoseLoad(4, 'https://public.test/page', 'https://public.test/elsewhere')
    expect(await w.gate.beforeRequest({ contentsId: 4, url: 'https://nas.test/', mainFrame: true, requestId: 23 })).toBe(true)
    // Once the marks are used up (or dropped long after), the AI's own move goes again.
    expect(await w.gate.beforeRequest({ contentsId: 4, url: 'https://public.test/elsewhere', mainFrame: true, requestId: 24 })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 4, url: 'https://nas.test/', mainFrame: true, requestId: 25 })).toBe(false)
  })

  it('security review 4: a mark pushed out by the limit still makes its load the page\'s (never the AI\'s move)', async () => {
    const w = await wired(['nas.test:443'])
    w.gate.pageChoseLoad(7, 'https://public.test/page', 'https://nas.test/first')
    for (let at = 0; at < MAX_PAGE_CHOSEN; at++) w.gate.pageChoseLoad(7, 'https://public.test/page', `https://public.test/o${at}`)
    // Every other mark is used up by its own load; the first one's load comes last.
    let id = 500
    for (let at = 0; at < MAX_PAGE_CHOSEN; at++) await w.gate.beforeRequest({ contentsId: 7, url: `https://public.test/o${at}`, mainFrame: true, requestId: ++id })
    expect(await w.gate.beforeRequest({ contentsId: 7, url: 'https://nas.test/first', mainFrame: true, requestId: ++id })).toBe(true)
  })

  it('security review 5: time alone never turns a mark into the AI\'s move', async () => {
    const w = await wired(['nas.test:443'])
    w.gate.pageChoseLoad(8, 'https://public.test/page', 'https://nas.test/late')
    w.advance(24 * 60 * 60_000)
    expect(await w.gate.beforeRequest({ contentsId: 8, url: 'https://nas.test/late', mainFrame: true, requestId: 600 })).toBe(true)
    // The page going away is what clears its marks.
    w.gate.forget(8)
    expect(await w.gate.beforeRequest({ contentsId: 8, url: 'https://nas.test/late', mainFrame: true, requestId: 601 })).toBe(false)
  })

  it('security review 3: a window.open with no referrer is opaque; the consented page itself (its own referrer) opens its own address', async () => {
    const w = await wired(['nas.test:443'])
    w.gate.pageChoseLoad(6, '', 'https://nas.test/delete')
    expect(await w.gate.beforeRequest({ contentsId: 6, url: 'https://nas.test/delete', mainFrame: true, requestId: 40 })).toBe(true)
    w.gate.pageChoseLoad(6, 'https://ads.test/frame', 'https://nas.test/delete')
    expect(await w.gate.beforeRequest({ contentsId: 6, url: 'https://nas.test/delete', mainFrame: true, requestId: 41 })).toBe(true)
    w.gate.pageChoseLoad(6, 'https://nas.test/ui', 'https://nas.test/settings')
    expect(await w.gate.beforeRequest({ contentsId: 6, url: 'https://nas.test/settings', mainFrame: true, requestId: 42 })).toBe(false)
  })

  it('TODO 1413 (4): the proxy connects a consented inner key only right after the gate let a request to it out (a request queued before the consent does not ride on it)', async () => {
    const w = await wired(['nas.test:443'])
    // Nothing approved yet: a tunnel that got past the gate before the consent existed is refused.
    expect((await connectThrough(await portOf(w.proxy), 'nas.test:443')).status).toContain('403')
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/', mainFrame: true, requestId: 1 })).toBe(false)
    expect(w.gate.innerApproved('nas.test:443')).toBe(true)
    expect((await connectThrough(await portOf(w.proxy), 'nas.test:443')).status).toContain('200')
    w.advance(INNER_APPROVAL_MS + 1)
    expect(w.gate.innerApproved('nas.test:443')).toBe(false)
    expect((await connectThrough(await portOf(w.proxy), 'nas.test:443')).status).toContain('403')
  })

  it('TODO 1413 (5): the 256-name limit is counted again when the AI or the person moves the page and the move commits, not for the tab\'s whole life', async () => {
    const w = await wired()
    const sub = (url: string) => ({ contentsId: 4, url, initiatorOrigin: 'https://news.test' })
    let id = 100
    const move = async (url: string): Promise<boolean> => {
      const refused = await w.gate.beforeRequest({ contentsId: 4, url, mainFrame: true, requestId: ++id })
      w.gate.mainFrameCommitted(4)
      return refused
    }
    for (let site = 0; site < 3; site++) {
      expect(await move(`https://site${site}.test/`)).toBe(false)
      for (let at = 0; at < MAX_NAMES_PER_PAGE; at++) expect(await w.gate.beforeRequest(sub(`https://s${site}-n${at}.test/`))).toBe(false)
      expect(await w.gate.beforeRequest(sub(`https://s${site}-over.test/`))).toBe(true)
    }
    // A redirect hop of the same move does not start the count again (it is counted as the page's).
    expect(await w.gate.beforeRequest({ contentsId: 4, url: 'https://site9.test/', mainFrame: true, requestId: id })).toBe(true)
    // The AI's next move is never held up by the full page it leaves.
    expect(await move('https://site10.test/')).toBe(false)
  })

  it('security review 2: the page cannot lift the name limit by moving itself, nor by a move that is refused or never commits', async () => {
    const w = await wired(['nas.test:443'])
    const sub = (url: string) => ({ contentsId: 5, url, initiatorOrigin: 'https://news.test' })
    for (let at = 0; at < MAX_NAMES_PER_PAGE; at++) await w.gate.beforeRequest(sub(`https://f${at}.test/`))
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    // The page's own navigation (a link, `location`) - even committed - does not count again.
    await w.gate.beforeRequest({ contentsId: 5, url: 'https://news.test/next', mainFrame: true, requestId: 300, initiatorOrigin: 'https://news.test' })
    w.gate.mainFrameCommitted(5)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    // A browser-started move that was refused (another page's consent) does not either.
    w.gate.pageChoseLoad(5, 'https://news.test/', 'https://elsewhere.test/')
    expect(await w.gate.beforeRequest({ contentsId: 5, url: 'https://nas.test/', mainFrame: true, requestId: 301 })).toBe(true)
    w.gate.mainFrameCommitted(5)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    // The page's own window.open load (its mark) is the page's: counted, so refused at the limit, and no new page.
    expect(await w.gate.beforeRequest({ contentsId: 5, url: 'https://elsewhere.test/', mainFrame: true, requestId: 302 })).toBe(true)
    w.gate.mainFrameCommitted(5)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    // A browser-started move let out but not committed yet: the count stays until it commits.
    expect(await w.gate.beforeRequest({ contentsId: 5, url: 'https://ai-move.test/', mainFrame: true, requestId: 303 })).toBe(false)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    w.gate.mainFrameCommitted(5)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(false)
  })

  it('review 2 (a)(c): reload, back and forward to an entry another page chose are that page\'s, not the AI\'s move (Electron 44 sends them without an initiator)', async () => {
    const w = await wired(['nas.test:443'])
    // The page's window.open, refused; its error page stays in the history under the URL, and a reload of it comes with no initiator.
    w.gate.pageChoseLoad(1, 'https://public.test/page', 'https://nas.test/delete')
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/delete', mainFrame: true, requestId: 800 })).toBe(true)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/delete#x', mainFrame: true, requestId: 801 })).toBe(true)
    // The page's link, refused; the page's history.back() / forward to it comes with no initiator too.
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/wipe', mainFrame: true, requestId: 802, initiatorOrigin: 'https://public.test' })).toBe(true)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/wipe', mainFrame: true, requestId: 803 })).toBe(true)
    // A hop another server chose for the AI's move.
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://public.test/r', mainFrame: true, requestId: 804 })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/reset', mainFrame: true, requestId: 804 })).toBe(true)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/reset', mainFrame: true, requestId: 805 })).toBe(true)
    // The consented page's own choice goes again, and so does the AI's move to an address no other page chose.
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/home', mainFrame: true, requestId: 806, initiatorOrigin: 'https://nas.test' })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/home', mainFrame: true, requestId: 807 })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/', mainFrame: true, requestId: 808 })).toBe(false)
    // Another tab is not affected, and the page going away forgets it.
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/delete', mainFrame: true, requestId: 809 })).toBe(false)
    w.gate.forget(1)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/delete', mainFrame: true, requestId: 810 })).toBe(false)
  })

  it('review 2: past the limit of remembered choices the page\'s browser-started loads are opaque (nothing chosen is forgotten into the AI\'s move)', async () => {
    const w = await wired(['nas.test:443'])
    let id = 900
    expect(await w.gate.beforeRequest({ contentsId: 3, url: 'https://nas.test/x', mainFrame: true, requestId: ++id, initiatorOrigin: 'https://public.test' })).toBe(true)
    for (let at = 0; at < MAX_CHOSEN_HISTORY; at++) {
      await w.gate.beforeRequest({ contentsId: 3, url: `https://other${at}.test/`, mainFrame: true, requestId: ++id, initiatorOrigin: 'https://public.test' })
    }
    expect(await w.gate.beforeRequest({ contentsId: 3, url: 'https://nas.test/x', mainFrame: true, requestId: ++id })).toBe(true)
    expect(await w.gate.beforeRequest({ contentsId: 3, url: 'https://nas.test/', mainFrame: true, requestId: ++id })).toBe(true)
  })

  it('review 7: a move the AI let out that never commits (204, a download, a refused redirect) does not lift the count at the page\'s next commit', async () => {
    const w = await wired()
    const sub = (url: string) => ({ contentsId: 9, url, initiatorOrigin: 'https://news.test' })
    for (let at = 0; at < MAX_NAMES_PER_PAGE; at++) await w.gate.beforeRequest(sub(`https://g${at}.test/`))
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    // The AI's move is let out, then the load stops without a commit (electron: did-stop-loading, or did-fail-load of the main frame).
    expect(await w.gate.beforeRequest({ contentsId: 9, url: 'https://files.test/report.zip', mainFrame: true, requestId: 950 })).toBe(false)
    w.gate.mainFrameEnded(9)
    // The page's own navigation commits next: it is still the same count.
    await w.gate.beforeRequest({ contentsId: 9, url: 'https://news.test/next', mainFrame: true, requestId: 951, initiatorOrigin: 'https://news.test' })
    w.gate.mainFrameCommitted(9)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(true)
    // A move that commits still starts the count again (the commit comes before loading stops).
    expect(await w.gate.beforeRequest({ contentsId: 9, url: 'https://elsewhere.test/', mainFrame: true, requestId: 952 })).toBe(false)
    w.gate.mainFrameCommitted(9)
    w.gate.mainFrameEnded(9)
    expect(await w.gate.beforeRequest(sub('https://over.test/'))).toBe(false)
  })

  it('review 1: a redirect another server chose is not the consented page\'s own request, for a sub-request and for a page-started navigation', async () => {
    const w = await wired(['nas.test:443'])
    const nas = 'https://nas.test'
    // The consented page's <img src=https://evil.test/x>; evil answers 302 to the consented address (a CSRF the page never chose).
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://evil.test/x', requestId: 700, initiatorOrigin: nas })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/api/delete', requestId: 700, initiatorOrigin: nas })).toBe(true)
    // The consented page's link to evil, which answers 302 back to the consented address.
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://evil.test/go', mainFrame: true, requestId: 701, initiatorOrigin: nas })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/delete', mainFrame: true, requestId: 701, initiatorOrigin: nas })).toBe(true)
    // A redirect the consented address chose itself goes on (both the initiator and the hop before are its own).
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/a', requestId: 702, initiatorOrigin: nas })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/b', requestId: 702, initiatorOrigin: nas })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/login', mainFrame: true, requestId: 703, initiatorOrigin: nas })).toBe(false)
    expect(await w.gate.beforeRequest({ contentsId: 1, url: 'https://nas.test/home', mainFrame: true, requestId: 703, initiatorOrigin: nas })).toBe(false)
    // Another page's request that the consented address redirects within itself is still not the consented page's own.
    expect(await w.gate.beforeRequest({ contentsId: 2, url: 'https://nas.test/a', requestId: 704, initiatorOrigin: 'https://public.test' })).toBe(true)
  })
})

describe('the request gate without the proxy (the stage 1 shape behind a system proxy; since stage 2 and TODO 1427 (1) the session is never left on it)', () => {
  it('TODO 1413 (6): behind a loopback system proxy every address Chromium reports is the proxy\'s, so every response is cancelled and its name taken as inside', async () => {
    const book = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
    const gate = new AgentRequestGate({ book, allowed: () => false, resolve: async () => [{ address: '93.184.216.34', family: 4 }], viaProxy: () => false })
    expect(await gate.beforeRequest({ contentsId: 1, url: 'https://news.example/', mainFrame: true, requestId: 1 })).toBe(false)
    expect(gate.atHeaders({ contentsId: 1, url: 'https://news.example/', ip: '127.0.0.1', mainFrame: true })).toBe(true)
    expect(book.isKnownInnerHost('news.example')).toBe(true)
    expect(await book.siteOf(1, 'https://news.example/')).toEqual({ ok: true, key: 'news.example:443', inner: true })
  })
})

describe("review A-1: the request gate reads this Mac's own addresses as inside, like the proxy", () => {
  it('a literal of an interface address is refused before the request leaves (no consent)', async () => {
    const book = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
    const gate = new AgentRequestGate({ book, allowed: () => false, resolve: async () => [], viaProxy: () => true, localAddresses: () => ['2a00:1450::5'] })
    expect(await gate.beforeRequest({ contentsId: 1, url: 'http://[2a00:1450::5]:3000/', requestId: 1, initiatorOrigin: 'https://p.example' })).toBe(true)
    expect(await gate.beforeRequest({ contentsId: 1, url: 'http://[2a00:1450::6]:3000/', requestId: 2, initiatorOrigin: 'https://p.example' })).toBe(false)
  })
})

async function portOf(proxy: AgentProxy): Promise<number> {
  const address = (proxy as unknown as { server: Server }).server.address()
  return typeof address === 'object' && address !== null ? address.port : 0
}
