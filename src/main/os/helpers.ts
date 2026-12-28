/**
 * OS layer (TODO 986 stage 2): the binary paths of the Swift helpers (voice input, PDF, input source, network cost under `tools/`).
 * `npm run build:speech` and the like build them at `out/<name>/<name>` (macOS only. The Windows version uses different helpers, TODO 899).
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { log } from '../../common/logger.js'

/** The helper's name (the same as the directory name under `tools/`). */
export type SwiftHelperName = 'speech-helper' | 'pdf-helper' | 'input-source-helper' | 'vision-helper' | 'network-cost-helper'

/** The absolute path of the helper under `appPath` (`app.getAppPath()`). */
export function swiftHelperPath(appPath: string, name: SwiftHelperName): string {
  return join(appPath, 'out', name, name)
}

/**
 * TODO 1378: the native MCP gateway relay the agent CLI starts (`tools/mcp-gateway/`, built by `npm run build:gateway` into
 * `out/mcp-gateway/`). It replaced running the app's own executable as Node. The Windows version (TODO 899) will add `.exe` here.
 */
export function gatewayRelayPath(appPath: string): string {
  return join(appPath, 'out', 'mcp-gateway', 'aios-mcp-gateway')
}

export type GatewayRelayProblem = 'missing' | 'not-executable'

/**
 * Why the relay cannot be started, or null when it can (review of TODO 1378: a dev launch without `npm run build:gateway` used to
 * write a path that did not exist, and every conversation lost its approval entry point without a word). `missing` = no such file,
 * `not-executable` = there but not a runnable file (no execute bit, or a directory). On Windows (TODO 899) the execute check changes.
 */
export function gatewayRelayProblem(path: string): GatewayRelayProblem | null {
  if (!existsSync(path)) return 'missing'
  try {
    if (!statSync(path).isFile()) return 'not-executable'
    accessSync(path, constants.X_OK)
    return null
  } catch {
    return 'not-executable'
  }
}

/**
 * `gatewayRelayProblem` for `SessionManager` (`gatewayCommandProblem`): checked on every call (cheap: one stat and one access), and
 * logged once each time the state turns into a problem, not on every status read.
 */
export function relayProblemReporter(
  path: string,
  warn: (problem: GatewayRelayProblem) => void = (problem) => log.warn('gateway.relay.unusable', { path, problem })
): () => GatewayRelayProblem | null {
  let last: GatewayRelayProblem | null = null
  return () => {
    const problem = gatewayRelayProblem(path)
    if (problem !== null && problem !== last) warn(problem)
    last = problem
    return problem
  }
}
