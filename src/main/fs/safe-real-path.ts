/**
 * Resolves a path component by component, judging every symlink's target **by its string before touching it** (TODO 1414 review R6).
 *
 * `forbiddenPlace` on the logical path alone misses `~/Movies/nas -> /Volumes/NAS/movies`: the file under the link would be read from a
 * network volume. `realpath` would catch it but touches that volume first (and can hang). This walk reads each link with `readlink`,
 * refuses a forbidden target before following it, and never `lstat`s a forbidden prefix. Returns the resolved path, or null when any
 * step is forbidden, missing, or a loop (more than `MAX_HOPS` links). Async (`fs/promises`): callers race it against their own deadline.
 */
import { lstat, readlink } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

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
