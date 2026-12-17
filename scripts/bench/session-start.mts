/**
 * TODO 1415 stage 2: which part of `SessionManager.start()` holds main's JS thread at launch, and how it grows with the data.
 *
 * On the owner's Mac (release build 0.122.3, 2026-12-16) `app.boot.phases` reported `sessionsMs: 5352` and the loop watch a
 * 5645 ms stall right after it; an empty profile shows 0 to 1 ms. This script builds a **synthetic** encrypted DB of a chosen
 * size (threads / events, old and new rows mixed, some threads logically deleted, some with a retention period), reopens it
 * (cold SQLite page cache, like a launch) and runs the real `SessionManager.start()` against it with a fake backend.
 * The time of each store call made during `start()` (and the following background fill, if any) is summed by wrapping the
 * `ThreadStore` prototype, and the longest synchronous stretch is measured with a 10 ms timer (the same idea as `loop-watch`).
 *
 * **The real DB is never opened.** Everything is synthetic; no model is called. The DB is created under a fresh directory in
 * `/tmp` and removed at the end (pass `--keep` to keep it for a re-run with `--reuse <dir>`).
 *
 * How to run (through `vite-node`, as with the other scripts in `scripts/bench/`):
 *
 *   npx vite-node -c vitest.config.ts scripts/bench/session-start.mts -- <threads> <events> [deleted%] [days%] [none%]
 *
 * e.g. `-- 3000 300000`, or `-- 10000 1000000 30 0 0` for a profile where every thread keeps its rows forever (the default). The machine's load changes the wall-clock time by 2 to 3 times; compare runs made back to back.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { LEGACY_IDENTITY, initAppIdentity } from '../../src/common/app-identity.js'
import { openDatabaseFile } from '../../src/common/db-open.js'
import { runMigrations } from '../../src/common/migrations.js'
import { log } from '../../src/common/logger.js'
import { ThreadStore } from '../../src/main/session/store.js'
import { SessionManager } from '../../src/main/session/manager.js'
import type { AgentAdapter, AgentSession } from '../../src/main/session/types.js'
import type { FsAccess } from '../../src/main/fs/access.js'
import type { IndexClient } from '../../src/main/index/client.js'
import type { GatewayServer } from '../../src/main/approval/server.js'
import { AGENT_FEATURES, type AgentFeature, type AgentStatus } from '../../src/shared/agent.js'

// Path helpers (scratch roots) need the data name fixed, as in the tests (`test/setup/app-identity.ts`).
initAppIdentity(LEGACY_IDENTITY)

const KEY = 'c'.repeat(64)
const DAY = 24 * 60 * 60 * 1000

const args = process.argv.slice(2).filter((a) => a !== '--')
const keep = args.includes('--keep')
const reuseAt = args.indexOf('--reuse')
const reuse = reuseAt >= 0 ? args[reuseAt + 1] : undefined
const charsAt = args.indexOf('--tool-chars')
/** Upper bound of the random filler in a tool call's input (a real Edit / Write carries up to about 2 KB after clipping). */
const TOOL_CHARS = charsAt >= 0 ? Number(args[charsAt + 1]) : 1200
const positional = args.filter(
  (a, i) => !a.startsWith('--') && !(reuseAt >= 0 && i === reuseAt + 1) && !(charsAt >= 0 && i === charsAt + 1)
)
const THREADS = Number(positional[0] ?? 3000)
const EVENTS = Number(positional[1] ?? 300_000)
const DELETED_PERCENT = Number(positional[2] ?? 30)
/** Threads with a retention period ('days', 30) and with 'none'. The default retention is 'forever', so most profiles have few. */
const DAYS_PERCENT = Number(positional[3] ?? 5)
const NONE_PERCENT = Number(positional[4] ?? 2)

/** Deterministic PRNG (mulberry32), so two runs build the same DB. */
function prng(seed: number): () => number {
  let a = seed
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const filler = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor '.repeat(100)

function build(dir: string): void {
  const db = openDatabaseFile(join(dir, 'bench.db'), KEY)
  runMigrations(db)
  const rand = prng(1415)
  const now = Date.now()
  // Thread sizes follow a long tail: a few long threads hold most of the rows (like real use).
  const weights = Array.from({ length: THREADS }, (_, i) => 1 / Math.pow(i + 1, 0.9))
  const sum = weights.reduce((a, b) => a + b, 0)
  const insertThread = db.prepare(`
    INSERT INTO threads (id, title, title_auto, cwd, allowed_dirs, retention, retention_days, unread,
                         setting_sources, backend, created_at, updated_at, last_event_at, deleted_at, preview)
    VALUES (?, ?, 0, ?, '[]', ?, ?, 0, '[]', 'fake', ?, ?, ?, ?, ?)`)
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, thread_id, backend_session_id, started_at, turns, cost_usd) VALUES (?, ?, ?, ?, 1, 0)`)
  const insertEvent = db.prepare(`
    INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, parent_tool_use_id, payload, payload_bytes)
    VALUES (?, ?, ?, ?, ?, ?, 'main', NULL, ?, ?)`)
  let written = 0
  const fill = db.transaction((from: number, to: number) => {
    for (let t = from; t < to; t += 1) {
      const id = `thread-${t.toString().padStart(6, '0')}`
      const count = Math.max(2, Math.round((weights[t] / sum) * EVENTS))
      // Ages spread over a year; a thread's rows span up to 60 days ending at its last event.
      const lastAt = now - Math.floor(rand() * 365 * DAY)
      const span = Math.floor(rand() * 60 * DAY)
      const roll = rand()
      const retention = roll * 100 < DAYS_PERCENT ? 'days' : roll * 100 < DAYS_PERCENT + NONE_PERCENT ? 'none' : 'forever'
      const deleted = rand() * 100 < DELETED_PERCENT ? lastAt + DAY : null
      // About a fifth of the threads used a work list, early in the thread (so the backward walk still reads most rows).
      const todoAt = rand() < 0.2 ? Math.floor(count * 0.1) : -1
      insertThread.run(
        id, `Thread ${t}`, `/tmp/bench-cwd/${t % 50}`, retention, retention === 'days' ? 30 : null,
        lastAt - span, lastAt, lastAt, deleted, 'preview text'
      )
      insertSession.run(`s-${id}`, id, `b-${id}`, lastAt - span)
      if (retention === 'none') continue
      for (let s = 0; s < count; s += 1) {
        const ts = lastAt - span + Math.floor((span * s) / count)
        const phase = s % 6
        let kind: string
        let payload: string
        if (s === todoAt) {
          kind = 'tool_use'
          payload = JSON.stringify({ toolUseId: `tu-${t}-${s}`, name: 'TodoWrite', input: {}, todos: [{ content: 'step', status: 'pending' }] })
        } else if (phase === 0) {
          kind = 'user_text'
          payload = JSON.stringify({ text: filler.slice(0, 80 + Math.floor(rand() * 400)) })
        } else if (phase === 1 || phase === 3) {
          kind = 'tool_use'
          payload = JSON.stringify({ toolUseId: `tu-${t}-${s}`, name: 'Read', input: { file_path: '/tmp/x', note: filler.slice(0, Math.floor(rand() * TOOL_CHARS)) } })
        } else if (phase === 2 || phase === 4) {
          kind = 'tool_result'
          payload = JSON.stringify({ toolUseId: `tu-${t}-${s - 1}`, ok: true, bytes: 1234 })
        } else {
          kind = s === count - 1 || rand() < 0.5 ? 'turn_usage' : 'assistant_text'
          payload = kind === 'turn_usage'
            ? JSON.stringify({ model: 'm', inputTokens: 10, outputTokens: 20, cacheCreationTokens: 0, cacheReadTokens: 5 })
            : JSON.stringify({ text: filler.slice(0, 200 + Math.floor(rand() * 1500)) })
        }
        insertEvent.run(`${id}-e${s}`, id, `s-${id}`, s + 1, ts, kind, payload, payload.length)
        written += 1
      }
    }
  })
  for (let from = 0; from < THREADS; from += 200) fill(from, Math.min(THREADS, from + 200))
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.close()
  console.log(`built: threads ${THREADS} / events ${written} / deleted ${DELETED_PERCENT}% / retention days ${DAYS_PERCENT}% none ${NONE_PERCENT}% / tool input up to ${TOOL_CHARS} chars`)
}

/** Sums the time of selected `ThreadStore` methods (prototype wrap; nothing else changes). */
const spent = new Map<string, { ms: number; calls: number }>()
function wrap(name: keyof ThreadStore): void {
  const proto = ThreadStore.prototype as unknown as Record<string, (...a: unknown[]) => unknown>
  const original = proto[name]
  if (typeof original !== 'function') return
  proto[name] = function (this: unknown, ...a: unknown[]): unknown {
    const at = performance.now()
    try {
      return original.apply(this, a)
    } finally {
      const entry = spent.get(name) ?? { ms: 0, calls: 0 }
      entry.ms += performance.now() - at
      entry.calls += 1
      spent.set(name, entry)
    }
  }
}
for (const name of [
  'applyRetention', 'listThreads', 'listThreadIds', 'listThreadWorktreeUris', 'listThreadRecords', 'latestTodos', 'latestTurnUsage',
  'lastEventSeq', 'latestTodosBetween', 'latestTurnUsageBetween', 'getThread'
] as const) wrap(name as keyof ThreadStore)

class FakeAdapter implements AgentAdapter {
  readonly id = 'fake'
  readonly label = 'Fake'
  readonly transcripts = null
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
      available: true, version: '0.0.0', loggedIn: true, authMethod: null, subscriptionType: null, features,
      degradations: [], source: 'known-version', needsProbe: false, checkedAt: Date.now(), message: null, messageCode: null
    }
  }
  async spawn(): Promise<AgentSession> {
    throw new Error('not in the bench')
  }
}

async function measure(dir: string): Promise<void> {
  const db = openDatabaseFile(join(dir, 'bench.db'), KEY)
  runMigrations(db)
  // Quiet the logger except for our own lines.
  const lines: { event: string; fields: unknown }[] = []
  const originalInfo = log.info.bind(log)
  ;(log as { info: typeof log.info }).info = (event: string, fields?: Record<string, unknown>) => {
    lines.push({ event, fields })
  }
  ;(log as { warn: typeof log.warn }).warn = () => undefined
  let lists = 0
  let changed = 0
  const manager = new SessionManager({
    db,
    adapters: [new FakeAdapter()],
    fs: { homePath: join(dir, 'home'), homeUri: 'file:///nonexistent', defaultReferenceDirs: () => [], isReferenceable: () => true } as unknown as FsAccess,
    index: { pruneConversations: () => undefined, indexConversationEvents: () => undefined, removeThread: () => undefined } as unknown as IndexClient,
    gateway: { socketPath: join(dir, 'gw.sock'), issueToken: () => 'token', revokeToken: () => undefined } as unknown as GatewayServer,
    gatewayCommand: '/bin/false',
    gatewayConfigDir: join(dir, 'mcp'),
    scratchRoot: join(dir, 'scratch'),
    events: {
      onEvents: () => undefined,
      onThreadsChanged: () => {
        lists += 1
      },
      onThreadChanged: () => {
        changed += 1
      },
      onApprovalsChanged: () => undefined,
      onAgentStatus: () => undefined
    }
  } as ConstructorParameters<typeof SessionManager>[0])

  // Longest synchronous stretch: a 10 ms timer that notes how late it fires.
  let maxStall = 0
  let last = performance.now()
  const ticker = setInterval(() => {
    const at = performance.now()
    maxStall = Math.max(maxStall, at - last - 10)
    last = at
  }, 10)
  const startedAt = performance.now()
  await manager.start()
  const startMs = performance.now() - startedAt
  const afterStart = new Map([...spent].map(([k, v]) => [k, { ...v }]))
  // Let any background work finish (the deferred fill and retention, if present).
  const settle = (manager as unknown as { waitForRuntimeRestore?: () => Promise<void> }).waitForRuntimeRestore
  if (typeof settle === 'function') await settle.call(manager)
  await new Promise((r) => setTimeout(r, 50))
  const totalMs = performance.now() - startedAt
  clearInterval(ticker)
  await manager.stop()
  db.close()
  ;(log as { info: typeof log.info }).info = originalInfo

  console.log(`start(): ${startMs.toFixed(0)} ms (synchronous part + one microtask) / until idle ${totalMs.toFixed(0)} ms / longest stall ${maxStall.toFixed(0)} ms / full lists ${lists} / single rows ${changed}`)
  for (const [name, v] of spent) {
    const inStart = afterStart.get(name)
    console.log(`  ${name}: ${v.ms.toFixed(0)} ms / ${v.calls} calls (inside start(): ${(inStart?.ms ?? 0).toFixed(0)} ms)`)
  }
  for (const line of lines) {
    if (line.event.startsWith('session.start') || line.event.startsWith('thread.retention') || line.event.startsWith('thread.runtime')) {
      console.log(`  log ${line.event} ${JSON.stringify(line.fields)}`)
    }
  }
}

const dir = reuse ?? mkdtempSync('/tmp/aios-bench-1415-')
try {
  if (reuse === undefined) build(dir)
  await measure(dir)
} finally {
  if (keep || reuse !== undefined) console.log(`kept: ${dir}`)
  else rmSync(dir, { recursive: true, force: true })
}
