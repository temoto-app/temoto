/**
 * OS layer (TODO 1535, ARCHITECTURE.md 8.5): whether the current connection is one an automatic download should not use (cellular / tethering, or Low Data
 * Mode). Electron has no API for it, so a small Swift helper (`tools/network-cost-helper/`) is run once per question; nothing stays resident.
 *
 * **"Could not tell" is an ordinary connection** (null): not macOS, no helper, a failure, a timeout, output that cannot be read. An update that never
 * arrives does more harm than one download over a hotspot. The question never rejects and never blocks the event loop.
 */
import { execFile } from 'node:child_process'
import type { NetworkHold } from '@shared/network-hold.js'
import { log } from '../../common/logger.js'
import { hostPlatform, isMac } from '../../common/os/platform.js'

/** The helper gives up by itself after 2 seconds; this is the net under it. */
export const NETWORK_COST_TIMEOUT_MS = 3_000

/** The helper's stdout, or null when it could not be run to a successful end (missing, a crash, a timeout). */
export type NetworkCostRunner = (path: string) => Promise<string | null>

export interface NetworkCostDeps {
  readonly platform?: NodeJS.Platform
  readonly run?: NetworkCostRunner
}

/** Reads the helper's line. `undefined` = not an answer. Expensive wins when both hold (it is the one the user can see: a hotspot). */
export function parseNetworkCost(output: string): NetworkHold | null | undefined {
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const { ok, expensive, constrained } = value as Record<string, unknown>
  if (ok !== true || typeof expensive !== 'boolean' || typeof constrained !== 'boolean') return undefined
  return expensive ? 'expensive' : constrained ? 'constrained' : null
}

export function runNetworkCostHelper(path: string, timeoutMs: number = NETWORK_COST_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(path, [], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024, encoding: 'utf8' }, (err, stdout) =>
        resolve(err === null ? stdout : null)
      )
    } catch {
      resolve(null)
    }
  })
}

/** The question both update services ask right before an automatic download. Null = an ordinary connection, or could not tell. */
export function networkHoldReader(helperPath: string, deps: NetworkCostDeps = {}): () => Promise<NetworkHold | null> {
  const platform = deps.platform ?? hostPlatform()
  const run = deps.run ?? ((path) => runNetworkCostHelper(path))
  let unreadable = false
  return async () => {
    if (!isMac(platform)) return null
    const output = await run(helperPath).catch(() => null)
    const hold = output === null ? undefined : parseNetworkCost(output)
    // One line when it stops (or starts again) being readable, not one per question.
    if ((hold === undefined) !== unreadable) {
      unreadable = hold === undefined
      if (unreadable) log.warn('network.cost.unreadable', { path: helperPath, step: output === null ? 'run' : 'output' })
      else log.info('network.cost.readable', {})
    }
    return hold ?? null
  }
}
