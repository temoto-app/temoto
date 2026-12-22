/**
 * Allow-list of external storage (ARCHITECTURE.md 4.4.2 "external storage", T4).
 *
 * Under `/Volumes` is excluded from scanning, indexing and reference by default, and **only the volumes explicitly allowed**
 * here are passed to `createMacosExclusions`'s `allowedVolumes` and become includes.
 *
 * - Stored in `app_settings` at `fs.allowedVolumes` (a JSON array). No migration is cut
 *   (TODO_PLAN 0.4). Elements are `{ path, label, volumeUuid | null, addedAt }`.
 * - The match condition is "the mount path matches, and if a UUID is remembered, the UUID also matches".
 *   A different disk mounted under the same name is not allowed.
 * - The UUID is the `VolumeUUID` of `diskutil info -plist <mount>`. If it cannot be obtained, it is null and
 *   only the path match applies. The call can be injected (swapped in tests).
 * - **An effective allowance** (`effectivePaths`) is one that "is in the settings, is currently mounted (a real directory,
 *   not a symlink), and passed the UUID check". An allowed volume that is not mounted
 *   stays among the scan roots but is not walked, and `removeStale` does not delete its rows either (it is not gone, just absent).
 */
import { execFile } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { AppSettingsStore } from '../common/settings.js'
import { foldPath } from '../common/uri.js'
import { log, errorFields } from '../common/logger.js'
import { OS_TOOLS } from '../common/os/tools.js'
import { DEFAULT_VOLUMES_DIR, isVolumeMountPath } from '../common/exclusions.js'
import { FS_ALLOWED_VOLUMES, type AllowedVolume } from '../common/settings-keys.js'

/** The single source of truth for the element shape (`{ path, label, volumeUuid | null, addedAt }`) is `settings-keys.ts`. */
export type { AllowedVolume }

/**
 * The `app_settings` key. **The key string exists only in `src/common/settings-keys.ts`**
 * (TODO 85) — this is a re-export kept for compatibility with existing callers (including tests).
 */
export const SETTING_ALLOWED_VOLUMES = FS_ALLOWED_VOLUMES.key

export interface MountedVolume {
  readonly path: string
  readonly name: string
}

/** One row shown in the settings screen (main's internal shape. Converted to URIs when passed to the renderer). */
export interface VolumeState {
  readonly path: string
  readonly name: string
  readonly mounted: boolean
  readonly allowed: boolean
  /** It is allowed, but the UUID of the currently mounted disk differs (a different disk). */
  readonly uuidMismatch: boolean
}

export type UuidProbe = (mountPath: string) => Promise<string | null>

export interface VolumeRegistryOptions {
  /** For tests: replaces `/Volumes`. */
  readonly volumesDir?: string
  /** For tests: replaces `diskutil`. */
  readonly probeUuid?: UuidProbe
  /** For tests: how long a mount may take to answer (`ANSWER_LIMIT_MS`). */
  readonly answerLimitMs?: number
  /** The user's home directory. It is in scope by itself, even on an external disk, so it never counts as part of an allowed volume. */
  readonly home?: string
}

const DISKUTIL = OS_TOOLS.diskutil
const PROBE_TIMEOUT_MS = 5000
/**
 * How long the `lstat` of a mount may take before it counts as "no answer" (TODO 1458). A dead network mount never returns, and neither the
 * scan of the home directory nor a search may wait for it.
 */
const ANSWER_LIMIT_MS = 3000
/** Longest gap, in periodic checks, between two retries of a UUID check that gives no answer. */
const MAX_RETRY_ROUNDS = 32

/** What is mounted at a path: its identity, null if nothing (no real directory), or no answer (it hung, or failed for another reason than "not there"). */
type Look = string | null | typeof NO_ANSWER
const NO_ANSWER = Symbol('no answer')

/**
 * Gets the VolumeUUID from `diskutil info -plist`. There is no need to interpret the whole plist
 * (just read the one `<string>` right after the key). Failure, timeout or no match gives null.
 */
export async function probeVolumeUuidWithDiskutil(mountPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      DISKUTIL,
      ['info', '-plist', mountPath],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err !== null) {
          log.warn('fs.volume.uuid.failed', { path: mountPath, ...errorFields(err) })
          resolve(null)
          return
        }
        resolve(parseVolumeUuid(String(stdout)))
      }
    )
  })
}

/** Extracts `VolumeUUID` from plist text (a pure function, exported for tests). */
export function parseVolumeUuid(plist: string): string | null {
  const match = /<key>VolumeUUID<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)
  if (match === null) return null
  const value = match[1]?.trim() ?? ''
  return value === '' ? null : value
}

/**
 * The identity of a mounted disk, from the `lstat` of its root directory (TODO 1458). Every comparison uses this one function. The creation time is included
 * because macOS may give the next disk the same device number (and a volume root always has the same inode number). FAT and exFAT keep no
 * creation time for the root: it reads 0 every time, so the identity stays stable there and only tells what device + inode can.
 */
export function volumeIdentity(stats: { readonly dev: number; readonly ino: number; readonly birthtimeMs: number }): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeMs > 0 ? stats.birthtimeMs : 0}`
}

/** For comparing two looks at the configured volumes. */
function signatureOf(looks: ReadonlyMap<string, { readonly look: Look }>): string {
  return [...looks].map(([key, { look }]) => `${key}=${look === NO_ANSWER ? '?' : (look ?? '-')}`).join('\n')
}

/** What is mounted at a path (the root directory of a volume), or null if it is not a real directory now. */
function identityOf(path: string): string | null {
  try {
    const stats = lstatSync(path)
    return stats.isDirectory() ? volumeIdentity(stats) : null
  } catch {
    return null
  }
}

export class VolumeRegistry {
  readonly volumesDir: string
  private readonly probeUuid: UuidProbe
  private readonly home: string | null
  /** Mount paths judged effective by the latest `refresh()` (folded → original path). */
  private effective = new Map<string, string>()
  /** Those with a UUID mismatch in the latest `refresh()` (folded). */
  private mismatched = new Set<string>()
  /** What was mounted at each effective path when its UUID was checked (folded → `identityOf`, TODO 1458). */
  private identities = new Map<string, string>()
  /** The state of the configured mount paths as of the latest `refresh()` (`mountSignature`). */
  private signature: string | null = null
  /** Volumes the latest `refresh()` got no answer about, from `lstat` or from `diskutil` (folded). They may well be the right disk. */
  private unanswered = new Set<string>()
  /** Consecutive `refresh()`es in which `diskutil` gave no answer, and the periodic checks since the last one. */
  private silentRefreshes = 0
  private roundsSince = 0
  /** The `lstat` running per mount path (folded). A hung one holds a thread of the pool for good, so there is never a second one. */
  private readonly looking = new Map<string, { readonly since: number; readonly done: Promise<unknown> }>()
  private readonly answerLimitMs: number
  private closed = false
  private readonly closing: Promise<void>
  private endWaits: () => void = () => undefined
  /** Runs `refresh()` one at a time: an older one finishing last would bring back a volume revoked in the meantime (TODO 1458). */
  private refreshing: Promise<void> = Promise.resolve()

  constructor(
    private readonly settings: AppSettingsStore,
    options: VolumeRegistryOptions = {}
  ) {
    this.volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR
    this.home = options.home === undefined ? null : foldPath(options.home)
    this.probeUuid = options.probeUuid ?? probeVolumeUuidWithDiskutil
    this.answerLimitMs = options.answerLimitMs ?? ANSWER_LIMIT_MS
    this.closing = new Promise((resolve) => {
      this.endWaits = resolve
    })
  }

  /** Shutdown: every wait for a mount or for `diskutil` ends now with "no answer", and the table stays as it is. */
  close(): void {
    this.closed = true
    this.endWaits()
  }

  /**
   * The allowances in the settings (broken elements are dropped by the table's `parse`). **Only the narrowing by this `volumesDir`
   * stays here** — `isVolumeMountPath` is knowledge of the index-kernel side's runtime directory, and
   * moving it to `src/common/` (the foundation shared by both sides) would break P1's boundary (see the comment in settings-keys.ts).
   */
  configured(): readonly AllowedVolume[] {
    return this.settings
      .readTyped(FS_ALLOWED_VOLUMES)
      .filter((v) => isVolumeMountPath(v.path, this.volumesDir))
  }

  configuredPaths(): readonly string[] {
    return this.configured().map((v) => v.path)
  }

  isConfigured(path: string): boolean {
    const folded = foldPath(path)
    return this.configured().some((v) => foldPath(v.path) === folded)
  }

  /**
   * The volumes mounted now: the real directories directly under `volumesDir`. **Symlinks are excluded** (allowing
   * `/Volumes/Macintosh HD -> /` would walk `/` a second time under another path). Reads only the directory itself, whose entries carry the
   * type: an `lstat` of each mount would hold the JS thread on a dead network mount, even one that is not allowed (TODO 1458).
   */
  listMounted(): readonly MountedVolume[] {
    try {
      return readdirSync(this.volumesDir, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.') && entry.isDirectory())
        .map(({ name }) => ({ path: join(this.volumesDir, name), name }))
        .sort((a, b) => foldPath(a.name).localeCompare(foldPath(b.name)))
    } catch {
      return []
    }
  }

  /** Whether it is a mounted real directory (a symlink is not allowed). */
  isMounted(path: string): boolean {
    const folded = foldPath(path)
    return this.listMounted().some((v) => foldPath(v.path) === folded)
  }

  /**
   * Recomputes the effective allowances (at launch, on every allow / revoke, at the start of every scan, and when the periodic check sees a
   * mount change — TODO 1458). The UUID check calls `diskutil`, so it is async. With `keepKnown` (the periodic check), a disk that is still the
   * one checked before is not asked again: retrying a silent volume must not put the others at risk of a missing answer.
   */
  refresh(options: { readonly keepKnown?: boolean } = {}): Promise<void> {
    const run = this.refreshing.then(() => this.runRefresh(options.keepKnown === true))
    this.refreshing = run.catch(() => undefined)
    return run
  }

  private async runRefresh(keepKnown: boolean): Promise<void> {
    if (this.closed) return
    const looks = await this.lookAtConfigured()
    const signature = signatureOf(looks)
    const identities = new Map<string, string>()
    const effective = new Map<string, string>()
    const mismatched = new Set<string>()
    const unanswered = new Set<string>()
    let silent = false
    for (const entry of this.configured()) {
      const key = foldPath(entry.path)
      const { path, look } = looks.get(key) ?? { path: entry.path, look: null }
      if (look === NO_ANSWER) {
        unanswered.add(key)
        log.warn('fs.volume.no-answer', { path })
        continue
      }
      if (look === null) continue
      if (entry.volumeUuid !== null && !(keepKnown && this.identities.get(key) === look)) {
        // One retry: a `diskutil` that timed out would otherwise shut the volume out until the next check.
        const uuid = (await this.probe(path)) ?? (await this.probe(path))
        if (this.closed) return
        if (uuid === null) {
          unanswered.add(key)
          silent = true
        }
        if (uuid === null || foldPath(uuid) !== foldPath(entry.volumeUuid)) {
          mismatched.add(key)
          log.warn('fs.volume.uuid.mismatch', { path, answered: uuid !== null })
          continue
        }
        // Swapped while `diskutil` was answering: the UUID may be the previous disk's. Checked again next time.
        if ((await this.look(path)) !== look) {
          unanswered.add(key)
          silent = true
          continue
        }
      }
      effective.set(key, path)
      identities.set(key, look)
    }
    if (this.closed) return
    this.effective = effective
    this.mismatched = mismatched
    this.identities = identities
    this.unanswered = unanswered
    this.signature = signature
    this.silentRefreshes = silent ? this.silentRefreshes + 1 : 0
    this.roundsSince = 0
  }

  /** A check that throws (the process could not be started) is "no answer": the previous table must not stay in force (TODO 1458). */
  private async probe(path: string): Promise<string | null> {
    if (this.closed) return null
    try {
      return await Promise.race([this.probeUuid(path), this.closing.then(() => null)])
    } catch (err) {
      log.warn('fs.volume.uuid.failed', { path, ...errorFields(err) })
      return null
    }
  }

  /**
   * Whether a `refresh()` is due (the periodic check, TODO 1458): the mounts of the configured volumes look different from the latest one, or
   * `diskutil` gave no answer then (retried after 1, 2, 4 … rounds). No `diskutil` here. A false difference only costs a `refresh()`.
   */
  async mountsChanged(): Promise<boolean> {
    const signature = signatureOf(await this.lookAtConfigured())
    if (this.closed) return false
    if (signature !== this.signature) return true
    if (this.silentRefreshes === 0) return false
    this.roundsSince += 1
    return this.roundsSince >= Math.min(2 ** (this.silentRefreshes - 1), MAX_RETRY_ROUNDS)
  }

  /** What is mounted at every configured path (folded → the path as mounted, and the look). All at once, so silent mounts cost one limit together. */
  private async lookAtConfigured(): Promise<ReadonlyMap<string, { readonly path: string; readonly look: Look }>> {
    const mounted = new Map(this.listMounted().map((v) => [foldPath(v.path), v.path]))
    return new Map(
      await Promise.all(
        this.configured().map(async (entry) => {
          const key = foldPath(entry.path)
          const path = mounted.get(key)
          return [key, { path: path ?? entry.path, look: path === undefined ? null : await this.look(path) }] as const
        })
      )
    )
  }

  /**
   * What is mounted at `path` now, read after this call, within `answerLimitMs`. While an earlier `lstat` of the same path has not returned, no
   * other is started: it is waited for up to its own limit, so after the first time a dead mount costs nothing.
   */
  private async look(path: string): Promise<Look> {
    const key = foldPath(path)
    for (let earlier = this.looking.get(key); earlier !== undefined; earlier = this.looking.get(key)) {
      if (!(await this.answers(earlier.done, earlier.since))) return NO_ANSWER
    }
    if (this.closed) return NO_ANSWER
    let result: Look = NO_ANSWER
    const done = lstat(path)
      .then(
        (stats) => {
          result = stats.isDirectory() ? volumeIdentity(stats) : null
        },
        (err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT' || err.code === 'ENOTDIR') result = null
        }
      )
      .finally(() => this.looking.delete(key))
    const since = Date.now()
    this.looking.set(key, { since, done })
    await this.answers(done, since)
    return result
  }

  /** Waits for `done`, up to the limit counted from `since`. False if it did not finish by then (or at shutdown). */
  private async answers(done: Promise<unknown>, since: number): Promise<boolean> {
    const left = since + this.answerLimitMs - Date.now()
    if (left <= 0 || this.closed) return false
    let timer: NodeJS.Timeout | undefined
    const limit = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), left)
    })
    try {
      return await Promise.race([done.then(() => true), limit, this.closing.then(() => false)])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Whether the volume at `path` could not be judged: it may be the right disk, so a scan that skipped it has not dealt with it. */
  isUnanswered(path: string): boolean {
    const key = foldPath(path)
    return this.unanswered.has(key) || this.isOverdue(key)
  }

  /** Whether an `lstat` of this mount has been running for longer than the limit. */
  private isOverdue(key: string): boolean {
    const running = this.looking.get(key)
    return running !== undefined && Date.now() - running.since >= this.answerLimitMs
  }

  /**
   * Whether the disk whose UUID was checked is still the one mounted at `path` (TODO 1458). False for a volume that is not effective, has been
   * ejected, or was swapped for another one since the latest `refresh()`. Synchronous, for the places that must decide and write in one stretch;
   * everything else uses `isPresentNow`. It does not touch a mount that is not effective or that is known not to answer.
   */
  isPresent(path: string): boolean {
    const key = foldPath(path)
    const known = this.identities.get(key)
    return known !== undefined && !this.isOverdue(key) && identityOf(path) === known
  }

  /** `isPresent` without holding the JS thread. No answer counts as not present. */
  async isPresentNow(path: string): Promise<boolean> {
    return this.stillMounted(path, this.identities.get(foldPath(path)))
  }

  private async stillMounted(path: string, identity: string | undefined): Promise<boolean> {
    return identity !== undefined && (await this.look(path)) === identity && this.identities.get(foldPath(path)) === identity
  }

  /** The configured volume `path` lies in (its mount path), or null. */
  private volumeOf(path: string): string | null {
    const folded = foldPath(path)
    if (!folded.startsWith(`${foldPath(this.volumesDir)}/`)) return null
    if (this.home !== null && (folded === this.home || folded.startsWith(`${this.home}/`))) return null
    const volume = this.configured().find((v) => {
      const mount = foldPath(v.path)
      return folded === mount || folded.startsWith(`${mount}/`)
    })
    return volume?.path ?? null
  }

  /** Whether `path` lies in an allowed volume that is not there now (TODO 1458). Its rows are "absent", not "gone". */
  isAbsentPath(path: string): boolean {
    const volume = this.volumeOf(path)
    return volume !== null && !this.isPresent(volume)
  }

  /** `isAbsentPath` without holding the JS thread. */
  async isAbsentNow(path: string): Promise<boolean> {
    const volume = this.volumeOf(path)
    return volume !== null && !(await this.isPresentNow(volume))
  }

  /** The configured volumes that are not there now. */
  async absentVolumes(): Promise<readonly string[]> {
    const paths = this.configuredPaths()
    const present = await Promise.all(paths.map((path) => this.isPresentNow(path)))
    return paths.filter((_, i) => present[i] !== true)
  }

  /**
   * For reading `path` across awaits (TODO 1458): remembers the checked disk, and the returned function tells whether what was read before calling it
   * may not be that disk's (ejected, swapped, revoked, silent, or not there from the start). Always false outside the allowed volumes.
   */
  watchPresence(path: string): () => Promise<boolean> {
    const volume = this.volumeOf(path)
    if (volume === null) return async () => false
    const identity = this.identities.get(foldPath(volume))
    return async () => !(await this.stillMounted(volume, identity))
  }

  /** Allowed volumes that were effective at the latest `refresh()`. Empty before `refresh()` (the safe side). */
  effectivePaths(): readonly string[] {
    return [...this.effective.values()]
  }

  isEffective(path: string): boolean {
    return this.effective.has(foldPath(path))
  }

  /** For the settings screen: the union of mounted and configured. */
  states(): readonly VolumeState[] {
    const mounted = this.listMounted()
    const configured = this.configured()
    const seen = new Set<string>()
    const out: VolumeState[] = []
    for (const v of mounted) {
      const key = foldPath(v.path)
      seen.add(key)
      const allowed = configured.some((c) => foldPath(c.path) === key)
      out.push({
        path: v.path,
        name: v.name,
        mounted: true,
        allowed,
        uuidMismatch: allowed && this.mismatched.has(key)
      })
    }
    for (const c of configured) {
      const key = foldPath(c.path)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ path: c.path, name: c.label, mounted: false, allowed: true, uuidMismatch: false })
    }
    return out
  }

  /**
   * Allows a volume. **Accepts only a mounted real directory** (to obtain the UUID on the spot).
   * If already allowed, it fetches the UUID again and overwrites.
   */
  async allow(path: string): Promise<AllowedVolume> {
    if (!isVolumeMountPath(path, this.volumesDir)) throw new Error('not-a-volume')
    if (!this.isMounted(path)) throw new Error('not-mounted')
    const volumeUuid = await this.probeUuid(path)
    const entry: AllowedVolume = {
      path,
      label: basename(path),
      volumeUuid,
      addedAt: Date.now()
    }
    const rest = this.configured().filter((v) => foldPath(v.path) !== foldPath(path))
    this.settings.writeTyped(FS_ALLOWED_VOLUMES, [...rest, entry])
    log.info('fs.volume.allowed', { path, hasUuid: volumeUuid !== null })
    await this.refresh()
    return entry
  }

  /** Revokes. false if it is not in the settings. */
  async disallow(path: string): Promise<boolean> {
    const before = this.configured()
    const rest = before.filter((v) => foldPath(v.path) !== foldPath(path))
    if (rest.length === before.length) return false
    this.settings.writeTyped(FS_ALLOWED_VOLUMES, rest)
    log.info('fs.volume.disallowed', { path })
    await this.refresh()
    return true
  }
}
