/**
 * Resolves a path component by component, judging every symlink's target **by its string before touching it** (TODO 1414 review R6).
 *
 * `forbiddenPlace` on the logical path alone misses `~/Movies/nas -> /Volumes/NAS/movies`: the file under the link would be read from a
 * network volume. `realpath` would catch it but touches that volume first (and can hang). This walk reads each link with `readlink`,
 * refuses a forbidden target before following it, and never `lstat`s a forbidden prefix. Returns the resolved path, or null when any
 * step is forbidden, missing, or a loop (more than `MAX_HOPS` links). Async (`fs/promises`): callers race it against their own deadline.
 */
import { lstatSync, readlinkSync } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { classifyAccess, type ExclusionRules } from '../../common/exclusions.js'
import { CLOUD_STORAGE_REL } from '../../common/os/macos-paths.js'
import { isSameOrUnderPath } from '../../common/uri.js'

const MAX_HOPS = 40

export async function safeRealPath(path: string, forbidden: (path: string) => boolean): Promise<string | null> {
  if (forbidden(path)) return null
  let pending = path.split(sep).filter((part) => part !== '')
  let current: string = sep
  let hops = 0
  while (pending.length > 0) {
    const part = pending[0] as string
    pending = pending.slice(1)
    if (part === '.') continue
    if (part === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, part)
    if (forbidden(next)) return null
    const st = await lstat(next)
    if (!st.isSymbolicLink()) {
      current = next
      continue
    }
    hops += 1
    if (hops > MAX_HOPS) return null
    const target = resolve(current, await readlink(next))
    if (forbidden(target)) return null
    pending = target.split(sep).filter((p) => p !== '').concat(pending)
    current = sep
  }
  return forbidden(current) ? null : current
}

/**
 * The places that are never touched, decided from the path string only (TODO 1433 review R1). Not "everything under /Volumes": a volume the user
 * allowed is read like any other folder, so the **current exclusion rules** (`classifyAccess`, where an allowed volume is an `include` that beats
 * `/Volumes` by longest match) judge what lies strictly under the volumes folder. The cloud provider folder is always forbidden.
 * Other exclusions (credentials, OS areas...) are enforced on the resolved path by `resolvePath`; this predicate only keeps the walk from touching a volume.
 */
export function forbiddenPlaceOf(options: {
  readonly rules: () => ExclusionRules
  readonly volumesDir: () => string
  readonly home?: string
}): (path: string) => boolean {
  const cloud = join(options.home ?? homedir(), CLOUD_STORAGE_REL)
  return (path) => {
    if (isSameOrUnderPath(path, cloud)) return true
    const volumes = options.volumesDir()
    if (path === volumes || !isSameOrUnderPath(path, volumes)) return false
    return classifyAccess(path, basename(path), true, options.rules(), 'read').excluded
  }
}

/**
 * The synchronous twin of `safeRealPath` for the serve path of `openResource` (TODO 1433 1), which is synchronous by contract (protocol handler,
 * fd handed over). The same walk: a forbidden prefix or link target is refused by its string before it is touched. Only the non-forbidden
 * prefixes are `lstat`ed, so it cannot hang on an external volume; a hung ordinary mount is as exposed as the `realpath` call beside it.
 * Throws on a missing component (callers treat any throw as a refusal).
 */
export function safeRealPathSync(path: string, forbidden: (path: string) => boolean): string | null {
  if (forbidden(path)) return null
  let pending = path.split(sep).filter((part) => part !== '')
  let current: string = sep
  let hops = 0
  while (pending.length > 0) {
    const part = pending[0] as string
    pending = pending.slice(1)
    if (part === '.') continue
    if (part === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, part)
    if (forbidden(next)) return null
    if (!lstatSync(next).isSymbolicLink()) {
      current = next
      continue
    }
    hops += 1
    if (hops > MAX_HOPS) return null
    const target = resolve(current, readlinkSync(next))
    if (forbidden(target)) return null
    pending = target.split(sep).filter((p) => p !== '').concat(pending)
    current = sep
  }
  return forbidden(current) ? null : current
}
