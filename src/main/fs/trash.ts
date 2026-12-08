/**
 * Moves rows of the Files tree to the OS Trash (TODO 1394, ARCHITECTURE 5.3 / 12.7).
 *
 * **Never a permanent delete.** The only thing that touches the disk is the injected `trash` (`shell.trashItem`). If it fails (no Trash on that volume,
 * no permission) the row stays and the reason is `trash-failed`; there is no `rm` / `unlink` fallback anywhere in this file.
 * **Writing is main only.** The renderer passes URIs, and each one goes through:
 *
 * ```
 * type -> the gate (`assertAllowed`, via `gateExisting`: `file:` only, absolute, exclusion rules) -> the entry exists (lstat)
 *    -> the protection table (below) -> `trash(path)`
 * ```
 *
 * - **A symlink is moved as the link itself** (`lstat`, the lexical path is handed to `trash`; the target is never touched).
 * - If a folder and something inside it are both requested, only the folder is moved and the inner one is reported as moved (it went with its folder).
 * - **Does not throw.** Each URI gets its own `TrashOutcome`. The log has only the path (one structured line per decision).
 * - The index follows through the watcher (`unlink`); this file does not touch the index tables (constraint 8.1). A file open in the viewer follows the existing
 *   "deleted from outside" route (`ViewerFileWatcher` -> `fileChanged`), so an unsaved draft is kept and asked about on close (wave 115, TODO 1376).
 *
 * **The protection table** (the default is to refuse). A path is refused when it is:
 *
 * | what | rule | reason |
 * |---|---|---|
 * | `/`, anything directly under `/` (`/Users`, `/Applications`, `/tmp`, `/Volumes` ...) | self | `trash-protected` |
 * | anything directly under `/Volumes` (a volume root) or `/Users` (another account's home) | self | `trash-protected` |
 * | the home and every ancestor of it | self | `trash-protected` |
 * | the standard folders directly under the home (`Desktop`, `Documents`, `Downloads`, `Library` ...) and **every dot entry directly under the home** (`.ssh`, `.config`, `.zshrc` ... : credentials and settings) | self | `trash-protected` |
 * | `~/Library` and anything directly under it | self | `trash-protected` |
 * | a root of the sidebar (the shortcuts and scan roots) | self | `trash-protected` |
 * | the app's own data: userData, `~/.local/share/<name>`, the running app bundle | self, inside, ancestor | `trash-protected` |
 * | `~/<name>` (the parent of the scratch areas) | self | `trash-protected` |
 * | the working folder of a conversation that is running | self, ancestor (a file inside it is the normal use) | `trash-working-folder` |
 *
 * Comparison is done on the lexical path and on the path with the parent folder resolved (`realpath`), folded for case and Unicode normalization (APFS is
 * case-insensitive), so a symlinked parent or a different spelling cannot reach a protected place.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { TRASH_MAX_ITEMS, type TrashEntriesResult, type TrashOutcome } from '@shared/trash.js'
import { pathToUri } from '../../common/uri.js'
import { APPLICATIONS_DIR } from '../../common/os/macos-paths.js'
import { pathFromUri } from '../../common/fs-policy.js'
import { log, errorFields } from '../../common/logger.js'
import type { FsAccess } from './access.js'
import { gateExisting } from './rename.js'

/** Folders directly under the home that are the user's system folders: never moved to the Trash from the tree (dot entries are refused by rule, see `trashProtection`). */
export const PROTECTED_HOME_CHILDREN: readonly string[] = [
  'Desktop',
  'Documents',
  'Downloads',
  'Movies',
  'Music',
  'Pictures',
  'Public',
  'Library',
  'Applications',
  'Sites'
]

export interface TrashPolicy {
  readonly home: string
  /** Paths protected as themselves only (the sidebar roots, `~/<name>`). */
  readonly keepExact: () => readonly string[]
  /** Paths protected as themselves, inside them and as an ancestor (userData, `~/.local/share/<name>`, the running app). */
  readonly keepTrees: readonly string[]
  /** Working folders of running conversations (self and ancestors are refused). */
  readonly workingFolders: () => readonly string[]
}

export interface TrashDeps {
  readonly gate: Pick<FsAccess, 'assertAllowed'>
  readonly policy: TrashPolicy
  /** `shell.trashItem` (or the smoke replacement). The only way anything leaves its place. */
  readonly trash: (path: string) => Promise<void>
}

/**
 * The entrances of an installed app that the Files tree must never move to the Trash (TODO 1394 review): the bundle the Dock remembers, which is a real copy or a symlink
 * to `versions/<version>/` (the swap in `main/update` renames it), in both application folders and under the product name and the development shell's name, plus the
 * `link` that `install.json` records. They are protected as themselves only (a symlink is compared by its own spelling, so its resolved target does not matter).
 */
export function appEntrancePaths(home: string, bundleNames: readonly string[], manifestLinks: readonly string[]): readonly string[] {
  const out = new Set<string>(manifestLinks)
  for (const name of bundleNames) {
    out.add(join(home, 'Applications', name))
    out.add(join(APPLICATIONS_DIR, name))
  }
  return [...out]
}

function fold(path: string): string {
  const folded = path.normalize('NFC').toLowerCase()
  return folded.length > 1 && folded.endsWith('/') ? folded.slice(0, -1) : folded
}

function within(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(ancestor === '/' ? '/' : `${ancestor}/`)
}

/** The spellings of `path` to compare: lexical, and with the parent folder resolved. */
function spellings(path: string): readonly string[] {
  const out = new Set<string>([fold(path)])
  try {
    out.add(fold(join(realpathSync(dirname(path)), basename(path))))
  } catch {
    // A parent that cannot be resolved: the lexical spelling alone is compared (the gate has already refused a missing entry).
  }
  return [...out]
}

/** Both spellings of a protected path (it is resolved fully when it exists: `/tmp` -> `/private/tmp`). */
function keptSpellings(path: string): readonly string[] {
  const out = new Set<string>([fold(path)])
  try {
    out.add(fold(realpathSync(path)))
  } catch {
    // Does not exist (yet): only the lexical form.
  }
  return [...out]
}

/** The reason code for refusing `path`, or null. Pure apart from `realpath` of existing folders. */
export function trashProtection(path: string, policy: TrashPolicy): 'trash-protected' | 'trash-working-folder' | null {
  const candidates = spellings(path)
  const home = keptSpellings(policy.home)
  const exact = new Set<string>()
  const add = (value: string): void => {
    for (const spelling of keptSpellings(value)) exact.add(spelling)
  }
  for (const value of policy.keepExact()) add(value)
  const libraries = home.map((h) => `${h}/library`)
  for (const candidate of candidates) {
    if (candidate === '/' || dirname(candidate) === '/') return 'trash-protected'
    const parent = fold(dirname(candidate))
    if (parent === '/volumes' || parent === '/users') return 'trash-protected'
    // The home and every ancestor of it.
    if (home.some((h) => within(h, candidate))) return 'trash-protected'
    for (const h of home) {
      if (parent !== h) continue
      const name = basename(candidate)
      if (name.startsWith('.') || PROTECTED_HOME_CHILDREN.some((standard) => fold(standard) === fold(name))) {
        return 'trash-protected'
      }
    }
    if (libraries.some((library) => candidate === library || parent === library)) return 'trash-protected'
    if (exact.has(candidate)) return 'trash-protected'
    for (const tree of policy.keepTrees) {
      for (const kept of keptSpellings(tree)) {
        if (within(candidate, kept) || within(kept, candidate)) return 'trash-protected'
      }
    }
    for (const folder of policy.workingFolders()) {
      for (const kept of keptSpellings(folder)) {
        if (within(kept, candidate)) return 'trash-working-folder'
      }
    }
  }
  return null
}

function refused(uri: string, reason: string, params?: TrashOutcome['params']): TrashOutcome {
  return { uri, ok: false, reason, ...(params === undefined ? {} : { params }) }
}

/** Moves every requested URI to the Trash, one at a time. Never throws. */
export async function trashEntries(deps: TrashDeps, uris: unknown): Promise<TrashEntriesResult> {
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > TRASH_MAX_ITEMS) {
    return { outcomes: [refused('', 'invalid-value', { field: 'uris' })] }
  }
  const requested = uris as readonly unknown[]
  // Shorter paths first, so that a folder is moved before what is inside it (the inner one is then reported as covered).
  const order = requested
    .map((value, index) => ({ value, index, length: typeof value === 'string' ? value.length : 0 }))
    .sort((a, b) => a.length - b.length || a.index - b.index)
  const outcomes: TrashOutcome[] = new Array<TrashOutcome>(requested.length)
  const moved: string[] = []
  for (const { value, index } of order) {
    if (typeof value !== 'string') {
      outcomes[index] = refused('', 'invalid-value', { field: 'uri' })
      continue
    }
    outcomes[index] = await trashOne(deps, value, moved)
  }
  return { outcomes }
}

async function trashOne(deps: TrashDeps, uri: string, moved: string[]): Promise<TrashOutcome> {
  const source = gateExisting(deps.gate, uri)
  if ('reason' in source) {
    // Something inside a folder that was moved a moment ago is gone with it: that is a success, not a failure.
    if (source.reason === 'path-not-found') {
      try {
        const gone = fold(pathFromUri(uri))
        if (moved.some((folder) => within(gone, folder))) return { uri, ok: true, reason: null }
      } catch {
        // Not a usable URI: fall through to the refusal.
      }
    }
    log.warn('fs.trash.refused', { uri, reason: source.reason })
    return refused(uri, source.reason)
  }
  const path = source.path
  const key = fold(path)
  // The entry is looked at again as the link itself (`lstat`): a symlink is moved, never its target.
  try {
    lstatSync(path)
  } catch {
    return refused(uri, 'path-not-found')
  }
  let protection: ReturnType<typeof trashProtection>
  try {
    protection = trashProtection(path, deps.policy)
  } catch (err) {
    // The table could not be built (for example a sidebar root that is not a `file:` URI): refuse, never move on a table that did not load.
    log.warn('fs.trash.policy_failed', { path, ...errorFields(err) })
    protection = 'trash-protected'
  }
  if (protection !== null) {
    log.warn('fs.trash.refused', { path, reason: protection })
    return refused(uri, protection)
  }
  try {
    await deps.trash(path)
  } catch (err) {
    log.warn('fs.trash.failed', { path, ...errorFields(err) })
    return refused(uri, 'trash-failed')
  }
  moved.push(key)
  log.info('fs.trash.done', { path, uri: pathToUri(path) })
  return { uri, ok: true, reason: null }
}
