/**
 * A value that exists only later in the launch, for a handler that must be registered before it (TODO 1449). **No electron here** (testable).
 *
 * Why: Electron builds a document's subresource loaders for the custom schemes (`aios-res:` / `aios-plugin:`) from the handlers
 * registered **when the document commits**. Since TODO 807 the first window commits its document before the DB key is read, and the
 * Broker / PluginHost that serve those schemes exist only after the DB is open. A handler registered then was never seen by the first
 * window: its images and videos failed with `net::ERR_UNKNOWN_URL_SCHEME` until the window was reloaded. So the handlers are now
 * registered before the first window, and a request that comes before the source is set waits here (bounded), then gets the source.
 *
 * `close()` (the app is shutting down, or the launch was abandoned) answers every waiter and every later `get()` with null, so a
 * handler never reaches the Broker or the plugin host once the shutdown began (they read the DB, which is closed afterwards).
 */

/** Timers, injected for tests. */
export interface LateSourceTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: LateSourceTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** How long a request that came before the source waits for it (the renderer is held by the boot gate until then, so this is a backstop). */
export const LATE_SOURCE_WAIT_MS = 30_000

export class LateSource<T> {
  private value: T | null = null
  private closed = false
  private readonly waiters = new Set<(value: T | null) => void>()

  constructor(private readonly timers: LateSourceTimers = realTimers) {}

  /** The source exists now. Ignored after `close()` (a launch that was abandoned must not hand it out) or a second time. */
  set(value: T): void {
    if (this.closed || this.value !== null) return
    this.value = value
    this.flush(value)
  }

  /** No more answers: waiters get null now, later calls get null at once. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.value = null
    this.flush(null)
  }

  /** The source, waiting for it at most `timeoutMs`. null when closed or when the wait ran out. */
  get(timeoutMs: number = LATE_SOURCE_WAIT_MS): Promise<T | null> {
    if (this.closed) return Promise.resolve(null)
    if (this.value !== null) return Promise.resolve(this.value)
    return new Promise((resolve) => {
      const done = (value: T | null): void => {
        this.timers.clearTimeout(timer)
        this.waiters.delete(done)
        resolve(value)
      }
      const timer = this.timers.setTimeout(() => done(null), timeoutMs)
      this.waiters.add(done)
    })
  }

  private flush(value: T | null): void {
    for (const waiter of [...this.waiters]) waiter(value)
  }
}
