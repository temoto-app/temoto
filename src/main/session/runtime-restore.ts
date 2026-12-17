/**
 * TODO 1415 stage 2: restoring each thread's work list (item 118) and context usage (item 60) **after** the first list.
 *
 * Both used to be read the first time a thread's runtime was built, which for the first full list at launch meant every
 * listed thread at once: each read walks the thread's rows backwards until it meets a deciding row, and a thread that never
 * used a work list is read to its first row. On a profile with thousands of threads and about a million events that held
 * main's JS thread for 4 to 8 seconds right after the window appeared (the owner's launches: 4 to 6 seconds).
 *
 * Here the walk runs in the background instead, in bounded steps: a thread is walked a range of `seq` at a time
 * (`windowRows` rows per statement), and the loop gives the event loop back (`setImmediate`) once a slice has used
 * `sliceMs`. The threads go in list order (newest first); a thread a window opens is moved to the front (`prioritize`).
 *
 * The walk only **reads** (no write, nothing persisted), so stopping in the middle or crashing leaves nothing to repair: the
 * next launch walks again from the start. `stop()` (12.9) sets the host's `stopped` before waiting for `done()`; the loop
 * checks it before every statement, so no statement runs after `stop()` returns and no timer is left behind.
 */
import type { TurnUsagePayload } from '@shared/agent.js'
import type { TodoList } from '@shared/thread.js'

/** What the restore needs from SessionManager / ThreadStore (injected so the loop can be tested without a DB). */
export interface RuntimeRestoreHost {
  /** Shutdown has begun (12.9). Checked before every statement. */
  stopped(): boolean
  /** The largest `seq` of the thread (0 if it has no row). */
  lastEventSeq(threadId: string): number
  /** One step of the backward walk over `floor < seq <= ceil`. `undefined` = no deciding row in that range. */
  latestTodosBetween(threadId: string, floor: number, ceil: number): TodoList | null | undefined
  latestTurnUsageBetween(threadId: string, floor: number, ceil: number): TurnUsagePayload | null | undefined
  /** Both values of one thread are known (null = none). The host decides what to keep and whether to tell windows. */
  commit(threadId: string, todos: TodoList | null, usage: TurnUsagePayload | null): void
}

export interface RuntimeRestoreOptions {
  /** Rows of `seq` one statement covers. */
  readonly windowRows?: number
  /** How long one slice may hold the event loop before yielding. */
  readonly sliceMs?: number
  /** Gives the event loop back (tests replace it). */
  readonly yieldToLoop?: () => Promise<void>
  readonly now?: () => number
}

/** One line of the log when the restore ends (`thread.runtime.restored`): counts and ms only. */
export interface RuntimeRestoreStats {
  readonly threads: number
  readonly restored: number
  readonly statements: number
  readonly slices: number
  /** Sum of the synchronous slices (time main was held in total). */
  readonly busyMs: number
  /** The longest single slice (what the loop watch would see). */
  readonly maxSliceMs: number
  /** From `run()` to the end, including the time given back to the loop. */
  readonly ms: number
  /** Ended by `stop()` before every thread was walked. */
  readonly stopped: boolean
}

export const RUNTIME_RESTORE_WINDOW_ROWS = 2000
export const RUNTIME_RESTORE_SLICE_MS = 12

const defaultYield = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export class RuntimeRestore {
  private readonly pending: Set<string>
  private readonly order: readonly string[]
  private cursor = 0
  private readonly urgent: string[] = []
  /** The thread being walked, and whether it was dropped meanwhile (its result is then thrown away). */
  private current: string | null = null
  private currentDropped = false
  private finished: Promise<RuntimeRestoreStats> | null = null
  private readonly windowRows: number
  private readonly sliceMs: number
  private readonly yieldToLoop: () => Promise<void>
  private readonly now: () => number

  constructor(
    threadIds: readonly string[],
    private readonly host: RuntimeRestoreHost,
    options: RuntimeRestoreOptions = {}
  ) {
    this.order = threadIds
    this.pending = new Set(threadIds)
    this.windowRows = Math.max(1, options.windowRows ?? RUNTIME_RESTORE_WINDOW_ROWS)
    this.sliceMs = options.sliceMs ?? RUNTIME_RESTORE_SLICE_MS
    this.yieldToLoop = options.yieldToLoop ?? defaultYield
    this.now = options.now ?? (() => performance.now())
  }

  /** Whether the thread's values are still to be restored here (the host must not read them synchronously meanwhile). */
  has(threadId: string): boolean {
    return this.pending.has(threadId)
  }

  /** A window opened the thread: walk it next. */
  prioritize(threadId: string): void {
    if (this.pending.has(threadId) && this.current !== threadId) this.urgent.push(threadId)
  }

  /**
   * The thread's rows changed under the walk (log cleared, retention set to "do not save", deleted). It leaves the restore, and
   * the host reads it the old way (synchronously, on demand) from now on. A walk in progress for it is thrown away.
   */
  drop(threadId: string): void {
    this.pending.delete(threadId)
    if (this.current === threadId) this.currentDropped = true
  }

  /** Every log was cleared: nothing is left to restore. */
  dropAll(): void {
    this.pending.clear()
    if (this.current !== null) this.currentDropped = true
  }

  /** Starts the loop once; later calls return the same Promise. */
  run(): Promise<RuntimeRestoreStats> {
    this.finished ??= this.loop()
    return this.finished
  }

  private next(): string | null {
    while (this.urgent.length > 0) {
      const id = this.urgent.shift()!
      if (this.pending.has(id)) return id
    }
    while (this.cursor < this.order.length) {
      const id = this.order[this.cursor++]!
      if (this.pending.has(id)) return id
    }
    return null
  }

  private async loop(): Promise<RuntimeRestoreStats> {
    const startedAt = this.now()
    const threads = this.pending.size
    let restored = 0
    let statements = 0
    let slices = 0
    let busyMs = 0
    let maxSliceMs = 0
    let sliceAt = this.now()
    const endSlice = (): void => {
      const spent = this.now() - sliceAt
      busyMs += spent
      maxSliceMs = Math.max(maxSliceMs, spent)
      slices += 1
    }
    // Yields when the slice has used its time; returns false when the loop must end (shutdown).
    const breathe = async (): Promise<boolean> => {
      if (this.now() - sliceAt < this.sliceMs) return !this.host.stopped()
      endSlice()
      await this.yieldToLoop()
      sliceAt = this.now()
      return !this.host.stopped()
    }
    let stopped = false
    outer: for (;;) {
      if (this.host.stopped()) {
        stopped = true
        break
      }
      const threadId = this.next()
      if (threadId === null) break
      this.current = threadId
      this.currentDropped = false
      let ceil = this.host.lastEventSeq(threadId)
      statements += 1
      let todos: TodoList | null | undefined
      let usage: TurnUsagePayload | null | undefined
      while ((todos === undefined || usage === undefined) && ceil > 0) {
        if (!(await breathe())) {
          stopped = true
          break outer
        }
        if (this.currentDropped) break
        const floor = Math.max(0, ceil - this.windowRows)
        if (todos === undefined) {
          todos = this.host.latestTodosBetween(threadId, floor, ceil)
          statements += 1
        }
        if (usage === undefined) {
          usage = this.host.latestTurnUsageBetween(threadId, floor, ceil)
          statements += 1
        }
        ceil = floor
      }
      if (this.host.stopped()) {
        stopped = true
        break
      }
      if (!this.currentDropped && this.pending.has(threadId)) {
        this.host.commit(threadId, todos ?? null, usage ?? null)
        restored += 1
      }
      this.pending.delete(threadId)
      this.current = null
      if (!(await breathe())) {
        stopped = true
        break
      }
    }
    this.current = null
    endSlice()
    // Whatever is left (shutdown) is simply not restored: nothing was written, so the next launch walks it again.
    this.pending.clear()
    return {
      threads,
      restored,
      statements,
      slices,
      busyMs: Math.round(busyMs),
      maxSliceMs: Math.round(maxSliceMs),
      ms: Math.round(this.now() - startedAt),
      stopped
    }
  }
}
