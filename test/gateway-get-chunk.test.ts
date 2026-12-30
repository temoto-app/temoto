/**
 * TODO 1562: what `search` returns can be passed to `getChunk`, and the text is the part of that document that matched.
 *
 * `documents.id` and `chunks.id` are two separate numbers. `search` used to return only the first and `getChunk` takes the second, so the
 * text of an unrelated document came back without an error.
 *
 * The real index, the real `GatewayRequests`, and MCP over a real socket. The model is not called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { connect, type Socket } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { LineReader } from '../src/common/line-reader.js'
import { runMigrations } from '../src/common/migrations.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService } from '../src/index-kernel/service.js'
import { GatewayServer } from '../src/main/approval/server.js'
import { GatewayRequests, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({
  default: { subscribe: async () => ({ unsubscribe: async () => {} }) }
}))

const NOTES = 5

let root: string
let sockets: string
let db: Db
let fs: FsIndexer
let index: IndexService
let server: GatewayServer
let socket: Socket
let call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>
let tools: { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }[]

beforeAll(async () => {
  root = makeTestDir('get-chunk')
  // Many chunks first, so that every document id is also the id of a chunk of this file.
  writeFileSync(join(root, 'a-long.txt'), Array.from({ length: 400 }, (_, i) => `line ${i} about nothing in particular, only filler`).join('\n'))
  // The word is in the last chunk of a note, not at its head.
  const filler = Array.from({ length: 80 }, (_, i) => `row ${i} of plain filler text`).join('\n')
  for (let i = 0; i < NOTES; i += 1) writeFileSync(join(root, `note${i}.md`), `head${i}\n${filler}\n${filler}\nneedle in note ${i}\n`)
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  const store = new IndexStore(db)
  fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, root, [root])
  index = new IndexService({
    db,
    store,
    conversation: { readEventText: async () => null, threadTitle: async () => null },
    transcripts: null,
    fsRules: () => fs.exclusionRules,
    onStatus: () => {}
  })
  await fs.scan()
  await index.build()

  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: () => 't1',
    index: index as unknown as GatewayRequestHost['index']
  }
  const requests = new GatewayRequests(host as GatewayRequestHost)
  sockets = mkdtempSync(join(tmpdir(), 'aios-gw-'))
  server = new GatewayServer(sockets, async (request) => (request.kind === 'pluginTools' ? [] : requests.handle(request)))
  await server.start()
  socket = connect(server.socketPath)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })
  const reader = new LineReader()
  const waiting = new Map<number, (message: Record<string, unknown>) => void>()
  socket.on('data', (chunk: Buffer) => {
    for (const line of reader.push(chunk)) {
      const message = JSON.parse(line) as Record<string, unknown>
      waiting.get(message['id'] as number)?.(message)
    }
  })
  const send = (message: Record<string, unknown>): boolean => socket.write(`${JSON.stringify(message)}\n`)
  let next = 1
  const request = (method: string, params: unknown): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      const id = next
      next += 1
      waiting.set(id, resolve)
      send({ jsonrpc: '2.0', id, method, params })
    })
  send({ relay: 1, token: server.issueToken('s1') })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  tools = ((await request('tools/list', {}))['result'] as { tools: typeof tools }).tools
  call = async (name, args) => {
    const message = await request('tools/call', { name, arguments: args })
    const result = message['result'] as { content: { text: string }[]; isError?: boolean } | undefined
    return { text: result?.content[0]?.text ?? '', isError: result === undefined || result.isError === true }
  }
}, 30_000)

afterAll(async () => {
  socket.destroy()
  await server.stop()
  await index.stop()
  await fs.stop()
  if (db.open) db.close()
  rmSync(sockets, { recursive: true, force: true })
  removeTestDir(root)
})

interface Hit {
  readonly id: string
  readonly chunk_id: string
  readonly uri: string
  readonly title: string
}

describe('TODO 1562: search, then getChunk', () => {
  it('the chunk_id of a hit gives the matched part of that same document', async () => {
    const { hits } = JSON.parse((await call('search', { query: 'needle' })).text) as { hits: Hit[] }
    expect(hits.map((hit) => hit.title).sort()).toEqual(Array.from({ length: NOTES }, (_, i) => `note${i}.md`))
    for (const hit of hits) {
      const chunk = JSON.parse((await call('getChunk', { chunk_id: hit.chunk_id })).text) as Record<string, string>
      expect(chunk).toMatchObject({ chunk_id: hit.chunk_id, document_id: hit.id, uri: hit.uri, title: hit.title })
      expect(chunk['text']).toContain(`needle in note ${hit.title.replace(/\D/g, '')}`)
    }
  })

  it('getChunk names its argument chunk_id and refuses a document id under the old name', async () => {
    const tool = tools.find((entry) => entry.name === 'getChunk')
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(['chunk_id'])
    expect(tool?.inputSchema.required).toEqual(['chunk_id'])
    expect((await call('getChunk', { id: '1' })).isError).toBe(true)
  })

  it('a chunk that no longer exists is null', async () => {
    expect(await call('getChunk', { chunk_id: '999999' })).toEqual({ text: 'null', isError: false })
  })

  it('a hit without a chunk (a search by filter only) has no chunk id', async () => {
    const filtered = await index.search('ext:md', 'files')
    expect(filtered.hits).toHaveLength(NOTES)
    for (const hit of filtered.hits) expect(hit).not.toHaveProperty('chunkId')
  })
})
