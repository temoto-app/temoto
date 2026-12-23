/**
 * TODO 1491: a trigger's rule whose working folder cannot be used now (typically on an external volume that is not connected). Nothing starts in a scratch
 * area, the events wait, and the rule can still be saved.
 *
 * Joined for real: the IPC handler -> `FsAccess` -> `TriggerService` -> `TriggerStore`, and an extension's event through `CapabilityBroker`. Only the starter of
 * conversations is a fake. The "volumes folder" is a directory in a temp tree; no real volume is touched, and no model is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn) },
  safeStorage: {}
}))

const { runMigrations } = await import('../src/common/migrations.js')
const { pathToUri } = await import('../src/common/uri.js')
const { AuditLog } = await import('../src/main/capability/audit.js')
const { CapabilityBroker } = await import('../src/main/capability/broker.js')
const { FsAccess } = await import('../src/main/fs/access.js')
const { checkRoleInput } = await import('../src/main/role/ipc.js')
const { checkJobInput } = await import('../src/main/schedule/input.js')
const { registerTriggerHandlers } = await import('../src/main/trigger/ipc.js')
const { TRIGGER_HOLD_MAX_MS, TRIGGER_HOLD_RECHECK_MS, TriggerService, triggerHoldLimit } = await import('../src/main/trigger/service.js')
const { TriggerStore } = await import('../src/main/trigger/store.js')
const { IpcChannel } = await import('../src/shared/ipc.js')
const { parseReason } = await import('../src/shared/reason.js')
const { DEFAULT_TRIGGER_RULE } = await import('../src/shared/trigger.js')
const { makeTestDir } = await import('./helpers/tmp.js')
type TriggerLaunch = import('../src/main/trigger/service.js').TriggerLaunch
type TriggerRow = import('../src/shared/trigger.js').TriggerRow
type TriggerRule = import('../src/shared/trigger.js').TriggerRule
type Service = InstanceType<typeof TriggerService>

const PLUGIN = 'aios.fake'
const TRIGGER = 'new-mail'
const OTHER = 'other'
const DAY = 24 * 60 * 60_000

let root: string
let db: Db
let access: InstanceType<typeof FsAccess>
let store: InstanceType<typeof TriggerStore>
let triggers: Service
let broker: InstanceType<typeof CapabilityBroker>
let audit: InstanceType<typeof AuditLog>
let launches: TriggerLaunch[]
let busy: boolean
let asked: string[]
let resolved: string[]
let now: number

const at = (path: string): string => join(root, path)
const connect = (): void => {
  renameSync(at('drawer/work'), at('vol/work'))
  access.rebuildRules([at('vol/work')], at('vol'))
}
const disconnect = (): void => {
  renameSync(at('vol/work'), at('drawer/work'))
  access.rebuildRules([], at('vol'))
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function start(): Service {
  const service = new TriggerService(
    store,
    {
      entries: () => [
        { pluginId: PLUGIN, pluginName: 'Fake', enabled: true, triggers: [{ id: TRIGGER, name: 'New mail' }, { id: OTHER, name: 'Other' }], identity: 'bundled' }
      ]
    },
    {
      run: async (launch) => {
        launches.push(launch)
        return `thread-${launches.length}`
      },
      isUnattended: () => busy,
      hasRoom: () => true
    },
    {
      autoRun: true,
      workingFolderProblem: (path) => {
        asked.push(path)
        return access.workingFolderProblem(path)
      },
      realpath: (path) => {
        resolved.push(path)
        try {
          return realpathSync.native(path)
        } catch {
          return null
        }
      },
      volumesKnown: () => access.rulesReceived,
      now: () => now,
      setInterval: () => 'timer',
      clearInterval: () => undefined
    }
  )
  service.start()
  registerTriggerHandlers(service, (uri) => access.assertSavableFolder(uri))
  return service
}

/** Saving from the screen. Returns the reason code of a refusal, or null. */
function save(rule: Partial<TriggerRule>, triggerId = TRIGGER): string | null {
  try {
    handlers.get(IpcChannel.triggerUpdate)!({}, PLUGIN, triggerId, { ...DEFAULT_TRIGGER_RULE, enabled: true, ...rule }, null)
    return null
  } catch (err) {
    return parseReason((err as Error).message)?.code ?? String(err)
  }
}
/** An event as an extension reports it. */
async function emit(key: string, extra: { trigger?: string; cwd?: string } = {}): Promise<unknown> {
  const answer = await broker.handleUntrusted(PLUGIN, {
    capability: 'triggers',
    op: 'emit',
    event: { trigger: TRIGGER, key, title: key, prompt: 'Ref: 1', ...extra }
  })
  await flush()
  return answer
}
const row = (triggerId = TRIGGER): TriggerRow => triggers.overview().triggers.find((item) => item.triggerId === triggerId)!
const started = (): (string | null)[][] => launches.map((launch) => [launch.title, launch.cwd])

beforeEach(() => {
  root = realpathSync(makeTestDir('trigger-folder'))
  for (const dir of ['home/proj', 'vol/nas/proj', 'vol', 'drawer/work/proj/repo']) mkdirSync(at(dir), { recursive: true })
  symlinkSync(at('vol/work'), at('home/work'))
  symlinkSync(at('vol/nas'), at('home/nas'))
  access = new FsAccess(at('home'))
  access.setConfiguredVolumes(() => [at('vol/work')])
  access.rebuildRules([], at('vol'))
  db = new Database(':memory:')
  runMigrations(db)
  store = new TriggerStore(db)
  audit = new AuditLog(db)
  launches = []
  busy = false
  asked = []
  resolved = []
  now = new Date(2026, 11, 24, 9, 0, 0).getTime()
  triggers = start()
  broker = new CapabilityBroker({
    scope: { rules: access.exclusionRules },
    audit,
    policyOf: () => ({ id: PLUGIN, declared: { triggers: [TRIGGER, OTHER] }, consented: new Set(['triggers']) }),
    triggers: () => triggers
  } as unknown as ConstructorParameters<typeof CapabilityBroker>[0])
})
afterEach(async () => {
  await triggers.stop()
  audit.dispose()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

/** The two ways to write the same folder: through a link in the home, and directly. */
const AWAY = ['home/work/proj', 'vol/work/proj']

describe('saving a working folder (triggers, scheduled jobs, Teammates)', () => {
  const uriOf = (path: string): string => pathToUri(at(path))
  const saveJob = (cwdUri: string): unknown =>
    checkJobInput(
      { name: 'j', enabled: true, spec: { kind: 'daily', times: ['09:00'] }, action: { kind: 'prompt', prompt: 'p', cwdUri, modelId: null, thinking: null, approvalStrict: false } },
      (uri) => access.assertSavableFolder(uri)
    )
  const saveRole = (cwdUri: string): unknown =>
    checkRoleInput({ name: 'r', instructions: '', cwdUri, modelId: null, thinking: null, approvalStrict: false }, (uri) => access.assertSavableFolder(uri))

  it.each(AWAY)('%s: accepted while the allowed volume is not connected, on or off', (path) => {
    expect(save({ cwdUri: uriOf(path) })).toBeNull()
    expect(save({ cwdUri: uriOf(path), enabled: false })).toBeNull()
    expect(store.rule(PLUGIN, TRIGGER)).toMatchObject({ cwd: at(path), enabled: false })
    expect(() => saveJob(uriOf(path))).not.toThrow()
    expect(() => saveRole(uriOf(path))).not.toThrow()
    // The gate itself still refuses it for everything else.
    expect(() => access.assertAllowed(uriOf(path), true)).toThrow('volume-away')
  })

  it.each([
    ['vol/nas/proj', 'path-excluded'],
    ['home/nas/proj', 'path-symlink-escape'],
    ['home/.ssh', 'path-excluded'],
    ['vol/work/node_modules', 'path-excluded'],
    ['vol/workshop/proj', 'path-excluded'],
    ['vol', 'path-excluded']
  ])('%s: refused as before (%s)', (path, reason) => {
    expect(save({ cwdUri: uriOf(path) })).toBe(reason)
    expect(() => saveJob(uriOf(path))).toThrow(reason)
    expect(() => saveRole(uriOf(path))).toThrow(reason)
    expect(store.rule(PLUGIN, TRIGGER).cwd).toBeNull()
  })

  it('a volume the user no longer allows is a forbidden place again', () => {
    access.setConfiguredVolumes(() => [])
    expect(save({ cwdUri: uriOf('vol/work/proj') })).toBe('path-excluded')
    expect(save({ cwdUri: uriOf('home/work/proj') })).toBe('path-symlink-escape')
  })
})

describe('a rule whose folder cannot be used now', () => {
  it.each(AWAY)('%s: the event waits with the reason, and starts there once the volume is back', async (path) => {
    save({ cwdUri: pathToUri(at(path)) })
    expect(await emit('a')).toEqual({ accepted: true })
    expect(launches).toEqual([])
    expect(row().held).toEqual({ reason: 'path-volume-away', waiting: 1 })
    connect()
    triggers.recheckFolders()
    await flush()
    expect(started()).toEqual([['a', at(path)]])
    expect(row().held).toBeUndefined()
    expect(row().failedRecent).toBe(0)
  })

  it('the same for a folder that is gone or is no longer allowed: never a conversation without a folder', async () => {
    save({ cwdUri: pathToUri(at('home/proj')) })
    rmSync(at('home/proj'), { recursive: true })
    await emit('gone')
    expect(row().held?.reason).toBe('cwd-not-found')
    mkdirSync(at('home/proj'))
    now += TRIGGER_HOLD_RECHECK_MS
    triggers.pump()
    await flush()
    expect(started()).toEqual([['gone', at('home/proj')]])

    save({ cwdUri: pathToUri(at('vol/work/proj')) })
    access.setConfiguredVolumes(() => [])
    await emit('revoked')
    expect(row().held?.reason).toBe('path-excluded')
    expect(launches).toHaveLength(1)
  })

  it('looks again only when told or after the interval, not on every look at the queue', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('a')
    asked.length = 0
    for (let i = 0; i < 20; i += 1) triggers.pump()
    await emit('b')
    expect(asked).toEqual([])
    now += TRIGGER_HOLD_RECHECK_MS
    triggers.pump()
    expect(asked).toHaveLength(1)
    triggers.recheckFolders()
    expect(asked).toHaveLength(2)
    // Saved with another folder: asked at the next look.
    save({ cwdUri: pathToUri(at('home/proj')) })
    triggers.pump()
    await flush()
    expect(started()).toEqual([['a', at('home/proj')], ['b', at('home/proj')]])
  })

  it('does not hold back another rule', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    save({}, OTHER)
    await emit('waits')
    await emit('goes', { trigger: OTHER })
    expect(started()).toEqual([['goes', null]])
    expect(row().held?.waiting).toBe(1)
    expect(row(OTHER).held).toBeUndefined()
  })

  it('survives a restart, and no attempt is used while waiting', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('a')
    for (let i = 0; i < 5; i += 1) {
      now += TRIGGER_HOLD_RECHECK_MS
      triggers.pump()
    }
    await triggers.stop()
    triggers = start()
    expect(row().held).toEqual({ reason: 'path-volume-away', waiting: 1 })
    expect(db.prepare(`SELECT state, attempts FROM trigger_events`).all()).toEqual([{ state: 'queued', attempts: 0 }])
    connect()
    triggers.recheckFolders()
    await flush()
    expect(started()).toEqual([['a', at('home/work/proj')]])
  })

  it('a volume that goes away between two events: the first ran, the second waits', async () => {
    connect()
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('a')
    disconnect()
    await emit('b')
    expect(started()).toEqual([['a', at('home/work/proj')]])
    expect(row().held?.reason).toBe('path-volume-away')
  })

  it('a rule with batching collects as before and starts as one conversation when the folder is back', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')), batchMinutes: 10 })
    await emit('a')
    await emit('b')
    expect(row().held).toBeUndefined()
    now += 10 * 60_000
    triggers.pump()
    expect(row().held).toEqual({ reason: 'path-volume-away', waiting: 2 })
    connect()
    triggers.recheckFolders()
    await flush()
    expect(started()).toEqual([['a (+1)', at('home/work/proj')]])
  })
})

describe('what a held rule keeps is bounded, oldest dropped first', () => {
  it('no more than a day of events; the dropped one is counted in the row and may be reported again', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')), dailyCap: 2 })
    await emit('a')
    await emit('b')
    now += DAY
    expect(await emit('c')).toEqual({ accepted: true })
    expect(row()).toMatchObject({ held: { waiting: 2 }, heldDropped: 1, failedRecent: 0 })
    connect()
    triggers.recheckFolders()
    await flush()
    expect(launches.map((launch) => launch.title)).toEqual(['b', 'c'])
    expect(row()).toMatchObject({ heldDropped: 1 })
    expect(await emit('a')).toEqual({ accepted: true })
    expect(launches).toHaveLength(3)
    expect(row().heldDropped).toBeUndefined()
  })

  it('no longer than the limit', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('old')
    now += TRIGGER_HOLD_MAX_MS - 1_000
    await emit('young')
    now += 2_000
    triggers.recheckFolders()
    expect(row()).toMatchObject({ held: { waiting: 1 }, heldDropped: 1 })
    expect(db.prepare(`SELECT COUNT(*) AS n FROM trigger_events WHERE pending IS NOT NULL`).get()).toEqual({ n: 1 })
  })

  it('right after launch nothing is dropped for its age before the rules say which volumes are there', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('old')
    await triggers.stop()
    now += TRIGGER_HOLD_MAX_MS + 1_000
    // A new process: the rules have not come yet (the volumes folder comes with them, so it is set by hand).
    const relaunch = (): void => {
      access = new FsAccess(at('home'))
      const inner = access as unknown as { volumesDir: string; rules: unknown; buildRules(): unknown }
      inner.volumesDir = at('vol')
      inner.rules = inner.buildRules()
      access.setConfiguredVolumes(() => [at('vol/work')])
      triggers = start()
    }
    relaunch()
    expect(row()).toMatchObject({ held: { reason: 'path-volume-unchecked', waiting: 1 } })
    expect(save({ cwdUri: pathToUri(at('home/work/proj')) })).toBeNull()
    expect(row().heldDropped).toBeUndefined()
    await triggers.stop()
    relaunch()
    // The volume is there: the old event starts.
    connect()
    triggers.recheckFolders()
    await flush()
    expect(started()).toEqual([['old', at('home/work/proj')]])
  })

  it('and it is dropped once the rules say that the volume is not there', async () => {
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('old')
    await triggers.stop()
    now += TRIGGER_HOLD_MAX_MS + 1_000
    let known = false
    vi.spyOn(access, 'rulesReceived', 'get').mockImplementation(() => known)
    triggers = start()
    expect(row().held?.waiting).toBe(1)
    known = true
    triggers.recheckFolders()
    expect(row().held).toBeUndefined()
    expect(row().heldDropped).toBe(1)
    expect(launches).toEqual([])
  })

  it('a batching rule may wait its whole window first, and keeps what its queue may hold', async () => {
    expect(triggerHoldLimit({ batchMinutes: 0, dailyCap: 20 })).toBe(20)
    expect(triggerHoldLimit({ batchMinutes: 0, dailyCap: 500 })).toBe(200)
    expect(triggerHoldLimit({ batchMinutes: 60, dailyCap: 20 })).toBe(200)
    save({ cwdUri: pathToUri(at('home/work/proj')), batchMinutes: 10_080 })
    await emit('a')
    now += 10_080 * 60_000
    triggers.pump()
    expect(row().held?.waiting).toBe(1)
  })
})

describe("the event's own folder (TODO 1475 item 11)", () => {
  it('goes through the gate before anything follows it', async () => {
    save({ cwdUri: pathToUri(at('home/proj')) })
    symlinkSync(at('vol/nas/proj'), at('home/proj/out'))
    for (const [key, cwd] of [['direct', at('vol/nas/proj')], ['link', 'out'], ['dots', `${at('home/nas')}/../proj`]] as const) await emit(key, { cwd })
    expect(started().map(([, cwd]) => cwd)).toEqual([at('home/proj'), at('home/proj'), at('home/proj')])
    expect(resolved.filter((path) => path !== at('home/proj'))).toEqual([])
  })

  it('is used when it lies inside the folder of the rule', async () => {
    connect()
    save({ cwdUri: pathToUri(at('home/work/proj')) })
    await emit('a', { cwd: 'repo' })
    expect(started()).toEqual([['a', at('vol/work/proj/repo')]])
  })
})
