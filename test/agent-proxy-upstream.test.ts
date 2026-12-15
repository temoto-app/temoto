/**
 * TODO 1410 (14) stage 2 / TODO 1427 (2) (ARCHITECTURE 7.6.10 13.5): main's proxy for the AI's session chained to the system's proxy,
 * `by-ip`. Real loopback sockets: a fake upstream HTTP proxy and a fake SOCKS5 proxy record what they are asked for and lead the
 * made-up addresses (`203.0.113.x` public, `10.0.0.x` inside) to local fixtures. The rule is what Chromium's `resolveProxy` would answer
 * (a PAC script evaluated), given by a fake. Neither the model nor Electron is used.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http'
import { connect, createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net'
import { AGENT_PROXY_USER, AgentProxy, INNER_SYSTEM_FRESH_MS, MAX_PROXY_RECORDS, ROUTE_REUSE_MS, SYSTEM_ENDPOINTS_MS, routeUrlOf, type AgentProxyDeps } from '../src/main/web/agent-proxy.js'
import { ipv6Bytes, openUpstreamTunnel, parseUpstreamRule } from '../src/main/web/agent-upstream.js'
import { parseScutilProxy } from '../src/main/os/system-proxy.js'

const TOKEN = 'test-token'
const AUTH = `Basic ${Buffer.from(`${AGENT_PROXY_USER}:${TOKEN}`).toString('base64')}`

const ANSWERS: Readonly<Record<string, readonly string[]>> = {
  'public.test': ['203.0.113.10'],
  'direct.test': ['203.0.113.11'],
  'rebind.test': ['10.0.0.9'],
  'loop.test': ['127.0.0.1'],
  'self.test': ['2a00:1450::5']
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

interface Net {
  readonly publicHits: string[]
  readonly innerHits: string[]
  /** What the upstream HTTP proxy was asked for (`CONNECT authority`, or the method and URL of anything else). */
  readonly upstreamAsked: string[]
  readonly socksAsked: string[]
  readonly ports: { publicHttp: number; innerHttp: number; upstream: number; socks: number; down: number }
  /** What the upstream answers to a CONNECT (null: it tunnels). */
  upstreamAnswer: string | null
  /** Whether the SOCKS5 fixture asks for a password. */
  socksAuth: boolean
}

/** The made-up network as seen from the upstream (and from main's direct dial). */
function fixturePortOf(n: Net, address: string): number {
  if (address.startsWith('203.0.113.') || address.startsWith('45.33.') || address.startsWith('2a00:')) return n.ports.publicHttp
  if (address.startsWith('10.') || address.startsWith('192.168.') || address === '127.0.0.1' || address === '::1') return n.ports.innerHttp
  return 1
}

async function network(): Promise<Net> {
  const n = {
    publicHits: [] as string[],
    innerHits: [] as string[],
    upstreamAsked: [] as string[],
    socksAsked: [] as string[],
    ports: { publicHttp: 0, innerHttp: 0, upstream: 0, socks: 0, down: 0 },
    upstreamAnswer: null as string | null,
    socksAuth: false
  }
  const publicHttp = createHttpServer((req, res) => {
    n.publicHits.push(`${req.method} ${req.url} host=${req.headers.host}`)
    res.end(`public ${req.url}`)
  })
  const innerHttp = createHttpServer((req, res) => {
    n.innerHits.push(`${req.method} ${req.url}`)
    res.end('inner')
  })
  const upstream = createHttpServer((req, res) => {
    n.upstreamAsked.push(`${req.method} ${req.url}`)
    res.writeHead(400)
    res.end()
  })
  upstream.on('connect', (req, socket: Socket, head: Buffer) => {
    n.upstreamAsked.push(`CONNECT ${req.url}`)
    socket.on('error', () => undefined)
    if (n.upstreamAnswer !== null) {
      socket.end(`${n.upstreamAnswer}\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    const host = String(req.url).replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    const out = connect({ host: '127.0.0.1', port: fixturePortOf(n, host) }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) out.write(head)
      out.pipe(socket)
      socket.pipe(out)
    })
    out.on('error', () => socket.destroy())
  })
  const socks = createTcpServer((socket) => {
    socket.on('error', () => undefined)
    let stage = 0
    socket.on('data', (chunk) => {
      if (stage === 0) {
        stage = 1
        socket.write(Buffer.from([5, n.socksAuth ? 2 : 0]))
        if (n.socksAuth) socket.end()
        return
      }
      if (stage !== 1) return
      stage = 2
      const atyp = chunk[3]
      const address = atyp === 1 ? [...chunk.subarray(4, 8)].join('.') : atyp === 4 ? 'v6' : `name:${chunk.subarray(5, 5 + chunk[4]!).toString()}`
      const port = chunk.readUInt16BE(chunk.length - 2)
      n.socksAsked.push(`${address}:${port}`)
      socket.pause()
      const out = connect({ host: '127.0.0.1', port: fixturePortOf(n, address) }, () => {
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        out.pipe(socket)
        socket.pipe(out)
        socket.resume()
      })
      out.on('error', () => socket.destroy())
    })
  })
  // A port that refuses connections (an upstream that is down).
  const downServer = createTcpServer()
  n.ports.publicHttp = await listen(publicHttp)
  n.ports.innerHttp = await listen(innerHttp)
  n.ports.upstream = await listen(upstream)
  n.ports.socks = await listen(socks)
  n.ports.down = await listen(downServer)
  await closeServer(downServer)
  cleanup.push(async () => {
    for (const server of [publicHttp, innerHttp, upstream, socks]) await closeServer(server)
  })
  return n
}

async function startProxy(
  n: Net,
  rule: (url: string) => string | Promise<string>,
  deps: Partial<AgentProxyDeps> = {}
): Promise<{ proxy: AgentProxy; port: number; asked: string[] }> {
  const asked: string[] = []
  const proxy = new AgentProxy({
    token: TOKEN,
    resolve: async (hostname) => {
      const answers = ANSWERS[hostname]
      if (answers === undefined) throw new Error('ENOTFOUND')
      return answers.map((address) => ({ address, family: 4 }))
    },
    allowInner: () => false,
    dial: (address) => connect({ host: '127.0.0.1', port: fixturePortOf(n, address) }),
    upstreamOf: async (url) => {
      asked.push(url)
      return rule(url)
    },
    ...deps
  })
  const port = await proxy.listen()
  cleanup.push(() => proxy.close())
  return { proxy, port, asked }
}

function connectThrough(port: number, authority: string): Promise<{ status: string; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    cleanup.push(async () => void socket.destroy())
    let head = ''
    socket.on('error', reject)
    socket.on('connect', () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${AUTH}\r\n\r\n`))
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

function plainThrough(port: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: url, headers: { 'Proxy-Authorization': AUTH, Connection: 'close' } }, (res) => {
      let body = ''
      res.on('data', (chunk) => (body += String(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('reading the system proxy rule (TODO 1410 (14) stage 2)', () => {
  it('reads the entries Chromium answers, in order; an unknown entry ends the list (never skipped over to a DIRECT behind it)', () => {
    expect(parseUpstreamRule('PROXY 127.0.0.1:7890; DIRECT')).toEqual([{ kind: 'http', host: '127.0.0.1', port: 7890 }, { kind: 'direct' }])
    expect(parseUpstreamRule('DIRECT')).toEqual([{ kind: 'direct' }])
    expect(parseUpstreamRule('SOCKS5 [::1]:1080;SOCKS proxy.corp:1080')).toEqual([
      { kind: 'socks5', host: '::1', port: 1080 },
      { kind: 'socks4', host: 'proxy.corp', port: 1080 }
    ])
    expect(parseUpstreamRule('HTTPS secure.corp:443; DIRECT')).toEqual([])
    expect(parseUpstreamRule('PROXY a.corp:8080; QUIC q.corp:443; DIRECT')).toEqual([{ kind: 'http', host: 'a.corp', port: 8080 }])
    for (const bad of ['', 'PROXY', 'PROXY a.corp', 'PROXY a.corp:0', 'PROXY a b:1', 'DIRECT x', 'PROXY [zz]:1', 'garbage']) {
      expect(parseUpstreamRule(bad), bad).toEqual([])
    }
    expect(parseUpstreamRule('PROXY a:1; PROXY b:2; PROXY c:3; DIRECT')).toHaveLength(3)
  })

  it('asks the rule for the scheme, the name and the port only (never a path); a tunnel is asked as https', () => {
    expect(routeUrlOf({ hostname: 'a.example', port: 443 }, 'https')).toBe('https://a.example/')
    expect(routeUrlOf({ hostname: 'a.example', port: 8443 }, 'https')).toBe('https://a.example:8443/')
    expect(routeUrlOf({ hostname: '[::1]', port: 80 }, 'http')).toBe('http://[::1]/')
    expect([...ipv6Bytes('::1')]).toEqual([...Buffer.alloc(15), 1])
    expect(ipv6Bytes('2001:db8::ffff:10.0.0.1').toString('hex')).toBe('20010db8000000000000ffff0a000001')
  })
})

describe("main's proxy chained to the system's proxy, by-ip (TODO 1410 (14) stage 2)", () => {
  it('a tunnel and a plain request go through the upstream to the checked address, never the name; the record is the target\'s address (TODO 1413 (6))', async () => {
    const n = await network()
    const { proxy, port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}`)
    const tunnel = await connectThrough(port, 'public.test:443')
    expect(tunnel.status).toContain('200')
    expect(await exchange(tunnel.socket, 'GET /t HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n')).toContain('public /t')
    const plain = await plainThrough(port, 'http://public.test/p?q=1')
    expect(plain).toEqual({ status: 200, body: 'public /p?q=1' })
    expect(n.upstreamAsked).toEqual(['CONNECT 203.0.113.10:443', 'CONNECT 203.0.113.10:80'])
    // The page's server sees the name as the Host (the tunnel carries main's own request), not the address.
    expect(n.publicHits).toEqual(['GET /t host=public.test', 'GET /p?q=1 host=public.test'])
    // Behind a loopback upstream the address of the response is the site's, not 127.0.0.1 (stage 1 cancelled every response there).
    expect(proxy.addressOf('public.test', 443)).toBe('203.0.113.10')
    expect(proxy.stats.upstream).toBe(2)
  })

  it('DNS rebinding through the upstream: a name answering inside is refused before the upstream is asked anything', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}`)
    expect((await connectThrough(port, 'rebind.test:443')).status).toContain('403')
    expect((await plainThrough(port, 'http://rebind.test/admin')).status).toBe(403)
    expect((await connectThrough(port, '10.0.0.9:6379')).status).toContain('403')
    expect(n.upstreamAsked).toEqual([])
    expect(n.innerHits).toEqual([])
  })

  it('a name only the upstream could resolve stays closed (by-ip): the upstream is not asked for it', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}`)
    expect((await connectThrough(port, 'intranet-only.corp:443')).status).toContain('403')
    expect(n.upstreamAsked).toEqual([])
  })

  it('TODO 1427 (2): a PAC script that sends only some names to the upstream - those go through it, the rest go direct', async () => {
    const n = await network()
    const { port, asked } = await startProxy(n, (url) => (url.startsWith('https://public.test') ? `PROXY 127.0.0.1:${n.ports.upstream}` : 'DIRECT'))
    expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    expect((await connectThrough(port, 'direct.test:443')).status).toContain('200')
    expect(n.upstreamAsked).toEqual(['CONNECT 203.0.113.10:443'])
    expect(asked).toEqual(['https://public.test/', 'https://direct.test/'])
  })

  it("the upstream's own address and port is never a destination of the AI's pages, even with a consent (the ClashX shape)", async () => {
    const n = await network()
    const { proxy, port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}`, { allowInner: () => true })
    await proxy.learnUpstreams(['https://example.com/'])
    for (const authority of [`127.0.0.1:${n.ports.upstream}`, `localhost:${n.ports.upstream}`, `[::ffff:127.0.0.1]:${n.ports.upstream}`]) {
      expect((await connectThrough(port, authority)).status, authority).toContain('403')
    }
    // A name that resolves to it, and main's own port.
    expect((await connectThrough(port, `loop.test:${n.ports.upstream}`)).status).toContain('403')
    expect((await connectThrough(port, `127.0.0.1:${port}`)).status).toContain('403')
    expect(n.upstreamAsked).toEqual([])
    // Another loopback port with a consent goes direct (this Mac itself is never sent to an upstream).
    expect((await connectThrough(port, `127.0.0.1:6379`)).status).toContain('200')
    expect(n.upstreamAsked).toEqual([])
  })

  it('an upstream that says no (407, 403) refuses the request; nothing falls back to DIRECT', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}; DIRECT`)
    n.upstreamAnswer = 'HTTP/1.1 407 Proxy Authentication Required'
    expect((await connectThrough(port, 'public.test:443')).status).toContain('403')
    n.upstreamAnswer = 'HTTP/1.1 403 Forbidden'
    expect((await plainThrough(port, 'http://public.test/x')).status).toBe(403)
    expect(n.publicHits).toEqual([])
  })

  it('an upstream that is down passes to the next entry, as Chromium does; a rule with nothing usable refuses', async () => {
    const n = await network()
    const { port } = await startProxy(n, (url) =>
      url.includes('public.test') ? `PROXY 127.0.0.1:${n.ports.down}; DIRECT` : url.includes('direct.test') ? 'HTTPS secure.corp:443' : 'nonsense'
    )
    expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    expect((await connectThrough(port, 'direct.test:443')).status).toContain('403')
    expect((await plainThrough(port, 'http://direct.test/')).status).toBe(403)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(n.publicHits).toEqual([])
  })

  it('a rule that cannot be resolved (rejected or never answered) refuses the request, with nothing connected', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => Promise.reject(new Error('no PAC')))
    expect((await connectThrough(port, 'public.test:443')).status).toContain('403')
    expect(n.publicHits).toEqual([])
  })

  it('a change of the system settings is seen once the reused rule expires', async () => {
    const n = await network()
    let now = 1_000
    let rule = 'DIRECT'
    const { port } = await startProxy(n, () => rule, { now: () => now })
    expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    rule = `PROXY 127.0.0.1:${n.ports.upstream}`
    expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    expect(n.upstreamAsked).toEqual([])
    now += ROUTE_REUSE_MS + 1
    expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    expect(n.upstreamAsked).toEqual(['CONNECT 203.0.113.10:443'])
  })

  it('a SOCKS5 upstream is asked for the checked address (never a domain name); one that wants a password is not used', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => `SOCKS5 127.0.0.1:${n.ports.socks}`)
    const tunnel = await connectThrough(port, 'public.test:443')
    expect(tunnel.status).toContain('200')
    expect(await exchange(tunnel.socket, 'GET /s HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n')).toContain('public /s')
    expect(n.socksAsked).toEqual(['203.0.113.10:443'])
    n.socksAuth = true
    expect((await connectThrough(port, 'direct.test:443')).status).toContain('403')
  })

  it("security review 2: this Mac's other names (0.0.0.0/8, ::, another 127.x, its own interface addresses) are the same never-destinations and go direct", async () => {
    const n = await network()
    const { proxy, port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}`, {
      allowInner: () => true,
      localAddresses: () => ['192.168.1.50', 'fe80::1']
    })
    await proxy.learnUpstreams(['https://example.com/'])
    for (const authority of [
      `0.0.0.0:${n.ports.upstream}`,
      `0.1.2.3:${n.ports.upstream}`,
      `[::]:${n.ports.upstream}`,
      `127.0.0.2:${n.ports.upstream}`,
      `192.168.1.50:${n.ports.upstream}`,
      `0.0.0.0:${port}`,
      `192.168.1.50:${port}`
    ]) {
      expect((await connectThrough(port, authority)).status, authority).toContain('403')
    }
    expect(n.upstreamAsked).toEqual([])
    // This Mac's own interface address on another port (consented) goes direct, never to the upstream.
    expect((await connectThrough(port, '192.168.1.50:6379')).status).toContain('200')
    expect(n.upstreamAsked).toEqual([])
  })

  it('security review 1: every upstream the system settings name is a never-destination before any rule names it', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => 'DIRECT', {
      allowInner: () => true,
      systemEndpoints: async () => ({ complete: true, endpoints: [{ host: '127.0.0.1', port: 7890 }, { host: 'rebind.test', port: 8080 }] })
    })
    for (const authority of ['127.0.0.1:7890', '0.0.0.0:7890', 'localhost:7890', 'rebind.test:8080', '10.0.0.9:8080']) {
      expect((await connectThrough(port, authority)).status, authority).toContain('403')
    }
    // Other consented inner destinations are not touched by a complete list.
    expect((await connectThrough(port, '127.0.0.1:6379')).status).toContain('200')
  })

  it('security review 1: when the settings may name an upstream not listed (a PAC script, a failed read), every inner destination is refused; public ones are not', async () => {
    const n = await network()
    for (const systemEndpoints of [async () => ({ complete: false, endpoints: [] }), () => Promise.reject(new Error('scutil'))]) {
      const { port } = await startProxy(n, () => 'DIRECT', { allowInner: () => true, systemEndpoints })
      for (const authority of ['127.0.0.1:6379', '10.0.0.9:443', 'rebind.test:443']) {
        expect((await connectThrough(port, authority)).status, authority).toContain('403')
      }
      expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    }
    expect(n.innerHits).toEqual([])
  })

  it('reads scutil --proxy: every proxy host and port, enabled or not; a PAC script or discovery leaves the list incomplete', () => {
    const fixed = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
  SOCKSPort : 7891
  SOCKSProxy : Proxy.Corp
}`
    const read = parseScutilProxy(fixed)
    expect(read.complete).toBe(true)
    expect(read.endpoints).toEqual(
      expect.arrayContaining([
        { host: '127.0.0.1', port: 7890 },
        { host: '127.0.0.1', port: 7891 },
        { host: 'proxy.corp', port: 7890 },
        { host: 'proxy.corp', port: 7891 }
      ])
    )
    expect(parseScutilProxy('<dictionary> {\n  FTPPassive : 1\n}')).toEqual({ complete: true, endpoints: [] })
    expect(parseScutilProxy(`${fixed.slice(0, -1)}  ProxyAutoConfigEnable : 1\n}`).complete).toBe(false)
    expect(parseScutilProxy('<dictionary> {\n  ProxyAutoDiscoveryEnable : 1\n}').complete).toBe(false)
    expect(parseScutilProxy('<dictionary> {\n  HTTPProxy : a.corp\n}').complete).toBe(false)
    expect(parseScutilProxy('').complete).toBe(false)
  })

  it('security review 3: a kind with a proxy host and no port of its own leaves the list incomplete (another kind\'s port does not stand in), in a scoped dictionary too', () => {
    expect(parseScutilProxy('<dictionary> {\n  HTTPPort : 8080\n  HTTPProxy : a.corp\n  SOCKSProxy : b.corp\n}').complete).toBe(false)
    const scoped = `<dictionary> {
  HTTPPort : 8080
  HTTPProxy : a.corp
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPSProxy : c.corp
    }
  }
}`
    expect(parseScutilProxy(scoped).complete).toBe(false)
    // An array closing before the pair does not end the dictionary early.
    expect(parseScutilProxy('<dictionary> {\n  HTTPProxy : a.corp\n  ExceptionsList : <array> {\n    0 : *.local\n  }\n  HTTPPort : 8080\n}').complete).toBe(true)
    const paired = parseScutilProxy('<dictionary> {\n  HTTPPort : 8080\n  HTTPProxy : a.corp\n  SOCKSPort : 1080\n  SOCKSProxy : b.corp\n}')
    expect(paired.complete).toBe(true)
    expect(paired.endpoints).toEqual(expect.arrayContaining([{ host: 'a.corp', port: 8080 }, { host: 'b.corp', port: 1080 }]))
  })

  it('security review 4: a public destination is checked against the list read again too (an upstream on a public address); a rule naming an unlisted upstream reads the list again at once', async () => {
    const n = await network()
    let now = 1_000
    let listed: { host: string; port: number }[] = []
    let reads = 0
    let rule = 'DIRECT'
    const { port } = await startProxy(n, () => rule, {
      now: () => now,
      systemEndpoints: async () => (reads++, { complete: true, endpoints: listed })
    })
    expect((await connectThrough(port, '203.0.113.99:3128')).status).toContain('200')
    listed = [{ host: '203.0.113.99', port: 3128 }]
    now += SYSTEM_ENDPOINTS_MS + 1
    expect((await connectThrough(port, '203.0.113.99:3128')).status).toContain('403')
    // A rule that names an upstream the list did not have: the list is stale, read again before the next decision.
    const before = reads
    rule = `PROXY 127.0.0.1:${n.ports.down}; DIRECT`
    now += ROUTE_REUSE_MS + 1
    listed = [{ host: '203.0.113.99', port: 3128 }, { host: '203.0.113.88', port: 8080 }]
    await connectThrough(port, 'public.test:443')
    expect((await connectThrough(port, '203.0.113.88:8080')).status).toContain('403')
    expect(reads).toBeGreaterThan(before)
  })

  it('review (mid 1): addresses learned from upstream connections never fill the list into refusing everything', async () => {
    const n = await network()
    const { proxy, port } = await startProxy(n, () => 'DIRECT')
    const learn = (proxy as unknown as { noteLearned(address: string, port: number): void }).noteLearned.bind(proxy)
    for (let at = 0; at < 600; at++) learn(`45.33.${at >> 8}.${at & 0xff}`, 8080)
    expect((await connectThrough(port, 'public.test:443')).status).toContain('200')
    expect((await connectThrough(port, '45.33.9.9:443')).status).toContain('200')
    // The newest learned ones are still never-destinations.
    expect((await connectThrough(port, '45.33.2.87:8080')).status).toContain('403')
    // Security review 5: nothing learned is dropped into a destination - the first one, and one never kept past the limit, are refused.
    expect((await connectThrough(port, '45.33.0.0:8080')).status).toContain('403')
    expect((await connectThrough(port, '45.33.9.9:8080')).status).toContain('403')
  })

  it("security review 5: a named upstream is matched by its name's addresses as looked up now (no bounded list to fall out of); a failed look-up refuses", async () => {
    const n = await network()
    const { proxy, port } = await startProxy(n, () => 'PROXY public.test:3128; DIRECT')
    await proxy.learnUpstreams(['https://example.com/'])
    // public.test answers 203.0.113.10: the same address on the upstream's port is the upstream.
    expect((await connectThrough(port, '203.0.113.10:3128')).status).toContain('403')
    expect((await connectThrough(port, 'direct.test:443')).status).toContain('200')
    const gone = await startProxy(n, () => 'PROXY nowhere.test:3128; DIRECT')
    await gone.proxy.learnUpstreams(['https://example.com/'])
    expect((await connectThrough(gone.port, '203.0.113.10:3128')).status).toContain('403')
    expect((await connectThrough(gone.port, '203.0.113.10:443')).status).toContain('200')
  })

  it('review (low 1): an upstream that cannot reach any checked address does not fall back to DIRECT', async () => {
    const n = await network()
    const { port } = await startProxy(n, () => `PROXY 127.0.0.1:${n.ports.upstream}; DIRECT`)
    n.upstreamAnswer = 'HTTP/1.1 502 Bad Gateway'
    expect((await connectThrough(port, 'public.test:443')).status).toContain('403')
    expect(n.publicHits).toEqual([])
  })

  it('review (low 2 / 3): an upstream written in a long IPv6 form or a short IPv4 form is the same never-destination', async () => {
    const n = await network()
    const long = await startProxy(n, () => 'PROXY [0:0:0:0:0:0:0:1]:7890', { allowInner: () => true })
    await long.proxy.learnUpstreams(['https://example.com/'])
    for (const authority of ['[::1]:7890', '127.0.0.1:7890']) {
      expect((await connectThrough(long.port, authority)).status, authority).toContain('403')
    }
    const short = await startProxy(n, () => 'DIRECT', {
      allowInner: () => true,
      systemEndpoints: async () => ({ complete: true, endpoints: [{ host: '127.1', port: 7891 }] })
    })
    for (const authority of ['127.0.0.1:7891', '[::ffff:127.0.0.1]:7891']) {
      expect((await connectThrough(short.port, authority)).status, authority).toContain('403')
    }
    // The list stays complete (the short form is an address, not a name to look up): other consented inner ports pass.
    expect((await connectThrough(short.port, '127.0.0.1:6379')).status).toContain('200')
  })

  it('security review 5: an inner destination is decided on a list read just now, not on one reused for 30 seconds', async () => {
    const n = await network()
    let now = 1_000
    let listed: { host: string; port: number }[] = []
    const { port } = await startProxy(n, () => 'DIRECT', {
      now: () => now,
      allowInner: () => true,
      systemEndpoints: async () => ({ complete: true, endpoints: listed })
    })
    expect((await connectThrough(port, '127.0.0.1:7890')).status).toContain('200')
    listed = [{ host: '127.0.0.1', port: 7890 }]
    now += INNER_SYSTEM_FRESH_MS + 1
    expect(INNER_SYSTEM_FRESH_MS + 1).toBeLessThan(SYSTEM_ENDPOINTS_MS)
    expect((await connectThrough(port, '127.0.0.1:7890')).status).toContain('403')
  })

  it('the look-back sweep: a connected-address record is never dropped; past the limit the proxy says so (the page is then marked unknown)', async () => {
    const n = await network()
    const { proxy } = await startProxy(n, () => 'DIRECT')
    const remember = (proxy as unknown as { remember(target: { hostname: string; port: number }, address: string): void }).remember.bind(proxy)
    for (let at = 0; at < MAX_PROXY_RECORDS + 10; at++) remember({ hostname: `n${at}.test`, port: 443 }, '203.0.113.10')
    expect(proxy.addressOf('n0.test', 443)).toBe('203.0.113.10')
    expect(proxy.recordsOverflowed()).toBe(true)
    expect(proxy.addressOf(`n${MAX_PROXY_RECORDS + 5}.test`, 443)).toBeNull()
  })

  it("review A-1: this Mac's own public address (a global IPv6 of an interface) is inside - by its literal and by a name answering it; a consent is still needed", async () => {
    const n = await network()
    const inner: string[] = []
    const { port } = await startProxy(n, () => 'DIRECT', { localAddresses: () => ['2a00:1450::5'], onInnerName: (name) => void inner.push(name) })
    expect((await connectThrough(port, '[2a00:1450::5]:3000')).status).toContain('403')
    expect((await connectThrough(port, 'self.test:9090')).status).toContain('403')
    expect(n.publicHits).toEqual([])
    expect(inner).toEqual(['self.test'])
  })

  it('review A-3: a decision after the list was found stale does not ride on a read started before; it reads again', async () => {
    const n = await network()
    const pending: ((value: { complete: boolean; endpoints: { host: string; port: number }[] }) => void)[] = []
    const { proxy } = await startProxy(n, () => 'DIRECT', { systemEndpoints: () => new Promise((resolve) => void pending.push(resolve)) })
    const inside = proxy as unknown as { systemComplete(maxAgeMs?: number): Promise<boolean>; markSystemStale(): void }
    const first = inside.systemComplete()
    inside.markSystemStale()
    const second = inside.systemComplete()
    expect(pending).toHaveLength(2)
    pending[0]!({ complete: true, endpoints: [] })
    pending[1]!({ complete: false, endpoints: [] })
    expect(await first).toBe(true)
    expect(await second).toBe(false)
  })

  it('review A-4: one name:port connected both inside and outside within the launch has no single address - it reads as uncertain, not as the last one', async () => {
    const n = await network()
    const { proxy } = await startProxy(n, () => 'DIRECT')
    const remember = (proxy as unknown as { remember(target: { hostname: string; port: number }, address: string): void }).remember.bind(proxy)
    remember({ hostname: 'cdn.test', port: 443 }, '203.0.113.10')
    remember({ hostname: 'cdn.test', port: 443 }, '203.0.113.11')
    expect(proxy.addressOf('cdn.test', 443)).toBe('203.0.113.11')
    expect(proxy.addressUncertain('cdn.test', 443)).toBe(false)
    remember({ hostname: 'nas.test', port: 443 }, '203.0.113.10')
    remember({ hostname: 'nas.test', port: 443 }, '10.0.0.9')
    expect(proxy.addressOf('nas.test', 443)).toBeNull()
    expect(proxy.addressUncertain('nas.test', 443)).toBe(true)
    expect(proxy.addressUncertain('never.test', 443)).toBe(false)
  })

  it("review A-5: a named upstream's answer for matching is reused briefly - requests on its port do not each look it up again", async () => {
    const n = await network()
    const asked: string[] = []
    const { proxy, port } = await startProxy(n, () => 'PROXY up.test:3128; DIRECT', {
      resolve: async (hostname) => {
        asked.push(hostname)
        if (hostname === 'up.test') return [{ address: '10.0.0.77', family: 4 }]
        const answers = ANSWERS[hostname]
        if (answers === undefined) throw new Error('ENOTFOUND')
        return answers.map((address) => ({ address, family: 4 }))
      }
    })
    await proxy.learnUpstreams(['https://example.com/'])
    for (let at = 0; at < 5; at++) await connectThrough(port, '203.0.113.10:3128')
    expect(asked.filter((name) => name === 'up.test').length).toBe(1)
  })

  it('review A-6: a SOCKS4 upstream is asked for the IPv4 address in its own frame; 0x5a opens, anything else does not; an IPv6 address is never asked', async () => {
    const n = await network()
    const seen: string[] = []
    let answer = 0x5a
    let connections = 0
    const socks4 = createTcpServer((socket) => {
      connections += 1
      socket.on('error', () => undefined)
      socket.once('data', (chunk) => {
        seen.push(`${chunk[0]} ${chunk[1]} ${chunk.readUInt16BE(2)} ${[...chunk.subarray(4, 8)].join('.')} ${chunk[8]}`)
        socket.write(Buffer.from([0, answer, 0, 0, 0, 0, 0, 0]))
        if (answer !== 0x5a) return
        const out = connect({ host: '127.0.0.1', port: n.ports.publicHttp }, () => {
          out.pipe(socket)
          socket.pipe(out)
        })
        out.on('error', () => socket.destroy())
      })
    })
    const socksPort = await listen(socks4)
    cleanup.push(() => closeServer(socks4))
    const route = { kind: 'socks4' as const, host: '127.0.0.1', port: socksPort }
    const open = await openUpstreamTunnel(route, '203.0.113.10', 443, { timeoutMs: 2_000 })
    expect(typeof open).not.toBe('string')
    const tunnel = open as Socket
    cleanup.push(async () => void tunnel.destroy())
    tunnel.resume()
    expect(await exchange(tunnel, 'GET /s4 HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n')).toContain('public /s4')
    expect(seen).toEqual(['4 1 443 203.0.113.10 0'])
    answer = 0x5b
    expect(await openUpstreamTunnel(route, '203.0.113.10', 443, { timeoutMs: 2_000 })).toBe('target')
    const before = connections
    expect(await openUpstreamTunnel(route, '2a00:1450::5', 443, { timeoutMs: 2_000 })).toBe('target')
    expect(connections).toBe(before)
  })
})
