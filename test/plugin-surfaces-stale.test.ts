/**
 * TODO 1477: a task run that started before a sign-out must not put the old account's sidebar rows / status back.
 *
 * The real `PluginTaskInvoker`, `PluginHost`, `CapabilityBroker`, `PluginSurfaces` and the real plugin-host entry (`src/plugin-host/index.ts`)
 * are joined by a fake utility process. No model and no external service is called.
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AuditLog } from '../src/main/capability/audit.js'
import { CredentialStore } from '../src/main/capability/credentials.js'
import { CapabilityBroker, type PluginPolicy } from '../src/main/capability/broker.js'
import type { PluginHost } from '../src/main/plugin/host.js'
import { PluginSurfaces } from '../src/main/plugin/surfaces.js'
import { PluginTaskInvoker, PluginTaskStateStore } from '../src/main/plugin/tasks.js'
import type { CapabilityName } from '../src/shared/plugin.js'
import { testExclusions } from './helpers/tmp.js'

/** main's side of the pipe (`child`) and plugin-host's side (`port`), delivering each message on a later tick like the real one. */
const port = Object.assign(new EventEmitter(), {
  postMessage: (message: unknown): void => {
    setImmediate(() => child.emit('message', message))
  }
})
class FakeChild extends EventEmitter {
  readonly stderr = null
  postMessage(message: unknown): void {
    setImmediate(() => port.emit('message', { data: message }))
  }
  kill(): void {
    setImmediate(() => this.emit('exit', 0))
  }
}
let child: FakeChild

vi.mock('electron', () => ({
  utilityProcess: {
    fork: () => {
      child = new FakeChild()
      // The entry is loaded once per test file; the listener on `child` is attached after fork returns, so `ready` comes on a later tick.
      setImmediate(() => void import('../src/plugin-host/index.js'))
      return child
    }
  },
  safeStorage: {}
}))

const ID = 'test.cal'

/** What the plugin's task does; the test holds it open to sign out in the middle. */
interface Gate {
  label: string
  started: () => void
  release: Promise<void>
}
const holder = globalThis as unknown as { __staleGate: Gate }

let dir: string
let db: Db
let host: PluginHost
let surfaces: PluginSurfaces
let invoker: PluginTaskInvoker
const argvLength = process.argv.length
const parentPort = Object.getOwnPropertyDescriptor(process, 'parentPort')

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'aios-surfaces-stale-'))
  const pluginDir = join(dir, 'bundled', ID)
  mkdirSync(join(pluginDir, 'host'), { recursive: true })
  writeFileSync(
    join(pluginDir, 'manifest.json'),
    JSON.stringify({
      id: ID,
      name: 'T',
      version: '1.0.0',
      host: { entry: 'host/index.js' },
      sidebarView: { title: 'T' },
      capabilities: { ui: { sidebar: true, status: true } },
      scheduledTasks: [{ id: 'refresh', name: 'Refresh', defaultInterval: 15 }]
    })
  )
  const entry = join(pluginDir, 'host', 'index.js')
  writeFileSync(
    entry,
    `export default { tasks: { refresh: async (arg, api) => {
       const gate = globalThis.__staleGate
       const label = gate.label
       gate.started()
       await gate.release
       await api.sidebar.setRows([{ id: 'a', label }])
       await api.status.report({ done: 1, total: null, state: 'needs-reauth' })
       return { more: false }
     } } }\n`
  )
  Object.defineProperty(process, 'parentPort', { value: port, configurable: true })
  process.argv.push(entry)

  db = new Database(':memory:')
  runMigrations(db)
  const { PluginHost: Host } = await import('../src/main/plugin/host.js')
  surfaces = new PluginSurfaces({
    sidebarTitleOf: () => 'T',
    viewerSchemesOf: () => [],
    isEnabled: () => true,
    onChange: () => undefined
  })
  const policy: PluginPolicy = {
    id: ID,
    declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: true, uiSidebar: true, uiStatus: true },
    consented: new Set<CapabilityName>(['ui']),
    identity: ''
  } as unknown as PluginPolicy
  const broker = new CapabilityBroker({
    scope: { rules: testExclusions() },
    audit: new AuditLog(db),
    credentials: new CredentialStore(dir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
    policyOf: () => policy,
    index: { put: async () => undefined, remove: async () => undefined },
    notify: () => undefined,
    surfaces
  } as unknown as ConstructorParameters<typeof CapabilityBroker>[0])
  host = new Host({
    db,
    bundledDir: join(dir, 'bundled'),
    userDir: join(dir, 'user'),
    hostEntry: join(dir, 'plugin-host.js'),
    broker: () => broker,
    onChanged: () => undefined
  })
  host.load()
  invoker = new PluginTaskInvoker(host, new PluginTaskStateStore(db))
})

afterAll(async () => {
  await host.stop()
  surfaces.dispose()
  db.close()
  rmSync(dir, { recursive: true, force: true })
  process.argv.length = argvLength
  if (parentPort === undefined) delete (process as { parentPort?: unknown }).parentPort
  else Object.defineProperty(process, 'parentPort', parentPort)
})

/** Starts a run and returns once the plugin is inside it. */
async function start(label: string): Promise<{ finish: () => Promise<unknown> }> {
  let started!: () => void
  let release!: () => void
  const inside = new Promise<void>((resolve) => (started = resolve))
  holder.__staleGate = { label, started, release: new Promise<void>((resolve) => (release = resolve)) }
  const run = invoker.run(ID, 'refresh', 'scheduled')
  await inside
  return {
    finish: () => {
      release()
      return run
    }
  }
}

/** What `onSignedOut` does in `src/main/index.ts`. */
function signOut(): void {
  invoker.reset(ID)
  surfaces.clear(ID)
}

describe('TODO 1477: rows published by a run that started before a sign-out', () => {
  it('are dropped by main, and so is its status badge', async () => {
    const old = await start('old account')
    signOut()
    await old.finish()
    expect(surfaces.snapshot()).toEqual({ sidebar: [], status: [] })
  })

  it('a run that starts after the sign-out publishes as usual', async () => {
    const next = await start('sign in')
    await next.finish()
    expect(surfaces.snapshot().sidebar.map((list) => list.rows.map((row) => row.label))).toEqual([['sign in']])
    expect(surfaces.snapshot().status.map((entry) => entry.pluginId)).toEqual([ID])
    surfaces.clear(ID)
  })
})
