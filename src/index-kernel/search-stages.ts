/**
 * Where the time of one search went (TODO 1484). The screen's wait has a limit in main (`CALL_TIMEOUT_MS`), and past it main only knows the
 * method name: which part was slow is known here, and only once the search has finished. So the index process leaves one line for a slow search.
 *
 * **No search term, path or hit is logged** - only the method, the stage names and milliseconds.
 */
import { log } from '../common/logger.js'

/** From this total (including the wait before the search started) a line is logged. Well below main's limit, to also see the near misses. */
export const SLOW_SEARCH_MS = 3000

export class SearchStages {
  private readonly spent = new Map<string, number>()
  private last: number

  constructor(private readonly now: () => number = Date.now) {
    this.last = now()
  }

  /** The time since the previous mark belongs to `stage` (added up when the same stage comes again). */
  mark(stage: string): void {
    const at = this.now()
    this.spent.set(stage, (this.spent.get(stage) ?? 0) + (at - this.last))
    this.last = at
  }

  /** `{ tokenizerMs: 12, queryAllMs: 9000 }` (flat, as the logger wants). Stages that took no time are left out. */
  toFields(): Record<string, number> {
    return Object.fromEntries([...this.spent].filter(([, ms]) => ms > 0).map(([stage, ms]) => [`${stage}Ms`, ms]))
  }
}

/**
 * Runs one search and logs `index.search.slow` when it was slow. `sentAt` is main's clock at the moment of sending (same machine, same clock):
 * the difference on arrival is how long the request waited for this process's JS thread, which no stage inside the search can show.
 */
export async function withSearchStages<T>(
  method: string,
  sentAt: number | null,
  run: (stages: SearchStages) => Promise<T> | T,
  now: () => number = Date.now
): Promise<T> {
  const received = now()
  const waitedMs = sentAt === null ? 0 : Math.max(0, received - sentAt)
  const stages = new SearchStages(now)
  let failed = true
  try {
    const result = await run(stages)
    failed = false
    return result
  } finally {
    stages.mark('rest')
    const totalMs = waitedMs + (now() - received)
    if (totalMs >= SLOW_SEARCH_MS) {
      log.warn('index.search.slow', { ...stages.toFields(), method, totalMs, waitedMs, ...(failed ? { failed } : {}) })
    }
  }
}
