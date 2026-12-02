/**
 * TODO 1337 item 5: a restart whose quit was called off must not come back at a later Cmd+Q.
 *
 * Electron's `app.relaunch()` cannot be taken back (it starts a relauncher at once, which starts the app again at whatever exit comes later; wave 110 notes).
 * So the app only leaves an intent (`RelaunchIntent`) and the shutdown registers it once, after the quit can no longer be called off.
 * These tests put the real `QuitGate` / `QuitConfirm` / `RelaunchIntent` / `shutdownWithin` / `UpdateService` together on a fake electron that keeps the
 * order electron has: `app.quit()` emits `before-quit` synchronously, a prevented one calls the quit off, otherwise the windows close on later tasks and
 * only then `will-quit` and the exit come — and a registration made at any time is honoured at the exit, called-off quit or not.
 * No model is called.
 */
import { describe, expect, it, vi } from 'vitest'
import { QuitConfirm } from '../src/main/quit-confirm.js'
import { QuitGate, type BeforeQuitEvent } from '../src/main/quit-gate.js'
import { RelaunchIntent, type RelaunchSpec } from '../src/main/relaunch-intent.js'
import { shutdownWithin } from '../src/main/shutdown.js'
import { restoreRelaunchHooks } from '../src/main/backup/restore.js'
import { IDLE_RESTART_SECONDS, UpdateService } from '../src/main/update/service.js'
import type { InstallLayout } from '../src/main/update/layout.js'
import type { SettingKey } from '../src/common/settings-keys.js'

/** The parts of electron's `app` this flow uses, with electron's order and its "no undo" for `relaunch`. */
class FakeElectron {
  readonly registrations: RelaunchSpec[] = []
  readonly events: string[] = []
  /** Set when the process ends: how many instances the relaunchers start (one per registration). */
  exited: { readonly code: number; readonly startedAgain: number } | null = null
  private nativeQuitting = false
  private beforeQuit: (event: BeforeQuitEvent) => void = () => undefined

  onBeforeQuit(listener: (event: BeforeQuitEvent) => void): void {
    this.beforeQuit = listener
  }

  relaunch(spec: RelaunchSpec): void {
    if (this.exited !== null) throw new Error('relaunch after exit')
    this.registrations.push(spec)
    this.events.push('relaunch')
  }

  /** `Browser::Quit`: ignored while quitting; `before-quit` first (sync); prevented = called off; otherwise windows close, then `will-quit` and the exit. */
  quit(): void {
    if (this.exited !== null || this.nativeQuitting) return
    let prevented = false
    this.beforeQuit({ preventDefault: () => (prevented = true) })
    if (prevented) return
    this.nativeQuitting = true
    setTimeout(() => {
      this.events.push('will-quit')
      this.exit(0)
    }, 0)
  }

  /** `app.exit`: ends at once, without `before-quit` / `will-quit`. */
  exit(code: number): void {
    if (this.exited !== null) return
    this.events.push('exit')
    this.exited = { code, startedAgain: this.registrations.length }
  }
}

class MemorySettings {
  readonly values = new Map<string, string>()
  readTyped<T>(def: SettingKey<T>): T {
    return def.parse(this.values.get(def.key) ?? null)
  }
  writeTyped<T>(def: SettingKey<T>, value: T): void {
    this.values.set(def.key, def.serialize(value))
  }
}

const layout: InstallLayout = { root: '/r', versionsDir: '/r/versions', link: '/A/Temoto.app', repo: 'o/r', runningVersion: '0.28.0' }
const UPDATE_SPEC: RelaunchSpec = { execPath: '/A/Temoto.app/Contents/MacOS/Temoto', args: ['--aios-update-relaunch'] }

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function world(
  options: {
    readonly timeoutMs?: number
    /**
     * TODO 1337 item 3: wire the drafts carrying as index.ts does (`carryDrafts` of the service, the gate's `updateCarry`, and "restart and update" confirming
     * only a running conversation - `confirmUpdateRestart`). Each call is one carry attempt.
     */
    readonly carry?: () => Promise<boolean | 'viewer'>
  } = {}
) {
  const app = new FakeElectron()
  const intent = new RelaunchIntent({ register: (spec) => app.relaunch(spec) })
  const state = {
    /** `SessionManager.activityBlocker()` (the Cmd+Q confirmation). */
    activity: null as string | null,
    /** `SessionManager.restartBlocker()` (the idle restart). */
    restartBlocker: null as string | null,
    /** What `before-quit` of an idle restart sees (index.ts asks `restartBlocker` again; separate here so it can change in between). */
    idleRestartStillOk: true,
    idleSeconds: 0,
    reloadSettling: false,
    closeSettling: false,
    draftsDirty: false,
    quitApproved: false,
    osShutdown: false
  }
  let answerAsk: ((ok: boolean) => void) | null = null
  const counts = { asks: 0, settles: 0, rememberedForReload: 0 }
  let answerDrafts: ((ok: boolean) => void) | null = null
  let draftsSettling: Promise<boolean> | null = null
  let releaseStop: (() => void) | null = null
  let stopWait: Promise<void> = Promise.resolve()
  let tick: (() => void) | null = null
  let linked = '0.28.0'
  const discardCarried = vi.fn()

  // eslint-disable-next-line prefer-const -- assigned after the confirmation that refers to it
  let updates: UpdateService
  const confirm = new QuitConfirm({
    blocker: () => state.activity,
    ask: () => {
      counts.asks += 1
      return new Promise<boolean>((resolve) => {
        answerAsk = resolve
      })
    },
    proceed: () => app.quit(),
    idleRestartStillOk: () => state.idleRestartStillOk,
    idleRestartLost: () => {
      intent.cancel('idle-restart-lost')
      updates.cancelRestart()
    },
    declined: () => intent.cancel('quit-declined'),
    systemShutdown: () => state.osShutdown
  })
  const gate: QuitGate = new QuitGate({
    reloading: () => state.reloadSettling,
    deferToReload: () => {
      counts.rememberedForReload += 1
    },
    closeSettling: () => state.closeSettling,
    confirm,
    needsDraftSettle: () => !state.quitApproved && state.draftsDirty,
    draftSettleBusy: () => draftsSettling !== null,
    systemShutdown: () => state.osShutdown,
    settleDrafts: () => {
      counts.settles += 1
      const job = new Promise<boolean>((resolve) => {
        answerDrafts = resolve
      }).then((ok) => {
        if (ok) state.quitApproved = true
        draftsSettling = null
        return ok
      })
      draftsSettling = job
      return job
    },
    relaunch: intent,
    ...(options.carry === undefined
      ? {}
      : {
          // index.ts `updateCarry`.
          updateCarry: {
            pending: () => !state.quitApproved && intent.source === 'update' && updates.carriesDraftsAtQuit(),
            carry: async () => {
              const ok = await updates.carryDraftsAtQuit()
              if (ok) state.quitApproved = true
              return ok
            }
          }
        }),
    quit: () => app.quit(),
    beginShutdown: () => {
      state.quitApproved = true
      app.events.push('shutdown')
      void shutdownWithin(
        [
          { name: 'sessions.stop', run: () => stopWait },
          { name: 'db.close', run: () => app.events.push('db.close') },
          { name: 'relaunch.commit', run: () => intent.commit(state.osShutdown ? 'system-shutdown' : null) },
          { name: 'update.applyAtQuit', run: () => updates.applyAtQuit() }
        ],
        {
          quit: () => gate.finish(),
          onTimeout: () => {
            intent.drop('shutdown-timeout')
            app.exit(1)
          },
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
        }
      )
    }
  })
  app.onBeforeQuit((event) => gate.onBeforeQuit(event))

  updates = new UpdateService({
    settings: new MemorySettings(),
    currentVersion: '0.28.0',
    detection: { kind: 'versioned', layout },
    latestTag: async () => 'v0.29.0',
    stage: async () => ({ reused: false }),
    linkedVersion: () => linked,
    swapLink: (version) => {
      linked = version
      app.events.push('swap')
    },
    // The real-copy form: the swap happens inside the shutdown (`applyAtQuit`), after the restart is registered.
    deferSwap: () => true,
    prune: () => [],
    restartBlocker: () => state.restartBlocker,
    systemIdleSeconds: () => state.idleSeconds,
    closing: () => gate.quitting,
    carryReservations: () => true,
    armIdleRestart: () => confirm.armIdleRestart(),
    disarmIdleRestart: () => {
      confirm.disarmIdleRestart()
    },
    discardCarried,
    ...(options.carry === undefined
      ? {
          // index.ts `settleDraftsForRestart`: drafts there are settled (saved) and approved, and the running conversation is confirmed.
          confirmRestart: async () => {
            if (state.draftsDirty) {
              state.draftsDirty = false
              state.quitApproved = true
            }
            confirm.markConfirmed()
            return true
          }
        }
      : {
          carryDrafts: options.carry,
          hasDrafts: () => state.draftsDirty,
          // index.ts `confirmUpdateRestart`: only a running conversation is confirmed; the drafts are left to the quit.
          confirmRestart: async () => {
            const ok = await confirm.confirmForRestart()
            if (ok) confirm.markConfirmed()
            return ok
          }
        }),
    // index.ts `restartAborted`.
    restartAborted: () => {
      if (!gate.quitting) {
        state.quitApproved = false
        confirm.reset()
      }
    },
    relaunch: () => {
      intent.request('update', UPDATE_SPEC, { onCancel: () => updates.cancelRestart() })
      app.quit()
    },
    onChanged: () => undefined,
    schedule: (fn) => {
      tick = fn
      return () => {
        tick = null
      }
    }
  })

  return {
    app,
    intent,
    state,
    counts,
    updates,
    gate,
    discardCarried,
    get ticking() {
      return tick !== null
    },
    tick() {
      tick?.()
    },
    answerAsk(ok: boolean) {
      answerAsk?.(ok)
    },
    answerDrafts(ok: boolean) {
      answerDrafts?.(ok)
    },
    /** The shutdown's `sessions.stop` waits until released (a reply still finishing). */
    holdShutdown() {
      stopWait = new Promise<void>((resolve) => {
        releaseStop = resolve
      })
    },
    neverEndShutdown() {
      stopWait = new Promise<void>(() => undefined)
    },
    releaseShutdown() {
      releaseStop?.()
    },
    /** The user presses Cmd+Q. */
    cmdQ() {
      app.quit()
    },
    /** TODO 967: "restart" after the screen recording permission (the choke point already passed). */
    permissionRestart() {
      state.quitApproved = true
      confirm.markConfirmed()
      if (!updates.relaunchIntoStaged()) {
        // index.ts: called off, the approval of this restart's quit goes too (fix X4).
        intent.request('permission', {}, {
          onCancel: () => {
            if (!gate.quitting) {
              state.quitApproved = false
              confirm.reset()
            }
          }
        })
        app.quit()
      }
    },
    async staged() {
      updates.start()
      await updates.check()
    }
  }
}

describe('the fake electron (it must not be kinder than the real one)', () => {
  it('honours a registration at a later exit even if the quit it was made for was called off (the bug of TODO 1337 item 5)', async () => {
    const app = new FakeElectron()
    let callOff = true
    app.onBeforeQuit((event) => {
      if (callOff) event.preventDefault()
    })
    app.relaunch({})
    app.quit()
    await settle()
    expect(app.exited).toBeNull()
    callOff = false
    app.quit()
    await settle()
    expect(app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('a quit that is not prevented ends the process on later tasks, even while an async shutdown is still waiting', async () => {
    const app = new FakeElectron()
    let first = true
    let done = false
    app.onBeforeQuit((event) => {
      if (!first) return
      first = false
      event.preventDefault()
      setTimeout(() => {
        done = true
        app.quit()
      }, 50)
    })
    app.quit()
    app.quit()
    await settle()
    expect(app.exited).not.toBeNull()
    expect(done).toBe(false)
  })
})

describe('TODO 1337 item 5: a restart is registered only once the quit can no longer be called off', () => {
  it('idle restart: called off by a reload settling, the later Cmd+Q quits without coming back; the service ticks again', async () => {
    const w = world()
    await w.staged()
    w.state.reloadSettling = true
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.tick()
    expect(w.intent.source).toBeNull()
    expect(w.ticking).toBe(true)
    expect(w.discardCarried).toHaveBeenCalledTimes(1)
    expect(w.app.registrations).toHaveLength(0)
    w.state.reloadSettling = false
    w.state.idleSeconds = 0
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
    // The swap still happens at the quit: the next launch by hand opens the new version.
    expect(w.app.events).toContain('swap')
  })

  it('idle restart: a conversation that started meanwhile calls the whole quit off without asking (fix X1); a later Cmd+Q does not restart', async () => {
    const w = world()
    await w.staged()
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    // The restart decides on "nothing running"; a reply starts before its own `before-quit` looks again.
    w.state.idleRestartStillOk = false
    w.state.activity = 'session'
    w.tick()
    await settle()
    expect(w.intent.source).toBeNull()
    expect(w.ticking).toBe(true)
    expect(w.counts.asks).toBe(0)
    expect(w.app.exited).toBeNull()
    w.state.activity = null
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('"restart and update": called off by a window\'s close "save?", the later Cmd+Q does not restart, and the button works again', async () => {
    const w = world()
    await w.staged()
    w.state.closeSettling = true
    await w.updates.restartNow()
    expect(w.intent.source).toBeNull()
    expect(w.app.registrations).toHaveLength(0)
    expect(w.ticking).toBe(true)
    // The carried drafts belong to an idle restart only.
    expect(w.discardCarried).not.toHaveBeenCalled()
    w.state.closeSettling = false
    await w.updates.restartNow()
    await settle()
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('relaunch into the installed version (967 with a staged version): called off, then Cmd+Q does not restart', async () => {
    const w = world()
    await w.staged()
    w.state.reloadSettling = true
    w.permissionRestart()
    expect(w.intent.source).toBeNull()
    w.state.reloadSettling = false
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('TODO 967 plain restart (nothing staged): called off, then Cmd+Q does not restart', async () => {
    const w = world()
    w.state.closeSettling = true
    w.permissionRestart()
    expect(w.intent.source).toBeNull()
    w.state.closeSettling = false
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('a restart waiting on the "save?" of the quit is dropped when the user cancels it', async () => {
    const w = world()
    w.state.draftsDirty = true
    w.intent.request('permission')
    w.cmdQ()
    // A restart a person asked for waits for the answer (fix X1) ...
    expect(w.intent.source).toBe('permission')
    w.answerDrafts(false)
    await settle()
    // ... and a cancel calls it off.
    expect(w.intent.source).toBeNull()
    expect(w.app.exited).toBeNull()
    w.state.draftsDirty = false
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('a restart waiting on the Cmd+Q confirmation is dropped when the user declines it', async () => {
    const w = world()
    w.state.activity = 'session'
    w.intent.request('backup-restore')
    w.cmdQ()
    expect(w.intent.source).toBe('backup-restore')
    w.answerAsk(false)
    await settle()
    expect(w.intent.source).toBeNull()
    w.state.activity = null
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('a restart that goes through is registered exactly once, after the shutdown waited and the DB closed, and before the swap', async () => {
    const w = world()
    await w.staged()
    w.holdShutdown()
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.tick()
    await settle()
    expect(w.app.registrations).toHaveLength(0)
    expect(w.app.exited).toBeNull()
    w.releaseShutdown()
    await settle()
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
    expect(w.app.events).toEqual(['shutdown', 'db.close', 'relaunch', 'swap', 'will-quit', 'exit'])
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('called off, asked again, and through: still exactly one registration', async () => {
    const w = world()
    await w.staged()
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.state.closeSettling = true
    w.tick()
    expect(w.intent.source).toBeNull()
    w.state.closeSettling = false
    // The next idle tick asks again.
    w.tick()
    await settle()
    expect(w.app.registrations).toHaveLength(1)
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('a second Cmd+Q during the shutdown wait is held: the shutdown finishes, and the restart is registered once', async () => {
    const w = world()
    await w.staged()
    w.holdShutdown()
    await w.updates.restartNow()
    await settle()
    w.cmdQ()
    w.cmdQ()
    await settle()
    // Not cut short: still waiting for the shutdown, nothing registered, nothing exited.
    expect(w.app.exited).toBeNull()
    expect(w.app.events).not.toContain('db.close')
    expect(w.app.registrations).toHaveLength(0)
    w.releaseShutdown()
    await settle()
    expect(w.app.registrations).toHaveLength(1)
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('a request made after the quit was decided (during the shutdown) is refused', async () => {
    const w = world()
    w.holdShutdown()
    w.cmdQ()
    await settle()
    expect(w.intent.request('permission')).toBe(false)
    w.releaseShutdown()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('a shutdown that runs out of time exits without registering (the stuck part may still hold the DB)', async () => {
    const w = world({ timeoutMs: 20 })
    await w.staged()
    w.neverEndShutdown()
    await w.updates.restartNow()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(w.app.exited).toEqual({ code: 1, startedAgain: 0 })
  })

  it('while the OS logs out, the restart is dropped', async () => {
    const w = world()
    await w.staged()
    w.state.osShutdown = true
    await w.updates.restartNow()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })
})

describe('RelaunchIntent', () => {
  it('tells every requester when called off, keeps the latest spec, and registers once', () => {
    const register = vi.fn()
    const intent = new RelaunchIntent({ register })
    const first = vi.fn()
    const second = vi.fn()
    intent.request('update', UPDATE_SPEC, { onCancel: first })
    intent.request('permission', {}, { onCancel: second })
    expect(intent.cancel('test')).toBe(true)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(intent.cancel('again')).toBe(false)
    intent.request('update', UPDATE_SPEC)
    intent.request('permission', {})
    intent.seal()
    expect(intent.commit()).toBe('registered')
    expect(intent.commit()).toBe('none')
    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith({})
  })

  it('a failing register is logged and not retried', () => {
    const register = vi.fn(() => {
      throw new Error('boom')
    })
    const intent = new RelaunchIntent({ register })
    intent.request('update', UPDATE_SPEC)
    expect(intent.commit()).toBe('failed')
    expect(intent.request('update', UPDATE_SPEC)).toBe(false)
    expect(intent.commit()).toBe('none')
    expect(register).toHaveBeenCalledTimes(1)
  })
})

describe('wave 110 fix X: the review of bundle B', () => {
  it('X1: an idle restart whose mark is lost at before-quit (a viewer draft was reported) does not quit at all: the app keeps running and tries again later', async () => {
    const w = world()
    await w.staged()
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    // The decision saw nothing; by `before-quit` `restartBlocker` says 'viewer-draft' while `activityBlocker` is still null.
    w.state.idleRestartStillOk = false
    w.state.draftsDirty = true
    w.tick()
    await settle()
    expect(w.app.exited).toBeNull()
    expect(w.counts.asks).toBe(0)
    expect(w.counts.settles).toBe(0)
    expect(w.intent.source).toBeNull()
    expect(w.ticking).toBe(true)
    // The carried copies are dropped once (the windows still hold the drafts in memory).
    expect(w.discardCarried).toHaveBeenCalledTimes(1)
    // Next idle, with nothing in the way: one restart.
    w.state.idleRestartStillOk = true
    w.state.draftsDirty = false
    w.tick()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('X1: an idle restart that meets unsaved drafts at before-quit does not settle them (nobody is there) and does not quit', async () => {
    const w = world()
    await w.staged()
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.state.draftsDirty = true
    w.tick()
    await settle()
    expect(w.counts.settles).toBe(0)
    expect(w.app.exited).toBeNull()
    expect(w.ticking).toBe(true)
    expect(w.state.quitApproved).toBe(false)
  })

  it('X1: an idle restart that meets a reload settling does not leave a quit behind for the reload', async () => {
    const w = world()
    await w.staged()
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.state.reloadSettling = true
    w.tick()
    await settle()
    expect(w.app.exited).toBeNull()
    expect(w.counts.rememberedForReload).toBe(0)
    expect(w.ticking).toBe(true)
  })

  it('X1: a restart the user asked for still waits for the quit\'s "save?" and restarts once it is answered', async () => {
    const w = world()
    w.intent.request('permission')
    w.state.draftsDirty = true
    w.cmdQ()
    expect(w.intent.source).toBe('permission')
    w.answerDrafts(true)
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('X3: an OS logout / restart during the shutdown is not held: it ends the process at once and registers nothing', async () => {
    const w = world()
    await w.staged()
    w.holdShutdown()
    await w.updates.restartNow()
    await settle()
    expect(w.app.exited).toBeNull()
    w.state.osShutdown = true
    w.cmdQ()
    await settle()
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 0 })
  })

  it('X4: a called-off "restart and update" takes back the approval: a draft made afterwards is asked about at the next Cmd+Q, and so is a running conversation', async () => {
    const w = world()
    await w.staged()
    w.state.draftsDirty = true
    w.state.closeSettling = true
    await w.updates.restartNow()
    expect(w.intent.source).toBeNull()
    expect(w.state.quitApproved).toBe(false)
    w.state.closeSettling = false
    w.state.activity = 'session'
    w.state.draftsDirty = true
    w.cmdQ()
    expect(w.counts.asks).toBe(1)
    w.answerAsk(true)
    await settle()
    expect(w.counts.settles).toBe(1)
    expect(w.app.exited).toBeNull()
  })

  it('X4: a called-off TODO 967 restart takes back the approval too', async () => {
    const w = world()
    w.state.closeSettling = true
    w.permissionRestart()
    expect(w.state.quitApproved).toBe(false)
    w.state.closeSettling = false
    w.state.activity = 'session'
    w.cmdQ()
    expect(w.counts.asks).toBe(1)
  })

  it('X2: a requester hears about a restart that ends without being registered (timeout, OS shutdown, a failed register), and not about a called-off one', () => {
    const cases: readonly [(intent: RelaunchIntent) => void, string | null, boolean][] = [
      [(intent) => intent.drop('shutdown-timeout'), 'shutdown-timeout', false],
      [(intent) => void intent.commit('system-shutdown'), 'system-shutdown', false],
      [(intent) => void intent.commit(), 'register-failed', true],
      [(intent) => void intent.cancel('close-settling'), null, false]
    ]
    for (const [end, reason, throwing] of cases) {
      const intent = new RelaunchIntent({
        register: () => {
          if (throwing) throw new Error('boom')
        }
      })
      const onCancel = vi.fn()
      const onNotRegistered = vi.fn()
      intent.request('backup-restore', {}, { onCancel, onNotRegistered })
      end(intent)
      if (reason === null) {
        expect(onCancel).toHaveBeenCalledTimes(1)
        expect(onNotRegistered).not.toHaveBeenCalled()
      } else {
        expect(onCancel).not.toHaveBeenCalled()
        expect(onNotRegistered).toHaveBeenCalledWith(reason)
      }
    }
  })

  it('X2: the restore marker goes on every unregistered end except the OS shutting down, and when the request is refused', () => {
    const unscheduled: string[] = []
    const hooks = restoreRelaunchHooks((reason) => unscheduled.push(reason))
    hooks.onCancel?.('drafts-cancelled')
    hooks.onNotRegistered?.('shutdown-timeout')
    hooks.onNotRegistered?.('register-failed')
    hooks.onNotRegistered?.('system-shutdown')
    hooks.onRefused?.()
    expect(unscheduled).toEqual(['quit-abandoned', 'shutdown-timeout', 'register-failed', 'quit-decided'])
  })
})

describe('TODO 1337 item 3: the quit of an update restart carries the drafts instead of asking "save?"', () => {
  /** A carry that answers from a list (the last answer repeats), counting the attempts. */
  function carrier(...answers: Array<boolean | 'viewer'>) {
    let calls = 0
    return vi.fn(async () => answers[Math.min(calls++, answers.length - 1)] ?? true)
  }

  it('idle restart with unsaved viewer drafts: carried before the decision and again at the quit, no "save?" sheet, registered once', async () => {
    const carry = carrier(true)
    const w = world({ carry })
    await w.staged()
    w.state.draftsDirty = true
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.tick()
    await settle()
    expect(carry).toHaveBeenCalledTimes(2)
    expect(w.counts.settles).toBe(0)
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
    expect(w.discardCarried).not.toHaveBeenCalled()
  })

  it('idle restart whose drafts are gone by the quit: the quit still collects again, so the copy of the idle tick is replaced (review of 1337 item 3)', async () => {
    const holder: { w?: ReturnType<typeof world> } = {}
    const carry = vi.fn(async () => {
      // The text the idle tick collected is sent / cleared right after it.
      if (holder.w !== undefined) holder.w.state.draftsDirty = false
      return true
    })
    const w = world({ carry })
    holder.w = w
    await w.staged()
    w.state.draftsDirty = true
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.tick()
    await settle()
    expect(carry).toHaveBeenCalledTimes(2)
    expect(w.counts.settles).toBe(0)
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
  })

  it('idle restart: drafts that cannot be carried at the quit call the quit off without asking; what was written goes, and the approval is taken back', async () => {
    const carry = carrier(true, 'viewer')
    const w = world({ carry })
    await w.staged()
    w.state.draftsDirty = true
    w.state.idleSeconds = IDLE_RESTART_SECONDS
    w.tick()
    await settle()
    expect(w.counts.settles).toBe(0)
    expect(w.app.registrations).toHaveLength(0)
    expect(w.app.exited).toBeNull()
    expect(w.intent.source).toBeNull()
    expect(w.ticking).toBe(true)
    expect(w.discardCarried).toHaveBeenCalled()
    expect(w.state.quitApproved).toBe(false)
    // A later Cmd+Q asks about the drafts as always.
    w.state.idleSeconds = 0
    w.cmdQ()
    expect(w.counts.settles).toBe(1)
  })

  it('"Restart to Update" with drafts that can be carried: no "save?" sheet, the restart happens', async () => {
    const carry = carrier(true)
    const w = world({ carry })
    await w.staged()
    w.state.draftsDirty = true
    await w.updates.restartNow()
    await settle()
    expect(carry).toHaveBeenCalledTimes(1)
    expect(w.counts.settles).toBe(0)
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })

  it('"Restart to Update" with drafts that cannot be carried falls back to the "save?" sheet; its cancel calls the restart off and drops what was written', async () => {
    const carry = carrier('viewer')
    const w = world({ carry })
    await w.staged()
    w.state.draftsDirty = true
    await w.updates.restartNow()
    await settle()
    expect(carry).toHaveBeenCalledTimes(1)
    expect(w.counts.settles).toBe(1)
    w.answerDrafts(false)
    await settle()
    expect(w.app.registrations).toHaveLength(0)
    expect(w.app.exited).toBeNull()
    expect(w.intent.source).toBeNull()
    expect(w.discardCarried).toHaveBeenCalled()
    expect(w.state.quitApproved).toBe(false)
    expect(w.updates.status().restartCancelled).toBe('update-restart-cancelled-quit')
    // Pressed again and saved this time: the step runs again for the new restart, then the sheet, then the restart.
    await w.updates.restartNow()
    await settle()
    expect(carry).toHaveBeenCalledTimes(2)
    expect(w.counts.settles).toBe(2)
    w.answerDrafts(true)
    await settle()
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
  })

  it('Cmd+Q, and a relaunch for 967, never carry: the drafts are asked about as before', async () => {
    const carry = carrier(true)
    const w = world({ carry })
    await w.staged()
    w.state.draftsDirty = true
    w.cmdQ()
    expect(carry).not.toHaveBeenCalled()
    expect(w.counts.settles).toBe(1)
    w.answerDrafts(false)
    await settle()
    expect(w.updates.carriesDraftsAtQuit()).toBe(false)
    expect(w.updates.relaunchIntoStaged()).toBe(true)
    expect(w.updates.carriesDraftsAtQuit()).toBe(false)
    expect(carry).not.toHaveBeenCalled()
    expect(w.counts.settles).toBe(2)
  })

  it('a Cmd+Q while the drafts are being carried is held; the carrying quits by itself', async () => {
    const gate: { finish: ((value: boolean) => void) | null } = { finish: null }
    const carry = vi.fn(() => new Promise<boolean | 'viewer'>((resolve) => (gate.finish = resolve)))
    const w = world({ carry })
    await w.staged()
    w.state.draftsDirty = true
    void w.updates.restartNow()
    await settle()
    expect(carry).toHaveBeenCalledTimes(1)
    w.cmdQ()
    expect(w.counts.settles).toBe(0)
    gate.finish?.(true)
    await settle()
    expect(w.counts.settles).toBe(0)
    expect(w.app.registrations).toEqual([UPDATE_SPEC])
    expect(w.app.exited).toEqual({ code: 0, startedAgain: 1 })
  })
})
