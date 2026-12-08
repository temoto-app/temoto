/**
 * The gateway endpoint in main (`src/main/approval/server.ts`) and the native relay (`tools/mcp-gateway/`) (TODO 1378).
 *
 * The relay presents the session token in one hello line; after that main runs the gateway's MCP server over the socket.
 * These tests talk MCP over a real Unix socket (directly, and through the compiled relay). The model is not called.
 * Earlier checks of the frame protocol (TODO 565 / 569) carry over: bytes split inside a UTF-8 character still arrive whole,
 * and a malformed or oversized first line closes the connection without an unhandled rejection.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { GatewayServer, MAX_HELLO_BYTES, parseHello, type GatewayRequest } from '../src/main/approval/server.js'
import { LineReader } from '../src/common/line-reader.js'
import { openGatewayServer, type GatewayLink } from '../src/gateway/index.js'

let dir: string
let server: GatewayServer
let requests: GatewayRequest[]
let answer: (request: GatewayRequest) => Promise<unknown>

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'aios-gw-'))
  requests = []
  answer = async (request) => (request.kind === 'pluginTools' ? [] : { allowed: true })
  server = new GatewayServer(dir, async (request) => {
    requests.push(request)
    return answer(request)
  })
  await server.start()
})

afterEach(async () => {
  await server.stop()
  rmSync(dir, { recursive: true, force: true })
})

function open(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(server.socketPath)
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

function closed(stream: { destroyed: boolean; once(event: 'close', listener: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed) resolve()
    else stream.once('close', () => resolve())
  })
}

/** A minimal MCP client over a byte stream: writes JSON-RPC lines, resolves each request by id. */
function rpc(input: Readable, output: Writable): { request(method: string, params: unknown): Promise<Record<string, unknown>>; notify(method: string): void } {
  const reader = new LineReader()
  const waiting = new Map<number, (message: Record<string, unknown>) => void>()
  let next = 1
  input.on('data', (chunk: Buffer) => {
    for (const line of reader.push(chunk)) {
      const message = JSON.parse(line) as Record<string, unknown>
      const id = message['id']
      if (typeof id === 'number') waiting.get(id)?.(message)
    }
  })
  return {
    request(method, params) {
      const id = next
      next += 1
      return new Promise((resolve) => {
        waiting.set(id, resolve)
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    notify(method) {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`)
    }
  }
}

const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } }

async function handshake(client: ReturnType<typeof rpc>): Promise<string[]> {
  const init = await client.request('initialize', INIT)
  expect((init['result'] as { serverInfo: { name: string } }).serverInfo.name).toBe('aios')
  client.notify('notifications/initialized')
  const listed = await client.request('tools/list', {})
  return ((listed['result'] as { tools: { name: string }[] }).tools ?? []).map((tool) => tool.name)
}

function decisionOf(message: Record<string, unknown>): Record<string, unknown> {
  const content = (message['result'] as { content: { text: string }[] }).content
  return JSON.parse(content[0]?.text ?? '{}') as Record<string, unknown>
}

describe('parseHello', () => {
  it('takes the token only from a version 1 relay hello', () => {
    expect(parseHello('{"relay":1,"token":"abc"}')).toBe('abc')
    for (const line of ['null', '42', '"x"', '[1]', '{"relay":2,"token":"abc"}', '{"relay":1}', '{"relay":1,"token":""}', '{"relay":1,"token":3}', 'not json']) {
      expect(parseHello(line), line).toBeNull()
    }
  })
})

describe('GatewayServer (relay hello + MCP)', () => {
  it('after the hello, answers MCP: the built-in tools are listed and approve reaches the handler with the token\'s session', async () => {
    const token = server.issueToken('s1')
    const socket = await open()
    socket.write(`${JSON.stringify({ relay: 1, token })}\n`)
    const client = rpc(socket, socket)
    const tools = await handshake(client)
    expect(tools).toEqual(expect.arrayContaining(['approve', 'search', 'openFile', 'getSettings']))
    const called = await client.request('tools/call', { name: 'approve', arguments: { tool_name: 'Read', input: { file_path: '/tmp/a' } } })
    expect(decisionOf(called)).toEqual({ behavior: 'allow', updatedInput: { file_path: '/tmp/a' } })
    const approve = requests.find((request) => request.kind === 'approve')
    expect(approve?.sessionId).toBe('s1')
    expect(approve?.payload['toolName']).toBe('Read')
    expect(requests.some((request) => request.kind === 'pluginTools')).toBe(true)
    socket.destroy()
  })

  it('bytes written one at a time (hello and a message with Japanese) arrive whole (565)', async () => {
    const token = server.issueToken('s1')
    const socket = await open()
    const client = rpc(socket, { write: () => true } as unknown as Writable)
    const input = { content: '日本語の本文。'.repeat(20), q: '🍣を選ぶ?' }
    const bytes = Buffer.from(
      `${JSON.stringify({ relay: 1, token })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Write', input } } })}\n`,
      'utf8'
    )
    const reply = new Promise<Record<string, unknown>>((resolve) => {
      const reader = new LineReader()
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const message = JSON.parse(line) as Record<string, unknown>
          if (message['id'] === 2) resolve(message)
        }
      })
    })
    void client
    for (let i = 0; i < bytes.length; i += 1) {
      await new Promise<void>((resolve) => socket.write(bytes.subarray(i, i + 1), () => resolve()))
    }
    expect(decisionOf(await reply)).toEqual({ behavior: 'allow', updatedInput: input })
    expect(requests.find((request) => request.kind === 'approve')?.payload['input']).toEqual(input)
    socket.destroy()
  })

  it('an unknown token is closed without an answer and the handler is never called', async () => {
    server.issueToken('s1')
    const socket = await open()
    const done = closed(socket)
    socket.write(`${JSON.stringify({ relay: 1, token: 'f'.repeat(64) })}\n`)
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT })}\n`)
    await done
    expect(requests).toEqual([])
  })

  it.each(['null', '42', '"text"', '[1]', '{"relay":2,"token":"t"}', '{"id":1,"token":"t","payload":{}}'])(
    'a first line of the wrong shape %s disconnects without an unhandled rejection (569)',
    async (line) => {
      const rejections: unknown[] = []
      const onRejection = (reason: unknown): void => {
        rejections.push(reason)
      }
      process.on('unhandledRejection', onRejection)
      try {
        const socket = await open()
        const done = closed(socket)
        socket.write(`${line}\n`)
        await done
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(requests).toHaveLength(0)
        expect(rejections).toEqual([])
      } finally {
        process.off('unhandledRejection', onRejection)
      }
    }
  )

  it('a first line longer than the hello limit disconnects (569)', async () => {
    const socket = await open()
    socket.on('error', () => undefined)
    const done = closed(socket)
    socket.write('x'.repeat(MAX_HELLO_BYTES + 100))
    await done
    expect(socket.destroyed).toBe(true)
  })

  it('revoking a token closes its connections and their MCP servers, and repeated restarts leave nothing open (review 5)', async () => {
    const runtime = mkdtempSync(join(tmpdir(), 'aios-gw-revoke-'))
    let opened = 0
    let closedServers = 0
    const links: GatewayLink[] = []
    const counting = new GatewayServer(
      runtime,
      async (request) => (request.kind === 'pluginTools' ? [] : { allowed: true }),
      async (link) => {
        links.push(link)
        const mcp = await openGatewayServer(link)
        opened += 1
        const close = mcp.close.bind(mcp)
        mcp.close = async () => {
          closedServers += 1
          await close()
        }
        return mcp
      }
    )
    await counting.start()
    try {
      for (let i = 0; i < 10; i += 1) {
        const token = counting.issueToken(`s${i}`)
        const socket = await new Promise<Socket>((resolve, reject) => {
          const s = connect(counting.socketPath)
          s.once('connect', () => resolve(s))
          s.once('error', reject)
        })
        socket.write(`${JSON.stringify({ relay: 1, token })}\n`)
        await handshake(rpc(socket, socket))
        expect(counting.openConnections).toBe(1)
        const gone = closed(socket)
        counting.revokeToken(token)
        await gone
        expect(counting.openConnections).toBe(0)
      }
      for (let waited = 0; closedServers < 10 && waited < 2000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(opened).toBe(10)
      expect(closedServers).toBe(10)
      // A call that raced the close (through a revoked session's link) is still refused by the per-call check.
      await expect(links[0]?.call({ kind: 'approve' })).rejects.toThrow('unauthorized')
    } finally {
      await counting.stop()
      rmSync(runtime, { recursive: true, force: true })
    }
  })

  it('the MCP SDK and the gateway tool table are not loaded at launch, only on the first authenticated connection (review 7)', () => {
    const source = readFileSync(join(process.cwd(), 'src/main/approval/server.ts'), 'utf8')
    const valueImports = source.split('\n').filter((line) => /^import (?!type )/.test(line))
    expect(valueImports.filter((line) => line.includes('@modelcontextprotocol') || line.includes('gateway/index'))).toEqual([])
    expect(source).toContain("await import('@modelcontextprotocol/sdk/server/stdio.js')")
    expect(source).toContain("await import('../../gateway/index.js')")
  })

  it('a handler error becomes deny with the reason (the CLI is not dragged down)', async () => {
    answer = async (request) => {
      if (request.kind === 'approve') throw new Error('aios not ready')
      return []
    }
    const token = server.issueToken('s1')
    const socket = await open()
    socket.write(`${JSON.stringify({ relay: 1, token })}\n`)
    const client = rpc(socket, socket)
    await handshake(client)
    const called = await client.request('tools/call', { name: 'approve', arguments: { tool_name: 'Bash' } })
    expect(decisionOf(called)).toEqual({ behavior: 'deny', message: 'aios unavailable: aios not ready' })
    socket.destroy()
  })
})

// ---- The native relay ----

let relayDir: string
let relay: string | null = null

let launcher: string | null = null

/**
 * A tiny launcher for the review's non-blocking cases: sets O_NONBLOCK on its stdin / stdout (the descriptions the relay inherits, as
 * when a backend hands non-blocking pipe ends to its MCP servers), optionally closes stdin, then execs the relay.
 */
const LAUNCHER_C = `#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  int i = 1;
  if (argc > 1 && strcmp(argv[1], "--close-stdin") == 0) { close(0); i = 2; }
  else for (int fd = 0; fd <= 1; fd++) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) { perror("fcntl"); return 9; }
  }
  if (i >= argc) return 9;
  execv(argv[i], argv + i);
  perror("execv");
  return 9;
}
`

beforeAll(() => {
  relayDir = mkdtempSync(join(tmpdir(), 'aios-relay-'))
  try {
    execFileSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', join(relayDir, 'relay'), join(process.cwd(), 'tools/mcp-gateway/aios-mcp-gateway.c')], { stdio: 'pipe' })
    relay = join(relayDir, 'relay')
    writeFileSync(join(relayDir, 'launcher.c'), LAUNCHER_C)
    execFileSync('cc', ['-std=c11', '-O2', '-D_POSIX_C_SOURCE=200809L', '-o', join(relayDir, 'launcher'), join(relayDir, 'launcher.c')], { stdio: 'pipe' })
    launcher = join(relayDir, 'launcher')
  } catch {
    relay = null
    launcher = null
  }
  if (relay !== null && process.platform === 'darwin') {
    try {
      writeFileSync(join(relayDir, 'eintr.c'), EINTR_SHIM_C)
      execFileSync('cc', ['-dynamiclib', '-o', join(relayDir, 'eintr.dylib'), join(relayDir, 'eintr.c')], { stdio: 'pipe' })
      eintrShim = join(relayDir, 'eintr.dylib')
    } catch {
      eintrShim = null
    }
  }
})

let eintrShim: string | null = null

/**
 * macOS only: a dyld interposer whose first connect() completes but reports EINTR, the way a signal can interrupt a blocking connect
 * that then finishes asynchronously. Calling connect() again then fails with EISCONN (review 3).
 */
const EINTR_SHIM_C = `#include <errno.h>
#include <sys/socket.h>
static int calls = 0;
static int shim_connect(int fd, const struct sockaddr *addr, socklen_t len) {
  int r = connect(fd, addr, len);
  if (r == 0 && calls++ == 0) { errno = EINTR; return -1; }
  return r;
}
__attribute__((used)) static struct { const void *replacement; const void *replacee; } interposers[]
  __attribute__((section("__DATA,__interpose"))) = { { (const void *)shim_connect, (const void *)connect } };
`

afterAll(() => {
  rmSync(relayDir, { recursive: true, force: true })
})

function runRelay(env: Record<string, string>): ReturnType<typeof spawn> {
  if (relay === null) throw new Error('no C compiler (cc): the relay could not be built')
  return spawn(relay, [], { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
}

let fakeCount = 0

/** A stand-in for main's socket (no token check, no MCP): `onConnection` decides what main says and when it closes. */
async function fakeMain(onConnection: (socket: Socket) => Promise<void>): Promise<{ path: string; close(): Promise<void> }> {
  fakeCount += 1
  const path = join(dir, `f${fakeCount}.sock`)
  const sockets = new Set<Socket>()
  const fake: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    void onConnection(socket)
  })
  await new Promise<void>((resolve) => fake.listen(path, () => resolve()))
  return {
    path,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        fake.close(() => resolve())
      })
  }
}

function exitOf(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stderr: string }> {
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, stderr })))
}

describe('aios-mcp-gateway (the native relay)', () => {
  it('relays MCP between stdio and main, and exits 0 when stdin closes', async () => {
    const token = server.issueToken('s1')
    const child = runRelay({ AIOS_SOCKET: server.socketPath, AIOS_TOKEN: token })
    const exited = exitOf(child)
    const client = rpc(child.stdout!, child.stdin!)
    const tools = await handshake(client)
    expect(tools).toContain('approve')
    const called = await client.request('tools/call', { name: 'approve', arguments: { tool_name: 'Read', input: {} } })
    expect(decisionOf(called)['behavior']).toBe('allow')
    child.stdin!.end()
    expect((await exited).code).toBe(0)
  })

  it('exits 2 without the environment, and 3 when the token is refused or main is not there (the token is not printed)', async () => {
    const missing = await exitOf(runRelay({}))
    expect(missing.code).toBe(2)
    const token = 'a'.repeat(64)
    const refused = runRelay({ AIOS_SOCKET: server.socketPath, AIOS_TOKEN: token })
    const refusedExit = exitOf(refused)
    const result = await refusedExit
    expect(result.code).toBe(3)
    expect(result.stderr).not.toContain(token)
    const absent = await exitOf(runRelay({ AIOS_SOCKET: join(dir, 'nothing.sock'), AIOS_TOKEN: token }))
    expect(absent.code).toBe(3)
  })

  it.skipIf(process.platform !== 'darwin')('a connect() that reports EINTR is finished and checked, not retried into EISCONN (review 3)', async () => {
    if (eintrShim === null || relay === null) throw new Error('no C compiler (cc)')
    const token = server.issueToken('s1')
    const child = spawn(relay, [], {
      env: { PATH: process.env['PATH'] ?? '', AIOS_SOCKET: server.socketPath, AIOS_TOKEN: token, DYLD_INSERT_LIBRARIES: eintrShim },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const exited = exitOf(child)
    const tools = await handshake(rpc(child.stdout!, child.stdin!))
    expect(tools).toContain('approve')
    child.stdin!.end()
    expect((await exited).code).toBe(0)
  })

  it('exits 0, not 3, when the CLI closes stdin before main said anything (review 4)', async () => {
    const quiet = await fakeMain(async (socket) => {
      // Read the hello and everything after it, then close without writing a byte.
      socket.resume()
      await new Promise((resolve) => socket.once('end', resolve))
      socket.end()
    })
    try {
      const child = runRelay({ AIOS_SOCKET: quiet.path, AIOS_TOKEN: 'a'.repeat(64) })
      const exited = exitOf(child)
      child.stdin!.end()
      const result = await exited
      expect(result.code).toBe(0)
      expect(result.stderr).toBe('')
    } finally {
      await quiet.close()
    }
  })

  it.each([
    ['the CLI closes stdin first', 'stdin'],
    ['main closes first', 'main']
  ] as const)(
    'with non-blocking stdin / stdout, several MB pass both ways without losing a byte and it exits 0 when %s (review 2)',
    async (_label, closer) => {
      if (launcher === null || relay === null) throw new Error('no C compiler (cc)')
      const toMain = randomBytes(4 * 1024 * 1024)
      const fromMain = randomBytes(3 * 1024 * 1024)
      let atMain = Buffer.alloc(0)
      const echo = await fakeMain(async (socket) => {
        socket.on('data', (chunk: Buffer) => {
          atMain = Buffer.concat([atMain, chunk])
        })
        socket.resume()
        // main writes several MB while the CLI side is not reading yet (the relay's stdout write would block).
        await new Promise<void>((resolve) => socket.write(fromMain, () => resolve()))
        if (closer === 'main') socket.end()
        else await new Promise((resolve) => socket.once('end', resolve)).then(() => socket.end())
      })
      try {
        const child = spawn(launcher, [relay], {
          env: { PATH: process.env['PATH'] ?? '', AIOS_SOCKET: echo.path, AIOS_TOKEN: 'a'.repeat(64) },
          stdio: ['pipe', 'pipe', 'pipe']
        })
        const exited = exitOf(child)
        const out: Buffer[] = []
        child.stdout!.pause()
        // Start reading only after a while, so the relay's stdout fills and its writes return EAGAIN.
        setTimeout(() => {
          child.stdout!.on('data', (chunk: Buffer) => out.push(chunk))
          child.stdout!.resume()
        }, 300)
        // When main closes first the relay exits while this side may still be writing (EPIPE is expected then).
        child.stdin!.on('error', () => undefined)
        if (closer === 'stdin') {
          for (let at = 0; at < toMain.length; at += 64 * 1024) {
            if (!child.stdin!.write(toMain.subarray(at, at + 64 * 1024))) await new Promise((resolve) => child.stdin!.once('drain', resolve))
          }
          child.stdin!.end()
        } else {
          child.stdin!.write(toMain)
        }
        const result = await exited
        expect(result.stderr).toBe('')
        expect(result.code).toBe(0)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(Buffer.concat(out).equals(fromMain)).toBe(true)
        // The hello line comes first, then the stdin bytes in order.
        const helloEnd = atMain.indexOf(0x0a) + 1
        if (closer === 'stdin') expect(atMain.subarray(helloEnd).equals(toMain)).toBe(true)
        else expect(toMain.subarray(0, atMain.length - helloEnd).equals(atMain.subarray(helloEnd))).toBe(true)
      } finally {
        await echo.close()
      }
    },
    20_000
  )

  it('a closed stdin reads as end of input instead of being reused for the connection (review 2, POLLNVAL)', async () => {
    if (launcher === null || relay === null) throw new Error('no C compiler (cc)')
    const quiet = await fakeMain(async (socket) => {
      socket.resume()
      await new Promise((resolve) => socket.once('end', resolve))
      socket.end()
    })
    try {
      const child = spawn(launcher, ['--close-stdin', relay], {
        env: { PATH: process.env['PATH'] ?? '', AIOS_SOCKET: quiet.path, AIOS_TOKEN: 'a'.repeat(64) },
        stdio: ['pipe', 'pipe', 'pipe']
      })
      const result = await exitOf(child)
      expect(result.code).toBe(0)
    } finally {
      await quiet.close()
    }
  })

  it('refuses a token that would need escaping in the hello line', async () => {
    const result = await exitOf(runRelay({ AIOS_SOCKET: server.socketPath, AIOS_TOKEN: 'a"b' }))
    expect(result.code).toBe(2)
    expect(requests).toEqual([])
  })
})
