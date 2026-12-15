/**
 * Event-loop stall watch (TODO 1384, ARCHITECTURE 3.2).
 *
 * A short repeating timer is expected every `intervalMs`; when it fires later than that, the
 * JS thread was busy for roughly the difference. Unlike `monitorEventLoopDelay` (a histogram) this
 * keeps the length of each individual stall, so one line can say "3 stalls, longest 412 ms".
 *
 * Stalls at or above `thresholdMs` are summed up and written as one `main.loop.stall` line per
 * `reportMs` window (nothing is written when the window had none). A window that only slept (no stall) is written as
 * `main.loop.suspended` instead (TODO 1415), so that the caller can keep `main.loop.stall` for real stalls.
 *
 * **Sleep is told from a busy thread by the clocks, never by length.** A thread blocked by synchronous work (the 39-second
 * hang this watch exists for) lets the wall clock and the monotonic clock advance together. During system sleep only the wall
 * clock advances (the monotonic clock `performance.now()` is not counted while asleep on macOS: it is mach_absolute_time based;
 * this is the common understanding of libuv's `uv_hrtime`, not re-measured here). So `wall delay - monotonic delay` of at least
 * `suspendGapMs` is sleep: that gap goes to `suspended` / `suspendedMs` and only the monotonic part can be a stall. As a second
 * line of defence for a platform whose monotonic clock keeps running in sleep, main can report `noteSuspend()` / `noteResume()`
 * (from `powerMonitor`): the first tick after a resume is counted as suspended as a whole. App Nap only coalesces timers: both
 * clocks advance, so the lateness is reported as a stall (it is a real delay of the loop).
 *
 * Only lengths and counts are logged, never what was running. No electron import, and the clocks and
 * timer are injectable so the module can also be used by the index process later. A failing `emit` is swallowed
 * (a log failure must never break the caller, in particular `stop()` during shutdown).
 */
import type { LogFields } from './logger.js'

export interface LoopWatchOptions {
  /** Monotonic-ish clock in ms. Default: `performance.now`. */
  now?: () => number
  /** Wall clock in ms. Default: `Date.now`. */
  wallNow?: () => number
  /** Starts a repeating timer and returns its canceller. The default one is `unref`'d. */
  schedule?: (fn: () => void, ms: number) => () => void
  /** Receives the summary line (event name and fields). */
  emit: (event: string, fields: LogFields) => void
  intervalMs?: number
  thresholdMs?: number
  reportMs?: number
  /** The wall-minus-monotonic difference at or above which a late tick is counted as sleep. */
  suspendGapMs?: number
}

export interface LoopWatch {
  /** Stops the timer and writes the pending window, if any. Safe to call twice. */
  stop: () => void
  /** The OS is going to sleep (`powerMonitor` 'suspend'). */
  noteSuspend: () => void
  /** The OS woke up (`powerMonitor` 'resume'): the next late tick is sleep, not a stall. */
  noteResume: () => void
}

export const LOOP_WATCH_DEFAULTS = { intervalMs: 50, thresholdMs: 200, reportMs: 10_000, suspendGapMs: 2000 } as const

/** The JS thread was held for at least `thresholdMs` (a window may also carry the sleep it saw). */
export const LOOP_STALL_EVENT = 'main.loop.stall'
/** The window only slept: nothing was held (TODO 1415). */
export const LOOP_SUSPENDED_EVENT = 'main.loop.suspended'

/** How many of the longest stalls of a window are listed individually. */
const TOP_N = 5

function defaultSchedule(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms)
  timer.unref()
  return () => clearInterval(timer)
}

export function startLoopWatch(options: LoopWatchOptions): LoopWatch {
  const now = options.now ?? (() => performance.now())
  const schedule = options.schedule ?? defaultSchedule
  const intervalMs = options.intervalMs ?? LOOP_WATCH_DEFAULTS.intervalMs
  const thresholdMs = options.thresholdMs ?? LOOP_WATCH_DEFAULTS.thresholdMs
  const reportMs = options.reportMs ?? LOOP_WATCH_DEFAULTS.reportMs
  const suspendGapMs = options.suspendGapMs ?? LOOP_WATCH_DEFAULTS.suspendGapMs
  const wallNow = options.wallNow ?? (() => Date.now())

  let last = now()
  let lastWall = wallNow()
  let asleep = false
  let resumed = false
  let windowStart = last
  let stalls: number[] = []
  let suspended = 0
  let suspendedMs = 0

  const flush = (at: number): void => {
    if (stalls.length === 0 && suspended > 0) {
      // TODO 1415: sleep alone is not a stall. On the owner's Mac 182 of 622 `main.loop.stall` lines were only this.
      try {
        options.emit(LOOP_SUSPENDED_EVENT, { suspended, suspendedMs, windowMs: Math.round(at - windowStart) })
      } catch {
        /* a log failure must not break the watch or the shutdown */
      }
    } else if (stalls.length > 0) {
      const sorted = [...stalls].sort((a, b) => b - a)
      const fields: LogFields = {
        count: stalls.length,
        maxMs: sorted[0] ?? 0,
        totalMs: sorted.reduce((a, b) => a + b, 0),
        top: sorted.slice(0, TOP_N).join(','),
        windowMs: Math.round(at - windowStart),
        thresholdMs
      }
      if (suspended > 0) {
        fields['suspended'] = suspended
        fields['suspendedMs'] = suspendedMs
      }
      try {
        options.emit(LOOP_STALL_EVENT, fields)
      } catch {
        /* a log failure must not break the watch or the shutdown */
      }
    }
    stalls = []
    suspended = 0
    suspendedMs = 0
    windowStart = at
  }

  const tick = (): void => {
    const t = now()
    const w = wallNow()
    const late = Math.max(0, Math.round(t - last - intervalMs))
    const wallLate = Math.round(w - lastWall - intervalMs)
    last = t
    lastWall = w
    if (asleep || resumed) {
      // Reported by the OS: the whole lateness of this tick is sleep.
      resumed = false
      if (late >= thresholdMs) {
        suspended += 1
        suspendedMs += late
      }
    } else {
      const gap = wallLate - late
      if (gap >= suspendGapMs) {
        suspended += 1
        suspendedMs += gap
      }
      if (late >= thresholdMs) stalls.push(late)
    }
    if (t - windowStart >= reportMs) flush(t)
  }

  const cancel = schedule(tick, intervalMs)
  let stopped = false
  return {
    stop: () => {
      if (stopped) return
      stopped = true
      cancel()
      flush(now())
    },
    noteSuspend: () => {
      asleep = true
    },
    noteResume: () => {
      asleep = false
      resumed = true
    }
  }
}
