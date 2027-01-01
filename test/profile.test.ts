/**
 * TODO 1574: named profiles (`--profile=<name>`). The argument, the folder, `profile.json`, and above all that a named profile is never taken
 * for the default one (it would update the real app, its login item and `~/<name>/help`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_PROFILE_CONFIG,
  PROFILE_FILE,
  PROFILE_FILE_MAX_BYTES,
  instanceMarks,
  runsSchedules,
  isDefaultUserDataPath,
  parseProfileArg,
  parseProfileConfig,
  prepareProfileDir,
  profileUserDataPath,
  readProfileConfig,
  type FolderProbe
} from '../src/main/profile.js'
import { backupUnsupportedReason } from '../src/main/backup/ipc.js'
import { detectAgentUpdateUnsupported } from '../src/main/agent-update/service.js'
import { showsInactive } from '../src/main/windows.js'
import { dropDebugSwitches } from '../src/main/debug-port-guard.js'
import { importableTranscripts } from '../src/main/session/transcript-import.js'
import { FsAccess } from '../src/main/fs/access.js'
import type { TranscriptStore } from '../src/main/session/types.js'
import { uriToPath } from '../src/common/uri.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

const APP_DATA = '/Users/me/Library/Application Support'

describe('parseProfileArg', () => {
  it('reads one well-formed name', () => {
    expect(parseProfileArg(['.', '--profile=work'])).toEqual({ kind: 'named', name: 'work' })
    expect(parseProfileArg(['--profile=A-1_b', '--aios-update-relaunch'])).toEqual({ kind: 'named', name: 'A-1_b' })
    expect(parseProfileArg([`--profile=${'a'.repeat(32)}`]).kind).toBe('named')
  })

  it('is "none" without the switch, and does not take similar switches for it', () => {
    for (const argv of [[], ['.'], ['--user-data-dir=/tmp/x'], ['--profile-directory=Default'], ['--profiler'], ['--', '--profile=work']]) {
      expect(parseProfileArg(argv), argv.join(' ')).toEqual({ kind: 'none' })
    }
  })

  it('refuses every malformed name instead of falling back to the default', () => {
    const names = ['', ' ', '.', '..', '../x', 'a/b', 'a b', '-a', '_a', 'a.b', 'é', '仕事', 'a\n', 'a'.repeat(33)]
    for (const name of names) {
      expect(parseProfileArg([`--profile=${name}`]), JSON.stringify(name)).toEqual({ kind: 'refused', reason: 'invalid-name' })
    }
    for (const argv of [['--profile'], ['--profile', 'work'], ['-profile=work'], ['--Profile=work']]) {
      expect(parseProfileArg(argv), argv.join(' ')).toEqual({ kind: 'refused', reason: 'invalid-name' })
    }
  })

  it('refuses two profiles, and a profile together with --user-data-dir in either order', () => {
    expect(parseProfileArg(['--profile=a', '--profile=a'])).toEqual({ kind: 'refused', reason: 'repeated' })
    expect(parseProfileArg(['--profile=a', '--user-data-dir=/tmp/x'])).toEqual({ kind: 'refused', reason: 'with-user-data-dir' })
    expect(parseProfileArg(['--user-data-dir', '/tmp/x', '--profile=a'])).toEqual({ kind: 'refused', reason: 'with-user-data-dir' })
  })

  it('the debug switch guard of a distributed build still removes its switches and leaves --profile alone', () => {
    const removed: string[] = []
    const argv = ['--profile=work', '--remote-debugging-port=9222']
    dropDebugSwitches({ isPackaged: true, appPathIsSymlink: false, forced: false }, argv, {
      hasSwitch: () => false,
      removeSwitch: (name) => removed.push(name)
    })
    expect(removed).toEqual(['remote-debugging-port'])
    expect(parseProfileArg(argv)).toEqual({ kind: 'named', name: 'work' })
  })
})

describe('a named profile is not the default userData', () => {
  const marks = (userData: string, name: string | null, hideBadge = false) =>
    instanceMarks({
      userData,
      defaultUserData: isDefaultUserDataPath(userData, APP_DATA, 'aios'),
      profile: name === null ? null : { name, config: { ...DEFAULT_PROFILE_CONFIG, hideBadge } }
    })

  it('its folder sits beside the default one, for both data names and for a profile named like the app', () => {
    expect(profileUserDataPath(APP_DATA, 'aios', 'work')).toBe(`${APP_DATA}/aios-profiles/work`)
    for (const dataName of ['aios', 'Temoto']) {
      for (const name of ['work', 'aios', 'Temoto']) {
        expect(isDefaultUserDataPath(profileUserDataPath(APP_DATA, dataName, name), APP_DATA, dataName)).toBe(false)
      }
      expect(isDefaultUserDataPath(join(APP_DATA, dataName), APP_DATA, dataName)).toBe(true)
    }
  })

  it('the features of the everyday instance stay off', () => {
    const defaultUserData = isDefaultUserDataPath(profileUserDataPath(APP_DATA, 'aios', 'work'), APP_DATA, 'aios')
    expect(detectAgentUpdateUnsupported({ defaultUserData, env: {} })).toBe('instance')
    expect(backupUnsupportedReason({ defaultUserData, env: {}, storageReason: null })).not.toBeNull()
    expect(showsInactive({ AIOS_SHOW_INACTIVE: '1' }, defaultUserData)).toBe(true)
  })

  it('only the marks differ: a name for a profile, the path for a copy, nothing for the default', () => {
    const path = profileUserDataPath(APP_DATA, 'aios', 'work')
    expect(marks(path, 'work')).toEqual({ userDataLabel: null, profile: { name: 'work', badge: true } })
    expect(marks(path, 'work', true)).toEqual({ userDataLabel: null, profile: { name: 'work', badge: false } })
    expect(marks('/tmp/copy', null)).toEqual({ userDataLabel: '/tmp/copy', profile: null })
    expect(marks(join(APP_DATA, 'aios'), null)).toEqual({ userDataLabel: null, profile: null })
  })

  it('index.ts asks the userData, not the marks, and settles the profile before the lock', () => {
    const source = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    expect(source).toContain('const userDataLabel = isDefaultUserData(userDataDir) ? null : userDataDir\n')
    expect(source).toContain('return isDefaultUserDataPath(userDataDir, app.getPath(\'appData\'), app.getName())')
    // The marks go into AppInfo and nowhere else, and nothing in main decides from AppInfo's copy.
    expect(source.match(/instanceMarks\(/g)).toHaveLength(1)
    expect(source).not.toMatch(/appInfo\.(userDataLabel|profile)/)
    const gates = [...source.matchAll(/defaultUserData: ([^,}\n]+)/g)].map((match) => match[1]?.trim())
    expect(gates.length).toBeGreaterThanOrEqual(5)
    expect(new Set(gates)).toEqual(new Set(['userDataLabel === null']))
    const order = ['app.setName(APP_INTERNAL_NAME)', 'const PROFILE = (', 'const isPrimaryInstance = acquireSingleInstanceLock()', 'startFileLogging({']
    const at = order.map((text) => source.indexOf(text))
    expect(at).not.toContain(-1)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })
})

describe('parseProfileConfig', () => {
  const probe: FolderProbe = (path) => (path.startsWith('/ok') ? { path } : { reason: 'missing' })
  const parse = (value: unknown) => parseProfileConfig(JSON.stringify(value), probe)

  it('takes what is written, and the defaults for what is not', () => {
    expect(parse({})).toEqual({ config: DEFAULT_PROFILE_CONFIG, problems: [] })
    expect(parse({ roots: ['/ok/a/', '/ok/b', '/OK/../ok/A'], hideBadge: true, cliTranscripts: true, other: 1 })).toEqual({
      config: { roots: ['/ok/a', '/ok/b'], hideBadge: true, cliTranscripts: true },
      problems: []
    })
    expect(parse({ roots: [] }).config.roots).toEqual([])
  })

  it('a folder that cannot be used is left out, and roots never widen to the whole machine', () => {
    expect(parse({ roots: ['/ok/a', 'relative', '~/x', '/gone', 3, null] })).toEqual({
      config: { roots: ['/ok/a'], hideBadge: false, cliTranscripts: false },
      problems: [
        { field: 'roots', index: 1, reason: 'not-absolute' },
        { field: 'roots', index: 2, reason: 'not-absolute' },
        { field: 'roots', index: 3, reason: 'missing' },
        { field: 'roots', index: 4, reason: 'not-absolute' },
        { field: 'roots', index: 5, reason: 'not-absolute' }
      ]
    })
    expect(parse({ roots: ['/gone'] }).config.roots).toEqual([])
    for (const roots of [null, '/ok/a', {}, 1, true]) {
      const result = parse({ roots })
      expect(result.config.roots, JSON.stringify(roots)).toEqual([])
      expect(result.problems).toEqual([{ field: 'roots', reason: 'not-a-list' }])
    }
  })

  it('a file that is not a JSON object indexes nothing and takes in nothing', () => {
    for (const text of ['', '{', '[]', 'null', '"x"', '{"roots": ["/ok"],}']) {
      const result = parseProfileConfig(text, probe)
      expect(result.config, text).toEqual({ roots: [], hideBadge: false, cliTranscripts: false })
      expect(result.problems).toHaveLength(1)
    }
  })

  it('a switch of another type is false', () => {
    const result = parse({ hideBadge: 'true', cliTranscripts: 1 })
    expect(result.config).toEqual(DEFAULT_PROFILE_CONFIG)
    expect(result.problems.map((problem) => problem.field)).toEqual(['hideBadge', 'cliTranscripts'])
  })
})

describe('the profile folder and its file on disk', () => {
  let dir: string
  beforeEach(() => {
    dir = realpathSync(makeTestDir('profile'))
  })
  afterEach(() => removeTestDir(dir))

  it('the folder is made for the owner only, and again is fine; a symlink or a file in its place is refused', () => {
    const path = prepareProfileDir(dir, 'aios', 'work')
    expect(path).toBe(join(dir, 'aios-profiles', 'work'))
    expect(statSync(path).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'aios-profiles')).mode & 0o777).toBe(0o700)
    expect(prepareProfileDir(dir, 'aios', 'work')).toBe(path)
    mkdirSync(join(dir, 'aios'))
    symlinkSync(join(dir, 'aios'), join(dir, 'aios-profiles', 'link'))
    writeFileSync(join(dir, 'aios-profiles', 'file'), '')
    expect(() => prepareProfileDir(dir, 'aios', 'link')).toThrow()
    expect(() => prepareProfileDir(dir, 'aios', 'file')).toThrow()
  })

  it('no file gives the defaults; a real one is read, with its folders resolved', () => {
    expect(readProfileConfig(dir)).toEqual({ config: DEFAULT_PROFILE_CONFIG, problems: [] })
    mkdirSync(join(dir, 'docs'))
    symlinkSync(join(dir, 'docs'), join(dir, 'alias'))
    writeFileSync(join(dir, 'note.md'), '')
    writeFileSync(join(dir, PROFILE_FILE), JSON.stringify({ roots: [join(dir, 'alias'), join(dir, 'docs'), join(dir, 'note.md'), '/Volumes/Disk'] }))
    expect(readProfileConfig(dir)).toEqual({
      config: { roots: [join(dir, 'docs')], hideBadge: false, cliTranscripts: false },
      problems: [
        { field: 'roots', index: 2, reason: 'not-a-folder' },
        { field: 'roots', index: 3, reason: 'volume' }
      ]
    })
  })

  it('a symlink, a folder, a large file and an unreadable one index nothing', () => {
    const file = join(dir, PROFILE_FILE)
    const closed = (reason: string) => ({
      config: { roots: [], hideBadge: false, cliTranscripts: false },
      problems: [{ field: 'file', reason }]
    })
    writeFileSync(join(dir, 'real.json'), '{"cliTranscripts": true}')
    symlinkSync(join(dir, 'real.json'), file)
    expect(readProfileConfig(dir)).toEqual(closed('symlink'))
    removeTestDir(file)
    mkdirSync(file)
    expect(readProfileConfig(dir)).toEqual(closed('not-a-file'))
    removeTestDir(file)
    writeFileSync(file, `{"cliTranscripts": true}${' '.repeat(PROFILE_FILE_MAX_BYTES)}`)
    expect(readProfileConfig(dir)).toEqual(closed('too-large'))
    writeFileSync(file, '{}')
    chmodSync(file, 0)
    expect(readProfileConfig(dir)).toEqual(closed('unreadable'))
  })
})

describe('importableTranscripts', () => {
  const info = { sessionId: 's' }
  const store = {
    listFiles: async () => [info],
    listSessions: async () => [info],
    findSession: async () => info,
    describeUri: async () => info,
    readMessages: async () => info,
    readMessageText: async () => ({ text: 'secret', stale: false, missing: false })
  } as unknown as TranscriptStore

  it('is the store itself when allowed, and null stays null', () => {
    expect(importableTranscripts(store, true)).toBe(store)
    expect(importableTranscripts(null, true)).toBeNull()
    expect(importableTranscripts(null, false)).toBeNull()
  })

  it('is empty, not null, when not allowed (the index drops its old rows by comparing with an empty list)', async () => {
    const empty = importableTranscripts(store, false)
    expect(empty).not.toBeNull()
    expect(await empty?.listFiles()).toEqual([])
    expect(await empty?.listSessions()).toEqual([])
    expect(await empty?.findSession('s')).toBeNull()
    expect(await empty?.describeUri('transcript://s/1')).toBeNull()
    expect(await empty?.readMessages('s')).toBeNull()
    expect(await empty?.readMessageText('s', '1')).toEqual({ text: null, stale: false, missing: true })
  })
})

describe('FsAccess with the roots of a profile', () => {
  let home: string
  beforeEach(() => {
    home = realpathSync(makeTestDir('profile-home'))
    for (const name of ['work', 'work/app', 'private', 'Downloads', '.hidden']) mkdirSync(join(home, name))
  })
  afterEach(() => removeTestDir(home))
  const paths = (entries: readonly { uri: string }[]): string[] => entries.map((entry) => uriToPath(entry.uri))

  it('the file tree shows only them, and the hidden roots still cannot be moved to the Trash', () => {
    const access = new FsAccess(home, [join(home, 'work')])
    expect(paths(access.roots())).toEqual([join(home, 'work')])
    expect(paths(access.protectedRoots())).toEqual(expect.arrayContaining([join(home, 'work'), join(home, 'Downloads'), home, '/']))
    expect(new FsAccess(home, []).roots()).toEqual([])
    const whole = new FsAccess(home)
    expect(whole.protectedRoots()).toEqual(whole.roots())
  })

  it('the default reference scope is the part inside them and never wider', () => {
    const dirs = (roots: readonly string[] | null): readonly string[] =>
      new FsAccess(home, roots).defaultReferenceDirs()
    const all = ['Downloads', 'private', 'work'].map((name) => join(home, name))
    expect(dirs(null)).toEqual(all)
    expect(dirs([home])).toEqual(all)
    expect(dirs(['/'])).toEqual(all)
    expect(dirs([join(home, 'work')])).toEqual([join(home, 'work')])
    expect(dirs([join(home, 'work', 'app')])).toEqual([join(home, 'work', 'app')])
    expect(dirs([join(home, '.hidden')])).toEqual([])
    expect(dirs([])).toEqual([])
  })
})

describe('runsSchedules (TODO 1574)', () => {
  const base = { agentDisabled: false, defaultUserData: false, namedProfile: false, env: {} }

  it('ticks in the default profile and in a named profile', () => {
    expect(runsSchedules({ ...base, defaultUserData: true })).toBe(true)
    expect(runsSchedules({ ...base, namedProfile: true })).toBe(true)
  })

  it('does not tick in a --user-data-dir copy unless AIOS_SCHEDULE=1', () => {
    expect(runsSchedules(base)).toBe(false)
    expect(runsSchedules({ ...base, env: { AIOS_SCHEDULE: '1' } })).toBe(true)
    expect(runsSchedules({ ...base, env: { AIOS_SCHEDULE: '0' } })).toBe(false)
  })

  it('never ticks with the agent disabled', () => {
    expect(runsSchedules({ ...base, agentDisabled: true, defaultUserData: true })).toBe(false)
    expect(runsSchedules({ ...base, agentDisabled: true, namedProfile: true, env: { AIOS_SCHEDULE: '1' } })).toBe(false)
  })
})
