/**
 * The gateway endpoint in main (ARCHITECTURE.md 7.6, TODO 1378).
 *
 * A Unix domain socket plus a session token. There is one connection per agent session: the CLI starts the native relay
 * `aios-mcp-gateway` (`tools/mcp-gateway/`), which connects here, presents the token in one hello line, and from then on only
 * copies the CLI's MCP stdio bytes. Main **identifies the session by token** and closes connections without a valid one, so
 * other local processes cannot call main's handlers. After the hello, this side runs the MCP server for that connection
 * (`openGatewayServer` in `src/gateway/index.ts`, the same tools and answers as when the gateway was its own Node process).
 *
 * Why the MCP server is here and not in a process of its own: the old gateway process was the app's own executable run as Node
 * (`ELECTRON_RUN_AS_NODE=1`), which forced the `RunAsNode` fuse to stay on in the distributed build (wave 115 bundle F showed what
 * that allows). The relay is a plain C program that runs no code it is given.
 *
 * Wire format: `{"relay":1,"token":"<token>"}\n`, then newline-delimited JSON-RPC both ways (the MCP stdio framing, read by the
 * SDK's `StdioServerTransport` over the socket, with its default 10 MB buffer limit - the same limit the gateway's stdin had).
 * **No timeout is implemented** for calls (approvals wait without limit; spike 2), except the calls the gateway bounds itself.
 */
import { createServer, type Server, type Socket } from 'node:net'
import { mkdirSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { gatewayEndpointPath, restrictEndpointToOwner } from '../os/endpoint.js'
import { log, errorFields } from '../../common/logger.js'
import type { GatewayLink } from '../../gateway/index.js'

/**
 * The MCP SDK, zod and the gateway's tool table are loaded on the first authenticated connection, not at launch (a launch that never
 * opens a conversation does not pay for them). Measured at about 0.1 s on the development machine (wave 116 bundle E); the relay's
 * connection waits for it once per launch.
 */
const lazyOpenGatewayServer: GatewayServerFactory = async (link) => (await import('../../gateway/index.js')).openGatewayServer(link)

/** Upper bound of the hello line (bytes, without the newline). A real hello is about 90 bytes. Past it, disconnect. */
export const MAX_HELLO_BYTES = 4096

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads the relay's hello line. Returns the token, or null for anything else (wrong shape, wrong version, not JSON). */
export function parseHello(line: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed['relay'] !== 1) return null
  const token = parsed['token']
  return typeof token === 'string' && token !== '' ? token : null
}

export interface GatewayRequest {
  /** aios's internal session ID identified from the token. */
  readonly sessionId: string
  readonly kind: string
  readonly payload: Record<string, unknown>
}

export type GatewayHandler = (request: GatewayRequest) => Promise<unknown>

/** Builds the MCP server for one authenticated connection (swapped in tests). */
export type GatewayServerFactory = (link: GatewayLink) => Promise<McpServer>

function withTimeout(answer: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('aios main did not answer in time')), timeoutMs)
    answer.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    )
  })
}

export class GatewayServer {
  private server: Server | null = null
  private readonly sockets = new Set<Socket>()
  /** token -> aios session ID. */
  private readonly tokens = new Map<string, string>()
  /** token -> the authenticated connections that presented it (revoking the token closes them and their MCP servers). */
  private readonly connections = new Map<string, Set<Socket>>()
  readonly socketPath: string

  constructor(
    private readonly runtimeDir: string,
    private readonly handler: GatewayHandler,
    private readonly openServer: GatewayServerFactory = lazyOpenGatewayServer
  ) {
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
    this.socketPath = gatewayEndpointPath(runtimeDir)
  }

  async start(): Promise<void> {
    rmSync(this.socketPath, { force: true })
    const server = createServer((socket) => this.onConnection(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.socketPath, () => {
        // Owner only (7.6).
        restrictEndpointToOwner(this.socketPath)
        server.removeListener('error', reject)
        resolve()
      })
    })
    server.on('error', (err) => log.error('gateway.server.error', errorFields(err)))
    log.info('gateway.server.listening', { socket: this.socketPath })
  }

  /** Issues a token for a session. */
  issueToken(sessionId: string): string {
    const token = randomBytes(32).toString('hex')
    this.tokens.set(token, sessionId)
    return token
  }

  /**
   * Ends the session's access: the token is forgotten and every connection that presented it is closed (its MCP server closes with
   * the socket, and the relay exits). Tokens are revoked when the backend process ended, was replaced or failed to start, so nothing
   * legitimate is still talking on them; a call that races the close is refused by the per-call check (`unauthorized`).
   */
  revokeToken(token: string): void {
    this.tokens.delete(token)
    const sockets = this.connections.get(token)
    this.connections.delete(token)
    for (const socket of sockets ?? []) socket.destroy()
  }

  /** The number of authenticated connections still open (tests: revoking and restarting must not pile them up). */
  get openConnections(): number {
    let count = 0
    for (const sockets of this.connections.values()) count += sockets.size
    return count
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.tokens.clear()
    this.connections.clear()
    const server = this.server
    this.server = null
    if (server === null) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(this.socketPath, { force: true })
    log.info('gateway.server.stopped', {})
  }

  private onConnection(socket: Socket): void {
    this.sockets.add(socket)
    socket.on('close', () => this.sockets.delete(socket))
    socket.on('error', () => socket.destroy())

    // Until the hello line is complete, only bytes are collected (bounded). What follows it in the same chunk is handed back
    // to the socket (`unshift`) for the MCP transport to read.
    let buffered: Buffer = Buffer.alloc(0)
    const onData = (chunk: Buffer): void => {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
      const newline = buffered.indexOf(0x0a)
      if (newline === -1) {
        if (buffered.length > MAX_HELLO_BYTES) {
          log.warn('gateway.hello.too-long', { bytes: buffered.length })
          socket.destroy()
        }
        return
      }
      socket.off('data', onData)
      socket.pause()
      if (newline > MAX_HELLO_BYTES) {
        log.warn('gateway.hello.too-long', { bytes: newline })
        socket.destroy()
        return
      }
      const token = parseHello(buffered.subarray(0, newline).toString('utf8'))
      if (token === null) {
        log.warn('gateway.hello.malformed', {})
        socket.destroy()
        return
      }
      const sessionId = this.tokens.get(token)
      if (sessionId === undefined) {
        // A connection with an unknown token is closed without an answer (7.6; confirmed in spike 10 for the frame protocol).
        log.warn('gateway.unauthorized', {})
        socket.destroy()
        return
      }
      const rest = buffered.subarray(newline + 1)
      buffered = Buffer.alloc(0)
      if (rest.length > 0) socket.unshift(rest)
      void this.serve(socket, token, sessionId)
    }
    socket.on('data', onData)
  }

  private async serve(socket: Socket, token: string, sessionId: string): Promise<void> {
    let sockets = this.connections.get(token)
    if (sockets === undefined) {
      sockets = new Set()
      this.connections.set(token, sockets)
    }
    sockets.add(socket)
    socket.once('close', () => {
      const current = this.connections.get(token)
      current?.delete(socket)
      if (current !== undefined && current.size === 0) this.connections.delete(token)
    })
    const link: GatewayLink = {
      session: sessionId,
      call: (payload, timeoutMs) => this.call(token, sessionId, payload, timeoutMs)
    }
    let mcp: McpServer
    let Transport: typeof StdioServerTransport
    try {
      mcp = await this.openServer(link)
      Transport = (await import('@modelcontextprotocol/sdk/server/stdio.js')).StdioServerTransport
    } catch (err) {
      log.error('gateway.open.failed', errorFields(err))
      socket.destroy()
      return
    }
    // Revoked (or the relay went away) while the server was being built: close what was built.
    if (socket.destroyed) {
      await mcp.close().catch(() => undefined)
      return
    }
    const transport = new Transport(socket, socket)
    // A transport error that closes it (an oversized message, for example) ends the connection; the relay then exits.
    transport.onclose = () => socket.destroy()
    socket.once('close', () => {
      void mcp.close().catch(() => undefined)
    })
    try {
      await mcp.connect(transport)
    } catch (err) {
      log.error('gateway.connect.failed', errorFields(err))
      socket.destroy()
      return
    }
    socket.resume()
  }

  private call(token: string, sessionId: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    // The token is checked on every call, not only at the hello: a revoked session gets `unauthorized` (the gateway turns it into
    // deny / an error result without dragging the CLI down).
    if (this.tokens.get(token) !== sessionId) {
      log.warn('gateway.unauthorized', {})
      return Promise.reject(new Error('unauthorized'))
    }
    const kind = typeof payload['kind'] === 'string' ? payload['kind'] : 'unknown'
    let answer: Promise<unknown>
    try {
      answer = this.handler({ sessionId, kind, payload })
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
    return timeoutMs === undefined ? answer : withTimeout(answer, timeoutMs)
  }
}
