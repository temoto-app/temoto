/**
 * TODO 1410 (14) stage 2 (owner decision 2026-12-15, ARCHITECTURE 7.6.10 13.5): the system's proxy (a fixed one or a PAC script) as an
 * upstream of main's own proxy for the AI's session. The policy is `by-ip`: main's proxy resolves the name itself and judges the
 * address (`agent-proxy.ts`), and then asks the upstream for **that checked address** - never for the name - so the upstream cannot
 * connect anywhere the proxy did not check (a name resolved again by the upstream could answer inside: DNS rebinding through the
 * upstream). Every way through the upstream is a tunnel to `address:port`:
 *
 *  - `PROXY` / `HTTP host:port`: `CONNECT address:port` (a plain `http:` request too: main's proxy then speaks HTTP to the target over the
 *    tunnel itself, so the upstream never sees an absolute-form URL it would connect by name, and the Host stays the name).
 *  - `SOCKS5 host:port`: no authentication, `CONNECT` with the address (atyp 1 / 4, never a domain name).
 *  - `SOCKS` / `SOCKS4 host:port`: `CONNECT` with an IPv4 address (an IPv6 one cannot be asked for: that address is skipped).
 *  - `DIRECT`: the checked address itself.
 *  - Anything else (`HTTPS`, `QUIC`, an entry that cannot be read) ends the list there: what came before it is used, nothing after it
 *    (an unknown entry is never skipped over to a `DIRECT` behind it). A rule with no usable entry refuses the request (the closed side).
 *
 * Neither electron nor the database is touched here; tests pass a fake `dial`.
 */
import { connect as netConnect, isIP, type Socket } from 'node:net'

/** One entry of a resolved proxy rule (`session.resolveProxy` / `app.resolveProxy` answer, `;`-separated). */
export type UpstreamRoute =
  | { readonly kind: 'direct' }
  | { readonly kind: 'http' | 'socks4' | 'socks5'; readonly host: string; readonly port: number }

/** Entries of one rule tried at most (Chromium tries them in turn when one cannot be connected). */
export const MAX_ROUTES = 3
/** The longest answer head an upstream may send to a `CONNECT` before the tunnel (past it the upstream is given up). */
export const MAX_UPSTREAM_HEAD_BYTES = 16 * 1024

/**
 * Why a way through an upstream failed: `down` - the upstream itself could not be reached (the next entry is tried, as Chromium does);
 * `target` - the upstream could not reach this address (the next address is tried); `refused` - the upstream said no (authentication,
 * policy): nothing else is tried for the request.
 */
export type UpstreamFailure = 'down' | 'target' | 'refused'

/** The host of an entry as written (`[::1]` without its brackets), lowercased. Null when it cannot be read. */
function hostPortOf(text: string): { readonly host: string; readonly port: number } | null {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})$/i.exec(text)
  if (match === null) return null
  const port = Number(match[2])
  if (!(port > 0 && port <= 65_535)) return null
  const raw = match[1]!.toLowerCase()
  const host = raw.startsWith('[') ? raw.slice(1, -1) : raw
  if (raw.startsWith('[') && isIP(host) !== 6) return null
  return { host, port }
}

/**
 * The usable entries of a resolved rule, in order (at most `MAX_ROUTES`). An empty list: nothing usable (the request is refused).
 * An unknown entry ends the list (see the file's head).
 */
export function parseUpstreamRule(rule: string): readonly UpstreamRoute[] {
  const routes: UpstreamRoute[] = []
  for (const piece of rule.split(';')) {
    const entry = piece.trim()
    if (entry === '') continue
    if (routes.length >= MAX_ROUTES) break
    const [scheme = '', where = '', ...rest] = entry.split(/\s+/)
    const kind = scheme.toUpperCase()
    if (kind === 'DIRECT' && where === '') {
      routes.push({ kind: 'direct' })
      continue
    }
    const hostPort = rest.length === 0 ? hostPortOf(where) : null
    const mapped = kind === 'PROXY' || kind === 'HTTP' ? 'http' : kind === 'SOCKS5' ? 'socks5' : kind === 'SOCKS' || kind === 'SOCKS4' ? 'socks4' : null
    if (mapped === null || hostPort === null) break
    routes.push({ kind: mapped, ...hostPort })
  }
  return routes
}

/** The `host:port` of a CONNECT authority for a checked address (IPv6 in brackets). */
function authorityOf(address: string, port: number): string {
  return isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`
}

export interface UpstreamDial {
  /** Opens a TCP connection to the upstream itself (the real one is `net.connect`; it may be a name from the system's settings). */
  dial?(host: string, port: number): Socket
  /** How long reaching the upstream and its answer may take. */
  readonly timeoutMs: number
}

/**
 * Opens a tunnel to the checked `address:port` through `route` (not `direct`). Resolves with the socket ready to carry the target's
 * bytes, **paused** (any bytes the upstream sent after its answer are put back; `pipe` or an explicit `resume` starts it), or why not.
 * The socket is destroyed on every failure.
 */
export function openUpstreamTunnel(
  route: Exclude<UpstreamRoute, { kind: 'direct' }>,
  address: string,
  port: number,
  options: UpstreamDial
): Promise<Socket | UpstreamFailure> {
  // Review low 6: an IPv6 address cannot be asked of a SOCKS4 upstream - decided before connecting to it.
  if (route.kind === 'socks4' && isIP(address) !== 4) return Promise.resolve('target')
  return new Promise((resolve) => {
    let socket: Socket
    try {
      socket = options.dial?.(route.host, route.port) ?? netConnect({ host: route.host, port: route.port })
    } catch {
      resolve('down')
      return
    }
    let settled = false
    let connected = false
    let received = Buffer.alloc(0)
    let stage = 0
    const settle = (result: Socket | UpstreamFailure): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      if (typeof result === 'string') socket.destroy()
      resolve(result)
    }
    const onError = (): void => settle(connected ? 'target' : 'down')
    const onClose = (): void => settle(connected ? 'target' : 'down')
    const timer = setTimeout(() => settle(connected ? 'target' : 'down'), options.timeoutMs)
    timer.unref?.()
    const finish = (rest: Buffer): void => {
      socket.pause()
      if (rest.length > 0) socket.unshift(rest)
      settle(socket)
    }
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk])
      if (received.length > MAX_UPSTREAM_HEAD_BYTES) {
        settle('refused')
        return
      }
      if (route.kind === 'http') {
        const end = received.indexOf('\r\n\r\n')
        if (end < 0) return
        const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(received.subarray(0, end).toString('latin1'))?.[1] ?? 0)
        if (status >= 200 && status < 300) finish(received.subarray(end + 4))
        // 502 / 504: the upstream could not reach this address; anything else (407, 403, a garbled head) is the upstream's no.
        else settle(status === 502 || status === 504 ? 'target' : 'refused')
        return
      }
      if (route.kind === 'socks4') {
        if (received.length < 8) return
        if (received[0] !== 0 || received[1] !== 0x5a) settle('target')
        else finish(received.subarray(8))
        return
      }
      // SOCKS5: the method choice, then the CONNECT reply.
      if (stage === 0) {
        if (received.length < 2) return
        if (received[0] !== 5 || received[1] !== 0) {
          // An upstream that asks for authentication (or answers garbled) is not used: main has no credentials for it.
          settle('refused')
          return
        }
        stage = 1
        received = received.subarray(2)
        socket.write(socks5Connect(address, port))
        if (received.length === 0) return
      }
      if (received.length < 5) return
      if (received[0] !== 5) {
        settle('refused')
        return
      }
      const reply = received[1]!
      const atyp = received[3]!
      const length = atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? 1 + received[4]! : -1
      if (length < 0) {
        settle('refused')
        return
      }
      const total = 4 + length + 2
      if (received.length < total) return
      // 3 network / 4 host unreachable, 5 connection refused, 6 TTL expired: this address; anything else (2 not allowed by the ruleset,
      // 7 / 8 not supported, 1 general failure) is the upstream's no.
      if (reply === 0) finish(received.subarray(total))
      else settle(reply >= 3 && reply <= 6 ? 'target' : 'refused')
    }
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.on('data', onData)
    const start = (): void => {
      connected = true
      if (route.kind === 'http') {
        const authority = authorityOf(address, port)
        socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
      } else if (route.kind === 'socks4') {
        const head = Buffer.from([4, 1, port >> 8, port & 0xff])
        socket.write(Buffer.concat([head, Buffer.from(address.split('.').map(Number)), Buffer.from([0])]))
      } else socket.write(Buffer.from([5, 1, 0]))
    }
    if (socket.connecting) socket.once('connect', start)
    else if (socket.destroyed) settle('down')
    else start()
  })
}

function socks5Connect(address: string, port: number): Buffer {
  const portBytes = Buffer.from([port >> 8, port & 0xff])
  if (isIP(address) === 4) return Buffer.concat([Buffer.from([5, 1, 0, 1]), Buffer.from(address.split('.').map(Number)), portBytes])
  return Buffer.concat([Buffer.from([5, 1, 0, 4]), ipv6Bytes(address), portBytes])
}

/** The 16 bytes of an IPv6 address (`::` expanded; an embedded IPv4 tail read as two groups). */
export function ipv6Bytes(address: string): Buffer {
  let text = address
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (v4 !== null) {
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number]
    text = `${text.slice(0, -v4[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head = '', tail] = text.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  const out = Buffer.alloc(16)
  groups.slice(0, 8).forEach((group, at) => out.writeUInt16BE(parseInt(group, 16) & 0xffff, at * 2))
  return out
}

/**
 * An address as compared for endpoints: lowercase; an IPv4-mapped IPv6 address (`::ffff:7f00:1` too) as its IPv4; any other IPv6 address
 * in one form (eight groups, no leading zeros - review low 2: `0:0:0:0:0:0:0:1` and `::1` are the same).
 */
export function normalAddress(address: string): string {
  const lower = address.toLowerCase()
  if (isIP(lower) !== 6) return lower
  const bytes = ipv6Bytes(lower)
  const mapped = bytes.subarray(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff
  if (mapped) return [...bytes.subarray(12)].join('.')
  return Array.from({ length: 8 }, (_, at) => bytes.readUInt16BE(at * 2).toString(16)).join(':')
}

const IPV6_LOOPBACK = '0:0:0:0:0:0:0:1'
const IPV6_UNSPECIFIED = '0:0:0:0:0:0:0:0'

/** 127.0.0.0/8, ::1 and their IPv4-mapped form: this Mac itself (never sent to an upstream). */
export function isLoopbackAddress(address: string): boolean {
  const normal = normalAddress(address)
  return normal === IPV6_LOOPBACK || (isIP(normal) === 4 && normal.startsWith('127.'))
}

/**
 * Security review 2: every name of this Mac - loopback, the unspecified addresses (0.0.0.0/8 and `::` connect to this Mac) and the
 * addresses of its own interfaces (`local`, normalized). Such an address is never sent to an upstream, and an upstream or main's own
 * port on any of them is one never-destination.
 */
export function isThisMacAddress(address: string, local: ReadonlySet<string>): boolean {
  const normal = normalAddress(address)
  if (isLoopbackAddress(normal) || normal === IPV6_UNSPECIFIED || (isIP(normal) === 4 && normal.startsWith('0.'))) return true
  return local.has(normal)
}
