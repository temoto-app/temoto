/**
 * TODO 805: for the first 3 days after installing, the protected folders (Desktop / Documents / Downloads) are not scanned or watched.
 * TODO 1352: Music / Movies / Pictures and the iCloud Drive root joined them, and the launch reference scope leaves them out too (TccDeferralGate).
 *
 * - Rule: the deferral appears only in the scan and watch rules (`withTccDeferred`); the choke point and list rules do not change. It does not overlap `TCC_DIRS`.
 * - A new user (no scan record in the DB) is deferred; someone already using it is not.
 * - During the deferral, the inside of protected folders is not walked, and watch diffs for them are not applied. Everything else is as before.
 * - Brought forward: 'Include now' in settings, opening a protected folder, making it the working folder, adding it to the scope. A startup after the deadline has passed. Each of these runs an incremental scan that includes the protected folders, and once it finishes, the record is reset to 0.
 *
 * The test tree is a fake home under `~/.aios-test/<run>/` (it does not touch the real `~/Desktop`). The real FSEvents and the encrypted DB. No model is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { FS_TCC_DEFER_UNTIL } from '../src/common/settings-keys.js'
import {
  classify,
  classifyAccess,
  createMacosExclusions,
  isUnderTccDeferred,
  TCC_DEFER_MS,
  TCC_DEFERRED_DIRS,
  TCC_DEFERRED_REASON,
  TCC_REASON,
  tccDeferredPaths,
  withTccDeferred
} from '../src/common/exclusions.js'
import { pathToUri, uriToPath } from '../src/common/uri.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { watchPlan } from '../src/index-kernel/watcher.js'
import type { ScanStatus } from '../src/shared/types.js'
import { AGENT_FEATURES, type AgentFeature, type AgentStatus, type AiosEvent, type ResultPayload } from '../src/shared/agent.js'
import { TccDeferralGate } from '../src/main/fs/tcc-deferral.js'
import { listDirectoryGuarded } from '../src/main/ipc/handlers.js'
import { SessionManager } from '../src/main/session/manager.js'
import type { AgentAdapter, AgentSession, SpawnHandlers, SpawnOptions } from '../src/main/session/types.js'
import type { FsAccess } from '../src/main/fs/access.js'
import type { IndexClient } from '../src/main/index/client.js'
import type { GatewayServer } from '../src/main/approval/server.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'
import { makeFakeWatcher, type FakeSubscription, type FakeWatcher } from './helpers/fake-watcher.js'

const DAY = 24 * 60 * 60 * 1000
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await predicate()) return true
    await sleep(50)
  }
  return predicate()
}

describe('rules (exclusions.ts)', () => {
  const home = '/Users/someone'
  const rules = createMacosExclusions(home)

  it('protected folders are Desktop / Documents / Downloads / Music / Movies / Pictures / the iCloud Drive root, and are not excluded by the usual rules (subject to the index and the gate)', () => {
    expect([...TCC_DEFERRED_DIRS]).toEqual([
      '~/Desktop',
      '~/Documents',
      '~/Downloads',
      '~/Music',
      '~/Movies',
      '~/Pictures',
      '~/Library/Mobile Documents/com~apple~CloudDocs'
    ])
    expect(TCC_DEFER_MS).toBe(3 * DAY)
    for (const dir of tccDeferredPaths(home)) {
      expect(classify(join(dir, 'a.txt'), 'a.txt', false, rules).excluded).toBe(false)
      expect(classifyAccess(join(dir, 'a.txt'), 'a.txt', false, rules, 'read').excluded).toBe(false)
    }
  })

  it('no TCC_DIRS row (always excluded, reason tcc-protected) contains a deferred place, and the one inside (the Photos library) keeps its reason', () => {
    const tccPrefixes = rules.prefixes.filter((rule) => rule.reason === TCC_REASON).map((rule) => rule.prefix)
    expect(tccPrefixes.length).toBeGreaterThan(0)
    const inside: string[] = []
    for (const dir of tccDeferredPaths(home).map((value) => value.toLowerCase())) {
      for (const prefix of tccPrefixes) {
        expect(dir === prefix || dir.startsWith(`${prefix}/`)).toBe(false)
        if (prefix.startsWith(`${dir}/`)) inside.push(prefix)
      }
    }
    expect(inside).toEqual([join(home, 'Pictures', 'Photos Library.photoslibrary').toLowerCase()])
    const library = join(home, 'Pictures', 'Photos Library.photoslibrary', 'database', 'x')
    expect(classify(library, 'x', false, withTccDeferred(rules))).toEqual({ excluded: true, reason: TCC_REASON })
    expect(classify(library, 'x', false, rules)).toEqual({ excluded: true, reason: TCC_REASON })
  })

  it('TODO 1352: the deferred copy drops the iCloud Drive include, so neither the walk nor the watch plan reaches it (the original rules still include it)', () => {
    const iCloud = join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')
    const deferred = withTccDeferred(rules)
    expect(classify(join(iCloud, 'a.md'), 'a.md', false, rules).excluded).toBe(false)
    expect(classify(join(iCloud, 'a.md'), 'a.md', false, deferred)).toEqual({ excluded: true, reason: TCC_DEFERRED_REASON })
    expect(isUnderTccDeferred(join(iCloud, 'Desktop', 'x'), home)).toBe(true)
    // Watch: without the deferral the iCloud Drive root is an extra watch root (an include under the excluded ~/Library); with it, it is not.
    expect(watchPlan(home, rules).map((plan) => plan.root)).toContain(iCloud)
    expect(watchPlan(home, deferred).map((plan) => plan.root)).toEqual([home])
    for (const dir of tccDeferredPaths(home)) expect(watchPlan(home, deferred)[0]?.ignore ?? []).toContain(dir)
  })

  it('withTccDeferred adds the exclusion only to the copies for scan and watch (the original rules are unchanged)', () => {
    const deferred = withTccDeferred(rules)
    const file = join(home, 'Documents', 'deep', 'b.md')
    expect(classify(file, 'b.md', false, deferred)).toEqual({ excluded: true, reason: TCC_DEFERRED_REASON })
    expect(classify(file, 'b.md', false, rules).excluded).toBe(false)
    // A similar name (`Documents2`) does not match. Case is folded.
    expect(classify(join(home, 'Documents2', 'c'), 'c', false, deferred).excluded).toBe(false)
    expect(isUnderTccDeferred(join(home, 'downloads', 'x.zip'), home)).toBe(true)
    expect(isUnderTccDeferred(join(home, 'Downloads2'), home)).toBe(false)
    // The native ignore of the watch root (home) is given the path before folding (so FSEvents' ambiguous diffs do not trigger a stat).
    const ignore = watchPlan(home, deferred)[0]?.ignore ?? []
    for (const dir of tccDeferredPaths(home)) expect(ignore).toContain(dir)
    expect(watchPlan(home, rules)[0]?.ignore ?? []).not.toContain(join(home, 'Desktop'))
  })
})

describe('FsIndexer deferral of protected folders (TODO 805)', () => {
  const KEY = 'a'.repeat(64)
  let home: string
  let dbDir: string
  let db: Db
  let store: IndexStore
  let indexer: FsIndexer | null = null
  let statuses: ScanStatus[]

  function make(tccDeferral = true): FsIndexer {
    statuses = []
    indexer = new FsIndexer(
      db,
      { onScanStatus: (status) => statuses.push(status), onFileChanges: () => {} },
      store,
      home,
      [home],
      {},
      {},
      { tccDeferral }
    )
    return indexer
  }

  const found = async (fs: FsIndexer, name: string): Promise<boolean> =>
    (await fs.searchFiles(name, 20)).entries.some((entry) => entry.name === name)
  const settings = (): AppSettingsStore => new AppSettingsStore(db)
  const scanDone = (fs: FsIndexer): Promise<boolean> =>
    waitFor(() => fs.getScanStatus().state === 'done', 10_000)

  beforeEach(() => {
    home = makeTestDir('tcc-home')
    dbDir = makeTestDir('tcc-db')
    for (const dir of ['Desktop', 'Documents/sub', 'Downloads', 'notes']) mkdirSync(join(home, dir), { recursive: true })
    writeFileSync(join(home, 'Desktop', 'desk-note.txt'), 'd')
    writeFileSync(join(home, 'Documents', 'sub', 'report-doc.md'), 'r')
    writeFileSync(join(home, 'Downloads', 'setup-dl.zip'), 'z')
    writeFileSync(join(home, 'notes', 'plain-note.md'), 'p')
    db = new Database(join(dbDir, 'aios.db'))
    db.pragma(`key='${KEY}'`)
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    store = new IndexStore(db)
  })

  afterEach(async () => {
    await indexer?.stop()
    indexer = null
    if (db.open) db.close()
    removeTestDir(home)
    rmSync(dbDir, { recursive: true, force: true })
  })

  it('new user: records a 3-day deferral, does not walk the protected folders, and does not admit watch diffs', async () => {
    const before = Date.now()
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)

    const until = settings().readTyped(FS_TCC_DEFER_UNTIL) as number
    expect(until).toBeGreaterThanOrEqual(before + TCC_DEFER_MS)
    expect(until).toBeLessThanOrEqual(Date.now() + TCC_DEFER_MS)
    expect(fs.getScanStatus().tccDeferredUntil).toBe(until)
    expect(statuses.some((status) => status.tccDeferredUntil === until)).toBe(true)

    expect(await found(fs, 'plain-note.md')).toBe(true)
    for (const name of ['desk-note.txt', 'report-doc.md', 'setup-dl.zip']) expect(await found(fs, name)).toBe(false)
    // Do not create a row for the protected folder itself either (its inside was not walked).
    expect(store.findByPath(join(home, 'Desktop'))).toBeNull()

    // Watch: changes inside the protected folders do not come in; changes outside do.
    await sleep(300)
    writeFileSync(join(home, 'Desktop', 'later-desk.txt'), 'x')
    writeFileSync(join(home, 'notes', 'later-note.md'), 'x')
    expect(await waitFor(() => found(fs, 'later-note.md'), 8_000)).toBe(true)
    await sleep(300)
    expect(await found(fs, 'later-desk.txt')).toBe(false)
  }, 30_000)

  it('an existing user (a DB with scan history) is not deferred', async () => {
    const first = make(false)
    await first.start()
    expect(await scanDone(first)).toBe(true)
    await first.stop()

    const fs = make()
    await fs.start()
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBe(0)
    expect(fs.getScanStatus().tccDeferredUntil).toBeNull()
    expect(await found(fs, 'desk-note.txt')).toBe(true)
  }, 30_000)

  it('"Include now": runs a scan that includes the protected folders, re-arms the watch, and resets the record to 0', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(await found(fs, 'report-doc.md')).toBe(false)

    await fs.releaseTccDeferral('button')
    expect(fs.getScanStatus().tccDeferredUntil).toBeNull()
    for (const name of ['desk-note.txt', 'report-doc.md', 'setup-dl.zip']) {
      expect(await waitFor(() => found(fs, name), 10_000)).toBe(true)
    }
    expect(await waitFor(() => settings().readTyped(FS_TCC_DEFER_UNTIL) === 0, 5_000)).toBe(true)

    await sleep(300)
    writeFileSync(join(home, 'Documents', 'after-release.md'), 'x')
    expect(await waitFor(() => found(fs, 'after-release.md'), 8_000)).toBe(true)
  }, 30_000)

  it('opening outside a protected folder does not end the deferral, opening inside does (opening itself passes during the deferral)', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)

    await fs.listDirectory(pathToUri(join(home, 'notes')))
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()

    const listing = await fs.listDirectory(pathToUri(join(home, 'Desktop')))
    expect(listing.entries.map((entry) => entry.name)).toContain('desk-note.txt')
    expect(await waitFor(() => fs.getScanStatus().tccDeferredUntil === null, 2_000)).toBe(true)
    expect(await waitFor(() => found(fs, 'setup-dl.zip'), 10_000)).toBe(true)
  }, 30_000)

  it('TODO 1423: the walk of a directory the watch saw appear does not reach a deferred protected folder nor end the deferral', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)

    mkdirSync(join(home, 'notes', 'moved-in', 'deep'), { recursive: true })
    writeFileSync(join(home, 'notes', 'moved-in', 'deep', 'moved-deep.md'), 'x')
    // A diff naming a folder inside a protected one (it should not arrive while deferred; it must stay harmless if it does).
    await fs.enqueueChanges([
      { type: 'create', path: join(home, 'Documents', 'sub') },
      { type: 'create', path: join(home, 'notes', 'moved-in') }
    ])
    expect(await waitFor(() => found(fs, 'moved-deep.md'), 10_000)).toBe(true)
    expect(await found(fs, 'report-doc.md')).toBe(false)
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()
  }, 30_000)

  it('TODO 1423 (review): while deferred, the home listing does not add the protected folders from the disk (the scan has no rows for them)', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    const listing = await fs.listDirectory(pathToUri(home))
    const names = listing.entries.map((entry) => entry.name)
    expect(names).toContain('notes')
    for (const name of ['Desktop', 'Documents', 'Downloads']) expect(names).not.toContain(name)
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()
  }, 30_000)

  it('a path added to the reference scope or made a working folder also ends the deferral only when it is inside a protected folder', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    await fs.releaseTccDeferral('reference', join(home, 'notes'))
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()
    await fs.scanSubtree(join(home, 'Documents', 'sub'))
    expect(fs.getScanStatus().tccDeferredUntil).toBeNull()
    expect(await waitFor(() => found(fs, 'report-doc.md'), 10_000)).toBe(true)
  }, 30_000)

  it('startup after the deadline passed: an incremental scan including protected folders runs with "tcc-released", and the record goes to 0 when done', async () => {
    const first = make()
    await first.start()
    expect(await scanDone(first)).toBe(true)
    await first.stop()

    // Three days have passed (the deadline is set in the past). Other scan records are still recent, so this is a startup that would normally skip the scan.
    settings().writeTyped(FS_TCC_DEFER_UNTIL, Date.now() - 1000)
    const fs = make()
    expect(fs.plan()).toBeNull()
    await fs.start()
    expect(fs.getScanStatus().tccDeferredUntil).toBeNull()
    expect(await waitFor(() => found(fs, 'desk-note.txt'), 10_000)).toBe(true)
    expect(await waitFor(() => settings().readTyped(FS_TCC_DEFER_UNTIL) === 0, 5_000)).toBe(true)
    expect(fs.plan()).toBeNull()
  }, 30_000)

  it('when the deadline arrives while resident, re-arms the watch and includes the protected folders', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    // Move the deadline to 'now' and call the deadline handling directly (the 3-day timer cannot be waited for).
    ;(fs as unknown as { tccDeferUntil: number }).tccDeferUntil = Date.now() - 1
    expect(fs.decide()).toMatchObject({ full: true, reason: 'tcc-released' })
    await fs.releaseTccDeferral('expired')
    expect(await waitFor(() => found(fs, 'desk-note.txt'), 10_000)).toBe(true)
    await sleep(300)
    writeFileSync(join(home, 'Desktop', 'after-expiry.txt'), 'x')
    expect(await waitFor(() => found(fs, 'after-expiry.txt'), 8_000)).toBe(true)
  }, 30_000)

  it('FsIndexer alone (default) does not defer', async () => {
    const fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, home, [home])
    indexer = fs
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBeNull()
    expect(await found(fs, 'desk-note.txt')).toBe(true)
  }, 30_000)
})

/**
 * Code-review fixes for TODO 805. Checks the order with a fake clock (`now`) and a fake watch (`makeFakeWatcher`), without the real FSEvents. The scan uses the real tree under the fake home and the encrypted DB.
 */
describe('release of the protected folder deferral (code-review of TODO 805)', () => {
  const KEY = 'b'.repeat(64)
  let home: string
  let dbDir: string
  let db: Db
  let store: IndexStore
  let indexer: FsIndexer | null = null
  let now: number
  let fake: FakeWatcher

  const deferredRules = (sub: FakeSubscription | undefined): boolean =>
    sub !== undefined && classify(join(home, 'Desktop', 'x.txt'), 'x.txt', false, sub.rules).excluded
  const latest = (): FakeSubscription | undefined => fake.subscriptions.at(-1)
  const settings = (): AppSettingsStore => new AppSettingsStore(db)
  const found = async (fs: FsIndexer, name: string): Promise<boolean> =>
    (await fs.searchFiles(name, 20)).entries.some((entry) => entry.name === name)
  const scanDone = (fs: FsIndexer): Promise<boolean> =>
    waitFor(() => fs.getScanStatus().state === 'done', 10_000)

  function make(
    options: { tccCheckMs?: number; onScanStatus?: (status: ScanStatus) => void } = {}
  ): FsIndexer {
    indexer = new FsIndexer(
      db,
      { onScanStatus: options.onScanStatus ?? (() => {}), onFileChanges: () => {} },
      store,
      home,
      [home],
      {},
      // Scheduled runs are enabled, but no timer is set (the test calls `tick()`). The clock is the same fake clock.
      { enabled: true, schedule: () => () => {}, now: () => now },
      { tccDeferral: true, now: () => now, tccCheckMs: options.tccCheckMs ?? 3_600_000, watcher: fake.backend }
    )
    return indexer
  }

  beforeEach(() => {
    now = Date.now()
    fake = makeFakeWatcher()
    home = makeTestDir('tcc-fix-home')
    dbDir = makeTestDir('tcc-fix-db')
    for (const dir of ['Desktop', 'Documents/sub', 'notes']) mkdirSync(join(home, dir), { recursive: true })
    writeFileSync(join(home, 'Desktop', 'desk-note.txt'), 'd')
    writeFileSync(join(home, 'Documents', 'sub', 'report-doc.md'), 'r')
    writeFileSync(join(home, 'notes', 'plain-note.md'), 'p')
    db = new Database(join(dbDir, 'aios.db'))
    db.pragma(`key='${KEY}'`)
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    store = new IndexStore(db)
  })

  afterEach(async () => {
    await indexer?.stop()
    indexer = null
    if (db.open) db.close()
    removeTestDir(home)
    rmSync(dbDir, { recursive: true, force: true })
  })

  it('1: even if the periodic-run check (wall clock) runs the leftover scan first, it still goes through watch re-arming, state clearing, and timer stopping', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(deferredRules(latest())).toBe(true)
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()

    // 4 days passed during sleep: the wall clock advanced, but the monotonic timer has not fired yet.
    now += 4 * DAY
    const verdict = (fs as unknown as { auto: { tick(): string } }).auto.tick()
    expect(verdict).toBe('run')
    expect(await waitFor(() => settings().readTyped(FS_TCC_DEFER_UNTIL) === 0, 10_000)).toBe(true)
    expect(await found(fs, 'desk-note.txt')).toBe(true)
    // Cleanup after the lift: the watch is set up again including the protected folders (the old subscription stops), the state is cleared, and the timer stops too.
    expect(await waitFor(() => !deferredRules(latest()), 5_000)).toBe(true)
    expect(await waitFor(() => fake.subscriptions.filter((sub) => !sub.stopped).length === 1, 5_000)).toBe(true)
    expect(fs.getScanStatus().tccDeferredUntil).toBeNull()
    expect((fs as unknown as { tccTimer: unknown }).tccTimer).toBeNull()
  }, 30_000)

  it('1: the deadline recheck compares by wall clock (even if the monotonic clock stopped during sleep, the next recheck releases it)', async () => {
    const fs = make({ tccCheckMs: 20 })
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(deferredRules(latest())).toBe(true)
    now += 4 * DAY
    expect(await waitFor(() => fs.getScanStatus().tccDeferredUntil === null, 5_000)).toBe(true)
    expect(await waitFor(() => !deferredRules(latest()), 5_000)).toBe(true)
    expect(await waitFor(() => found(fs, 'report-doc.md'), 10_000)).toBe(true)
    expect(await waitFor(() => settings().readTyped(FS_TCC_DEFER_UNTIL) === 0, 5_000)).toBe(true)
  }, 30_000)

  it('2 and 3: even if the watch first writes the row of a folder inside a protected folder with its real mtime, the leftover scan walks without pruning', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(await found(fs, 'report-doc.md')).toBe(false)

    now += 4 * DAY
    // The watch set up again at the lift delivered a diff for `~/Documents/sub` before the scan did. Since TODO 1423 a directory that
    // had no row comes in with mtime 0 (and a walk of it is queued); the leftover scan below must not prune it either way.
    await fs.enqueueChanges([{ type: 'update', path: join(home, 'Documents', 'sub') }])
    expect(store.fsRowAt(join(home, 'Documents', 'sub'))).not.toBeNull()

    const plan = fs.plan()
    expect(plan?.deep).toBe(false)
    await fs.scan(plan ?? {})
    // If it had been pruned, `report-doc.md` would have been marked 'done' without being added.
    expect(await found(fs, 'report-doc.md')).toBe(true)
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBe(0)
  }, 30_000)

  it('3: does not mark as done when the leftover scan is interrupted', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    now += 4 * DAY
    const scanning = fs.scan({ ...(fs.plan() ?? {}), auto: true })
    // Stop at the point where it started walking (the same flag as an interrupted scheduled run).
    ;(fs as unknown as { abortAutoScan(reason: string): void }).abortAutoScan('test')
    await scanning
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).not.toBe(0)
    // It runs again on the next decision (the reason is recorded first, from the interruption).
    expect(fs.decide().full).toBe(true)
    expect(fs.plan()?.roots).toContain(home)
  }, 30_000)

  it('5: when released before the startup scan, the leftover scan is queued after the startup scan (speed stage)', async () => {
    let openGate!: () => void
    fake.subscribeGate = new Promise((done) => {
      openGate = done
    })
    const pacedAtScanStart: boolean[] = []
    const fs = make({
      onScanStatus: (status) => {
        if (status.state === 'scanning' && status.seen === 0 && status.indexed === 0) {
          pacedAtScanStart.push((fs as unknown as { currentScanPaced: boolean }).currentScanPaced)
        }
      }
    })
    const starting = fs.start()
    // 'Include now' while the watch is being set up (the startup scan has not run yet).
    expect(await waitFor(() => (fs as unknown as { watchStarting: boolean }).watchStarting, 2_000)).toBe(true)
    const released = fs.releaseTccDeferral('button')
    await sleep(50)
    fake.subscribeGate = null
    openGate()
    await starting
    await released
    expect(await waitFor(() => settings().readTyped(FS_TCC_DEFER_UNTIL) === 0, 10_000)).toBe(true)
    expect(await scanDone(fs)).toBe(true)
    await sleep(200)
    // The first scan that started walking is the startup scan (it goes through the speed stage). Since it also walked the protected folders, the later scans are not needed.
    expect(pacedAtScanStart[0]).toBe(true)
    expect(pacedAtScanStart).toHaveLength(1)
    expect(await found(fs, 'desk-note.txt')).toBe(true)
    expect(deferredRules(latest())).toBe(false)
  }, 30_000)
})

/**
 * TODO 1352: Music / Movies / Pictures and the iCloud Drive root joined the deferral. The fake home holds all seven places, and the iCloud
 * Drive root is a scan root of its own (as in production, where `~/Library` is excluded and the include is added as a root). Fake clock and
 * fake watch as above; the scan walks the real tree under the fake home with the encrypted DB.
 */
describe('TODO 1352: the new deferred places (Music / Movies / Pictures / the iCloud Drive root)', () => {
  const KEY = 'c'.repeat(64)
  let home: string
  let iCloud: string
  let dbDir: string
  let db: Db
  let store: IndexStore
  let indexer: FsIndexer | null = null
  let now: number
  let fake: FakeWatcher

  /** One file per place (the name says where). The iCloud one sits in the iCloud "Desktop & Documents" folder. */
  const PLACED = [
    ['Desktop', 'n-desk.txt'],
    ['Documents', 'n-doc.md'],
    ['Downloads', 'n-dl.zip'],
    ['Music', 'n-song.txt'],
    ['Movies', 'n-movie.txt'],
    ['Pictures', 'n-pic.txt'],
    ['Library/Mobile Documents/com~apple~CloudDocs/Desktop', 'n-cloud-desk.txt']
  ] as const
  const settings = (): AppSettingsStore => new AppSettingsStore(db)
  const found = async (fs: FsIndexer, name: string): Promise<boolean> =>
    (await fs.searchFiles(name, 20)).entries.some((entry) => entry.name === name)
  const scanDone = (fs: FsIndexer): Promise<boolean> =>
    waitFor(() => fs.getScanStatus().state === 'done', 10_000)

  function make(tccDeferral = true): FsIndexer {
    indexer = new FsIndexer(
      db,
      { onScanStatus: () => {}, onFileChanges: () => {} },
      store,
      home,
      [home, iCloud],
      {},
      { enabled: true, schedule: () => () => {}, now: () => now },
      { tccDeferral, now: () => now, tccCheckMs: 3_600_000, watcher: fake.backend }
    )
    return indexer
  }

  beforeEach(() => {
    now = Date.now()
    fake = makeFakeWatcher()
    home = makeTestDir('tcc-1352-home')
    iCloud = join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')
    dbDir = makeTestDir('tcc-1352-db')
    for (const [dir, name] of PLACED) {
      mkdirSync(join(home, dir), { recursive: true })
      writeFileSync(join(home, dir, name), 'x')
    }
    mkdirSync(join(home, 'Pictures', 'Photos Library.photoslibrary'), { recursive: true })
    writeFileSync(join(home, 'Pictures', 'Photos Library.photoslibrary', 'n-photolib.txt'), 'x')
    mkdirSync(join(home, 'notes'), { recursive: true })
    writeFileSync(join(home, 'notes', 'n-plain.md'), 'x')
    db = new Database(join(dbDir, 'aios.db'))
    db.pragma(`key='${KEY}'`)
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    store = new IndexStore(db)
  })

  afterEach(async () => {
    await indexer?.stop()
    indexer = null
    if (db.open) db.close()
    removeTestDir(home)
    rmSync(dbDir, { recursive: true, force: true })
  })

  it('fresh userData: during the first 3 days neither the scan nor the watch touches the six folders or the iCloud Drive root', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBeGreaterThan(now)
    expect(await found(fs, 'n-plain.md')).toBe(true)
    for (const [, name] of PLACED) expect(await found(fs, name)).toBe(false)
    // Not even a row for the places themselves (the iCloud Drive root was not entered, so no row was made for it).
    for (const dir of tccDeferredPaths(home)) expect(store.findByPath(dir)).toBeNull()
    // The watch was set up once, under home only, with every place in the native ignore.
    expect(fake.subscriptions).toHaveLength(1)
    const rules = fake.subscriptions[0]?.rules
    expect(rules).toBeDefined()
    if (rules === undefined) return
    expect(watchPlan(home, rules).map((plan) => plan.root)).toEqual([home])
    for (const dir of tccDeferredPaths(home)) expect(watchPlan(home, rules)[0]?.ignore ?? []).toContain(dir)
  }, 30_000)

  it('regression: without the deferral, the iCloud Drive root listed after home is walked (it used to be skipped as "already walked")', async () => {
    const fs = make(false)
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(await found(fs, 'n-cloud-desk.txt')).toBe(true)
    expect(await found(fs, 'n-song.txt')).toBe(true)
  }, 30_000)

  it('after the deadline the catch-up walks the new places and the iCloud Drive root, and the watch covers iCloud Drive again', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    now += 4 * DAY
    // Whatever else came due in the 4 days, the catch-up roots are in the plan.
    expect(fs.plan()?.roots).toEqual(expect.arrayContaining([home, iCloud]))
    await fs.releaseTccDeferral('expired')
    for (const [, name] of PLACED) expect(await waitFor(() => found(fs, name), 10_000)).toBe(true)
    expect(await waitFor(() => settings().readTyped(FS_TCC_DEFER_UNTIL) === 0, 5_000)).toBe(true)
    // The Photos library stays always excluded.
    expect(await found(fs, 'n-photolib.txt')).toBe(false)
    const rules = fake.subscriptions.at(-1)?.rules
    expect(rules !== undefined && watchPlan(home, rules).some((entry) => entry.root === iCloud)).toBe(true)
  }, 30_000)

  it('a catch-up run that walks home but not the iCloud Drive root does not count as done', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    now += 4 * DAY
    await fs.scan({ roots: [home], deep: false })
    expect(await found(fs, 'n-song.txt')).toBe(true)
    expect(await found(fs, 'n-cloud-desk.txt')).toBe(false)
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).not.toBe(0)
    expect(fs.plan()?.roots).toContain(iCloud)
    await fs.scan(fs.plan() ?? {})
    expect(await found(fs, 'n-cloud-desk.txt')).toBe(true)
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBe(0)
  }, 30_000)

  /** Ends the deferral "now" without moving the fake clock, so no other root comes due and `plan()` holds only the catch-up. */
  const expireNow = (fs: FsIndexer): void => {
    // The fake clock started before the startup scan finished (real time); bring it just past that so the scan counts as fresh.
    now = Date.now() + 1000
    settings().writeTyped(FS_TCC_DEFER_UNTIL, now - 1)
    ;(fs as unknown as { tccDeferUntil: number }).tccDeferUntil = now - 1
  }

  it('review X 2: a catch-up root walked to the end is not added again; the next plan holds only the roots still left', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expireNow(fs)
    expect(fs.plan()).toMatchObject({ reason: 'tcc-released', roots: [home, iCloud] })
    await fs.scan({ roots: [home], deep: false })
    // Home (with the protected folders, walked without pruning) is done; only iCloud Drive is left.
    expect(fs.plan()?.roots).toEqual([iCloud])
    expect(fs.decide()).toMatchObject({ full: true, reason: 'tcc-released', root: iCloud })
    await fs.scan(fs.plan() ?? {})
    expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBe(0)
    expect(fs.plan()).toBeNull()
  }, 30_000)

  it('review X 1: with no scan root containing home, the catch-up over the deferred roots alone still counts as done', async () => {
    for (const roots of [[join(home, 'Documents')], [iCloud]]) {
      await indexer?.stop()
      settings().removeTyped(FS_TCC_DEFER_UNTIL)
      const fs = new FsIndexer(
        db,
        { onScanStatus: () => {}, onFileChanges: () => {} },
        store,
        home,
        roots,
        {},
        { enabled: true, schedule: () => () => {}, now: () => now },
        { tccDeferral: true, now: () => now, tccCheckMs: 3_600_000, watcher: fake.backend }
      )
      indexer = fs
      await fs.start()
      expect(await scanDone(fs)).toBe(true)
      expireNow(fs)
      const plan = fs.plan()
      expect(plan).toMatchObject({ reason: 'tcc-released', roots })
      await fs.scan(plan ?? {})
      expect(settings().readTyped(FS_TCC_DEFER_UNTIL)).toBe(0)
      expect(fs.plan()).toBeNull()
    }
  }, 30_000)

  it('opening the iCloud Drive root in the Files tree brings the deferral forward', async () => {
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    await fs.listDirectory(pathToUri(join(home, 'notes')))
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()
    await fs.listDirectory(pathToUri(iCloud))
    expect(await waitFor(() => fs.getScanStatus().tccDeferredUntil === null, 2_000)).toBe(true)
    expect(await waitFor(() => found(fs, 'n-cloud-desk.txt'), 10_000)).toBe(true)
  }, 30_000)

  it('a DB that was mid-deferral keeps the rows it already had inside a newly deferred place (a deep scan does not drop them)', async () => {
    // The places were indexed before they joined the list; the deadline is still ahead.
    const first = make(false)
    await first.start()
    expect(await scanDone(first)).toBe(true)
    expect(await found(first, 'n-pic.txt')).toBe(true)
    await first.stop()
    settings().writeTyped(FS_TCC_DEFER_UNTIL, now + 2 * DAY)
    const fs = make()
    await fs.start()
    expect(await scanDone(fs)).toBe(true)
    expect(fs.getScanStatus().tccDeferredUntil).not.toBeNull()
    await fs.scan({ deep: true })
    for (const name of ['n-pic.txt', 'n-song.txt', 'n-cloud-desk.txt', 'n-plain.md']) expect(await found(fs, name)).toBe(true)
  }, 30_000)
})

describe('TODO 1352: the launch reference scope during the deferral (TccDeferralGate)', () => {
  const home = '/Users/someone'
  const at = (path: string): string => join(home, path)
  const DEFAULTS = [
    at('Desktop'),
    at('Documents'),
    at('Downloads'),
    at('Library/Mobile Documents/com~apple~CloudDocs'),
    at('Movies'),
    at('Music'),
    at('Pictures'),
    at('work')
  ]

  it('while deferred, drops exactly the deferred places and keeps the rest', () => {
    const now = 1_000_000
    const gate = new TccDeferralGate({ home, readUntil: () => now + DAY, now: () => now })
    expect(gate.deferred()).toBe(true)
    expect(gate.launchDirs(DEFAULTS, [at('work')])).toEqual([at('work')])
    // A sub-folder can only come from the user adding it: kept.
    expect(gate.launchDirs([at('Desktop/project')], [at('work')])).toEqual([at('Desktop/project')])
  })

  it('keeps a place the working folder is inside', () => {
    const now = 1_000_000
    const gate = new TccDeferralGate({ home, readUntil: () => now + DAY, now: () => now })
    expect(gate.launchDirs(DEFAULTS, [at('Documents/repo')])).toEqual([at('Documents'), at('work')])
  })

  it('passes the recorded scope as it is when the deadline is 0 or past', () => {
    let until = 0
    const gate = new TccDeferralGate({ home, readUntil: () => until, now: () => 1_000_000 })
    expect(gate.launchDirs(DEFAULTS, [])).toBe(DEFAULTS)
    until = 999_999
    expect(gate.launchDirs(DEFAULTS, [])).toBe(DEFAULTS)
  })

  it('the closing side: an undecided or unreadable deadline counts as deferred', () => {
    const undecided = new TccDeferralGate({ home, readUntil: () => null })
    expect(undecided.deferred()).toBe(true)
    const broken = new TccDeferralGate({
      home,
      readUntil: () => {
        throw new Error('db closed')
      }
    })
    expect(broken.deferred()).toBe(true)
    expect(broken.launchDirs(DEFAULTS, [])).toEqual([at('work')])
  })

  it('noteRelease brings it forward at once, but only for "Include now" or a path inside a deferred place', () => {
    const gate = new TccDeferralGate({ home, readUntil: () => null })
    gate.noteRelease(at('notes'))
    expect(gate.deferred()).toBe(true)
    gate.noteRelease(at('Pictures/2026'))
    expect(gate.deferred()).toBe(false)
    const button = new TccDeferralGate({ home, readUntil: () => null })
    button.noteRelease()
    expect(button.launchDirs(DEFAULTS, [])).toBe(DEFAULTS)
  })
})

/**
 * TODO 1352 at the launch itself: SessionManager records the full default scope on the thread and passes the deferral's view at each
 * launch. A fake adapter (built as in `session-plan.test.ts`); neither the backend nor the model is started. In-memory SQLite.
 */
describe('TODO 1352: the scope passed at launch follows the deferral from the next launch', () => {
  class LaunchSession implements AgentSession {
    alive = true
    constructor(
      readonly sessionId: string,
      readonly threadId: string,
      readonly handlers: SpawnHandlers
    ) {}
    /** Each turn ends at once (so the next send goes to this process instead of waiting in the queue). */
    send(): void {
      queueMicrotask(() =>
        this.handlers.onEvent({
          id: `${this.sessionId}:${Math.random()}`,
          sessionId: this.sessionId,
          ts: Date.now(),
          actor: 'main',
          threadId: this.threadId,
          kind: 'result',
          payload: RESULT
        } as unknown as AiosEvent)
      )
    }
    async interrupt(): Promise<void> {}
    abort(): void {}
    async stop(): Promise<void> {
      if (!this.alive) return
      this.alive = false
      this.handlers.onExit({ code: 0, signal: null, sawResult: true, requested: true })
    }
  }
  const RESULT: ResultPayload = {
    ok: true,
    subtype: 'success',
    turns: 1,
    durationMs: 1,
    costUsd: 0,
    usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
    stopReason: null,
    denials: [],
    text: null
  }
  class LaunchAdapter implements AgentAdapter {
    readonly id = 'fake'
    readonly label = 'Fake'
    readonly transcripts = null
    readonly sessions: LaunchSession[] = []
    readonly spawn = vi.fn(async (options: SpawnOptions, handlers: SpawnHandlers): Promise<AgentSession> => {
      const session = new LaunchSession(options.sessionId, options.threadId, handlers)
      this.sessions.push(session)
      return session
    })
    async listModels(): Promise<readonly { id: string; label: string }[]> {
      return []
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
    supports(): boolean {
      return true
    }
  }

  let dir: string
  let db: Db
  let adapter: LaunchAdapter
  let manager: SessionManager
  let until: number | null
  let gate: TccDeferralGate
  const at = (path: string): string => join(dir, path)
  const defaults = (): string[] => [at('Desktop'), at('Music'), at('Library/Mobile Documents/com~apple~CloudDocs'), at('work')]
  const launched = (n: number): readonly string[] => adapter.spawn.mock.calls[n]?.[0].allowedDirs ?? []

  beforeEach(() => {
    dir = makeTestDir('tcc-1352-launch')
    mkdirSync(at('work'), { recursive: true })
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    adapter = new LaunchAdapter()
    until = Date.now() + 3 * DAY
    gate = new TccDeferralGate({ home: dir, readUntil: () => until })
    const fs = {
      homePath: dir,
      homeUri: pathToUri(dir),
      defaultReferenceDirs: defaults,
      isReferenceable: () => true,
      assertAllowed: (uri: string) => decodeURIComponent(uri.replace('file://', ''))
    } as unknown as FsAccess
    manager = new SessionManager({
      db,
      adapters: [adapter],
      fs,
      tccDeferral: gate,
      index: {
        indexConversationEvents: () => undefined,
        removeThread: () => undefined,
        removeAllConversations: () => undefined
      } as unknown as IndexClient,
      gateway: {
        socketPath: '/tmp/aios-test-tcc.sock',
        issueToken: () => 'token',
        revokeToken: () => undefined
      } as unknown as GatewayServer,
      gatewayCommand: '/bin/false',
      gatewayConfigDir: '/tmp/aios-test-tcc-mcp',
      events: {
        onEvents: () => undefined,
        onThreadsChanged: () => undefined,
        onThreadChanged: () => undefined,
        onApprovalsChanged: () => undefined,
        onAgentStatus: () => undefined
      }
    })
  })

  afterEach(async () => {
    await manager.stop()
    db.close()
    removeTestDir(dir)
  })

  it('records the full default scope, leaves the deferred places out at launch, and passes them again from the next launch after the deadline', async () => {
    const thread = await manager.createThread({ cwdUri: pathToUri(at('work')) })
    expect(thread.allowedDirUris.map(uriToPath)).toEqual(expect.arrayContaining(defaults()))
    await manager.send(thread.id, { text: 'one' })
    expect(launched(0)).toEqual([at('work')])

    // The deadline passes while the process runs: that process keeps its scope (no new launch for the next send).
    until = Date.now() - 1
    await manager.send(thread.id, { text: 'two' })
    expect(adapter.spawn).toHaveBeenCalledTimes(1)

    await adapter.sessions[0]?.stop()
    await manager.send(thread.id, { text: 'three' })
    expect(adapter.spawn).toHaveBeenCalledTimes(2)
    expect([...launched(1)].sort()).toEqual([...defaults()].sort())
  })

  it('"Include now" or adding a place to the reference scope brings it back from the next launch', async () => {
    const thread = await manager.createThread({ cwdUri: pathToUri(at('work')) })
    await manager.send(thread.id, { text: 'one' })
    expect(launched(0)).toEqual([at('work')])
    // What the IPC handler does for "add to the reference scope" (handlers.ts): record it, then tell the gate.
    manager.allowDir(thread.id, pathToUri(at('Music/set')))
    gate.noteRelease(at('Music/set'))
    await adapter.sessions[0]?.stop()
    await manager.send(thread.id, { text: 'two' })
    expect(launched(1)).toEqual(expect.arrayContaining([at('Desktop'), at('Music'), at('Music/set'), at('work')]))
  })

  it('review X 3: a working folder inside a deferred place brings it forward in main too, while the deadline cannot be read', async () => {
    // The index process has not decided (or is down): the gate stays on the closing side until the user acts.
    until = null
    mkdirSync(at('Documents/repo'), { recursive: true })
    await manager.createThread({ cwdUri: pathToUri(at('Documents/repo')) })
    const other = await manager.createThread({ cwdUri: pathToUri(at('work')) })
    await manager.send(other.id, { text: 'one' })
    expect([...launched(0)].sort()).toEqual([...defaults()].sort())
  })

  it('review X 3: a working folder outside the deferred places does not bring it forward', async () => {
    until = null
    await manager.createThread({ cwdUri: pathToUri(at('work')) })
    expect(gate.deferred()).toBe(true)
  })
})

describe('review X 3 of TODO 1352: opening a deferred place in the Files tree tells the main gate', () => {
  const home = '/Users/someone'
  const fs = { assertAllowed: (uri: string) => decodeURIComponent(uri.replace('file://', '')) }
  const index = { listDirectory: async (uri: string) => ({ uri, entries: [], live: true, reason: null }) }

  it('a listing inside a deferred place ends the deferral for the launch scope; one outside does not', async () => {
    const gate = new TccDeferralGate({ home, readUntil: () => null })
    await listDirectoryGuarded(fs, index, pathToUri(join(home, 'notes')), {}, gate)
    expect(gate.deferred()).toBe(true)
    await listDirectoryGuarded(fs, index, pathToUri(join(home, 'Music', 'albums')), {}, gate)
    expect(gate.deferred()).toBe(false)
  })

  it('a listing refused by the gate does not count', async () => {
    const gate = new TccDeferralGate({ home, readUntil: () => null })
    const refusing = {
      assertAllowed: (): string => {
        throw new Error('excluded')
      }
    }
    await listDirectoryGuarded(refusing, index, pathToUri(join(home, 'Music')), {}, gate)
    expect(gate.deferred()).toBe(true)
  })
})
