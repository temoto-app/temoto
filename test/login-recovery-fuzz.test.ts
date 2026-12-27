/**
 * TODO 1507 (review 2): `LoginRecovery` under random sequences of operations.
 *
 * Fixed scenarios kept missing one more interleaving, so this runs seeded random sequences (start, cancel, time, one pending await settled,
 * an expiry, a send by hand, shutdown) against fakes that answer at once, late, with "no", or with an exception, and checks the
 * rules of the wait after every step. Only the outside is looked at: the timers, the calls to the dependencies and the pushed states.
 *
 * A failure prints the seed and the steps. `AIOS_FUZZ_SEED=<seed>` runs that one alone, `AIOS_FUZZ_RUNS=<n>` runs more than the default.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, it, vi } from 'vitest'
import type { LoginRecoveryState } from '../src/shared/login-recovery.js'
// Thousands of log lines would take longer than the sequences themselves.
vi.mock('../src/common/logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/common/logger.js')>()),
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
}))

import {
  AUTO_RESEND_COOLDOWN_MS,
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_POLL_TIMEOUT_MS,
  LoginRecovery,
  type ExpiryInfo
} from '../src/main/session/login-recovery.js'

const RUNS = Number(process.env['AIOS_FUZZ_RUNS'] ?? 5000)
const ONE_SEED = process.env['AIOS_FUZZ_SEED']
const STEPS = 40
const THREADS = ['a', 'b', 'c', 'd'] as const

/** The same objects every time, as `SessionManager.authExpiryInfo` returns them. */
const INFOS: readonly ExpiryInfo[] = [
  { relogin: true, hold: null, unattended: false },
  { relogin: true, hold: null, unattended: false },
  { relogin: true, hold: null, unattended: false },
  { relogin: true, hold: 'tool-started', unattended: false },
  { relogin: true, hold: null, unattended: true },
  { relogin: false, hold: null, unattended: false }
]

function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Which wait a check belongs to. Carried along its awaits, so a late call is attributed to the check that made it. */
interface CheckContext {
  readonly wait: number
}

/** One for all runs: every further instance would slow down each await. */
const context = new AsyncLocalStorage<CheckContext>()

interface Pending {
  readonly what: string
  /** The wait of the check that is held here, or null (not a check). */
  readonly wait: number | null
  readonly settle: () => void
}

class Run {
  readonly steps: string[] = []
  private readonly rnd: () => number
  private clock = 1_000_000
  private timers: Array<{ id: number; at: number; fn: () => void }> = []
  private seq = 0
  private pending: Pending[] = []
  private readonly expired = new Map<string, ExpiryInfo>()
  private readonly progress = new Map<string, 'writing' | 'running'>()
  private loggedIn = false
  private viewer = true
  private auto = false
  /** Set at the end: every dependency answers at once and well. */
  private calm = false
  private stopped = false
  /** The number of the current wait. Goes up when one begins and when one ends. */
  private wait = 0
  private cancels = 0
  /** The number of the last wait a Terminal started. */
  private begun = -1
  private last: LoginRecoveryState | null = null
  private readonly attempts = new Map<string, number>()
  /** `<wait>:<thread>` whose own turn was running when a check asked: its result decides, so dropping it loses nothing. */
  private readonly ownTurn = new Set<string>()
  private readonly delivered = new Map<number, string[]>()
  private readonly recovery: LoginRecovery

  constructor(seed: number) {
    this.rnd = random(seed)
    this.recovery = new LoginRecovery({
      openLogin: () => {
        const cancels = this.cancels
        return this.answer('openLogin', null, () => {
          const opened = this.calm || !this.chance(0.3)
          // A Terminal that opens after a cancel starts no wait.
          if (opened && cancels === this.cancels) this.begun = this.wait += 1
          return opened ? { opened: true } : { opened: false, reason: 'terminal-open-failed' }
        })
      },
      isLoggedIn: () => this.answer('isLoggedIn', context.getStore()?.wait ?? null, () => this.loggedIn),
      stillExpired: (id) => this.mayThrow('stillExpired', this.expired.has(id)),
      sendProgress: (id) => {
        const progress = this.mayThrow('sendProgress', this.progress.get(id) ?? null)
        if (progress === 'running') this.ownTurn.add(`${this.wait}:${id}`)
        return progress
      },
      resend: (id) => this.resend(id),
      autoOpen: () => this.auto,
      describe: (id) => this.expired.get(id) ?? null,
      expiredThreads: () => this.expired.keys(),
      hasViewer: () => this.mayThrow('hasViewer', this.viewer),
      onState: (state) => this.pushed(state),
      now: () => this.clock,
      setTimer: (fn, ms) => {
        const id = ++this.seq
        this.timers.push({ id, at: this.clock + ms, fn })
        return id
      },
      clearTimer: (handle) => {
        this.timers = this.timers.filter((t) => t.id !== handle)
      }
    })
  }

  private chance(p: number): boolean {
    return this.rnd() < p
  }

  private pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.rnd() * list.length)]!
  }

  private fail(rule: string, detail: unknown = ''): never {
    throw new Error(`${rule} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }
  /** A broken rule seen inside a dependency: the class would swallow the exception, so it is kept and thrown after the step. */
  private broken: Error | null = null
  private breaks(rule: string, detail: unknown = ''): void {
    try {
      this.fail(rule, detail)
    } catch (err) {
      this.broken ??= err as Error
    }
  }

  /** Only inside a check: there it must be counted as a failed check. (Elsewhere it is the caller's exception.) */
  private mayThrow<T>(what: string, value: T): T {
    if (!this.calm && context.getStore() !== undefined && this.chance(0.04)) {
      this.steps.push(`  ${what} throws`)
      throw new Error(`${what} failed`)
    }
    return value
  }

  /** Answers at once, late, or with an exception. */
  private answer<T>(what: string, wait: number | null, value: () => T): Promise<T> {
    const throws = !this.calm && this.chance(0.12)
    const give = (): T => {
      if (throws) throw new Error(`${what} failed`)
      return value()
    }
    if (this.calm || this.chance(0.4)) {
      this.steps.push(`  ${what} ${throws ? 'throws' : 'answers'}`)
      return (async () => give())()
    }
    this.steps.push(`  ${what} is held${throws ? ' (will throw)' : ''}`)
    return new Promise<T>((resolve, reject) => {
      const settle = (): void => {
        try {
          resolve(give())
        } catch (err) {
          reject(err as Error)
        }
      }
      this.pending.push({ what, wait, settle })
    })
  }

  private resend(id: string): Promise<void> {
    const wait = context.getStore()?.wait
    this.steps.push(`  resend ${id} by the check of wait ${wait}`)
    if (this.stopped) this.breaks('R-stopped: a resend after the shutdown', id)
    if (wait !== this.wait) this.breaks('R-ended-wait-resends: the check of a wait that is over resends', { id, wait, now: this.wait })
    const key = `${wait}:${id}`
    const count = (this.attempts.get(key) ?? 0) + 1
    this.attempts.set(key, count)
    if (count > 1) this.breaks('R-twice: resent twice in one wait', id)
    return this.answer(`resend ${id}`, wait ?? null, () => {
      this.delivered.set(wait!, [...(this.delivered.get(wait!) ?? []), id])
    })
  }

  private pushed(state: LoginRecoveryState): void {
    this.steps.push(`  -> ${state.phase}${state.failure === null ? '' : ` ${state.failure}`} waiting=${state.waiting.map((w) => w.threadId + (w.resend ? '' : '-')).join('')} resent=${state.resent.join('')}`)
    if (this.stopped) this.breaks('R-stopped: a push after the shutdown', state.phase)
    if (state.phase === 'waiting' && this.begun !== this.wait) this.breaks('R-revoked: a wait that no Terminal started (or one that was cancelled)')
    if (state.phase === 'recovered') {
      const lost = (this.last?.waiting ?? []).filter(
        ({ threadId: id, resend }) => resend && this.expired.has(id) && !this.ownTurn.has(`${this.wait}:${id}`) && !this.attempts.has(`${this.wait}:${id}`) && !state.held.some((h) => h.threadId === id)
      )
      if (lost.length > 0) this.breaks('R-lost: a promised resend was neither made nor explained', lost)
      const mine = [...(this.delivered.get(context.getStore()?.wait ?? -1) ?? [])].sort()
      if (JSON.stringify([...state.resent].sort()) !== JSON.stringify(mine)) this.breaks('R-resent-list: `recovered` names other threads than this wait resent', { said: state.resent, mine })
    }
    this.last = state
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 15; i += 1) await Promise.resolve()
  }

  /** The rules that hold whenever nothing is left to run by itself. */
  private check(): void {
    if (this.broken !== null) throw this.broken
    const waiting = this.last?.phase === 'waiting'
    const running = this.pending.filter((p) => p.wait !== null && p.wait === this.wait).length > 0
    if (this.stopped) {
      if (this.timers.length > 0) this.fail('R-stopped: a timer is left')
      return
    }
    if (this.timers.length > 1) this.fail('R-one-timer: more than one timer')
    if (waiting && this.timers.length === 0 && !running) this.fail('R-stranded: the screen shows a wait, but no check is coming')
    if (waiting && this.timers.length === 1 && running) this.fail('R-one-timer: a timer beside a running check')
    if (!waiting && this.timers.length > 0) this.fail('R-hidden-wait: checks go on, but the screen shows', this.last?.phase ?? 'idle')
    if (!waiting && running) this.fail('R-hidden-wait: a check of the wait goes on, but the screen shows', this.last?.phase ?? 'idle')
    if (this.recovery.isActive() !== waiting && !this.pending.some((p) => p.what === 'openLogin') && !running) this.fail('R-active: isActive() differs from the screen')
    if (waiting && this.timers.length === 1) {
      const stale = this.last!.waiting.filter((w) => w.resend && this.attempts.has(`${this.wait}:${w.threadId}`))
      if (stale.length > 0) this.fail('R-stale-list: the list promises a resend that was already made', stale)
    }
  }

  private start(id: string | null): void {
    this.recovery.start(id).catch(() => undefined)
  }

  private advance(ms: number): void {
    this.clock += ms
    const due = this.timers.filter((t) => t.at <= this.clock)
    this.timers = this.timers.filter((t) => t.at > this.clock)
    for (const t of due) context.run({ wait: this.wait }, t.fn)
  }

  private cancel(): void {
    const waiting = !this.stopped && this.last?.phase === 'waiting'
    // Before the call: nothing of the old wait may count as the current one from here.
    if (waiting) {
      this.wait += 1
      this.cancels += 1
    }
    const did = this.recovery.cancel()
    if (did !== waiting) this.fail('R-cancel: cancel() works exactly while the screen shows a wait', { did, waiting })
    if (did && this.last?.phase !== 'cancelled') this.fail('R-cancel: the phase after a cancel', this.last?.phase)
  }

  private step(): void {
    const id = this.pick(THREADS)
    const roll = this.rnd()
    if (roll < 0.14) {
      const who = this.chance(0.1) ? null : id
      this.steps.push(`start ${who}`)
      this.start(who)
    } else if (roll < 0.21) {
      this.steps.push('cancel')
      this.cancel()
    } else if (roll < 0.45) {
      const ms = this.chance(0.04) ? this.pick([LOGIN_POLL_TIMEOUT_MS, AUTO_RESEND_COOLDOWN_MS]) : LOGIN_POLL_INTERVAL_MS
      this.steps.push(`advance ${ms}`)
      this.advance(ms)
    } else if (roll < 0.66) {
      if (this.pending.length === 0) return
      const [held] = this.pending.splice(Math.floor(this.rnd() * this.pending.length), 1)
      this.steps.push(`settle ${held!.what}`)
      held!.settle()
    } else if (roll < 0.8) {
      const info = this.pick(INFOS)
      this.steps.push(`expired ${id} ${JSON.stringify(info)}`)
      this.expired.set(id, info)
      this.progress.delete(id)
      this.recovery.noteExpired(id, info)
    } else if (roll < 0.9) {
      const to = this.pick(['writing', 'reached', 'idle', 'cleared'] as const)
      this.steps.push(`send by hand ${id}: ${to}`)
      if (to === 'writing') this.progress.set(id, 'writing')
      else if (to === 'reached') {
        this.progress.set(id, 'running')
        this.recovery.noteSent(id)
      } else {
        this.progress.delete(id)
        if (to === 'cleared') {
          this.expired.delete(id)
          this.recovery.noteCleared(id)
        }
      }
    } else if (roll < 0.97) {
      this.loggedIn = !this.loggedIn
      this.steps.push(`logged in: ${this.loggedIn}`)
    } else if (roll < 0.985) {
      this.viewer = !this.viewer
      this.steps.push(`windows: ${this.viewer}`)
    } else {
      this.auto = !this.auto
      this.steps.push(`auto open: ${this.auto}`)
    }
  }

  /** A step, everything that follows from it, then the rules. The wait's number goes up when the screen says the wait is over. */
  private async after(): Promise<void> {
    const before = this.wait
    await this.settle()
    if (this.last !== null && this.last.phase !== 'waiting' && this.wait === before && !this.pending.some((p) => p.wait === this.wait)) this.wait += 1
    this.check()
  }

  async play(): Promise<void> {
    for (let i = 0; i < STEPS; i += 1) {
      this.step()
      await this.after()
    }
    if (this.chance(0.5)) {
      this.steps.push('stop')
      this.stopped = true
      this.recovery.stop()
      await this.after()
    } else {
      this.steps.push('calm down')
      this.calm = true
      this.loggedIn = true
      this.viewer = true
      this.progress.clear()
    }
    while (this.pending.length > 0) {
      const held = this.pending.shift()!
      this.steps.push(`settle ${held.what}`)
      held.settle()
      await this.after()
    }
    // With every answer good, a wait finishes and forgets nobody it promised to resend.
    const promised = this.last?.phase === 'waiting' && !this.stopped ? this.last.waiting.filter((w) => w.resend && this.expired.has(w.threadId)) : []
    for (let i = 0; i < 4; i += 1) {
      this.steps.push('advance')
      this.advance(LOGIN_POLL_INTERVAL_MS)
      await this.after()
    }
    if (this.stopped) return
    if (this.last?.phase === 'waiting') this.fail('R-endless: the wait does not end although the login is back')
    const settled = new Set([...(this.last?.resent ?? []), ...(this.last?.held ?? []).map((h) => h.threadId)])
    const lost = promised.filter((w) => !settled.has(w.threadId))
    if (lost.length > 0) this.fail('R-lost: a promised resend was neither made nor explained', lost)
  }
}

describe('LoginRecovery under random sequences (TODO 1507)', () => {
  it('keeps the rules of the wait', async () => {
    const unhandled: unknown[] = []
    const note = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', note)
    const tally = new Map<string, number>()
    let first: string | null = null
    try {
      const seeds = ONE_SEED === undefined ? Array.from({ length: RUNS }, (_, i) => i + 1) : [Number(ONE_SEED)]
      for (const seed of seeds) {
        const run = new Run(seed)
        let error: string | null = null
        try {
          await run.play()
        } catch (err) {
          error = (err as Error).message
        }
        // Unhandled rejections are reported after the microtasks have run dry.
        await new Promise((resolve) => setImmediate(resolve))
        if (unhandled.length > 0) error = `R-unhandled: ${String(unhandled.splice(0)[0])}${error === null ? '' : ` / ${error}`}`
        if (error === null) continue
        const rule = error.split(':')[0]!
        tally.set(rule, (tally.get(rule) ?? 0) + 1)
        first ??= `seed ${seed}: ${error}\n${run.steps.join('\n')}`
      }
    } finally {
      process.off('unhandledRejection', note)
    }
    // An error, not an `expect`: the diff of a long string would hide the steps.
    if (first !== null) throw new Error(`rules broken (count of sequences): ${JSON.stringify([...tally])}\n${first}`)
  }, 60_000)
})
