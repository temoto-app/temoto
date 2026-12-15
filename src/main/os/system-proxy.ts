/**
 * OS layer (TODO 986): the system's proxy endpoints, for main's proxy of the AI's session (TODO 1410 (14) stage 2, ARCHITECTURE 7.6.10
 * 13.5). An upstream proxy is never a destination of the AI's pages; this lists every one the system's settings name, so none has to be
 * met in a resolved rule first (security review of wave 122 bundle A).
 *
 * macOS: `scutil --proxy` (every `<Kind>Proxy` host and every `<Kind>Port`, enabled or not, scoped dictionaries too; hosts x ports so a
 * pairing read wrong only refuses more). **Incomplete** (the caller then closes every inner destination) when a PAC script or automatic
 * discovery is on - a script can name any proxy for any URL - when the output cannot be read, and on any other OS.
 * The only place that calls `scutil`.
 */
import { execFile } from 'node:child_process'
import { isMac } from '../../common/os/platform.js'
import { OS_TOOLS } from '../../common/os/tools.js'

export interface SystemProxyEndpoints {
  /** False: the settings may name an upstream not listed here. */
  readonly complete: boolean
  readonly endpoints: readonly { readonly host: string; readonly port: number }[]
}

const INCOMPLETE: SystemProxyEndpoints = { complete: false, endpoints: [] }

/**
 * Reads `scutil --proxy` (pure). Hosts and ports are paired per kind (`HTTPProxy` / `HTTPPort`, …) within each dictionary (scoped ones
 * too): a kind with a host and no port of its own makes the list incomplete (security review 3 - its port is not known here). The
 * endpoints are every host x every port (a superset of the pairs: a pairing read wrong only refuses more).
 */
export function parseScutilProxy(output: string): SystemProxyEndpoints {
  if (!/<dictionary>/.test(output)) return INCOMPLETE
  if (/^\s*ProxyAuto(ConfigEnable|DiscoveryEnable)\s*:\s*1\s*$/m.test(output)) return INCOMPLETE
  const hosts = new Set<string>()
  const ports = new Set<number>()
  const blocks: { hosts: Set<string>; ports: Set<string> }[] = [{ hosts: new Set(), ports: new Set() }]
  let paired = true
  const closeBlock = (block: { hosts: Set<string>; ports: Set<string> } | undefined): void => {
    if (block === undefined) return
    for (const kind of block.hosts) if (!block.ports.has(kind)) paired = false
  }
  for (const line of output.split('\n')) {
    const host = /^\s*([A-Za-z]+)Proxy\s*:\s*(\S+)\s*$/.exec(line)
    if (host !== null) {
      hosts.add(host[2]!.toLowerCase().replace(/^\[|\]$/g, ''))
      blocks.at(-1)!.hosts.add(host[1]!)
    }
    const port = /^\s*([A-Za-z]+)Port\s*:\s*(\S+)\s*$/.exec(line)
    if (port !== null) {
      const value = Number(port[2])
      // A port that is not a number in range cannot be paired: its kind stays without one.
      if (/^\d{1,5}$/.test(port[2]!) && value > 0 && value <= 65_535) {
        ports.add(value)
        blocks.at(-1)!.ports.add(port[1]!)
      }
    }
    // Every opening (`<dictionary> {`, `<array> {`) has its closing `}`: arrays are blocks too, so the braces stay balanced.
    if (/\{\s*$/.test(line)) blocks.push({ hosts: new Set(), ports: new Set() })
    else if (/^\s*\}\s*$/.test(line) && blocks.length > 1) closeBlock(blocks.pop())
  }
  while (blocks.length > 0) closeBlock(blocks.pop())
  if (!paired) return INCOMPLETE
  const endpoints: { host: string; port: number }[] = []
  for (const host of hosts) for (const port of ports) endpoints.push({ host, port })
  return { complete: true, endpoints }
}

/** The system's proxy endpoints (5 s limit); incomplete on failure and off macOS. */
export function readSystemProxyEndpoints(): Promise<SystemProxyEndpoints> {
  if (!isMac()) return Promise.resolve(INCOMPLETE)
  return new Promise((resolve) => {
    execFile(OS_TOOLS.scutil, ['--proxy'], { timeout: 5000 }, (error, stdout) => {
      resolve(error === null ? parseScutilProxy(String(stdout)) : INCOMPLETE)
    })
  })
}
