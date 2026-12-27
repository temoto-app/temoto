/**
 * TODO 1492 (2) (3): an event accepted before the extension's account ended (signed out, or replaced by another one) starts no conversation, whatever the
 * order of things; one accepted after it, and those of other extensions, are not lost. The real `TriggerService` and `TriggerStore`; only the starter of
 * conversations is a fake. No model is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { DEFAULT_TRIGGER_RULE, type TriggerEmitResult, type TriggerRow } from '../src/shared/trigger.js'
import { TriggerService } from '../src/main/trigger/service.js'
import { hashTriggerKey, TriggerStore } from '../src/main/trigger/store.js'

const MAIL = 'aios.fakemail'
const OTHER = 'aios.other'
const ONE = 'one'
const BATCH = 'batch'
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const MINUTE = 60_000

/** One call of the starter, open until the test lets the message go (`send`) or makes it fail. */
interface Start {
  readonly events: readonly string[]
  readonly send: () => void
  readonly fail: () => void
}

let db: Db
let store: TriggerStore
let now: number
let folderAway: boolean
let open: Start | null
/** The events whose message has gone. */
let sent: string[]
let onStart: (events: readonly string[]) => void
let onSent: (events: readonly string[]) => void
let threads: number

function service(): TriggerService {
  return new TriggerService(
    store,
    {
      entries: () =>
        [MAIL, OTHER].map((pluginId) => ({ pluginId, pluginName: pluginId, enabled: true, triggers: [{ id: ONE, name: 'One' }, { id: BATCH, name: 'Batch' }], identity: 'bundled' }))
    },
    {
      run: (launch, withdrawn) => {
        const events = [...new Set(launch.prompt.match(/ev-\d+/g) ?? [])]
        onStart(events)
        return new Promise<string>((resolve, reject) => {
          open = {
            events,
            send: () => {
              open = null
              if (withdrawn()) return reject(new Error('trigger withdrawn'))
              onSent(events)
              sent.push(...events)
              threads += 1
              resolve(`thread-${threads}`)
            },
            fail: () => {
              open = null
              reject(new Error('no'))
            }
          }
        })
      },
      isUnattended: () => false,
      hasRoom: () => true
    },
    {
      autoRun: true,
      workingFolderProblem: () => (folderAway ? 'path-volume-away' : null),
      realpath: (path) => path,
      now: () => now,
      setInterval: () => 'timer',
      clearInterval: () => undefined,
      retryDelayMs: MINUTE
    }
  )
}

const settle = async (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
let serial = 0
function emit(target: TriggerService, key: string, title: string, trigger = ONE, plugin = MAIL): Promise<TriggerEmitResult> {
  return target.emit(plugin, { trigger, key, title, prompt: 'Ref: 1' })
}
const nextTitle = (): string => `ev-${(serial += 1)}`
const kept = (plugin = MAIL): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM trigger_events WHERE plugin_id = ? AND (pending IS NOT NULL OR state = 'queued')`).get(plugin) as { n: number }).n
const row = (target: TriggerService): TriggerRow => target.overview().triggers.find((item) => item.pluginId === MAIL && item.triggerId === ONE)!

beforeEach(() => {
  db = new Database(':memory:')
  runMigrations(db)
  store = new TriggerStore(db)
  now = new Date(2026, 11, 26, 9, 0, 0).getTime()
  folderAway = false
  open = null
  sent = []
  onStart = onSent = () => undefined
  threads = 0
  for (const plugin of [MAIL, OTHER]) {
    store.setRule(plugin, ONE, { ...DEFAULT_TRIGGER_RULE, enabled: true, dailyCap: 500, cwdUri: 'file:///work' }, now, { ownerIdentity: 'bundled' })
    store.setRule(plugin, BATCH, { ...DEFAULT_TRIGGER_RULE, enabled: true, dailyCap: 500, batchMinutes: 10 }, now, { ownerIdentity: 'bundled' })
  }
})
afterEach(() => db.close())

describe('an account ends while its events wait', () => {
  it('waiting, collected in a batch, held for the folder, waiting for a retry: none starts, none is kept, and the row says how many', async () => {
    const triggers = service()
    triggers.start()
    // The first one fails once and waits for its retry.
    await emit(triggers, 'retry', 'ev-1')
    open!.fail()
    await settle()
    folderAway = true
    await emit(triggers, 'held', 'ev-2')
    await emit(triggers, 'batched', 'ev-3', BATCH)
    await emit(triggers, 'theirs', 'ev-4', BATCH, OTHER)
    triggers.accountEnded(MAIL, A)
    expect(kept()).toBe(0)
    expect(row(triggers)).toMatchObject({ accountDropped: 2, today: { accepted: 0 } })
    expect(row(triggers).held).toBeUndefined()
    folderAway = false
    now += 60 * MINUTE
    triggers.recheckFolders()
    triggers.pump()
    expect(open?.events).toEqual(['ev-4'])
    open!.send()
    await settle()
    expect(open).toBeNull()
    // Nor after a restart.
    const again = service()
    again.start()
    await settle()
    expect(open).toBeNull()
    expect(sent).toEqual(['ev-4'])
  })

  it('before the start of the service (right after launch): nothing of the account is restored', async () => {
    const before = service()
    folderAway = true
    before.start()
    await emit(before, 'k', 'ev-1')
    await before.stop()
    folderAway = false
    const triggers = service()
    triggers.accountEnded(MAIL, A)
    triggers.start()
    await settle()
    expect(open).toBeNull()
    // The same with the table alone, while there is no service yet (`index.ts`).
    await emit(triggers, 'k2', 'ev-2', BATCH)
    await triggers.stop()
    store.accountEnded(MAIL, A)
    expect(kept()).toBe(0)
  })

  it('while one is being started: its message does not go and it is not retried; one whose message has gone goes on', async () => {
    const triggers = service()
    triggers.start()
    await emit(triggers, 'k1', 'ev-1')
    triggers.accountEnded(MAIL, A)
    open!.send()
    await settle()
    now += 60 * MINUTE
    triggers.pump()
    expect(open).toBeNull()
    expect(sent).toEqual([])
    expect(row(triggers)).toMatchObject({ accountDropped: 1, failedRecent: 0 })

    await emit(triggers, 'k2', 'ev-2')
    onSent = () => triggers.accountEnded(MAIL, A)
    open!.send()
    await settle()
    expect(sent).toEqual(['ev-2'])
    expect(store.eventStartedThread(MAIL, ONE, hashTriggerKey('k2'), 'thread-1')).toBe(true)
    expect(row(triggers)).toMatchObject({ lastThreadId: 'thread-1', accountDropped: 1 })
  })

  it('an end that comes during the shutdown is written before `stop` returns, and nothing is written after it', async () => {
    const triggers = service()
    triggers.start()
    await emit(triggers, 'k1', 'ev-1')
    await emit(triggers, 'k2', 'ev-2')
    const stopping = triggers.stop()
    triggers.accountEnded(MAIL, A)
    open!.fail()
    await stopping
    expect(kept()).toBe(0)
    const write = vi.spyOn(store, 'accountEnded')
    triggers.accountEnded(MAIL, A)
    triggers.accountStarted(MAIL, A)
    expect(write).not.toHaveBeenCalled()
  })

  it('a table that cannot be written: the events do not start, new ones are answered "not now", and it is written later', async () => {
    const triggers = service()
    triggers.start()
    folderAway = true
    await emit(triggers, 'k1', 'ev-1')
    vi.spyOn(store, 'accountEnded').mockImplementation(() => {
      throw new Error('disk full')
    })
    triggers.accountEnded(MAIL, A)
    triggers.accountStarted(MAIL, B)
    folderAway = false
    triggers.pump()
    expect(open).toBeNull()
    expect(await emit(triggers, 'k2', 'ev-2')).toEqual({ accepted: false, reason: 'unavailable' })
    expect(await emit(triggers, 'k2', 'ev-3', ONE, OTHER)).toEqual({ accepted: true })
    open!.send()
    vi.restoreAllMocks()
    expect(await emit(triggers, 'k2', 'ev-4')).toEqual({ accepted: true })
    expect(kept()).toBe(1)
  })
})

describe('the same key after an account ended', () => {
  const run = async (triggers: TriggerService, key: string): Promise<TriggerEmitResult> => {
    const answer = await emit(triggers, key, nextTitle())
    open?.send()
    await settle()
    return answer
  }

  it("the old account's keys do not block the new one, and come back with the old one: what was started stays a duplicate, what was dropped is accepted", async () => {
    const triggers = service()
    triggers.start()
    expect(await run(triggers, 'started')).toEqual({ accepted: true })
    folderAway = true
    await emit(triggers, 'dropped', nextTitle())
    triggers.accountEnded(MAIL, A)
    folderAway = false
    triggers.accountStarted(MAIL, B)
    expect(await run(triggers, 'started')).toEqual({ accepted: true })
    expect(await run(triggers, 'started')).toEqual({ accepted: false, reason: 'duplicate' })
    triggers.accountEnded(MAIL, B)
    triggers.accountStarted(MAIL, A)
    expect(await run(triggers, 'started')).toEqual({ accepted: false, reason: 'duplicate' })
    expect(await run(triggers, 'dropped')).toEqual({ accepted: true })
    // Each conversation is still known by its own event.
    expect(store.eventStartedThread(MAIL, ONE, hashTriggerKey('started'), 'thread-1')).toBe(true)
    expect(store.eventStartedThread(MAIL, ONE, hashTriggerKey('started'), 'thread-2')).toBe(true)
    expect(store.eventStartedThread(MAIL, ONE, hashTriggerKey('started'), 'thread-3')).toBe(false)
  })

  it('an unknown account: its keys do not come back, twice in a row too', async () => {
    const triggers = service()
    triggers.start()
    for (let i = 0; i < 2; i += 1) {
      expect(await run(triggers, 'k')).toEqual({ accepted: true })
      triggers.accountEnded(MAIL, null)
      triggers.accountStarted(MAIL, null)
    }
    expect(store.eventStartedThread(MAIL, ONE, hashTriggerKey('k'), 'thread-1')).toBe(true)
    expect(store.eventStartedThread(MAIL, ONE, hashTriggerKey('k'), 'thread-2')).toBe(true)
  })

  it('back to the same account while the old start is still open: the report is "not now", never a second conversation', async () => {
    const triggers = service()
    triggers.start()
    await emit(triggers, 'k', 'ev-1')
    triggers.accountEnded(MAIL, A)
    triggers.accountStarted(MAIL, A)
    expect(await emit(triggers, 'k', 'ev-2')).toEqual({ accepted: false, reason: 'unavailable' })
    open!.fail()
    await settle()
    expect(await emit(triggers, 'k', 'ev-3')).toEqual({ accepted: true })
    expect(open?.events).toEqual(['ev-3'])
  })
})

/** A small seeded generator (mulberry32), so that a failure can be run again by its seed. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('any order of events, ends of accounts, starts, failures and restarts', () => {
  it.each(Array.from({ length: 150 }, (_, i) => i + 1))('seed %i', async (seed) => {
    const next = random(seed)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T
    const events = new Map<string, { plugin: string; trigger: string; key: string; period: number; account: string }>()
    let period = 0
    let account = A
    const accountOf = (plugin: string): string => (plugin === MAIL ? account : '-')
    const current = (id: string): boolean => {
      const event = events.get(id)!
      return event.plugin !== MAIL || event.period === period
    }
    onStart = onSent = (ids) => {
      expect(ids.length).toBeGreaterThan(0)
      expect(ids.filter((id) => !current(id))).toEqual([])
    }
    const swap = (to: string): void => {
      triggers.accountEnded(MAIL, account)
      period += 1
      account = to
      expect(kept()).toBe(0)
      if (to !== '') triggers.accountStarted(MAIL, to)
    }
    let triggers = service()
    triggers.start()
    for (let step = 0; step < 60; step += 1) {
      const dice = next()
      if (dice < 0.4) {
        const plugin = next() < 0.7 ? MAIL : OTHER
        if (accountOf(plugin) === '') continue
        const event = { plugin, trigger: pick([ONE, BATCH]), key: pick(['k1', 'k2', 'k3', 'k4', 'k5']), period, account: accountOf(plugin) }
        const seen = [...events.values()].some((e) => e.plugin === plugin && e.trigger === event.trigger && e.key === event.key && e.account === event.account)
        const id = nextTitle()
        // Known before `emit`: it may start the event at once.
        events.set(id, event)
        const answer = await emit(triggers, event.key, id, event.trigger, plugin)
        if (!answer.accepted) {
          events.delete(id)
          // Only this account's own events can stand in the way.
          expect(seen, answer.reason).toBe(true)
        }
      } else if (dice < 0.5) swap(pick([A, B]))
      else if (dice < 0.55) swap('')
      else if (dice < 0.6) triggers.accountStarted(MAIL, account === '' ? null : account)
      else if (dice < 0.75) open?.send()
      else if (dice < 0.8) open?.fail()
      else if (dice < 0.85) folderAway = !folderAway
      else if (dice < 0.95) {
        now += pick([MINUTE, 11 * MINUTE, 31 * MINUTE])
        triggers.pump()
      } else {
        // A restart: in order (the start under way ends either way), or a crash (nobody hears of it again).
        if (next() < 0.5) {
          const stopping = triggers.stop()
          if (next() < 0.5) open?.send()
          else open?.fail()
          await stopping
        }
        // Let the old service finish what it is in the middle of: two of them never run on one table.
        await settle()
        open = null
        triggers = service()
        // The account may change before the service has restored anything.
        if (next() < 0.3) swap(pick([A, B]))
        triggers.start()
      }
      if (next() < 0.7) await settle()
    }

    folderAway = false
    for (let i = 0; i < 200; i += 1) {
      await settle()
      if (open !== null) open.send()
      else {
        now += 11 * MINUTE
        triggers.recheckFolders()
        triggers.pump()
        if (open === null && triggers.overview().queued === 0) break
      }
    }
    // Nothing is lost: started, or given up after its attempts.
    for (const [id, event] of events) {
      if (!current(id) || sent.includes(id)) continue
      expect(store.lookup(event.plugin, event.trigger, hashTriggerKey(event.key)), id).toMatchObject({ state: 'gave-up' })
    }
    // Nothing starts twice, and no key starts twice for one account.
    expect(new Set(sent).size).toBe(sent.length)
    const keys = sent.map((id) => JSON.stringify([events.get(id)!.plugin, events.get(id)!.trigger, events.get(id)!.key, events.get(id)!.account]))
    expect(new Set(keys).size).toBe(keys.length)
  })
})
