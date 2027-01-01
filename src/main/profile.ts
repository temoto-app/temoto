/**
 * Named profiles (TODO 1574, ARCHITECTURE 3.1 "named profiles"). `--profile=<name>` starts the app on its own userData
 * (`<appData>/<data name>-profiles/<name>/`), with its own DB, windows and index, beside the everyday instance.
 *
 * - **A wrong `--profile` never falls back to the default profile**: the launch is refused. Someone who asked for a separate place must not
 *   end up typing into the everyday one.
 * - Only the command line decides the profile. No environment variable, URL or value from the renderer takes part.
 * - To the rest of main a named profile is "not the default userData" (`isDefaultUserDataPath`), like a `--user-data-dir` copy: no auto-update,
 *   login item, `~/<name>/help` and so on. Only what the renderer shows differs (`instanceMarks`).
 * - A profile separates the index and what the lists show. It is not a trust boundary (ARCHITECTURE 3.1).
 *
 * Does not import electron: `index.ts` passes the values in.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { ProfileBadge } from '@shared/types.js'
import { DEFAULT_VOLUMES_DIR, isAutofsPath } from '../common/exclusions.js'
import { openNoFollowSync } from '../common/os/open-flags.js'
import { foldPath, isSameOrUnderPath } from '../common/uri.js'

/** What a profile may be called. It becomes a folder name, so no separator, no dot and no leading dash. */
export const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

/** The settings file inside the profile's folder. Read before the DB is open, so it is not in the DB. */
export const PROFILE_FILE = 'profile.json'

/** Longer than any sensible list of folders. */
export const PROFILE_FILE_MAX_BYTES = 64 * 1024

export type ProfileRefusal = 'invalid-name' | 'repeated' | 'with-user-data-dir'

export type ProfileArg =
  | { readonly kind: 'none' }
  | { readonly kind: 'named'; readonly name: string }
  | { readonly kind: 'refused'; readonly reason: ProfileRefusal }

/**
 * Reads `--profile=<name>` from the arguments after the executable. Every near miss (`--profile work`, `-profile=work`, `--Profile=work`,
 * an empty or malformed name, two of them) is refused instead of ignored. Nothing after a bare `--` is read, as for the other switches.
 */
export function parseProfileArg(argv: readonly string[]): ProfileArg {
  const found: string[] = []
  let userDataDir = false
  for (const arg of argv) {
    if (arg === '--') break
    if (/^--?user-data-dir(=|$)/i.test(arg)) userDataDir = true
    if (/^--?profile(=|$)/i.test(arg)) found.push(arg)
  }
  const first = found[0]
  if (first === undefined) return { kind: 'none' }
  if (found.length > 1) return { kind: 'refused', reason: 'repeated' }
  if (userDataDir) return { kind: 'refused', reason: 'with-user-data-dir' }
  const name = first.startsWith('--profile=') ? first.slice('--profile='.length) : ''
  return PROFILE_NAME_RE.test(name) ? { kind: 'named', name } : { kind: 'refused', reason: 'invalid-name' }
}

/** `<appData>/<data name>-profiles`: beside the default userData, not inside it. */
export function profilesDir(appData: string, dataName: string): string {
  return join(appData, `${dataName}-profiles`)
}

export function profileUserDataPath(appData: string, dataName: string, name: string): string {
  return join(profilesDir(appData, dataName), name)
}

/** Whether `userData` is the default one (`<appData>/<app name>`). False for a `--user-data-dir` copy and for every named profile. */
export function isDefaultUserDataPath(userData: string, appData: string, appName: string): boolean {
  return userData === join(appData, appName)
}

/** Makes the profile's folder (only the owner can read it). Throws if either level is there but is not a real folder: a symlink is not followed. */
export function prepareProfileDir(appData: string, dataName: string, name: string): string {
  const path = profileUserDataPath(appData, dataName, name)
  for (const dir of [profilesDir(appData, dataName), path]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error('not a folder')
  }
  return path
}

// ---- profile.json ----

export interface ProfileConfig {
  /** The folders the file index covers. null = no narrowing (the whole machine). An empty list = no file is indexed. */
  readonly roots: readonly string[] | null
  /** Hide the name next to the product name. */
  readonly hideBadge: boolean
  /** Take in the conversations held outside the app (the backend's own transcripts). */
  readonly cliTranscripts: boolean
}

/** One thing in the file that was not used as written. `index` is the position in `roots`. No value is reported. */
export interface ProfileConfigProblem {
  readonly field: 'file' | 'roots' | 'hideBadge' | 'cliTranscripts'
  readonly reason: string
  readonly index?: number
}

export interface ProfileConfigResult {
  readonly config: ProfileConfig
  readonly problems: readonly ProfileConfigProblem[]
}

/** No file: a profile that only has its own place. */
export const DEFAULT_PROFILE_CONFIG: ProfileConfig = Object.freeze({ roots: null, hideBadge: false, cliTranscripts: false })

/** What the file wanted cannot be known. It may have narrowed the index, so nothing is indexed. */
const UNREADABLE_CONFIG: ProfileConfig = Object.freeze({ roots: [], hideBadge: false, cliTranscripts: false })

/** Looks at a folder of `roots`: its real path, or why it cannot be used. */
export type FolderProbe = (path: string) => { readonly path: string } | { readonly reason: string }

export const probeFolder: FolderProbe = (path) => {
  // By string, before anything is touched: a stopped network volume would hang the launch. Volumes are allowed in the settings, not here (4.4.2).
  if (isSameOrUnderPath(path, DEFAULT_VOLUMES_DIR) || isAutofsPath(path)) return { reason: 'volume' }
  try {
    if (!statSync(path).isDirectory()) return { reason: 'not-a-folder' }
    return { path: realpathSync(path) }
  } catch {
    return { reason: 'missing' }
  }
}

/**
 * The text of `profile.json` (pure apart from `probe`). Each wrong part falls to its narrow side: a folder of `roots` that cannot be used is
 * left out and never replaced by something wider, `roots` of another type is an empty list, and the switches are false.
 */
export function parseProfileConfig(text: string, probe: FolderProbe = probeFolder): ProfileConfigResult {
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return { config: UNREADABLE_CONFIG, problems: [{ field: 'file', reason: 'not-json' }] }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { config: UNREADABLE_CONFIG, problems: [{ field: 'file', reason: 'not-an-object' }] }
  }
  const fields = value as Record<string, unknown>
  const problems: ProfileConfigProblem[] = []
  const flag = (field: 'hideBadge' | 'cliTranscripts'): boolean => {
    const raw = fields[field]
    if (raw !== undefined && typeof raw !== 'boolean') problems.push({ field, reason: 'not-a-boolean' })
    return raw === true
  }
  return {
    config: { roots: parseRoots(fields['roots'], probe, problems), hideBadge: flag('hideBadge'), cliTranscripts: flag('cliTranscripts') },
    problems
  }
}

function parseRoots(raw: unknown, probe: FolderProbe, problems: ProfileConfigProblem[]): readonly string[] | null {
  if (raw === undefined) return null
  if (!Array.isArray(raw)) {
    problems.push({ field: 'roots', reason: 'not-a-list' })
    return []
  }
  const roots: string[] = []
  ;(raw as readonly unknown[]).forEach((entry, index) => {
    if (typeof entry !== 'string' || !isAbsolute(entry) || entry.includes('\0')) {
      problems.push({ field: 'roots', index, reason: 'not-absolute' })
      return
    }
    const found = probe(resolve(entry))
    if ('reason' in found) problems.push({ field: 'roots', index, reason: found.reason })
    else if (!roots.some((root) => foldPath(root) === foldPath(found.path))) roots.push(found.path)
  })
  return roots
}

/** Reads the profile's settings. Only "there is no file" gives the defaults; a file that is there but cannot be read counts as broken. */
export function readProfileConfig(profileDir: string, probe: FolderProbe = probeFolder): ProfileConfigResult {
  const broken = (reason: string): ProfileConfigResult => ({ config: UNREADABLE_CONFIG, problems: [{ field: 'file', reason }] })
  const path = join(profileDir, PROFILE_FILE)
  let fd: number
  try {
    const stat = lstatSync(path)
    if (!stat.isFile()) return broken(stat.isSymbolicLink() ? 'symlink' : 'not-a-file')
    fd = openNoFollowSync(path, constants.O_RDONLY)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { config: DEFAULT_PROFILE_CONFIG, problems: [] }
    return broken('unreadable')
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return broken('not-a-file')
    if (stat.size > PROFILE_FILE_MAX_BYTES) return broken('too-large')
    return parseProfileConfig(readFileSync(fd, 'utf8'), probe)
  } catch {
    return broken('unreadable')
  } finally {
    closeSync(fd)
  }
}

// ---- What the window shows ----

/**
 * The marks the renderer shows. **For display only**: a null `userDataLabel` here does not mean "the default userData" (a named profile has
 * null too). Whether the everyday features run is asked of `isDefaultUserDataPath`.
 */
export function instanceMarks(input: {
  readonly userData: string
  readonly defaultUserData: boolean
  readonly profile: { readonly name: string; readonly config: ProfileConfig } | null
}): { readonly userDataLabel: string | null; readonly profile: ProfileBadge | null } {
  if (input.profile !== null) {
    return { userDataLabel: null, profile: { name: input.profile.name, badge: !input.profile.config.hideBadge } }
  }
  return { userDataLabel: input.defaultUserData ? null : input.userData, profile: null }
}

// ---- Scheduled runs ----

/**
 * Whether this launch starts scheduled prompts and triggers by itself (6.2.4). The default profile does, and so does a named profile: its
 * jobs are its own, in its own DB. A `--user-data-dir` copy holds a copy of the real jobs and would run them a second time, so it ticks only
 * when asked to (`AIOS_SCHEDULE=1`). Never with the agent disabled.
 */
export function runsSchedules(input: {
  readonly agentDisabled: boolean
  readonly defaultUserData: boolean
  readonly namedProfile: boolean
  readonly env: Readonly<Record<string, string | undefined>>
}): boolean {
  if (input.agentDisabled) return false
  return input.defaultUserData || input.namedProfile || input.env['AIOS_SCHEDULE'] === '1'
}
