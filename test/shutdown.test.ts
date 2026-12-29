/**
 * Shutdown (12.6). Guards that **there is no path that writes after the DB is closed**.
 *
 * The symptom was an uncaught exception of `The database connection is not open`.
 * There were three sources:
 *   1. The watch is attached after the startup scan finishes, so if the app quits during the scan, the watch is attached **after** `stop()`, and diffs flow with nobody able to stop it.
 *   2. `Batcher.dispose()` only stops the timer, and a later `push` re-arms it. Unsubscribing is asynchronous, so there is always a gap.
 *   3. The scan-completion `onIndexable` -> `IndexService.resume()` -> `build()` sets `stopped` back to false, and the index that was meant to be stopped restarts.
 *
 * Vitest fails on an uncaught exception as is, so here we check directly that "after closing the DB and waiting a while, nothing fails".
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService } from '../src/index-kernel/service.js'
import { Batcher } from '../src/common/batch.js'
import { log } from '../src/common/logger.js'
import type { AgentStatus, AiosEvent } from '../src/shared/agent.js'
import { AGENT_FEATURES, type AgentFeature } from '../src/shared/agent.js'
import { SessionManager } from '../src/main/session/manager.js'
import { ThreadStore } from '../src/main/session/store.js'
import { ApprovalBroker } from '../src/main/approval/broker.js'
import type {
  AgentAdapter,
  AgentSession,
  SpawnHandlers,
  SpawnOptions
} from '../src/main/session/types.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import type { GatewayServer } from '../src/main/approval/server.js'
import { makeTestDir } from './helpers/tmp.js'
import { SHUTDOWN_TIMEOUT_MS, shutdownWithin } from '../src/main/shutdown.js'
import { closeDbAndSilenceIpc } from '../src/main/ipc/close-db.js'
import { IpcChannel } from '../src/shared/ipc.js'

const KEY = 'd'.repeat(64)

let root: string
let dbDir: string
let db: Db
let store: IndexStore
let index: IndexService
let fs: FsIndexer

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

beforeAll(() => {
  // On macOS tmpdir() is under /var/folders, which hits the exclusion in 4.4.2, so create it under the home directory.
  root = makeTestDir('quit-test')
  dbDir = makeTestDir('quitdb-test')
  mkdirSync(join(root, 'notes'), { recursive: true })
  writeFileSync(join(root, 'notes/a.md'), '# Record\n\nBody text.\n')

  db = new Database(join(dbDir, 'aios.db'))
  db.pragma(`key='${KEY}'`)
  runMigrations(db)
  store = new IndexStore(db)
  index = new IndexService({
    db,
    store,
    conversation: { readEventText: async () => null, threadTitle: async () => null },
    transcripts: null,
    onStatus: () => {}
  })
  fs = new FsIndexer(
    db,
    { onScanStatus: () => {}, onFileChanges: () => {}, onIndexable: () => index.resume() },
    store,
    root,
    [root]
  )
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(dbDir, { recursive: true, force: true })
})

describe('Batcher', () => {
  it('a push after dispose does not re-arm the timer', () => {
    vi.useFakeTimers()
    const flushed: unknown[] = []
    const batcher = new Batcher<number>((items) => flushed.push(items), { intervalMs: 16 })
    batcher.dispose()
    // Events that arrive in the gap while unsubscribing is pending. If they are buffered here, they would flow out after the DB is closed.
    batcher.push(1)
    vi.advanceTimersByTime(1_000)
    expect(flushed).toHaveLength(0)
    vi.useRealTimers()
  })

  it('drain returns the rest and discards it (does not call onFlush, later pushes are ignored, TODO 889)', () => {
    vi.useFakeTimers()
    const flushed: unknown[] = []
    const batcher = new Batcher<{ k: string; v: number }>((items) => flushed.push(items), {
      intervalMs: 16,
      keyOf: (item) => item.k
    })
    batcher.push({ k: 'a', v: 1 })
    batcher.push({ k: 'a', v: 2 })
    batcher.push({ k: 'b', v: 3 })
    expect(batcher.drain()).toEqual([
      { k: 'a', v: 2 },
      { k: 'b', v: 3 }
    ])
    batcher.push({ k: 'c', v: 4 })
    vi.advanceTimersByTime(1_000)
    expect(flushed).toHaveLength(0)
    expect(batcher.drain()).toEqual([])
    vi.useRealTimers()
  })
})

describe('shutdown', () => {
  it('even if it ends during a scan, no watch is set up afterwards', async () => {
    await fs.start()
    await fs.stop()
    await index.stop()

    // After quitting, neither rescan nor index resume is accepted (both write to the DB).
    await fs.rescan()
    index.resume()

    db.close()

    // If the watch is still attached, this change flows 16 ms later into the closed DB and fails.
    writeFileSync(join(root, 'notes/b.md'), '# Addition\n')
    await sleep(500)

    expect(db.open).toBe(false)
    expect(index.getStatus().state).not.toBe('building')
  }, 30_000)
})

/**
 * SessionManager shutdown (item 79 / REVIEW D-6). After `stop()` returns, `before-quit` closes the DB. Whatever arrives afterwards must not touch the DB: (1) the continuation of an approval being decided, (2) the `error` / exit that comes out when the CLI exits, and (3) a new approval request.
 *
 * better-sqlite3 throws synchronously when a closed DB is touched. With `onAgentEvent` the throw comes back to the caller (here), and with the 16 ms `flush` a `thread.persist.failed` is recorded. Before the fix, (1) and (2) re-armed the timer in `record()`, so `flush` ran after the close.
 */
class QuitSession implements AgentSession {
  alive = true
  constructor(
    readonly sessionId: string,
    readonly handlers: SpawnHandlers
  ) {}
  send(): void {}
  async interrupt(): Promise<void> {}
  abort(): void {}
  /** As with the real LiveSession.finish: if it dies without a result, emit an error and then exit. */
  async stop(): Promise<void> {
    if (!this.alive) return
    this.alive = false
    this.emit('error', { message: 'exited', code: null, origin: 'exit' })
    this.handlers.onExit({ code: 0, signal: null, sawResult: false, requested: true })
  }
  emit(kind: string, payload: unknown): void {
    this.handlers.onEvent({
      id: `${this.sessionId}:${Math.random()}`,
      sessionId: this.sessionId,
      threadId: '',
      ts: Date.now(),
      actor: 'main',
      kind,
      payload
    } as unknown as AiosEvent)
  }
}

class QuitAdapter implements AgentAdapter {
  readonly id = 'fake'
  readonly label = 'Fake'
  readonly transcripts = null
  readonly sessions: QuitSession[] = []
  async listModels(): Promise<readonly { id: string; label: string }[]> {
    return []
  }
  supports(): boolean {
    return true
  }
  async getStatus(): Promise<AgentStatus> {
    const features = {} as Record<AgentFeature, boolean>
    for (const feature of AGENT_FEATURES) features[feature] = true
    return {
      available: true,
      version: '0.0.0',
      loggedIn: true,
      authMethod: null,
      subscriptionType: null,
      features,
      degradations: [],
      source: 'known-version',
      needsProbe: false,
      checkedAt: Date.now(),
      message: null,
      messageCode: null
    }
  }
  async spawn(options: SpawnOptions, handlers: SpawnHandlers): Promise<AgentSession> {
    const session = new QuitSession(options.sessionId, handlers)
    this.sessions.push(session)
    return session
  }
}

describe('SessionManager shutdown (item 79)', () => {
  it('events / exits / approval resolutions and new requests arriving after stop do not touch the DB', async () => {
    const sessionDb = new Database(':memory:')
    runMigrations(sessionDb)
    const adapter = new QuitAdapter()
    const fsAccess = {
      homePath: '/Users/tester',
      homeUri: 'file:///Users/tester',
      defaultReferenceDirs: () => [],
      isReferenceable: () => true
    } as unknown as FsAccess
    const indexClient = {
      indexConversationEvents: () => undefined,
      removeThread: () => undefined
    } as unknown as IndexClient
    const gateway = {
      socketPath: '/tmp/aios-test.sock',
      issueToken: () => 'token',
      revokeToken: () => undefined
    } as unknown as GatewayServer
    const threadLists: number[] = []
    const manager = new SessionManager({
      // The conversations here use made-up folders (TODO 1542 has its own test).
      isWorkingFolderMissing: async () => false,
      db: sessionDb,
      adapters: [adapter],
      fs: fsAccess,
      index: indexClient,
      gateway,
      gatewayCommand: '/bin/false',
      gatewayConfigDir: '/tmp/aios-test-mcp',
      events: {
        onEvents: () => undefined,
        onThreadsChanged: (list) => threadLists.push(list.length),
        onThreadChanged: () => threadLists.push(1),
        onApprovalsChanged: () => undefined,
        onAgentStatus: () => undefined
      }
    })
    const errors = vi.spyOn(log, 'error')

    // Thread in strict mode: approval requests are always queued (the decision is a system rejection on shutdown).
    const thread = await manager.createThread({ approvalStrict: true })
    await manager.send(thread.id, { text: 'hi' })
    const session = adapter.sessions[0]
    if (session === undefined) throw new Error('no session')
    session.emit('session_started', {
      backendSessionId: 'backend-quit',
      backendVersion: null,
      model: null,
      cwd: null,
      reportedPermissionMode: null,
      tools: [],
      toolServers: [],
      resumed: false
    })
    const held = manager.handleGatewayRequest({
      sessionId: session.sessionId,
      kind: 'approve',
      payload: { toolName: 'Write', input: { file_path: '/tmp/x' } }
    })
    expect(manager.listApprovals()).toHaveLength(1)
    await sleep(40)

    await manager.stop()
    const listsAtStop = threadLists.length
    sessionDb.close()

    // (1) The approval that was held has been decided by a system rejection. Any record that follows is discarded.
    await expect(held).resolves.toMatchObject({ allowed: false })
    // (2) Events and exit that arrive late, after shutdown. Touching the closed DB would throw synchronously.
    expect(() => {
      session.emit('result', {
        ok: true,
        subtype: 'success',
        turns: 1,
        durationMs: 1,
        costUsd: 0.01,
        usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
        stopReason: null,
        denials: [],
        text: null
      })
      session.emit('assistant_text', { text: 'Arrived late' })
      session.handlers.onExit({ code: 0, signal: null, sawResult: true, requested: false })
    }).not.toThrow()
    // (3) A new approval request after shutdown is refused without querying the DB, and is not queued in the inbox.
    await expect(
      manager.handleGatewayRequest({
        sessionId: session.sessionId,
        kind: 'approve',
        payload: { toolName: 'Write', input: {} }
      })
    ).resolves.toMatchObject({ allowed: false })
    expect(manager.listApprovals()).toHaveLength(0)

    // If the Batcher (16 ms) was re-armed, it would flush to the closed DB here and leave a record.
    await sleep(60)
    expect(errors.mock.calls.map(([event]) => event)).not.toContain('thread.persist.failed')
    // After shutdown, the list is not delivered either (delivering it reads the DB).
    expect(threadLists.length).toBe(listsAtStop)
    errors.mockRestore()
  })

  it('TODO 1415: stop() waits for the startup restore of work lists and context usage, which reads nothing after it returns', async () => {
    const sessionDb = new Database(':memory:')
    runMigrations(sessionDb)
    // Enough rows that the restore is still walking when stop() is called (many threads, each over several ranges).
    const insertThread = sessionDb.prepare(
      `INSERT INTO threads (id, title, cwd, created_at, updated_at, last_event_at) VALUES (?, 't', '/Users/tester/w', 1, 1, ?)`
    )
    const insertEvent = sessionDb.prepare(
      `INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, payload, payload_bytes)
       VALUES (?, ?, 's', ?, ?, 'tool_use', 'main', '{"toolUseId":"x","name":"Read","input":{}}', 40)`
    )
    sessionDb.transaction(() => {
      for (let t = 0; t < 60; t += 1) {
        insertThread.run(`t${t}`, t)
        for (let s = 1; s <= 3000; s += 1) insertEvent.run(`t${t}-${s}`, `t${t}`, s, s)
      }
    })()
    const store = new ThreadStore(sessionDb, '/Users/tester')
    let reads = 0
    const between = store.latestTodosBetween.bind(store)
    store.latestTodosBetween = (id, floor, ceil) => {
      reads += 1
      return between(id, floor, ceil)
    }
    const manager = new SessionManager({
      // The conversations here use made-up folders (TODO 1542 has its own test).
      isWorkingFolderMissing: async () => false,
      db: sessionDb,
      store,
      adapters: [new QuitAdapter()],
      fs: { homePath: '/Users/tester', homeUri: 'file:///Users/tester', defaultReferenceDirs: () => [], isReferenceable: () => true } as unknown as FsAccess,
      index: { pruneConversations: () => undefined, removeThread: () => undefined } as unknown as IndexClient,
      gateway: { socketPath: '/tmp/aios-test.sock', issueToken: () => 'token', revokeToken: () => undefined } as unknown as GatewayServer,
      gatewayCommand: '/bin/false',
      gatewayConfigDir: '/tmp/aios-test-mcp',
      scratchRoot: '/nonexistent/aios-test-scratch',
      events: {
        onEvents: () => undefined,
        onThreadsChanged: () => undefined,
        onThreadChanged: () => undefined,
        onApprovalsChanged: () => undefined,
        onAgentStatus: () => undefined
      }
    })
    const infos = vi.spyOn(log, 'info')
    const warns = vi.spyOn(log, 'warn')
    await manager.start()
    // Let it walk a few slices, then quit in the middle.
    await sleep(5)
    expect(reads).toBeGreaterThan(0)
    await manager.stop()
    const readsAtStop = reads
    sessionDb.close()
    await sleep(50)
    // Nothing read after stop() returned (a read on the closed DB would throw and end in `thread.runtime.restoreFailed`).
    expect(reads).toBe(readsAtStop)
    expect(warns.mock.calls.map(([event]) => event)).not.toContain('thread.runtime.restoreFailed')
    // It did not run to the end (the end line is written only when it was not stopped).
    expect(infos.mock.calls.map(([event]) => event)).not.toContain('thread.runtime.restored')
    infos.mockRestore()
    warns.mockRestore()
  })

  it('the Broker immediately system-refuses requests arriving after shutdown and does not leave them pending', async () => {
    const decided: string[] = []
    const broker = new ApprovalBroker(
      { onChanged: () => undefined, onDecided: (_item, result) => decided.push(result.by) },
      { autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: [] }
    )
    broker.shutdown()
    const result = await broker.request({
      threadId: 't',
      threadTitle: 't',
      toolName: 'Write',
      summary: '',
      input: {}
    })
    expect(result).toEqual({
      allowed: false,
      by: 'system',
      message: 'approval-cancelled-quit',
      reply: { kind: 'cancelled', reason: 'quit' }
    })
    expect(broker.list()).toHaveLength(0)
    expect(decided).toEqual(['system'])
  })
})

describe('before-quit procedure (TODO 566, src/main/shutdown.ts)', () => {
  it('even if one stop() rejects, db.close() and quit are called', async () => {
    const calls: string[] = []
    const quit = vi.fn(() => calls.push('quit'))
    const onTimeout = vi.fn()
    await shutdownWithin(
      [
        { name: 'sessions.stop', run: async () => calls.push('sessions') },
        {
          name: 'plugins.stop',
          run: async () => {
            throw new Error('boom')
          }
        },
        {
          name: 'indexClient.stop',
          run: () => {
            throw new Error('sync boom')
          }
        },
        { name: 'gateway.stop', run: async () => calls.push('gateway') },
        { name: 'db.close', run: () => calls.push('db.close') }
      ],
      { quit, onTimeout }
    )
    expect(calls).toEqual(['sessions', 'gateway', 'db.close', 'quit'])
    expect(onTimeout).not.toHaveBeenCalled()
  })

  it('past the overall limit it falls back to onTimeout (app.exit(1)) and does not call quit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const quit = vi.fn()
      const onTimeout = vi.fn()
      let release: () => void = () => undefined
      const hung = new Promise<void>((resolve) => {
        release = resolve
      })
      const done = shutdownWithin([{ name: 'jobScheduler.stop', run: () => hung }], {
        quit,
        onTimeout,
        timeoutMs: SHUTDOWN_TIMEOUT_MS
      })
      await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1)
      expect(onTimeout).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(onTimeout).toHaveBeenCalledTimes(1)
      release()
      await done
      expect(quit).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('renderer requests after the DB is closed (TODO 1493)', () => {
  it('a viewer history write arriving after the close is answered by a no-op and does not touch the DB', () => {
    const closedDb = new Database(':memory:')
    runMigrations(closedDb)
    const threads = new ThreadStore(closedDb)
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const listeners = new Set<string>()
    const ipc = {
      removeHandler: (channel: string) => void handlers.delete(channel),
      handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
        // electron refuses a second handler for a channel.
        if (handlers.has(channel)) throw new Error(`second handler for ${channel}`)
        handlers.set(channel, listener)
      },
      removeAllListeners: (channel: string) => void listeners.delete(channel)
    }
    ipc.handle(IpcChannel.threadSetViewerHistory, () => threads.setViewerHistoryJson('t', null))
    listeners.add(IpcChannel.appSetWindowLayout)
    closeDbAndSilenceIpc(ipc, Object.values(IpcChannel), closedDb)
    expect(closedDb.open).toBe(false)
    expect(() => handlers.get(IpcChannel.threadSetViewerHistory)!()).not.toThrow()
    expect(listeners.size).toBe(0)
  })

  it('src/main/index.ts closes the main DB only through that gate', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'main', 'index.ts'), 'utf8')
    expect(source).toContain("shutdownSteps.add('db.close', 'db', () => closeDbAndSilenceIpc(ipcMain, Object.values(IpcChannel), db))")
    expect(source).not.toContain('db?.close()')
  })
})
