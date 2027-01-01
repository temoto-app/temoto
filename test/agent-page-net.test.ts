/**
 * TODO 1575: where a local page the AI opened may connect (`AgentPageNet`), with the real loopback proxy. The public host is a made-up address
 * that `dial` maps to a server of this test; no outside network, no electron.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { AgentPageNet, REQUESTED_MS } from '../src/main/web/agent-page-net.js'

const PUBLIC = '93.184.216.34'
let server: Server
let hits: string[]
let dialed: string[]
let answers: Map<string, string[]>
let now: number
let net: AgentPageNet
let proxyPort: number
let refused: string[]

beforeEach(async () => {
  hits = []
  dialed = []
  refused = []
  now = 1_000_000
  answers = new Map([['cdn.example', [PUBLIC]], ['nas.example', ['192.168.1.20']]])
  server = createServer((req, res) => void (hits.push(req.url ?? ''), res.end('ok')))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  net = new AgentPageNet({
    resolve: async (name) => {
      // A list is used up one answer at a time (rebinding); its last answer stays.
      const list = answers.get(name)
      if (list === undefined) throw new Error('ENOTFOUND')
      const address = list.length > 1 ? list.shift()! : list[0]!
      return [{ address, family: 4 }]
    },
    dial: (address) => {
      dialed.push(address)
      return connect((server.address() as AddressInfo).port, '127.0.0.1')
    },
    now: () => now,
    probeUrls: [],
    log: (_level, event, fields) => void (event.endsWith('efused') ? refused.push(String(fields['reason'])) : undefined)
  })
  net.attach({
    setProxy: async (config) => {
      proxyPort = Number(/:(\d+)$/.exec(config.proxyRules)?.[1])
    },
    closeAllConnections: async () => undefined
  })
  await net.ready()
})

afterEach(async () => {
  await net.close()
  await new Promise((done) => server.close(done))
})

const ask = (url: string, allowed = true): Promise<boolean> => net.refuses({ contentsId: 1, url }, () => allowed)

/** What Chromium does after the request was let out: a CONNECT to the proxy (https, wss, ws and WebRTC over TCP alike). */
function tunnel(authority: string): Promise<number> {
  const { user, password } = net.credentials({ isProxy: true, host: '127.0.0.1', port: proxyPort })!
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { 'proxy-authorization': `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` }
    })
    req.on('connect', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode ?? 0)
    })
    req.on('response', (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('AgentPageNet', () => {
  it('a public host is connected at the address that was checked, for https and WebSocket', async () => {
    expect(await ask('https://cdn.example/three.js')).toBe(false)
    expect(await tunnel('cdn.example:443')).toBe(200)
    expect(await ask('ws://cdn.example:8080/feed')).toBe(false)
    expect(await tunnel('cdn.example:8080')).toBe(200)
    expect(dialed).toEqual([PUBLIC, PUBLIC])
  })

  it('a name that resolves inside is never connected, also when it answered outside before (rebinding)', async () => {
    expect(await ask('http://nas.example/')).toBe(false)
    expect(await tunnel('nas.example:80')).not.toBe(200)
    answers.set('rebind.example', [PUBLIC, '127.0.0.1'])
    expect(await ask('wss://rebind.example/')).toBe(false)
    expect(await tunnel('rebind.example:443')).toBe(200)
    now += 10_000
    expect(await ask('wss://rebind.example/')).toBe(false)
    expect(await tunnel('rebind.example:443')).not.toBe(200)
    expect(dialed).toEqual([PUBLIC])
    expect(refused).toEqual(['inside', 'inside'])
  })

  it('a name that once answered inside is not closed for the launch: it is judged again at the next connection', async () => {
    await ask('https://nas.example/')
    expect(await tunnel('nas.example:443')).not.toBe(200)
    answers.set('nas.example', [PUBLIC])
    now += 10_000
    expect(await ask('https://nas.example/')).toBe(false)
    expect(await tunnel('nas.example:443')).toBe(200)
  })

  it('a connection no request was let out for (WebRTC over TCP) is refused, and so is one long after it, or after a refused request', async () => {
    expect(await tunnel('cdn.example:443')).not.toBe(200)
    expect(await ask('https://cdn.example/', false)).toBe(true)
    expect(await tunnel('cdn.example:443')).not.toBe(200)
    expect(await ask('https://cdn.example/')).toBe(false)
    expect(await tunnel('cdn.example:3478')).not.toBe(200)
    now += REQUESTED_MS + 1
    expect(await tunnel('cdn.example:443')).not.toBe(200)
    expect(dialed).toEqual([])
    expect(new Set(refused)).toEqual(new Set(['not-requested']))
  })

  it('after close everything is refused', async () => {
    await net.close()
    expect(await ask('https://cdn.example/')).toBe(true)
    await expect(tunnel('cdn.example:443')).rejects.toThrow()
  })
})
