/**
 * TODO 1477 / 1492: a task run that started before a sign-out must not put the old account's sidebar rows / status back, notify, or start a conversation
 * from an event.
 *
 * The real `PluginTaskInvoker`, `PluginHost`, `CapabilityBroker`, `PluginSurfaces`, `TriggerService` and the real plugin-host entry (`src/plugin-host/index.ts`)
 * are joined by a fake utility process. No model and no external service is called.
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AuditLog } from '../src/main/capability/audit.js'
import { CredentialStore } from '../src/main/capability/credentials.js'
import { CapabilityBroker, type PluginPolicy } from '../src/main/capability/broker.js'
import type { PluginHost } from '../src/main/plugin/host.js'
import { createAccountEvents, type AccountEvents } from '../src/main/plugin/account-events.js'
import { PluginSurfaces } from '../src/main/plugin/surfaces.js'
import { DEFAULT_TRIGGER_RULE } from '../src/shared/trigger.js'
import { TriggerService, type TriggerLaunch } from '../src/main/trigger/service.js'
import { TriggerStore } from '../src/main/trigger/store.js'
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
  /** Speak through the `api` that `activate` was given (its requests name no call). */
  useKept?: boolean
  emitted?: unknown
}
const holder = globalThis as unknown as { __staleGate: Gate }

let dir: string
let db: Db
let audit: AuditLog
let host: PluginHost
let surfaces: PluginSurfaces
let invoker: PluginTaskInvoker
let triggers: TriggerService
let account: AccountEvents
/** The working folder of the rule cannot be used: an accepted event waits. */
let folderAway = false
const notices: string[] = []
const launches: TriggerLaunch[] = []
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
      triggers: [{ id: 'new-event', name: 'New event' }],
      scheduledTasks: [{ id: 'refresh', name: 'Refresh', defaultInterval: 15 }]
    })
  )
  const entry = join(pluginDir, 'host', 'index.js')
  writeFileSync(
    entry,
    `let kept
     export default { activate: (api) => { kept = api }, tasks: { refresh: async (arg, own) => {
       const gate = globalThis.__staleGate
       const label = gate.label
       gate.started()
       await gate.release
       const api = gate.useKept ? kept : own
       await api.sidebar.setRows([{ id: 'a', label }])
       await api.status.report({ done: 1, total: null, state: 'needs-reauth' })
       await api.ui.notify(label)
       gate.emitted = await api.triggers.emit({ trigger: 'new-event', key: label, title: label, prompt: 'Ref: 1' })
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
    declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: true, uiSidebar: true, uiStatus: true, triggers: ['new-event'] },
    consented: new Set<CapabilityName>(['ui', 'triggers']),
    identity: ''
  } as unknown as PluginPolicy
  audit = new AuditLog(db)
  const broker = new CapabilityBroker({
    scope: { rules: testExclusions() },
    audit,
    credentials: new CredentialStore(dir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
    policyOf: () => policy,
    index: { put: async () => undefined, remove: async () => undefined },
    notify: (_id: string, title: string) => notices.push(title),
    triggers: () => triggers,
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
  const triggerStore = new TriggerStore(db)
  triggerStore.setRule(ID, 'new-event', { ...DEFAULT_TRIGGER_RULE, enabled: true, cwdUri: 'file:///work' })
  triggers = new TriggerService(
    triggerStore,
    { entries: () => [{ pluginId: ID, pluginName: 'T', enabled: true, triggers: [{ id: 'new-event', name: 'New event' }], identity: 'bundled' }] },
    {
      run: async (launch) => {
        launches.push(launch)
        return `thread-${launches.length}`
      },
      isUnattended: () => false,
      hasRoom: () => true
    },
    { autoRun: true, workingFolderProblem: () => (folderAway ? 'path-volume-away' : null), realpath: (path) => path }
  )
  account = createAccountEvents({ triggers: () => triggers, tasks: invoker, surfaces, wake: () => undefined })
})

afterAll(async () => {
  await host.stop()
  surfaces.dispose()
  await triggers.stop()
  audit.dispose()
  db.close()
  rmSync(dir, { recursive: true, force: true })
  process.argv.length = argvLength
  if (parentPort === undefined) delete (process as { parentPort?: unknown }).parentPort
  else Object.defineProperty(process, 'parentPort', parentPort)
})

beforeEach(() => {
  surfaces.clear(ID)
  notices.length = 0
  launches.length = 0
})

interface StartedRun {
  /** Lets the plugin go on, and returns what `triggers.emit` answered it. */
  readonly finish: () => Promise<unknown>
}

/** Starts a run and returns once the plugin is inside it. */
async function start(label: string, useKept = false): Promise<StartedRun> {
  let started!: () => void
  let release!: () => void
  const inside = new Promise<void>((resolve) => (started = resolve))
  const gate: Gate = { label, started, release: new Promise<void>((resolve) => (release = resolve)), useKept }
  holder.__staleGate = gate
  const run = invoker.run(ID, 'refresh', 'scheduled')
  await inside
  return {
    finish: async () => {
      release()
      await run
      return gate.emitted
    }
  }
}

const ME = 'a'.repeat(64)
const YOU = 'b'.repeat(64)
/** The same steps as in `src/main/index.ts` (`createAccountEvents`). */
const signOut = (id = ID): void => account.onSignedOut(id, ME)

/** What the user sees: list rows, badges, notifications, and the conversations started from events. */
const shown = (): unknown => ({
  rows: surfaces.snapshot().sidebar.flatMap((list) => list.rows.map((row) => row.label)),
  badges: surfaces.snapshot().status.length,
  notices: [...notices],
  conversations: launches.map((launch) => launch.title)
})
const nothing = { rows: [], badges: 0, notices: [], conversations: [] }
const all = (label: string): unknown => ({ rows: [label], badges: 1, notices: [label], conversations: [label] })
const NOT_NOW = { accepted: false, reason: 'unavailable' }

describe('TODO 1477 / 1492: a run that started before a sign-out', () => {
  it('shows nothing of the old account, and its event is answered "not now"', async () => {
    const old = await start('old account')
    signOut()
    expect(await old.finish()).toEqual(NOT_NOW)
    expect(shown()).toEqual(nothing)
    audit.flush()
    const refused = db.prepare(`SELECT op FROM audit_log WHERE reason = 'signed-out' ORDER BY id`).all() as { op: string }[]
    expect(refused.map((row) => row.op)).toEqual(['setSidebarRows', 'reportStatus', 'notify', 'emit'])
  })

  it('a run that starts after the sign-out works as usual', async () => {
    signOut()
    const next = await start('sign in')
    expect(await next.finish()).toEqual({ accepted: true })
    expect(shown()).toEqual(all('sign in'))
  })

  it('signed in again while the old run is still going: only the new run gets through, whichever ends first', async () => {
    const old = await start('old first')
    signOut()
    const next = await start('new second')
    expect(await next.finish()).toEqual({ accepted: true })
    expect(await old.finish()).toEqual(NOT_NOW)
    expect(shown()).toEqual(all('new second'))
  })

  it('a request that names no call cannot be told apart: refused while an old run is still going, let through once it is over', async () => {
    const old = await start('old run')
    signOut()
    const kept = await start('kept api', true)
    expect(await kept.finish()).toEqual(NOT_NOW)
    expect(shown()).toEqual(nothing)
    await old.finish()
    const later = await start('kept api later', true)
    expect(await later.finish()).toEqual({ accepted: true })
    expect(shown()).toEqual(all('kept api later'))
  })

  it("another extension's sign-out does not touch this one's run", async () => {
    const run = await start('unrelated')
    signOut('test.other')
    expect(await run.finish()).toEqual({ accepted: true })
    expect(shown()).toEqual(all('unrelated'))
  })
})

describe('TODO 1492 (2) (3): signing in again without a sign-out, and the events that wait', () => {
  /** A run that was going on, and an event of an earlier run that still waits. */
  async function before(label: string): Promise<StartedRun> {
    folderAway = true
    const earlier = await start(`${label} waiting`)
    expect(await earlier.finish()).toEqual({ accepted: true })
    const running = await start(`${label} running`)
    surfaces.clear(ID)
    notices.length = 0
    folderAway = false
    return running
  }

  it('to another account: the same as a sign-out', async () => {
    const old = await before('swapped')
    account.onSignedIn(ID, { replaced: 'other', previous: ME, account: YOU })
    triggers.recheckFolders()
    expect(await old.finish()).toEqual(NOT_NOW)
    expect(shown()).toEqual(nothing)
    const next = await start('the new account')
    expect(await next.finish()).toEqual({ accepted: true })
    expect(shown()).toEqual(all('the new account'))
  })

  it('to the same account (it had expired): the event and the run go on', async () => {
    const run = await before('renewed')
    account.onSignedIn(ID, { replaced: 'same', previous: ME, account: ME })
    triggers.recheckFolders()
    await vi.waitFor(() => expect(launches.map((launch) => launch.title)).toEqual(['renewed waiting']))
    expect(await run.finish()).toEqual({ accepted: true })
    await vi.waitFor(() => expect(launches.map((launch) => launch.title)).toEqual(['renewed waiting', 'renewed running']))
  })

  it('a sign-out: the event that waited starts nothing', async () => {
    const old = await before('signed out')
    signOut()
    triggers.recheckFolders()
    await old.finish()
    expect(shown()).toEqual(nothing)
  })
})
