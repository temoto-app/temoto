/**
 * Resolves a path component by component, judging every symlink's target **by its string before touching it** (TODO 1414 review R6).
 *
 * `forbiddenPlace` on the logical path alone misses `~/Movies/nas -> /Volumes/NAS/movies`: the file under the link would be read from a
 * network volume. `realpath` would catch it but touches that volume first (and can hang). This walk reads each link with `readlink`,
 * refuses a forbidden target (as it is written, and step by step) before touching it, and never `lstat`s a forbidden prefix. Returns the resolved path, or null when any
 * step is forbidden, missing, or a loop (more than `MAX_HOPS` links). Async (`fs/promises`): callers race it against their own deadline.
 */
import { lstatSync, readlinkSync } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { classifyAccess, everydayPath, type ExclusionRules } from '../../common/exclusions.js'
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
    const target = await readlink(next)
    // Judged twice (TODO 1475). Here as one string: when a folder on the way is itself a link (a home moved to an allowed volume), the steps go on under
    // the resolved name and never meet the string `~/Library/CloudStorage`. Then step by step, a `..` taken from where the walk stands, like the kernel does.
    if (forbidden(resolve(current, target))) return null
    pending = target.split(sep).filter((p) => p !== '').concat(pending)
    if (isAbsolute(target)) current = sep
  }
  return forbidden(current) ? null : current
}

/**
 * `safeRealPath` for a caller that has to tell "leads into a refused place" from everything else (TODO 1475): `real` is null when the path is refused,
 * missing, or cannot be resolved, and only the first of these sets `refused`. Never throws.
 */
export async function walkByString(path: string, refusedPlace: (step: string) => boolean): Promise<{ readonly refused: boolean; readonly real: string | null }> {
  let refused = false
  const judge = (step: string): boolean => {
    if (refusedPlace(step)) refused = true
    return refused
  }
  // Once folded as a string, then step by step with a `..` taken from where the walk stands (as for a link target above).
  const real = judge(resolve(path)) ? null : await safeRealPath(path, judge).catch(() => null)
  return { refused, real }
}

/**
 * The places that are never touched, decided from the path string only (TODO 1433 review R1). Not "everything under /Volumes": a volume the user
 * allowed is read like any other folder, so the **current exclusion rules** (`classifyAccess`, where an allowed volume is an `include` that beats
 * `/Volumes` by longest match) judge what lies strictly under the volumes folder. The cloud provider folder is always forbidden.
 * A path written with the data volume's name (`/System/Volumes/Data/Volumes/...`) is judged by the everyday one (TODO 1475).
 * Other exclusions (credentials, OS areas...) are enforced on the resolved path by `resolvePath`; this predicate only keeps the walk from touching a volume.
 */
export function forbiddenPlaceOf(options: {
  readonly rules: () => ExclusionRules
  readonly volumesDir: () => string
  readonly home?: string
}): (path: string) => boolean {
  const cloud = join(options.home ?? homedir(), CLOUD_STORAGE_REL)
  return (written) => {
    const path = everydayPath(written)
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
 * `maxHops`: a caller that lets a loop go on to `realpath` (`FsAccess`) must walk further than `realpath` itself follows.
 */
export function safeRealPathSync(path: string, forbidden: (path: string) => boolean, maxHops: number = MAX_HOPS): string | null {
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
    if (hops > maxHops) return null
    const target = readlinkSync(next)
    // Judged twice (TODO 1475). Here as one string: when a folder on the way is itself a link (a home moved to an allowed volume), the steps go on under
    // the resolved name and never meet the string `~/Library/CloudStorage`. Then step by step, a `..` taken from where the walk stands, like the kernel does.
    if (forbidden(resolve(current, target))) return null
    pending = target.split(sep).filter((p) => p !== '').concat(pending)
    if (isAbsolute(target)) current = sep
  }
  return forbidden(current) ? null : current
}
