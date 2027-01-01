/**
 * FsAccess - the "file entry point" that remained on the main side (P1, ARCHITECTURE.md chapter 3 / 4.4).
 *
 * In P1, scanning, the index, listing and file-name search moved to the index process. What remains in main is
 * **only the work that does not read a single byte of the DB**:
 *
 * ```
 * assertAllowed   the only choke point that validates a URI from the renderer (12.3)
 * stat            metadata for one item (looks at the file system, not the index)
 * roots           the sidebar roots
 * defaultReferenceDirs / isReferenceable   a thread's default reference ranges (4.4)
 * ```
 *
 * **The viewer's save (`writeTextFile`) was removed in the 2026-10-01 review** - it had no production caller
 * (saving has been `ViewerBroker.write` since Phase 4 = Broker permission + realpath + O_NOFOLLOW + audit), and
 * this was a weak entry point that wrote to a logical path without O_NOFOLLOW. The save checks are in the
 * "ViewerBroker.write" section of `test/capability-resource.test.ts`.
 *
 * **`readResource` was removed in item 160 (2026-09-28)**. It had no production caller (in review D-5
 * `protocol.ts` stopped reading the body, and the viewer's reading moved to `ViewerBroker.read` = via the Broker),
 * and only `test/fsservice.test.ts` called it directly. The same checks
 * (text / binary detection, refusing OS areas and excluded paths) are already in `test/capability-resource.test.ts`
 * (the C-2 section, text/binary detection) and `test/capability-fs.test.ts` (refusing excluded paths; `resolvePath`
 * / `classify` are the same pure functions shared with `assertAllowed`).
 *
 * It is also **the only holder of the exclusion rules on the main side** (3.5). The Broker / ViewerBroker read
 * `exclusionRules` through a getter each time, so when the allowed volumes change it takes effect on
 * all 3 paths (the app itself / the Broker / the viewer) at once. The rules are built from the **same pure function** as in the index process,
 * `createMacosExclusions(home, { allowedVolumes })`, and from the index process only
 * the material (`allowedVolumes`) arrives via `ntf rules` - no copy of the rules is passed.
 *
 * This is a move from the old `FsService`, so the decisions and the return shapes are unchanged.
 * Only two things changed:
 *  - `stat` looks at `lstat`, not the index (main does not read the index tables).
 *  - `defaultReferenceDirs` reads directly under the home with `readdir` (same reason).
 *    Both are a few dozen entries and give the same answer whether or not a scan has run.
 */
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { FOLDER_SHORTCUTS, type FileEntry, type FolderShortcut } from '@shared/types.js'
import { foldPath, isSameOrUnderPath, pathToUri } from '../../common/uri.js'
import { APPLICATIONS_DIR, CLOUD_STORAGE_REL, ICLOUD_DRIVE_REL, SYSTEM_VOLUMES_DIR } from '../../common/os/macos-paths.js'
import { log, errorFields } from '../../common/logger.js'
import { PathDenied, pathDenialCode, pathFromUri, resolvePath, type PathAccess } from '../../common/fs-policy.js'
import { reasonError, type ReasonCode } from '@shared/reason.js'
import { forbiddenPlaceOf, safeRealPath, safeRealPathSync } from './safe-real-path.js'
import { classifyAccessOnDisk, classifyOnDisk, classifyReferenceOnDisk } from '../../common/project-marker.js'
import {
  DEFAULT_VOLUMES_DIR,
  TCC_REASON,
  classifyAccess,
  createMacosExclusions,
  everydayPath,
  isAutofsPath,
  isVolumeMountPath,
  type ExclusionRules
} from '../../common/exclusions.js'

/**
 * Where the shortcuts at the top of the Files tree live (TODO 520). `~/` is relative to the home, anything else is an absolute path.
 * The order is `FOLDER_SHORTCUTS`. `/Applications` is outside the exclusions (4.4.2 `user-installed`),
 * and the Trash is an exception that stays excluded (temporary area) but can be viewed (`READ_ONLY_DIRS` in `exclusions.ts`).
 */
const SHORTCUT_PATHS: Readonly<Record<FolderShortcut, string>> = {
  downloads: '~/Downloads',
  desktop: '~/Desktop',
  applications: APPLICATIONS_DIR,
  movies: '~/Movies',
  documents: '~/Documents',
  trash: '~/.Trash',
  // TODO 561: not indexed but can be opened (`OPENABLE_DIRS` in `exclusions.ts`). A symlink to `/private/tmp`.
  tmp: '/tmp'
}

/** Cap when reading directly under the home. Do not collect reference-range candidates without limit. */
const MAX_HOME_ENTRIES = 5000

/**
 * How many links `assertNoForbiddenStep` walks (TODO 1475). `resolvePath` calls `realpath` for the folder and again for the last name, and each follows
 * up to 32 links, so the walk must reach past 64 or a long chain would be followed by `realpath` beyond what was judged.
 */
const MAX_GATE_HOPS = 128

/** How long `allowedInTime` waits for the places on the way. */
const ANSWER_TIMEOUT_MS = 500

export interface AllowedInTime {
  /** The logical path, as `assertAllowed` returns it. */
  readonly path: string
  /** What is at the end of the way, links followed. */
  readonly kind: 'file' | 'directory' | 'missing'
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return ''
  return name.slice(dot + 1).toLowerCase()
}

/** The folders covered by both lists: for each pair where one contains the other, the inner one. Sorted, no duplicates. */
function intersectFolders(a: readonly string[], b: readonly string[]): readonly string[] {
  const out = new Map<string, string>()
  for (const x of a) {
    for (const y of b) {
      const inner = isSameOrUnderPath(x, y) ? x : isSameOrUnderPath(y, x) ? y : null
      if (inner !== null && !out.has(foldPath(inner))) out.set(foldPath(inner), inner)
    }
  }
  return [...out.values()].sort()
}

export class FsAccess {
  private rules: ExclusionRules
  private allowedVolumes: readonly string[] = []
  private volumesDir: string = DEFAULT_VOLUMES_DIR
  private configuredVolumes: () => readonly string[] = () => []
  /** TODO 1491: whether `rebuildRules` was ever called. Never goes back: a restarted index process sends new rules, and the old ones hold until then. */
  private received = false
  private readonly rulesWaiters = new Set<() => void>()

  constructor(
    private readonly home: string = homedir(),
    /** Explicit scan roots (a named profile's `roots`, TODO 1574, and tests). If null, the whole PC. */
    private readonly explicitRoots: readonly string[] | null = null,
    /** Where the "Applications" shortcut points (for tests, TODO 520). */
    private readonly applicationsDir: string = APPLICATIONS_DIR,
    /** Where the `/tmp` shortcut points (for tests, TODO 561). */
    private readonly tmpDir: string = '/tmp'
  ) {
    // Right after launch the allowed volumes are empty = every volume is excluded. Rebuilt when the index process's
    // `ntf rules` arrives. Start from the safe side (4.4.2).
    this.rules = this.buildRules()
  }

  private buildRules(): ExclusionRules {
    return createMacosExclusions(this.home, {
      allowedVolumes: this.allowedVolumes,
      volumesDir: this.volumesDir
    })
  }

  /**
   * Rebuilds the rules from the allowed volumes that came from the index process (3.5).
   * **Same input + same pure function**, so the rules of the two processes match structurally.
   */
  rebuildRules(allowedVolumes: readonly string[], volumesDir: string): void {
    this.allowedVolumes = [...allowedVolumes]
    this.volumesDir = volumesDir
    this.rules = this.buildRules()
    this.received = true
    for (const done of [...this.rulesWaiters]) done()
  }

  /**
   * TODO 1491: whether the index process has told which allowed volumes are really there (mounted, UUID checked). Until then every volume is refused as
   * `volume-unchecked`; after it, `volume-away` means what it says. That something exists at the path is no proof of either: another disk may bear the name.
   */
  get rulesReceived(): boolean {
    return this.received
  }

  /** Resolves when the first rules arrive, after `timeoutMs`, or when `signal` aborts, whichever is first. The caller asks the gate again: this grants nothing. */
  whenRulesReceived(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.received || signal?.aborted === true) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.rulesWaiters.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      this.rulesWaiters.add(done)
      signal?.addEventListener('abort', done)
    })
  }

  /**
   * TODO 1491: the volumes the user allowed, whether or not they are mounted (`rebuildRules` gets only those mounted and checked). Read at a refusal
   * only, to tell "not connected now" from "not allowed". It never lets anything through.
   */
  setConfiguredVolumes(read: () => readonly string[]): void {
    this.configuredVolumes = read
  }

  /** The Broker / ViewerBroker read this each time (the scope in `index.ts` wraps it in a getter). */
  get exclusionRules(): ExclusionRules {
    return this.rules
  }

  /**
   * TODO 1433 review R1: a string-only "never touch" test for the walk of `safeRealPath`: a volume that is not allowed and the cloud provider folder.
   * Reads the current rules each call, so an allowed volume passes.
   */
  forbiddenPlace(path: string): boolean {
    return forbiddenPlaceOf({ rules: () => this.rules, volumesDir: () => this.volumesDir, home: this.home })(path)
  }

  /**
   * TODO 1475: the judgement `assertAllowed` makes of each step of a link walk, for an entry that has to walk by itself (an image in a temporary
   * folder, what a repository points at): wider than `forbiddenPlace` (TCC places, other homes, autofs), and by string.
   */
  refusedPlace(step: string): boolean {
    return this.isRefusedPlace(step, 'read')
  }

  /** Where external volumes are mounted (`/Volumes`). TODO 1393: the hover detail never touches anything under it. */
  get volumesPath(): string {
    return this.volumesDir
  }

  get homePath(): string {
    return this.home
  }

  get homeUri(): string {
    return pathToUri(this.home)
  }

  /**
   * The sidebar roots. First, shortcuts to macOS's standard folders (TODO 520, marked with `shortcut`,
   * ones that do not exist are not shown), then the home, then `/` as the entrance to the whole PC (the index now covers the whole PC, so
   * make it reachable from the list too - 12.7). A shortcut appears twice with the same folder inside `~/` (owner decision).
   * When the scan roots are given explicitly (a named profile, tests), only those are shown, without shortcuts.
   */
  roots(): readonly FileEntry[] {
    return this.rootEntries(this.explicitRoots)
  }

  /** The roots that must not be moved to the Trash: the ones shown, and the ones a named profile hides (TODO 1574). */
  protectedRoots(): readonly FileEntry[] {
    return this.explicitRoots === null ? this.roots() : [...this.roots(), ...this.rootEntries(null)]
  }

  private rootEntries(explicit: readonly string[] | null): readonly FileEntry[] {
    const entries: FileEntry[] = explicit === null ? this.shortcutRoots() : []
    for (const path of explicit ?? [this.home, '/']) {
      entries.push({
        uri: pathToUri(path),
        parentUri: null,
        name: path === '/' ? '/' : basename(path),
        isDirectory: true,
        size: 0,
        mtimeMs: 0,
        ext: ''
      })
    }
    return entries
  }

  /**
   * The shortcut roots (TODO 520). Only directories that really exist (symlinks are not followed - a shortcut whose contents point elsewhere is
   * not shown). The list's gate is applied as read (`'read'`), so the excluded Trash is also put through the same check here, and
   * shortcuts that cannot be opened are not listed.
   */
  private shortcutRoots(): FileEntry[] {
    const entries: FileEntry[] = []
    for (const kind of FOLDER_SHORTCUTS) {
      const raw = SHORTCUT_PATHS[kind]
      const path =
        kind === 'applications'
          ? this.applicationsDir
          : kind === 'tmp'
            ? this.tmpDir
            : raw.startsWith('~/')
              ? resolve(this.home, raw.slice(2))
              : raw
      let real = path
      try {
        // `/tmp` is a symlink the OS places to `/private/tmp`, so follow it (TODO 561). The URI stays `/tmp` -
        // so that revealing an answer's link (`/tmp/…`) hits the shortcut side. Other shortcuts are not followed.
        const stats = kind === 'tmp' ? statSync(path) : lstatSync(path)
        if (!stats.isDirectory()) continue
        // TODO 1470: tell the tree the other spelling, so a link to `/private/tmp/…` is shown under this root too.
        if (kind === 'tmp') real = realpathSync(path)
      } catch {
        continue
      }
      if (classifyAccessOnDisk(path, basename(path), true, this.rules, 'read').excluded) continue
      entries.push({
        uri: pathToUri(path),
        parentUri: null,
        name: basename(path),
        isDirectory: true,
        size: 0,
        mtimeMs: 0,
        ext: '',
        shortcut: kind,
        ...(real === path ? {} : { realUri: pathToUri(real) })
      })
    }
    return entries
  }

  /**
   * A thread's default reference ranges (ARCHITECTURE.md 4.4 table "user area under the home").
   *
   * **Putting something here is equivalent to "letting it be read in full without approval"** (spike 9d).
   * Even after the index was widened to the whole PC, the default of `--add-dir` stays under the home (12.7).
   *
   * Since P1 this looks at a `readdir` directly under the home rather than the index. It is a few dozen entries of
   * synchronous reading, and simpler for no longer depending on whether the scan has reached it.
   *
   * TODO 1352: this stays the full scope that is recorded on the thread. During the protected-folder deferral the launch leaves the deferred
   * places out of what it passes (`TccDeferralGate.launchDirs`, `./tcc-deferral.ts`), so a thread made in the first 3 days gets them back later.
   *
   * TODO 1574: with explicit roots, only the part of that scope inside them (never wider: a root outside it, such as `/`, adds nothing).
   */
  defaultReferenceDirs(): readonly string[] {
    const dirs: string[] = []
    try {
      let seen = 0
      for (const entry of readdirSync(this.home, { withFileTypes: true })) {
        if (seen >= MAX_HOME_ENTRIES) break
        seen += 1
        // Dot directories are not passed by default. We do not want the places where settings and credentials gather
        // to be on the "readable without approval" side.
        if (entry.name.startsWith('.')) continue
        const full = resolve(this.home, entry.name)
        // A symlink is not followed even if its target is a real directory (the range would become unreadable).
        if (!entry.isDirectory()) continue
        if (classifyOnDisk(full, entry.name, true, this.rules).excluded) continue
        dirs.push(full)
      }
    } catch (err) {
      log.warn('fs.referenceDirs.failed', errorFields(err))
    }
    // 4.4.2: iCloud Drive is the real home of user documents, so include it.
    const iCloud = resolve(this.home, ICLOUD_DRIVE_REL)
    try {
      if (statSync(iCloud).isDirectory()) dirs.push(iCloud)
    } catch {
      // It does not exist in an environment where it is unused.
    }
    dirs.sort()
    return this.explicitRoots === null ? dirs : intersectFolders(dirs, this.explicitRoots)
  }

  /**
   * Whether a directory may be used as a reference range (handling of files dropped by drag and drop, 4.5).
   * A path that hits the exclusion list is not put into the reference ranges even if the user approves. But `/tmp` can be added
   * (TODO 584, `referenceableDirs` of `classifyReference`). It is not put into the default reference ranges (`classify` above).
   */
  isReferenceable(path: string): boolean {
    return !classifyReferenceOnDisk(path, basename(path), true, this.rules).excluded
  }

  /**
   * Whether a file may be shown in the viewer **for reading** (item 254). Used by the thread's ViewerPane memory
   * (item 63, `setViewerState`). Unlike `isReferenceable`, the read exception
   * (`readOnlyIncludes` = the auto memory `.md`) applies. It is not used for reference ranges (`--add-dir`).
   */
  isViewable(path: string): boolean {
    return !classifyAccess(path, basename(path), false, this.rules, 'read').excluded
  }

  /**
   * The only choke point that validates a URI from the renderer (12.3).
   *
   * The decision is "it is an absolute path" and "it does not hit the exclusion list" (in Phase 3 the
   * "inside the scan roots" precondition was removed). The canonical path (realpath) is also re-checked,
   * so a symlink placed inside the allowed range that points outside it is refused (Phase 4).
   * It shares **the same single implementation** (`common/fs-policy.ts`) with `CapabilityBroker.fs`.
   *
   * The return value is the **logical path** (not the canonical one), because the list and the tree
   * must show the path the user walked. The paths that actually open it (the protocol handler / Broker /
   * `ViewerBroker`) use canonical and O_NOFOLLOW.
   *
   * TODO 1475: `resolvePath` follows links with `realpath`, so what it would refuse because of the place is refused before it, by string
   * (`assertNoForbiddenStep`): a stopped network volume must not hang main, and a TCC place must not raise a dialog.
   */
  assertAllowed(uri: string, asDirectory: boolean, access: PathAccess = 'write'): string {
    const path = pathFromUri(uri)
    // The default of `access` is no exceptions (`'write'`). Only read-only callers (resolving links and validating selection ranges,
    // item 254) pass `'read'`, which lets the auto memory `.md` through (the exception in 4.4.1).
    if (path !== '/' && classifyAccess(path, basename(path), asDirectory, this.rules, access).excluded) {
      throw new PathDenied(this.awayReason(path, asDirectory, access) ?? 'excluded')
    }
    this.assertNoForbiddenStep(path, access)
    resolvePath(path, { rules: this.rules }, asDirectory, access)
    return path
  }

  /**
   * Walks the path link by link and refuses it at the first step into a place that is not to be touched, before touching that step (TODO 1475, the
   * same walk as the Broker's `assertHostWalk`). The path as it is written has passed the rules already, so only a link leads there: the reason is
   * `symlink-escape`, as `resolvePath` says. Everything else is left to `resolvePath`: a gone file (a stranded draft must pass), a loop, any errno.
   */
  private assertNoForbiddenStep(path: string, access: PathAccess): void {
    let refused: string | null = null
    try {
      safeRealPathSync(
        path,
        (step) => {
          if (this.isRefusedPlace(step, access)) refused = step
          return refused !== null
        },
        MAX_GATE_HOPS
      )
    } catch {
      return
    }
    if (refused === null) return
    // `debug`: the callers log their refusals, and some of them ask again and again (the git summary of a folder).
    log.debug('fs.access.forbidden-place', { path })
    throw new PathDenied(this.awayReason(refused, true, access) ?? 'symlink-escape')
  }

  /**
   * Whether a refused path is refused only because the volume it lies on is not there: with every volume the user allowed taken as mounted, the
   * same rules would let it through (TODO 1491). By string only, like the refusal itself: nothing on the volume is touched.
   */
  private isOnAwayVolume(path: string, asDirectory: boolean, access: PathAccess): boolean {
    const place = everydayPath(path)
    if (!isSameOrUnderPath(place, this.volumesDir)) return false
    const allowedVolumes = this.configuredVolumes().filter((volume) => isVolumeMountPath(volume, this.volumesDir))
    if (!allowedVolumes.some((volume) => isSameOrUnderPath(place, volume))) return false
    const rules = createMacosExclusions(this.home, { allowedVolumes, volumesDir: this.volumesDir })
    return !classifyAccess(path, basename(path), asDirectory, rules, access).excluded
  }

  /** Which of the two it is, for a path `isOnAwayVolume` says yes to. null = refused for another reason. */
  private awayReason(path: string, asDirectory: boolean, access: PathAccess): 'volume-away' | 'volume-unchecked' | null {
    if (!this.isOnAwayVolume(path, asDirectory, access)) return null
    return this.rulesReceived ? 'volume-away' : 'volume-unchecked'
  }

  /**
   * The check of a working folder that is only being **saved** (a trigger's rule, a scheduled job, a Teammate; TODO 1491): a folder on an allowed
   * volume that is not connected may be kept, everything else is refused as ever. Whoever starts a conversation there asks again
   * (`workingFolderProblem` / `assertAllowed`): what lies behind the volume cannot be judged now. Throws the reason code.
   */
  assertSavableFolder(uri: string): void {
    try {
      this.assertAllowed(uri, true)
    } catch (err) {
      if (!(err instanceof PathDenied)) throw err
      if (err.reason !== 'volume-away' && err.reason !== 'volume-unchecked') throw reasonError(pathDenialCode(err.reason))
    }
  }

  /** Why a conversation cannot start in this folder now (null = it can). The gate first, then whether the folder is there. */
  workingFolderProblem(path: string): ReasonCode | null {
    try {
      this.assertAllowed(pathToUri(path), true)
    } catch (err) {
      if (!(err instanceof PathDenied)) throw err
      return pathDenialCode(err.reason)
    }
    try {
      return statSync(path).isDirectory() ? null : 'cwd-not-directory'
    } catch {
      return 'cwd-not-found'
    }
  }

  /** Places with a question that is late and has not come back (`allowedInTime`). */
  private readonly silent = new Set<string>()

  /** The part of a path that stops answering as a whole: a volume, otherwise the first two folders. */
  private placeOf(path: string): string {
    const depth = isSameOrUnderPath(path, this.volumesDir) ? this.volumesDir.split('/').length + 1 : 3
    return path.split('/').slice(0, depth).join('/')
  }

  /**
   * `assertAllowed` for a caller that checks paths nobody is waiting for: the lists of the start screen and the git summary (TODO 1485).
   * `assertAllowed` touches the disk synchronously, so a volume that is allowed but does not answer would stop main. Here every place on the
   * way must answer an asynchronous walk first, which refuses a step by the same judgement before it is touched. Null if refused or late.
   *
   * A place that is late is not asked again until the question comes back: each one holds one of the few threads all file access shares.
   * It is the place the walk had reached, which behind a link is another one than the path says.
   */
  async allowedInTime(uri: string, asDirectory: boolean, access: PathAccess = 'write', timeoutMs: number = ANSWER_TIMEOUT_MS): Promise<AllowedInTime | null> {
    try {
      const path = pathFromUri(uri)
      if (path !== '/' && classifyAccess(path, basename(path), asDirectory, this.rules, access).excluded) return null
      const kind = await this.kindInTime(path, access, timeoutMs)
      return kind === null ? null : { path: this.assertAllowed(uri, asDirectory, access), kind }
    } catch {
      return null
    }
  }

  private kindInTime(path: string, access: PathAccess, timeoutMs: number): Promise<AllowedInTime['kind'] | null> {
    let asking = ''
    let gaveUpOn: string | null = null
    const found = safeRealPath(path, (step) => {
      asking = this.placeOf(step)
      return this.isRefusedPlace(step, access) || this.silent.has(asking)
    })
      .then(async (real) => (real === null ? null : (await lstat(real)).isDirectory() ? 'directory' : 'file'))
      .catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'missing' : null))
      .finally(() => (gaveUpOn === null ? undefined : this.silent.delete(gaveUpOn)))
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        gaveUpOn = asking
        this.silent.add(gaveUpOn)
        resolve(null)
      }, timeoutMs)
    })
    return Promise.race([found, late]).finally(() => clearTimeout(timer))
  }

  /**
   * Whether a step of the walk lies in a place that is never touched **and** whose string `resolvePath` refuses for this `access`:
   * `forbiddenPlace`, the TCC places, another user's home, the autofs mounts, and their second name under `/System/Volumes`.
   * A link that comes back out of such a place into an allowed one is refused too: where it leads cannot be known without touching it
   * (except through a link that lies in the volumes folder itself, `isUnderVolumesLink`).
   *
   * Three things `forbiddenPlace` alone would stop go on, because they passed before:
   * - a folder on an allowed volume that is excluded by its name only (`node_modules`): only the last name of a path is judged by name (TODO 1324).
   *   Hence the empty name, and only the `external-volume` reason (or the cloud folder) under the volumes folder;
   * - the folders above a home that itself lies on a volume;
   * - a cloud file that is only handed to an outside app (`'handoff'`).
   */
  private isRefusedPlace(step: string, access: PathAccess): boolean {
    const place = everydayPath(step)
    if (isSameOrUnderPath(this.home, step) || isSameOrUnderPath(this.home, place)) return false
    const { excluded, reason } = classifyAccess(step, '', true, this.rules, access)
    if (!excluded) return false
    if (reason === TCC_REASON || reason === 'other-users') return true
    if (reason === 'system') return isAutofsPath(step) || isSameOrUnderPath(step, SYSTEM_VOLUMES_DIR)
    if (!this.forbiddenPlace(place)) return false
    if (reason === 'external-volume') return !this.isUnderVolumesLink(place)
    return isSameOrUnderPath(place, join(this.home, CLOUD_STORAGE_REL))
  }

  /**
   * Whether the entry of the volumes folder that `step` starts with is a symlink, not a mount: `/Volumes/Macintosh HD` is a link to `/`. The link
   * itself lies on the startup disk, so the walk may read it and judges where it leads. The kind comes from the listing of the volumes folder
   * (the entry type): an `lstat` of the entry would already ask the mounted volume.
   */
  private isUnderVolumesLink(step: string): boolean {
    const entry = foldPath(step).slice(foldPath(this.volumesDir).length + 1).split('/')[0]
    try {
      return readdirSync(this.volumesDir, { withFileTypes: true }).some((item) => item.isSymbolicLink() && foldPath(item.name) === entry)
    } catch {
      return false
    }
  }

  /** Metadata for one item. Looks at the file system, not the index (main does not read the index tables). */
  stat(uri: string): FileEntry | null {
    const path = this.assertAllowed(uri, true)
    let stats
    try {
      stats = lstatSync(path)
    } catch {
      return null
    }
    const isDirectory = stats.isDirectory()
    const parent = path === '/' ? null : dirname(path)
    return {
      uri: pathToUri(path),
      parentUri: parent === null ? null : pathToUri(parent),
      name: path === '/' ? '/' : basename(path),
      isDirectory,
      size: isDirectory ? 0 : stats.size,
      mtimeMs: stats.mtimeMs,
      ext: isDirectory ? '' : extensionOf(basename(path))
    }
  }
}
