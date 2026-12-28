/**
 * TODO 1416: the idle restart for an update, over several launches and through the wiring `src/main/index.ts` uses.
 *
 * Real: `UpdateService`, `IdleRestartGuard`, `MediaActivity`, `QuitConfirm`, `QuitGate`, `RelaunchIntent`, `shutdownWithin`, the timeout mark on disk, and (per
 * case) `JobScheduler`, `ConversationExporter`, `DataTransfer`, `AgentUpdateService`, `WebMediaGate`. Fake: electron's quit, the swap, the clock.
 * The machine's idle time does **not** go back to 0 over a restart, as `powerMonitor` behaves. No model is called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import type { AppSettingsStore } from '../src/common/settings.js'
import { UPDATE_IDLE_RESTART_FAILED, UPDATE_RESTART_REQUESTED, type SettingKey } from '../src/common/settings-keys.js'
import { AgentUpdateService } from '../src/main/agent-update/service.js'
import type { AgentSelfUpdateRun } from '../src/main/session/types.js'
import { DataTransfer, type DataTransferDeps } from '../src/main/data-transfer/service.js'
import { ConversationExporter } from '../src/main/export/conversation-pdf.js'
import { QuitConfirm } from '../src/main/quit-confirm.js'
import { QuitGate } from '../src/main/quit-gate.js'
import { RelaunchIntent } from '../src/main/relaunch-intent.js'
import { JobScheduler } from '../src/main/schedule/scheduler.js'
import { ScheduledJobStore } from '../src/main/schedule/store.js'
import { shutdownWithin } from '../src/main/shutdown.js'
import { IdleRestartGuard, idleRestartSources, type IdleRestartParts, type IdleRestartSources } from '../src/main/update/blocker.js'
import {
  AUDIBLE_GRACE_MS,
  isPageInFront,
  mediaBlocker,
  MediaActivity,
  NO_MEDIA,
  type FrontWindow,
  type MediaContents
} from '../src/main/update/media-activity.js'
import { IDLE_RELAUNCH_ARG, isIdleRelaunch, relaunchArgs, UPDATE_RELAUNCH_ARG, updateRelaunchArgs } from '../src/main/update/relaunch-args.js'
import { RESTART_TIMEOUT_FILE, takeRestartTimeout, updateRelaunchHooks } from '../src/main/update/restart-timeout.js'
import { IDLE_RESTART_SECONDS, TICK_MS, UpdateService } from '../src/main/update/service.js'
import { WindowReveal } from '../src/main/windows.js'
import { WebMediaGate, WebMediaSites } from '../src/main/web/media-permissions.js'
import { reasonError } from '../src/shared/reason.js'
import type { StoredWebMediaSite } from '../src/shared/web-media.js'

/** `app_settings` of one machine: kept over launches. `refuse` makes writes of one key fail. */
class Settings {
  readonly values = new Map<string, string>()
  readonly refuse = new Set<string>()
  readTyped<T>(def: SettingKey<T>): T {
    return def.parse(this.values.get(def.key) ?? null)
  }
  writeTyped<T>(def: SettingKey<T>, value: T): void {
    if (this.refuse.has(def.key)) throw new Error('database is locked')
    this.values.set(def.key, def.serialize(value))
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aios-idle-restart-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** What outlives a launch: the data folder, the install location, the clock and the person who is not there. */
function machine() {
  const state = {
    settings: new Settings(),
    installed: '0.28.0',
    latest: '0.29.0',
    now: 1_000_000,
    idleSeconds: IDLE_RESTART_SECONDS * 10,
    swapFails: true,
    shutdownHangs: false,
    /** The running copy is not the one at the install location (another, older copy is started). */
    startsOldCopy: null as string | null,
    /** Whether the next launch may bring up the keychain prompt (the comparison of the signers). */
    keychain: async (): Promise<boolean | null> => false,
    /** Runs right before the quit of a restart reaches `before-quit`. */
    beforeQuit: () => undefined as void,
    sources: {
      sessions: () => ({ restartBlocker: () => null, restartBlockerDetail: () => ({ lives: 0 }) }),
      media: () => NO_MEDIA,
      exporting: () => false,
      installing: () => false,
      startingRun: () => false
    } as IdleRestartSources
  }

  /** One launch, wired as `index.ts` and `update/ipc.ts` do. */
  function launch() {
    const timeoutFile = join(dir, RESTART_TIMEOUT_FILE)
    const running = state.startsOldCopy ?? state.installed
    const end = { exited: false, comesBack: false, triggers: [] as string[], args: [] as readonly string[] }
    let nativeQuitting = false
    let tick: (() => void) | null = null
    const guard = new IdleRestartGuard(state.sources, () => state.now)
    const intent = new RelaunchIntent({ 
      register: (spec) => {
        end.comesBack = true
        end.args = spec.args ?? []
      }
    })
    // eslint-disable-next-line prefer-const -- assigned after the confirmation that refers to it
    let updates: UpdateService
    const confirm = new QuitConfirm({
      blocker: () => null,
      ask: async () => true,
      proceed: () => quit(),
      idleRestartStillOk: () => updates.idleRestartHeld() === null,
      idleRestartLost: () => {
        intent.cancel('idle-restart-lost')
        updates.cancelRestart()
      }
    })
    const gate: QuitGate = new QuitGate({
      reloading: () => false,
      deferToReload: () => undefined,
      closeSettling: () => false,
      confirm,
      needsDraftSettle: () => false,
      draftSettleBusy: () => false,
      settleDrafts: async () => true,
      systemShutdown: () => false,
      relaunch: intent,
      quit: () => quit(),
      beginShutdown: () => {
        void shutdownWithin(
          [
            { name: 'sessions.stop', run: () => (state.shutdownHangs ? new Promise(() => undefined) : undefined) },
            { name: 'relaunch.commit', run: () => intent.commit() },
            { name: 'update.applyAtQuit', run: () => updates.applyAtQuit() }
          ],
          {
            quit: () => gate.finish(),
            onTimeout: () => {
              intent.drop('shutdown-timeout')
              end.exited = true
            },
            // Only a shutdown that hangs may reach the limit (a slow machine must not).
            timeoutMs: state.shutdownHangs ? 5 : 30_000
          }
        )
      }
    })
    function quit(): void {
      if (end.exited || nativeQuitting) return
      let prevented = false
      gate.onBeforeQuit({ preventDefault: () => (prevented = true) })
      if (prevented) return
      nativeQuitting = true
      end.exited = true
    }
    updates = new UpdateService({
      settings: state.settings,
      currentVersion: running,
      detection: {
        kind: 'versioned',
        layout: { root: '/r', versionsDir: '/r/versions', link: '/A/Temoto.app', repo: 'o/r', runningVersion: running }
      },
      latestTag: async () => `v${state.latest}`,
      stage: async () => ({ reused: true }),
      linkedVersion: () => state.installed,
      swapLink: (version) => {
        // The EPERM of macOS' app protection: found only by the rename itself, inside the shutdown.
        if (state.swapFails) throw reasonError('update-swap-denied')
        state.installed = version
      },
      deferSwap: () => true,
      swapPreflight: () => null,
      takeRestartTimeout: () => takeRestartTimeout(timeoutFile),
      prune: () => [],
      restartBlocker: (options) => guard.blocker(options),
      restartBlockerDetail: (options) => guard.detail(options),
      carryDrafts: async () => true,
      carryReservations: () => true,
      armIdleRestart: () => confirm.armIdleRestart(),
      disarmIdleRestart: () => void confirm.disarmIdleRestart(),
      systemIdleSeconds: () => state.idleSeconds,
      closing: () => gate.quitting,
      keychainPromptExpected: () => state.keychain(),
      relaunch: (version, trigger) => {
        end.triggers.push(state.settings.readTyped(UPDATE_RESTART_REQUESTED)?.trigger ?? 'unrecorded')
        intent.request(
          'update',
          { args: updateRelaunchArgs(trigger) },
          updateRelaunchHooks(timeoutFile, version, (reason) => updates.cancelRestart(reason), () => state.now)
        )
        state.beforeQuit()
        quit()
      },
      onChanged: () => undefined,
      now: () => state.now,
      schedule: (fn) => {
        tick = fn
        return () => (tick = null)
      }
    })
    updates.start()
    return {
      updates,
      end,
      quit,
      waiting: () => updates.status().waiting,
      /** Let time pass, one tick a minute, until the app ends. `midway` runs halfway between two ticks. */
      async minutes(count: number, midway: () => void = () => undefined) {
        for (let i = 0; i < count && !end.exited; i += 1) {
          state.now += TICK_MS / 2
          midway()
          state.now += TICK_MS / 2
          state.idleSeconds += TICK_MS / 1000
          tick?.()
          await settle()
        }
      }
    }
  }

  /** Launches again for as long as the app comes back by itself (at most 6 launches), an hour each. Returns every launch. */
  async function untilStays() {
    const launches: ReturnType<typeof launch>[] = []
    do {
      const next = launch()
      launches.push(next)
      await next.minutes(60)
    } while (launches.at(-1)?.end.comesBack === true && launches.length < 6)
    return launches
  }

  return { state, launch, untilStays }
}

describe('the wiring hands on "nothing holds it"', () => {
  it('null stays null, and only a missing manager is "session"', () => {
    const { state } = machine()
    expect(new IdleRestartGuard(state.sources).blocker({ ignoreBackgroundShells: false })).toBeNull()
    expect(new IdleRestartGuard({ ...state.sources, sessions: () => null }).blocker({ ignoreBackgroundShells: false })).toBe('session')
  })

  it('src/main/index.ts gives this guard to the update service and to the quit confirmation, and follows every page', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'main', 'index.ts'), 'utf8')
    expect(source).toContain('restartBlocker: (options) => idleRestartGuard.blocker(options),')
    expect(source).toContain('idleRestartStillOk: () => updates !== null && updates.idleRestartHeld() === null,')
    for (const part of ['dataTransfer', 'backups', 'conversationExporter', 'agentUpdates', 'pluginReleases', 'cliPlugins', 'jobScheduler', 'triggerService', 'webViews']) {
      expect(source).toContain(`    ${part}: () => ${part},\n`)
    }
    expect(source).toContain("app.on('web-contents-created', (_event, contents) => mediaActivity.track(contents))")
    expect(source).not.toMatch(/restartBlocker\([^\n]*\?\? 'session'/)
  })

  it('an idle machine switches by itself and the next launch knows it landed', async () => {
    const m = machine()
    m.state.swapFails = false
    const launches = await m.untilStays()
    expect(launches).toHaveLength(2)
    expect(launches[0]?.end.triggers).toEqual(['idle'])
    expect(launches[0]?.end.args).toEqual([UPDATE_RELAUNCH_ARG, IDLE_RELAUNCH_ARG])
    expect(launches[1]?.updates.status()).toMatchObject({ current: '0.29.0', restartUnchanged: null })
    expect(m.state.settings.readTyped(UPDATE_RESTART_REQUESTED)).toBeNull()
  })
})

describe('a switch that always fails is tried once, over launches', () => {
  it('restarts once, then says why it waits; the next launches do not try either', async () => {
    const m = machine()
    const launches = await m.untilStays()
    expect(launches).toHaveLength(2)
    expect(launches[1]?.end).toMatchObject({ exited: false, comesBack: false, triggers: [] })
    expect(launches[1]?.waiting()).toBe('update-wait-apply-failed')
    expect(launches[1]?.updates.status().restartUnchanged?.reason).toBe('update-restart-not-swapped')
    // The person quits and opens the app again: the request is gone by now, only the persisted version tells.
    const later = m.launch()
    await later.minutes(60)
    expect(later.end.triggers).toEqual([])
    expect(later.waiting()).toBe('update-wait-apply-failed')
  })

  it('the same when an older copy is started although the install location switched', async () => {
    const m = machine()
    m.state.swapFails = false
    m.state.startsOldCopy = '0.28.0'
    const launches = await m.untilStays()
    expect(launches).toHaveLength(2)
    expect(launches[1]?.updates.status().restartUnchanged?.reason).toBe('update-restart-other-copy')
    expect(launches[1]?.waiting()).toBe('update-wait-apply-failed')
  })

  it('"Restart to Update" and the swap at quit are still tried, and landing forgets the failure', async () => {
    const m = machine()
    await m.untilStays()
    const pressed = m.launch()
    await pressed.minutes(5)
    await pressed.updates.restartNow()
    await settle()
    expect(pressed.end).toMatchObject({ exited: true, comesBack: true, triggers: ['manual'], args: [UPDATE_RELAUNCH_ARG] })
    m.state.swapFails = false
    const quits = m.launch()
    await quits.minutes(5)
    expect(quits.end.exited).toBe(false)
    quits.quit()
    await settle()
    expect(m.state.installed).toBe('0.29.0')
    m.launch()
    expect(m.state.settings.readTyped(UPDATE_IDLE_RESTART_FAILED)).toBeNull()
  })

  it('a newer version is tried again', async () => {
    const m = machine()
    await m.untilStays()
    m.state.latest = '0.30.0'
    m.state.swapFails = false
    const launches = await m.untilStays()
    expect(launches[0]?.end.triggers).toEqual(['idle'])
    expect(launches.at(-1)?.updates.status().current).toBe('0.30.0')
    expect(m.state.settings.readTyped(UPDATE_IDLE_RESTART_FAILED)).toBeNull()
  })

  it('a failure that cannot be remembered keeps the request, so the launch after finds it again', async () => {
    const m = machine()
    m.state.settings.refuse.add(UPDATE_IDLE_RESTART_FAILED.key)
    const launches = await m.untilStays()
    expect(launches).toHaveLength(2)
    const later = m.launch()
    await later.minutes(60)
    expect(later.end.triggers).toEqual([])
  })

  it('does not restart when idle if the request cannot be recorded; "Restart to Update" still does', async () => {
    const m = machine()
    m.state.settings.refuse.add(UPDATE_RESTART_REQUESTED.key)
    const launch = m.launch()
    await launch.minutes(60)
    expect(launch.end).toMatchObject({ exited: false, comesBack: false, triggers: [] })
    await launch.updates.restartNow()
    await settle()
    expect(launch.end.triggers).toEqual(['unrecorded'])
  })
})

describe('a shutdown that runs out of time', () => {
  it('does not come back; the next launch says so once and does not try again when idle', async () => {
    const m = machine()
    m.state.swapFails = false
    m.state.shutdownHangs = true
    const launches = await m.untilStays()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(launches).toHaveLength(1)
    expect(launches[0]?.end).toMatchObject({ exited: true, comesBack: false, triggers: ['idle'] })
    m.state.shutdownHangs = false
    const next = m.launch()
    expect(next.updates.status().restartUnchanged?.reason).toBe('update-restart-timeout')
    expect(existsSync(join(dir, RESTART_TIMEOUT_FILE))).toBe(false)
    await next.minutes(60)
    expect(next.end.triggers).toEqual([])
    expect(m.launch().updates.status().restartUnchanged).toBeNull()
  })

  it('a mark of another version, an older one, or a broken file is not taken for this restart', () => {
    for (const text of ['{"version":"0.27.0","at":9}', '{"version":"0.29.0","at":4}', '{', '{"version":"../x","at":9}']) {
      const m = machine()
      m.state.settings.writeTyped(UPDATE_RESTART_REQUESTED, { version: '0.29.0', from: '0.28.0', at: 5, trigger: 'idle' as const })
      writeFileSync(join(dir, RESTART_TIMEOUT_FILE), text)
      expect(m.launch().updates.status().restartUnchanged?.reason).toBe('update-restart-not-swapped')
    }
  })
})

/** Each scene holds the restart while it lasts and lets it go when it ends. `begin` returns how to end it. */
describe('what holds the idle restart, and lets it go', () => {
  async function holdsUntilEnded(sources: Partial<IdleRestartSources>, code: string, end: () => void | Promise<void>): Promise<void> {
    const m = machine()
    m.state.swapFails = false
    Object.assign(m.state.sources, sources)
    const launch = m.launch()
    await launch.minutes(30)
    expect(launch.end.triggers).toEqual([])
    expect(launch.waiting()).toBe(code)
    await end()
    await settle()
    await launch.minutes(3)
    expect(launch.end).toMatchObject({ comesBack: true, triggers: ['idle'] })
  }

  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((done) => (resolve = done))
    return { promise, resolve }
  }

  it('an export / import / backup (`DataTransfer.exclusive`)', async () => {
    const transfer = new DataTransfer({} as DataTransferDeps)
    const body = deferred<void>()
    void transfer.exclusive(undefined, () => body.promise)
    await holdsUntilEnded({ exporting: () => transfer.busy }, 'update-wait-export', () => body.resolve())
  })

  it('saving a conversation as a file, also when it fails', async () => {
    for (const fail of [false, true]) {
      const pdf = deferred<Uint8Array>()
      const exporter = new ConversationExporter<null>({
        settings: { readTyped: () => null, writeTyped: () => undefined } as unknown as AppSettingsStore,
        askSavePath: async () => '/x/out.pdf',
        renderPdf: async () => {
          const data = await pdf.promise
          if (fail) throw new Error('boom')
          return data
        },
        threadTitle: () => 't',
        defaultDir: () => '/x',
        fallbackName: () => 'c',
        writeFile: async () => undefined
      })
      const saved = exporter.save('t', { kind: 'all' }, '<p>x</p>', null).catch(() => undefined)
      await holdsUntilEnded({ exporting: () => exporter.busy }, 'update-wait-export', async () => {
        pdf.resolve(new Uint8Array([1]))
        await saved
      })
    }
  })

  it('the update of the agent CLI', async () => {
    const run = deferred<AgentSelfUpdateRun>()
    const service = new AgentUpdateService({
      settings: new Settings(),
      unsupportedReason: null,
      backend: {
        autoBlockedByBackend: () => false,
        currentVersion: async () => '2.1.296',
        isKnownVersion: () => true,
        update: () => run.promise,
        install: () => run.promise
      },
      blocker: () => null,
      redetect: async () => {
        throw new Error('not needed')
      },
      prewarm: () => undefined,
      closing: () => false,
      onChanged: () => undefined,
      now: () => 1,
      schedule: () => () => undefined
    })
    const done = service.updateNow().catch(() => undefined)
    await holdsUntilEnded({ installing: () => service.isUpdating() }, 'update-wait-install', async () => {
      run.resolve({ outcome: 'updated', before: '2.1.296', after: '2.1.300' })
      await done
    })
  })

  it('a scheduled run that waits before its conversation starts', async () => {
    const db = new Database(':memory:')
    try {
      runMigrations(db)
      const started = deferred<string>()
      let clock = new Date(2026, 9, 5, 7, 0).getTime()
      const store = new ScheduledJobStore(db)
      const scheduler = new JobScheduler(
        store,
        {
          // Where `SessionManager.runScheduledJob` sits in `waitForVolumeRules`.
          run: () => started.promise,
          resume: async () => undefined,
          sendLater: async () => undefined,
          isThreadInterrupted: () => false,
          isThreadBusy: () => false,
          hasRoom: () => true
        },
        { autoRun: true, now: () => clock, schedule: () => () => undefined }
      )
      store.create(
        {
          name: 'job',
          enabled: true,
          spec: { kind: 'daily', times: ['08:00'] },
          action: { kind: 'prompt', prompt: 'x', cwdUri: 'file:///tmp/work', modelId: null, thinking: null, approvalStrict: false }
        },
        clock
      )
      expect(scheduler.startingRun).toBe(false)
      clock = new Date(2026, 9, 5, 8, 0, 10).getTime()
      scheduler.tick()
      await holdsUntilEnded({ startingRun: () => scheduler.startingRun }, 'update-wait-starting-run', () => started.resolve('thread-1'))
    } finally {
      db.close()
    }
  })

  it('a silent video in the page in front, over several videos', async () => {
    const page = fakePage(7)
    const activity = new MediaActivity(() => 0)
    activity.track(page)
    page.emit('media-started-playing')
    page.emit('media-started-playing')
    page.emit('media-paused')
    const media = () => activity.counts({ inFront: () => true, capturing: () => false })
    await holdsUntilEnded({ media }, 'update-wait-media', () => page.emit('media-paused'))
  })

  it('a call: from the grant until the page navigates or its tab closes', async () => {
    for (const end of ['navigate', 'close'] as const) {
      const page = fakePage(7)
      const activity = new MediaActivity(() => 0)
      activity.track(page)
      let stored: readonly StoredWebMediaSite[] = [{ origin: 'https://meet.example', microphone: 'allow', updatedAt: 1 }]
      const gate = new WebMediaGate({
        sites: new WebMediaSites({ read: () => stored, write: (sites) => (stored = sites) }),
        windowOf: () => 1,
        current: () => true,
        visible: () => true,
        osAccess: async () => true,
        publish: () => undefined
      })
      const url = 'https://meet.example/room'
      const origin = 'https://meet.example'
      gate.request(
        { contentsId: 7, mediaTypes: ['audio'], topUrl: url, frameOrigin: origin, requestingUrl: url, securityOrigin: origin },
        () => undefined
      )
      await settle()
      // Behind another tab, and nothing audible right now.
      const media = () => activity.counts({ inFront: () => false, capturing: (id) => gate.state(id).granted.length > 0 })
      await holdsUntilEnded({ media }, 'update-wait-call', () => {
        if (end === 'navigate') gate.navigated(7)
        else page.emit('destroyed')
      })
    }
  })

  it('what begins while the drafts are being carried, or right before the quit, calls the restart off and the app stays', async () => {
    // The guard is asked at the tick (waiting reason), after the carrying, and at before-quit: turn it on for each later ask.
    for (const from of [2, 3]) {
      const m = machine()
      m.state.swapFails = false
      let asked = 0
      let playing = true
      m.state.sources = {
        ...m.state.sources,
        media: () => {
          if (m.state.idleSeconds < IDLE_RESTART_SECONDS) return NO_MEDIA
          asked += 1
          return playing && asked >= from ? { ...NO_MEDIA, audible: 1 } : NO_MEDIA
        }
      }
      m.state.idleSeconds = 0
      const launch = m.launch()
      await launch.minutes(30)
      expect(asked).toBeGreaterThan(from)
      expect(launch.end).toMatchObject({ exited: false, comesBack: false })
      expect(launch.end.triggers).toHaveLength(from === 3 ? 1 : 0)
      expect(launch.waiting()).toBe('update-wait-media')
      expect(m.state.settings.readTyped(UPDATE_RESTART_REQUESTED)).toBeNull()
      playing = false
      await launch.minutes(3)
      expect(launch.end.comesBack).toBe(true)
    }
  })

  it('none of them stops "Restart to Update"', async () => {
    const m = machine()
    m.state.swapFails = false
    Object.assign(m.state.sources, { exporting: () => true, installing: () => true, media: () => ({ ...NO_MEDIA, capturing: 1 }) })
    const launch = m.launch()
    await launch.minutes(5)
    await launch.updates.restartNow()
    await settle()
    expect(launch.end).toMatchObject({ comesBack: true, triggers: ['manual'] })
  })
})

/** An app where nothing is going on, and a window (id 1) that shows its viewer. */
function quietParts(): { -readonly [K in keyof IdleRestartParts]: IdleRestartParts[K] } {
  const window: FrontWindow = { webContents: { id: 1 }, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false }
  return {
    sessions: () => ({ restartBlocker: () => null, restartBlockerDetail: () => ({}) }),
    dataTransfer: () => ({ busy: false }),
    backups: () => ({ busy: false }),
    conversationExporter: () => ({ busy: false }),
    htmlToPdf: () => ({ busy: false }),
    agentUpdates: () => ({ isUpdating: () => false }),
    pluginReleases: () => ({ updating: false }),
    cliPlugins: () => ({ running: false }),
    jobScheduler: () => ({ startingRun: false }),
    triggerService: () => ({ startingRun: false }),
    mediaActivity: new MediaActivity(() => 0),
    webViews: () => ({ windowShowing: () => null, mediaGranted: () => false }),
    windows: () => [window],
    viewerShown: () => true
  }
}

describe('idleRestartSources (what index.ts hands to the guard)', () => {
  const ask = (parts: IdleRestartParts) => new IdleRestartGuard(idleRestartSources(parts)).blocker({ ignoreBackgroundShells: false })

  it('nothing going on, and an app whose parts do not exist yet', () => {
    expect(ask(quietParts())).toBeNull()
    const none = () => null
    const early = { dataTransfer: none, backups: none, conversationExporter: none, htmlToPdf: none, agentUpdates: none, pluginReleases: none, cliPlugins: none }
    expect(ask({ ...quietParts(), ...early, jobScheduler: none, triggerService: none, webViews: none })).toBeNull()
  })

  const busy: readonly (readonly [string, Partial<IdleRestartParts>])[] = [
    ['export', { dataTransfer: () => ({ busy: true }) }],
    ['export', { backups: () => ({ busy: true }) }],
    ['export', { conversationExporter: () => ({ busy: true }) }],
    ['export', { htmlToPdf: () => ({ busy: true }) }],
    ['install', { agentUpdates: () => ({ isUpdating: () => true }) }],
    ['install', { pluginReleases: () => ({ updating: true }) }],
    ['install', { cliPlugins: () => ({ running: true }) }],
    ['starting-run', { jobScheduler: () => ({ startingRun: true }) }],
    ['starting-run', { triggerService: () => ({ startingRun: true }) }]
  ]
  for (const [code, part] of busy) {
    it(`${Object.keys(part).join()} alone holds it as ${code}`, () => {
      expect(ask({ ...quietParts(), ...part })).toBe(code)
    })
  }

  it('a silent video: in the viewer of a window and in its current web tab, not in a tab behind; a granted page is a call', () => {
    const viewer = quietParts()
    const own = fakePage(1)
    const web = fakePage(10)
    const activity = new MediaActivity(() => 0)
    viewer.mediaActivity = activity
    activity.track(own)
    activity.track(web)
    own.emit('media-started-playing')
    expect(ask(viewer)).toBe('media')
    expect(ask({ ...viewer, viewerShown: () => false })).toBeNull()
    own.emit('media-paused')
    web.emit('media-started-playing')
    expect(ask(viewer)).toBeNull()
    const window = viewer.windows()[0] ?? null
    expect(ask({ ...viewer, webViews: () => ({ windowShowing: (id) => (id === 10 ? window : null), mediaGranted: () => false }) })).toBe('media')
    expect(ask({ ...viewer, webViews: () => ({ windowShowing: () => null, mediaGranted: (id) => id === 10 }) })).toBe('call')
  })
})

describe('sound, looked at once a minute by the update service', () => {
  function playing() {
    const m = machine()
    m.state.swapFails = false
    const page = fakePage(7)
    const activity = new MediaActivity(() => m.state.now)
    activity.track(page)
    // Behind another tab: only the sound counts.
    Object.assign(m.state.sources, { media: () => activity.counts({ inFront: () => false, capturing: () => false }) })
    const sound = (audible: boolean): void => {
      page.audible = audible
      page.emit('audio-state-changed', { audible })
    }
    return { launch: m.launch(), sound, page }
  }

  it('the gap between two tracks at the tick does not restart; the end of the music does, a minute later', async () => {
    const { launch, sound } = playing()
    sound(true)
    await launch.minutes(20)
    for (let track = 0; track < 5; track += 1) {
      // It stops 30 seconds before the tick, is silent at the tick, and goes on 30 seconds after it.
      await launch.minutes(1, () => sound(false))
      expect(launch.end.triggers).toEqual([])
      expect(launch.waiting()).toBe('update-wait-media')
      await launch.minutes(1, () => sound(true))
    }
    await launch.minutes(1, () => sound(false))
    expect(launch.end.triggers).toEqual([])
    await launch.minutes(1)
    expect(launch.end).toMatchObject({ comesBack: true, triggers: ['idle'] })
  })

  it('a sound that begins and ends between two ticks is heard', async () => {
    const { launch, sound } = playing()
    sound(true)
    await launch.minutes(20)
    const short = (): void => {
      sound(true)
      sound(false)
    }
    await launch.minutes(10, short)
    expect(launch.end.triggers).toEqual([])
    await launch.minutes(2)
    expect(launch.end.triggers).toEqual(['idle'])
  })

  it('what the app muted does not hold it', async () => {
    const { launch, sound, page } = playing()
    page.muted = true
    await launch.minutes(30, () => sound(!page.audible))
    expect(launch.end.triggers).toEqual(['idle'])
  })
})

describe('an update that may bring up the keychain prompt (TODO 1090)', () => {
  it('is not switched to while nobody is there; the button and the quit still do it', async () => {
    for (const how of ['button', 'quit'] as const) {
      const m = machine()
      m.state.swapFails = false
      m.state.keychain = async () => true
      const launch = m.launch()
      await launch.minutes(120)
      expect(launch.end.triggers).toEqual([])
      expect(launch.updates.status()).toMatchObject({ waiting: 'update-wait-keychain', keychainPromptExpected: true })
      if (how === 'button') await launch.updates.restartNow()
      else launch.quit()
      await settle()
      expect(launch.end).toMatchObject({ exited: true, comesBack: how === 'button' })
      expect(m.state.installed).toBe('0.29.0')
    }
  })

  it('waits for the answer, also for a version found installed at launch, and then goes on', async () => {
    for (const found of [false, true]) {
      const m = machine()
      m.state.swapFails = false
      if (found) {
        m.state.startsOldCopy = '0.28.0'
        m.state.installed = '0.29.0'
      }
      let answer!: (expected: boolean) => void
      m.state.keychain = () => new Promise((resolve) => (answer = resolve))
      const launch = m.launch()
      await launch.minutes(30)
      expect(launch.end.triggers).toEqual([])
      expect(launch.waiting()).toBeNull()
      expect(launch.updates.status().keychainPromptExpected).toBe(false)
      answer(false)
      await settle()
      await launch.minutes(1)
      expect(launch.end.triggers).toEqual(['idle'])
    }
  })

  it('an answer that comes while a restart is being called off is not lost', async () => {
    const m = machine()
    m.state.swapFails = false
    let answer!: (expected: boolean) => void
    m.state.keychain = () => new Promise((resolve) => (answer = resolve))
    const launch = m.launch()
    m.state.idleSeconds = 0
    await launch.minutes(5)
    // The quit of the button is held (a sheet) while the answer comes, and is then called off.
    m.state.beforeQuit = () => {
      launch.end.exited = true
    }
    await launch.updates.restartNow()
    answer(false)
    await settle()
    launch.end.exited = false
    m.state.beforeQuit = () => undefined
    launch.updates.cancelRestart('declined')
    await launch.minutes(15)
    expect(launch.end.triggers).toEqual(['manual', 'idle'])
  })

  it('a signer that cannot be read once is read again, and the restart goes on', async () => {
    for (const fail of [async () => null, () => Promise.reject(new Error('codesign'))]) {
      const m = machine()
      m.state.swapFails = false
      let calls = 0
      m.state.keychain = () => ((calls += 1) === 1 ? fail() : Promise.resolve(false))
      const launch = m.launch()
      // Installed at the check after 2 minutes; compared again one minute later.
      await launch.minutes(2)
      expect(launch.updates.status()).toMatchObject({ waiting: 'update-wait-keychain-unknown', keychainPromptExpected: true })
      expect(launch.end.triggers).toEqual([])
      await launch.minutes(2)
      expect(calls).toBe(2)
      expect(launch.end.triggers).toEqual(['idle'])
    }
  })

  it('signers that stay unreadable are read ever less often, and hold it all the while', async () => {
    const m = machine()
    let calls = 0
    m.state.keychain = async () => {
      calls += 1
      return null
    }
    const launch = m.launch()
    await launch.minutes(2 + 6 * 60)
    // After 1, 2, 4, 8, 16, 32 and 60 minutes, then every hour.
    expect(calls).toBe(11)
    expect(launch.end.triggers).toEqual([])
    expect(launch.waiting()).toBe('update-wait-keychain-unknown')
  })

  it('an answer that there may be a prompt is not asked again', async () => {
    const m = machine()
    let calls = 0
    m.state.keychain = async () => (calls += 1) > 0
    await m.launch().minutes(120)
    expect(calls).toBe(1)
  })
})

describe('somebody touches the machine between the decision and the quit', () => {
  it('the restart is called off at before-quit, and tried again after the next idle stretch', async () => {
    const m = machine()
    m.state.swapFails = false
    m.state.beforeQuit = () => {
      m.state.idleSeconds = 0
    }
    const launch = m.launch()
    await launch.minutes(5)
    expect(launch.end).toMatchObject({ exited: false, comesBack: false, triggers: ['idle'] })
    expect(m.state.settings.readTyped(UPDATE_RESTART_REQUESTED)).toBeNull()
    m.state.beforeQuit = () => undefined
    await launch.minutes(15)
    expect(launch.end).toMatchObject({ comesBack: true, triggers: ['idle', 'idle'] })
  })

  it('"Restart to Update" does not look at the idle time', async () => {
    const m = machine()
    m.state.swapFails = false
    m.state.idleSeconds = 0
    const launch = m.launch()
    await launch.minutes(5)
    await launch.updates.restartNow()
    await settle()
    expect(launch.end).toMatchObject({ comesBack: true, triggers: ['manual'] })
  })
})

describe('the launch after an idle restart stays behind', () => {
  it('only an idle restart is marked, next to the mark every update restart has', () => {
    expect(updateRelaunchArgs('idle')).toEqual([UPDATE_RELAUNCH_ARG, IDLE_RELAUNCH_ARG])
    for (const trigger of ['manual', 'relaunch'] as const) expect(isIdleRelaunch(['/x', ...updateRelaunchArgs(trigger)])).toBe(false)
    expect(isIdleRelaunch(['/x', ...updateRelaunchArgs('idle')])).toBe(true)
  })

  it('a later restart from that process does not inherit the marks, and keeps every other argument', () => {
    for (const trigger of ['idle', 'manual', 'relaunch'] as const) {
      const argv = ['/x', '--user-data-dir=/d', ...updateRelaunchArgs(trigger), '--other']
      expect(relaunchArgs(undefined, argv)).toEqual(['--user-data-dir=/d', '--other'])
      // Nothing but the marks: an empty list, not undefined (which would repeat this command line).
      expect(relaunchArgs(undefined, ['/x', ...updateRelaunchArgs(trigger)])).toEqual([])
    }
    expect(relaunchArgs(undefined, ['/x', '--user-data-dir=/d'])).toBeUndefined()
    expect(relaunchArgs(undefined, ['/x'])).toBeUndefined()
  })

  it('a restart for an update still carries its own marks, whatever started this process', () => {
    const argv = ['/x', ...updateRelaunchArgs('idle')]
    for (const trigger of ['idle', 'manual', 'relaunch'] as const) expect(relaunchArgs(updateRelaunchArgs(trigger), argv)).toEqual(updateRelaunchArgs(trigger))
  })

  it('the permission restart and the backup restore from that process start without the marks', () => {
    for (const source of ['permission', 'backup-restore'] as const) {
      const registered: (string[] | undefined)[] = []
      const argv = ['/x', '--user-data-dir=/d', ...updateRelaunchArgs('idle')]
      const intent = new RelaunchIntent({ register: (spec) => registered.push(relaunchArgs(spec.args, argv)) })
      intent.request(source)
      intent.commit()
      expect(registered).toEqual([['--user-data-dir=/d']])
    }
  })

  it('src/main/index.ts shows the windows of that launch without the focus, and only those', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'main', 'index.ts'), 'utf8')
    expect(source).toMatch(/restoringInBack = isIdleRelaunch\(process\.argv\)\n {2}try \{\n {4}restoreWindows\([^\n]*\n {2}\} finally \{\n {4}restoringInBack = false/)
    expect(source).toContain('if (restoringInBack) windowReveal.markQuiet(window)')
    expect(source).toMatch(/window\.on\('ready-to-show', \(\) => \{\n {4}bootGate\.notePainted\(\)\n {4}windowReveal\.reveal\(window\)/)
    expect(source).toMatch(/function focusUnlessVerification\(window: BrowserWindow\): void \{\n {2}windowReveal\.bringForward\(window\)/)
    expect(source).toContain('if (windows.size === 1 && !restoringInBack) focusUnlessVerification(window)')
    expect(source).toContain('const args = relaunchArgs(spec.args, process.argv)')
  })
})

describe('WindowReveal', () => {
  /** As on macOS: `focus()` does nothing while the window is not visible. */
  function setup(options: { quiet: boolean; verification?: boolean }) {
    const state = { visible: false, focused: false }
    const look = { opacity: 1, clickThrough: false }
    const window = {
      isVisible: () => state.visible,
      show: () => void Object.assign(state, { visible: true, focused: true }),
      showInactive: () => void (state.visible = true),
      focus: () => void (state.focused = state.focused || state.visible),
      setOpacity: (opacity: number) => void (look.opacity = opacity),
      setIgnoreMouseEvents: (ignore: boolean) => void (look.clickThrough = ignore)
    }
    const reveal = new WindowReveal<typeof window>(() => options.verification === true)
    if (options.quiet) reveal.markQuiet(window)
    return { state, look, window, reveal }
  }

  it('a window brought back by an idle restart appears without the focus; any other takes it', () => {
    for (const quiet of [true, false]) {
      const { state, window, reveal } = setup({ quiet })
      reveal.reveal(window)
      expect(state).toEqual({ visible: true, focused: !quiet })
    }
  })

  it('asked for before it is visible, it appears with the focus; other windows stay quiet', () => {
    const { state, window, reveal } = setup({ quiet: true })
    const other = setup({ quiet: true })
    reveal.markQuiet(other.window)
    reveal.bringForward(window)
    expect(state).toEqual({ visible: false, focused: false })
    reveal.reveal(window)
    reveal.reveal(other.window)
    expect(state).toEqual({ visible: true, focused: true })
    expect(other.state).toEqual({ visible: true, focused: false })
  })

  it('asked for after it appeared, it takes the focus', () => {
    const { state, window, reveal } = setup({ quiet: true })
    reveal.reveal(window)
    reveal.bringForward(window)
    expect(state.focused).toBe(true)
  })

  it('a verification launch never takes the focus', () => {
    const { state, window, reveal } = setup({ quiet: false, verification: true })
    reveal.bringForward(window)
    reveal.reveal(window)
    reveal.bringForward(window)
    expect(state).toEqual({ visible: true, focused: false })
  })

  it('only the windows of a verification launch are transparent and let clicks through', () => {
    for (const verification of [true, false]) {
      for (const quiet of [true, false]) {
        const { look, window, reveal } = setup({ quiet, verification })
        reveal.reveal(window)
        expect(look).toEqual(verification ? { opacity: 0, clickThrough: true } : { opacity: 1, clickThrough: false })
      }
    }
  })
})

type PageEvent = 'media-started-playing' | 'media-paused' | 'audio-state-changed' | 'destroyed'
function fakePage(id: number) {
  type Listener = (event: { readonly audible: boolean }) => void
  const listeners = new Map<string, Listener[]>()
  const add = (event: string, listener: Listener): void => {
    listeners.set(event, [...(listeners.get(event) ?? []), listener])
  }
  const page = {
    id,
    audible: false,
    muted: false,
    destroyed: false,
    isDestroyed: () => page.destroyed,
    isCurrentlyAudible: () => page.audible,
    isAudioMuted: () => page.muted,
    on: (event: string, listener: Listener) => add(event, listener),
    once: (event: string, listener: Listener) => add(event, listener),
    emit: (event: PageEvent, detail = { audible: false }) => {
      for (const listener of listeners.get(event) ?? []) listener(detail)
    }
  }
  return page satisfies MediaContents
}

describe('MediaActivity', () => {
  const behind = { inFront: () => false, capturing: () => false }
  const front = { inFront: () => true, capturing: () => false }

  it('sound holds in a tab behind and through a quiet passage; a silent video there does not', () => {
    let now = 0
    const activity = new MediaActivity(() => now)
    const page = fakePage(1)
    activity.track(page)
    page.emit('media-started-playing')
    expect(mediaBlocker(activity.counts(behind))).toBeNull()
    expect(mediaBlocker(activity.counts(front))).toBe('media')
    page.audible = true
    expect(mediaBlocker(activity.counts(behind))).toBe('media')
    page.audible = false
    now = AUDIBLE_GRACE_MS - 1
    expect(mediaBlocker(activity.counts(behind))).toBe('media')
    now = AUDIBLE_GRACE_MS
    expect(mediaBlocker(activity.counts(behind))).toBeNull()
  })

  it('a page the app muted is not audible (its window has the viewer off the screen)', () => {
    const activity = new MediaActivity(() => 0)
    const page = fakePage(1)
    page.audible = true
    page.muted = true
    activity.track(page)
    expect(activity.counts(behind)).toEqual(NO_MEDIA)
  })

  it('the pauses of the old page after a cross-site navigation leave the new page counted (the order measured in spike 52)', () => {
    const activity = new MediaActivity(() => 0)
    const page = fakePage(1)
    activity.track(page)
    // Old page plays one; navigated; the old one's pause comes; the new page plays two.
    for (const event of ['media-started-playing', 'media-paused', 'media-started-playing', 'media-started-playing'] as const) page.emit(event)
    expect(activity.counts(front).silentInFront).toBe(1)
    page.emit('media-paused')
    expect(activity.counts(front).silentInFront).toBe(1)
    page.emit('media-paused')
    expect(activity.counts(front)).toEqual(NO_MEDIA)
  })

  it('a closed page is forgotten, also when only isDestroyed says so', () => {
    const activity = new MediaActivity(() => 0)
    const closed = fakePage(1)
    const gone = fakePage(2)
    for (const page of [closed, gone]) {
      activity.track(page)
      page.emit('media-started-playing')
    }
    closed.emit('destroyed')
    gone.destroyed = true
    expect(activity.counts(front)).toEqual(NO_MEDIA)
  })
})

describe('isPageInFront', () => {
  const window = (id: number, over: { visible?: boolean; minimized?: boolean } = {}): FrontWindow => ({
    webContents: { id },
    isDestroyed: () => false,
    isVisible: () => over.visible ?? true,
    isMinimized: () => over.minimized ?? false
  })
  it('the current tab of a window on the screen, and a window itself while its viewer is shown', () => {
    const shown = window(1)
    const sources = { windows: () => [shown], webPageWindow: (id: number) => (id === 10 ? shown : null), viewerShown: () => true }
    expect(isPageInFront(10, sources)).toBe(true)
    expect(isPageInFront(11, sources)).toBe(false)
    expect(isPageInFront(1, sources)).toBe(true)
    expect(isPageInFront(1, { ...sources, viewerShown: () => false })).toBe(false)
  })
  it('not in a minimized or hidden window', () => {
    for (const off of [window(1, { minimized: true }), window(1, { visible: false })]) {
      const sources = { windows: () => [off], webPageWindow: () => off, viewerShown: () => true }
      expect(isPageInFront(10, sources)).toBe(false)
      expect(isPageInFront(1, sources)).toBe(false)
    }
  })
})

describe('the timeout mark', () => {
  it('is written only when the shutdown ran out of time', () => {
    const file = join(dir, RESTART_TIMEOUT_FILE)
    const cancelled = vi.fn()
    const hooks = updateRelaunchHooks(file, '0.29.0', cancelled, () => 5)
    hooks.onNotRegistered?.('system-shutdown')
    expect(takeRestartTimeout(file)).toBeNull()
    hooks.onNotRegistered?.('shutdown-timeout')
    expect(takeRestartTimeout(file)).toEqual({ version: '0.29.0', at: 5 })
    expect(takeRestartTimeout(file)).toBeNull()
    hooks.onCancel?.('x')
    expect(cancelled).toHaveBeenCalledWith('x')
  })
})
