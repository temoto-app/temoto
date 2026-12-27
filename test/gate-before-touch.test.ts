/**
 * TODO 1475 2 / 8 / 10 / 11: entries that touched a refused place before they refused it, as tables of "shape of the input x answer".
 *
 * The tables were written against the code before the change; a row whose answer the change moved says so (`moved from`).
 * `node:fs` and `node:fs/promises` are the real ones with the calls recorded, and git is the real one behind a counter. The "volumes folder", the TCC
 * places and the credentials folders are directories in a temp tree: no real volume, home or credential is touched.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const touched = vi.hoisted(() => [] as { readonly op: string; readonly path: string }[])
const spy = vi.hoisted(
  () =>
    (op: string, call: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      touched.push({ op, path: String(args[0]) })
      return call(...(args as never[]))
    }
)

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const realpathSync = Object.assign(spy('realpath', fs.realpathSync as never), { native: spy('realpath', fs.realpathSync.native as never) })
  return {
    ...fs,
    readdirSync: spy('readdir', fs.readdirSync as never),
    lstatSync: spy('lstat', fs.lstatSync as never),
    statSync: spy('stat', fs.statSync as never),
    readlinkSync: spy('readlink', fs.readlinkSync as never),
    openSync: spy('open', fs.openSync as never),
    realpathSync
  }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  const wrapped: Record<string, unknown> = { ...fs }
  for (const op of ['readdir', 'lstat', 'stat', 'readlink', 'open', 'readFile', 'realpath'] as const) wrapped[op] = spy(op, fs[op] as never)
  return wrapped
})

const { appendFileSync, chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
const { classify, classifyAccess, classifyReference, createMacosExclusions } = await import('../src/common/exclusions.js')
const { PathDenied } = await import('../src/common/fs-policy.js')
const { isSameOrUnderPath, pathToUri } = await import('../src/common/uri.js')
const { FsAccess } = await import('../src/main/fs/access.js')
const { CapabilityBroker } = await import('../src/main/capability/broker.js')
const { runGit } = await import('../src/main/git/run.js')
const { credentialGuard } = await import('../src/main/git/worktree-cleanup.js')
const { readTemporaryImage } = await import('../src/main/paste/temp-image.js')
const { LocalHtmlGrants, resolveLocalHtmlRequest } = await import('../src/main/web/local-html.js')
const { makeTestDir } = await import('./helpers/tmp.js')
type PathAccess = import('../src/common/exclusions.js').PathAccess
type AuditLog = import('../src/main/capability/audit.js').AuditLog
type CredentialStore = import('../src/main/capability/credentials.js').CredentialStore

const ACCESSES = ['read', 'write', 'edit', 'handoff'] as const satisfies readonly PathAccess[]
const PLUGIN = 'test.gate'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
/** The second name of everything on the data volume. */
const DATA = '/System/Volumes/Data'

let root: string
let access: InstanceType<typeof FsAccess>
const at = (path: string): string => join(root, path)
/** The recorded calls that name a path in a refused place, by either of its names. */
const FORBIDDEN = ['vol/nas', 'home/Library/Mail', 'home/Library/CloudStorage']
const forbiddenTouches = (): string[] =>
  touched
    .filter((call) => FORBIDDEN.some((dir) => isSameOrUnderPath(call.path, at(dir)) || isSameOrUnderPath(call.path, `${DATA}${at(dir)}`)))
    .map((call) => `${call.op} ${call.path}`)
/** The recorded calls that follow a link at `path` (or go below it): only `lstat` / `readlink` of the link itself do not. */
const follows = (path: string): string[] =>
  touched
    .filter((call) => isSameOrUnderPath(call.path, path) && !(call.path === path && (call.op === 'lstat' || call.op === 'readlink')))
    .map((call) => `${call.op} ${call.path}`)

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args],
    { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }
  )
}

const dir = (path: string): void => void mkdirSync(at(path), { recursive: true })
const file = (path: string, content: string | Buffer = 'x'): void => writeFileSync(at(path), content)
/** `target` starting with `@` is relative to the temp root; anything else is written into the link as it is. */
const link = (path: string, target: string): void => symlinkSync(target.startsWith('@') ? at(target.slice(1)) : target, at(path))
function repository(path: string): void {
  dir(path)
  git(at(path), 'init', '-q')
  file(`${path}/a.txt`, 'one\n')
  git(at(path), 'add', '-A')
  git(at(path), 'commit', '-q', '-m', 'first')
  file(`${path}/a.txt`, 'two\n')
}

beforeAll(() => {
  root = realpathSync(makeTestDir('gate-touch'))
  for (const base of ['home', 'vol/nas', 'vol/work', 'home/Library/Mail', 'home/Library/CloudStorage/Drive', 'home/.ssh']) dir(base)
  access = new FsAccess(at('home'))
  access.rebuildRules([at('vol/work')], at('vol'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  touched.length = 0
})

// ---------------------------------------------------------------------------
// 8: `/System/Volumes/Data/...`, the second name of everything on the data volume
// ---------------------------------------------------------------------------

describe('TODO 1475 8: a path written with the data volume\'s name', () => {
  const HOME = '/Users/me'
  const rules = createMacosExclusions(HOME, { allowedVolumes: ['/Volumes/Work'] })
  const verdict = (path: string, kind: PathAccess, isDirectory = false): string => {
    const { excluded, reason } = classifyAccess(path, path.slice(path.lastIndexOf('/') + 1), isDirectory, rules, kind)
    return excluded ? String(reason) : 'pass'
  }
  /** `[what follows the data volume's name, the reason for read / write / edit, the answer for handoff]`. */
  const TABLE: readonly (readonly [string, string, string])[] = [
    ['/Users/me/doc.txt', 'system', 'pass'],
    ['/Users/me/.zshrc', 'system', 'pass'],
    ['/Applications/A.app', 'system', 'pass'],
    ['/private/tmp/a.txt', 'system', 'pass'],
    ['/Volumes/Work/a.txt', 'system', 'pass'],
    ['', 'system', 'pass'],
    ['base/a.txt', 'system', 'pass'],
    ['/Users/me/repo/.claude/worktrees/x/a.txt', 'system', 'pass'],
    ['/Users/me/proj/node_modules', 'system', 'pass'],
    ['/Users/me/.netrc', 'credentials-or-noise', 'credentials-or-noise'],
    // All rows below: the handoff moved from `pass`; read / write / edit were refused before too, with `system` as the reason.
    ['/Volumes/NAS/a.txt', 'external-volume', 'external-volume'],
    ['/Volumes', 'external-volume', 'external-volume'],
    ['/Users/other/a.txt', 'other-users', 'other-users'],
    ['/Users/Shared/a.txt', 'other-users', 'other-users'],
    ['/Users/me/.ssh/config', 'credentials', 'credentials'],
    ['/Users/me/.aws/credentials', 'credentials', 'credentials'],
    ['/Users/me/Library/Mail/V10/a.emlx', 'tcc-protected', 'tcc-protected'],
    ['/home/someone/a.txt', 'system', 'system'],
    ['/net/host/a.txt', 'system', 'system'],
    ['/Network/Servers/a.txt', 'system', 'system']
  ]
  it.each(TABLE)('%s', (rest, reason, handoff) => {
    const path = `${DATA}${rest}`
    for (const kind of ['read', 'write', 'edit'] as const) expect(verdict(path, kind), kind).toBe(reason)
    expect(verdict(path, 'handoff')).toBe(handoff)
    // The index and the reference scope never take the second name in, whatever it leads to: no row appears twice, none goes away.
    expect(classify(path, 'a.txt', false, rules).excluded).toBe(true)
    expect(classifyReference(path, 'a.txt', false, rules).excluded).toBe(true)
  })

  it('other spellings of the same second name', () => {
    for (const [path, reason] of [
      ['/system/VOLUMES/data/volumes/nas/a.txt', 'external-volume'],
      ['/System/Volumes//Data//Volumes/NAS/a.txt', 'external-volume'],
      ['/System/./Volumes/Data/./Volumes/NAS/a.txt', 'external-volume'],
      ['/System/Volumes/Preboot/../Data/Volumes/NAS/a.txt', 'external-volume'],
      [`${DATA}/Volumes/NAS/`, 'external-volume'],
      [`${DATA}${DATA}/Volumes/NAS/a.txt`, 'external-volume'],
      [`${DATA}/Users/${'ガ'.normalize('NFD')}/a.txt`, 'other-users'],
      [`${DATA}/Users/${'ガ'.normalize('NFC')}/a.txt`, 'other-users']
    ] as const) {
      expect(verdict(path, 'handoff'), path).toBe(reason) // moved from `pass`
    }
    // A home whose name is composed in the rules and decomposed on disk is still the own one, and so is its credentials folder.
    const named = createMacosExclusions(`/Users/${'ガ'.normalize('NFC')}`)
    const onDisk = `${DATA}/Users/${'ガ'.normalize('NFD')}`
    expect(classifyAccess(`${onDisk}/a.txt`, 'a.txt', false, named, 'handoff').excluded).toBe(false)
    expect(classifyAccess(`${onDisk}/.SSH/config`, 'config', false, named, 'handoff').reason).toBe('credentials')
  })

  it('names that are not the second name, and the volfs path of a file by its number', () => {
    for (const path of ['/System/Volumes/Preboot/a', '/System/Volumes/Database/Volumes/NAS/a', '/System/Library/a', '/private/etc/hosts']) {
      expect(verdict(path, 'handoff'), path).toBe('pass')
      expect(verdict(path, 'read'), path).toBe('system')
    }
    expect(verdict('/.vol/16777233/2', 'read')).toBe('system')
    expect(verdict('/.vol/16777233/2', 'handoff')).toBe('system') // moved from `pass`
  })

  it('a home that is itself written with the second name keeps its files', () => {
    const own = createMacosExclusions(`${DATA}/Users/me`)
    for (const kind of ACCESSES) expect(classifyAccess(`${DATA}/Users/me/doc.txt`, 'doc.txt', false, own, kind).excluded, kind).toBe(false)
    expect(classifyAccess(`${DATA}/Users/me/.ssh/config`, 'config', false, own, 'handoff').reason).toBe('credentials')
  })

  it('the credentials guard of the worktree cleanup', () => {
    const guard = credentialGuard(HOME)
    expect([guard(`${HOME}/.ssh/x`), guard(`${DATA}${HOME}/.ssh/x`), guard(`${DATA}${HOME}/repo`)]).toEqual([true, true, false]) // the second moved from `false`
  })

  describe('FsAccess and the links', () => {
    beforeAll(() => {
      file('vol/nas/a.txt')
      file('vol/work/a.txt')
      file('home/a.txt')
      file('home/.ssh/config')
      file('home/Library/Mail/a.txt')
      link('home/data-nas', `${DATA}${at('vol/nas')}`)
      link('home/data-work', `${DATA}${at('vol/work')}`)
      link('home/data-home', `${DATA}${at('home')}`)
      link('home/data-mail', `${DATA}${at('home/Library/Mail')}`)
    })
    const answer = (path: string, kind: PathAccess): string => {
      try {
        access.assertAllowed(pathToUri(path), false, kind)
        return 'pass'
      } catch (err) {
        if (!(err instanceof PathDenied)) throw err
        return err.reason
      }
    }
    /** `[path, read / write / edit, handoff]`; a leading `~` stands for the data volume's name. Every handoff that is refused moved from `pass`. */
    const GATE: readonly (readonly [string, string, string])[] = [
      ['~vol/nas/a.txt', 'excluded', 'excluded'],
      ['~vol/work/a.txt', 'excluded', 'pass'],
      ['~home/a.txt', 'excluded', 'pass'],
      ['~home/gone.txt', 'excluded', 'pass'],
      ['~home/.ssh/config', 'excluded', 'excluded'],
      ['~home/Library/Mail/a.txt', 'excluded', 'excluded'],
      ['home/data-nas/a.txt', 'symlink-escape', 'symlink-escape'],
      ['home/data-mail/a.txt', 'symlink-escape', 'symlink-escape'],
      ['home/data-work/a.txt', 'symlink-escape', 'pass'],
      ['home/data-home/a.txt', 'symlink-escape', 'pass']
    ]
    it.each(GATE)('%s', (path, rest, handoff) => {
      const full = path.startsWith('~') ? `${DATA}${at(path.slice(1))}` : at(path)
      for (const kind of ACCESSES) {
        touched.length = 0
        const got = answer(full, kind)
        expect(got, kind).toBe(kind === 'handoff' ? handoff : rest)
        if (got !== 'pass') expect(forbiddenTouches(), kind).toEqual([])
      }
    })
    it('the place check shared by the Broker, the hover detail and the thumbnails', () => {
      const places = ['vol/nas', 'vol/nas/a.txt', 'home/Library/CloudStorage/Drive', 'vol/work/a.txt', 'home/a.txt', 'vol']
      expect(places.map((path) => access.forbiddenPlace(at(path)))).toEqual([true, true, true, false, false, false])
      expect(places.map((path) => access.forbiddenPlace(`${DATA}${at(path)}`))).toEqual([true, true, true, false, false, false]) // moved from all `false`
    })
  })
})

// ---------------------------------------------------------------------------
// 10: an image in a temporary folder
// ---------------------------------------------------------------------------

describe('TODO 1475 10: readTemporaryImage', () => {
  let temp: string
  beforeAll(() => {
    temp = at('T')
    dir('T/sub')
    dir('vol/nas/.TemporaryItems/folders.501')
    file('T/sub/a.png', PNG)
    file('vol/nas/a.png', PNG)
    file('vol/nas/.TemporaryItems/folders.501/a.png', PNG)
    file('home/a.png', PNG)
    file('home/Library/Mail/a.png', PNG)
    link('T/in.png', '@T/sub/a.png')
    link('T/out.png', '@home/a.png')
    link('T/nas.png', '@vol/nas/a.png')
    link('T/nas-dir', '@vol/nas')
    link('T/mail.png', '@home/Library/Mail/a.png')
    link('T/volume-temp.png', '@vol/nas/.TemporaryItems/folders.501/a.png')
    link('T/broken.png', '@T/nowhere.png')
    link('T/loop.png', 'loop.png')
    link('vol/nas/.TemporaryItems/folders.501/in.png', 'a.png')
    link('home/to-temp', '@T')
  })
  const read = async (path: string): Promise<string> => {
    const result = await readTemporaryImage(path, pathToUri(path), 1024, (step) => access.refusedPlace(step), [temp])
    return result.kind === 'not-temporary' ? result.kind : result.resolution.ok ? 'image' : result.resolution.reason
  }
  /** `[path, answer, whether the volumes folder may be touched]`: only for the temporary folder that itself lies on a volume. */
  const TABLE: readonly (readonly [string, string, boolean])[] = [
    ['T/sub/a.png', 'image', false],
    ['T/in.png', 'image', false],
    ['T/sub', 'attach-directory', false],
    ['T/gone.png', 'attach-gone', false],
    ['T/gone/gone.png', 'attach-gone', false],
    ['T/broken.png', 'attach-gone', false],
    ['T/loop.png', 'attach-unreadable', false],
    ['T/out.png', 'not-temporary', false],
    // The temporary folder a system makes on an external volume (allowed or not).
    ['vol/nas/.TemporaryItems/folders.501/a.png', 'image', true],
    ['vol/nas/.TemporaryItems/folders.501/in.png', 'image', true],
    ['home/a.png', 'not-temporary', false],
    ['home/gone.png', 'not-temporary', false],
    ['home/to-temp/sub/a.png', 'not-temporary', false],
    // Each of these was followed by `realpath` before it was refused.
    ['vol/nas/a.png', 'not-temporary', false],
    ['home/Library/Mail/a.png', 'not-temporary', false],
    ['T/nas.png', 'not-temporary', false],
    ['T/nas-dir/a.png', 'not-temporary', false],
    ['T/nas-dir/gone.png', 'not-temporary', false], // moved from `attach-gone`: that it is gone was read from the volume
    ['T/mail.png', 'not-temporary', false],
    // Moved from `image`: a link from one temporary folder into the one on a volume that is not allowed.
    ['T/volume-temp.png', 'not-temporary', false]
  ]
  it.each(TABLE)('%s', async (path, expected, mayTouch) => {
    expect(await read(at(path))).toBe(expected)
    if (!mayTouch) expect(forbiddenTouches()).toEqual([])
    if (/^T\/(nas|mail|volume)/.test(path)) expect(follows(at(path.split('/').slice(0, 2).join('/')))).toEqual([])
  })

  it('both spellings of the two temporary folders of the system still pass with the default roots', async () => {
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    for (const base of ['/tmp', '/private/tmp', tmpdir(), realpathSync.native(tmpdir())]) {
      const made = mkdtempSync(join(base, 'aios-gate-'))
      try {
        writeFileSync(join(made, 'a.png'), PNG)
        const result = await readTemporaryImage(join(made, 'a.png'), pathToUri(join(made, 'a.png')), 1024, (step) => access.refusedPlace(step))
        expect(result, base).toMatchObject({ kind: 'resolved', resolution: { ok: true } })
      } finally {
        rmSync(made, { recursive: true, force: true })
      }
    }
  })
})

// ---------------------------------------------------------------------------
// 11: the resources of a local HTML page
// ---------------------------------------------------------------------------

describe('TODO 1475 11: the resources of a local HTML page', () => {
  beforeAll(() => {
    dir('home/site/files')
    dir('vol/work/site')
    file('home/site/page.html')
    file('home/site/files/x.js')
    file('home/outside.js')
    file('vol/nas/x.js')
    file('vol/work/x.js')
    file('vol/work/site/page.html')
    file('vol/work/site/x.js')
    file('home/Library/CloudStorage/Drive/x.js')
    link('home/site/in.js', '@home/site/files/x.js')
    link('home/site/out.js', '@home/outside.js')
    link('home/site/nas.js', '@vol/nas/x.js')
    link('home/site/nas-dir', '@vol/nas')
    link('home/site/work.js', '@vol/work/x.js')
    link('home/site/cloud.js', '@home/Library/CloudStorage/Drive/x.js')
    link('home/site/broken.js', '@home/nowhere.js')
    link('home/site/loop.js', 'loop.js')
    link('home/site-link', '@home/site')
    dir('home/site/node_modules/pkg')
    file('home/site/node_modules/pkg/i.js')
  })
  const serve = async (page: string, path: string): Promise<string | number> => {
    const { realpathSync: real, lstatSync } = await import('node:fs')
    const token = 'a'.repeat(32)
    const grant = new LocalHtmlGrants({ newToken: () => token, servesFolder: () => true }).issue(real.native(at(page)), pathToUri(at(page)))
    touched.length = 0
    const target = resolveLocalHtmlRequest(grant, `aios-local://${token}/${path}`, {
      assertAllowed: (uri) => access.assertAllowed(uri, false),
      realpath: (value) => real.native(value),
      lstat: (value) => lstatSync(value)
    })
    return target.ok ? target.path.slice(root.length + 1) : target.status
  }
  /** `[page, resource, the file served or the status]`. */
  const TABLE: readonly (readonly [string, string, string | number])[] = [
    ['home/site/page.html', 'page.html', 'home/site/page.html'],
    ['home/site/page.html', 'files/x.js', 'home/site/files/x.js'],
    ['home/site/page.html', 'in.js', 'home/site/files/x.js'],
    ['home/site/page.html', 'node_modules/pkg/i.js', 'home/site/node_modules/pkg/i.js'],
    ['home/site-link/page.html', 'files/x.js', 'home/site/files/x.js'],
    ['vol/work/site/page.html', 'x.js', 'vol/work/site/x.js'],
    ['home/site/page.html', 'gone.js', 404],
    ['home/site/page.html', 'gone/gone.js', 404],
    ['home/site/page.html', 'out.js', 403],
    ['home/site/page.html', 'work.js', 403],
    ['home/site/page.html', 'broken.js', 403], // moved from 404: the gate refuses a dangling link, like everywhere else
    ['home/site/page.html', 'loop.js', 403], // moved from 404: the same
    ['home/site/page.html', 'nas.js', 403],
    ['home/site/page.html', 'nas-dir/x.js', 403],
    ['home/site/page.html', 'nas-dir/gone.js', 403], // moved from 404: that it is gone was read from the volume
    ['home/site/page.html', 'cloud.js', 403]
  ]
  it.each(TABLE)('%s -> %s', async (page, path, expected) => {
    expect(await serve(page, path)).toBe(expected)
    expect(forbiddenTouches()).toEqual([])
    if (/^(nas|cloud)/.test(path)) expect(follows(at(`home/site/${path.split('/')[0]}`))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 2: what a repository points at
// ---------------------------------------------------------------------------

describe('TODO 1475 2: what a repository points at', () => {
  const run = vi.fn(runGit)
  let broker: InstanceType<typeof CapabilityBroker>
  /** A copy of the plain repository at `home/<name>`, for a row to change. */
  const copy = (name: string): string => {
    execFileSync('cp', ['-R', at('home/plain'), at(`home/${name}`)])
    return `home/${name}`
  }
  const config = (repo: string, text: string): void => appendFileSync(at(`${repo}/.git/config`), text)

  beforeAll(() => {
    // `~` in a config value.
    vi.stubEnv('HOME', at('home'))
    repository('home/plain')
    dir('home/plain/sub')
    file('home/plain/sub/b.txt')
    repository('vol/work/repo')
    repository('vol/nas/repo')
    repository('home/.ssh/repo')
    file('vol/nas/config', '[core]\n\tabbrev = 12\n')
    file('vol/nas/HEAD', 'ref: refs/heads/main\n')
    file('home/extra.config', '[core]\n\tabbrev = 12\n')
    file('home/nested.config', `[include]\n\tpath = ${at('vol/nas/config')}\n`)
    dir('home/bare')

    // Shapes that work.
    git(at('home/plain'), 'worktree', 'add', '-q', at('home/linked'))
    git(at('vol/work/repo'), 'worktree', 'add', '-q', at('home/linked-work'))
    link('home/plain-link', '@home/plain')
    link('home/work-link', '@vol/work/repo')
    dir('home/plain/hollow/.git')
    link(`${copy('hooks')}/.git/hooks-nas`, '@vol/nas')
    rmSync(at('home/hooks/.git/hooks'), { recursive: true, force: true })
    link('home/hooks/.git/hooks', '@vol/nas')
    link(`${copy('lfs')}/.git/lfs`, '@vol/nas')
    config(copy('include-home'), `[include]\n\tpath = ../../extra.config\n[branch "worktree = x"]\n\tremote = o\n`)
    config(copy('include-gone'), `[include]\n\tpath = ~/no-such-file-aios\n`)
    config(copy('attributes-home'), `[core]\n\tattributesFile = ${at('home/extra.config')}\n`)
    git(at('home/plain'), 'config', 'extensions.worktreeConfig', 'true')

    // Shapes that are refused, none of them because of a refused place.
    dir('home/super')
    git(at('home/super'), 'init', '-q')
    git(at('home/super'), 'submodule', '--quiet', 'add', at('home/plain'), 'module')
    dir('home/pointer')
    file('home/pointer/.git', `gitdir: ${at('home/plain/.git')}\n`)
    file(`${copy('alternates')}/.git/objects/info/alternates`, `${at('vol/nas/repo/.git/objects')}\n`)

    // Shapes that lead into a refused place.
    git(at('vol/nas/repo'), 'worktree', 'add', '-q', at('home/linked-nas'))
    const pointer = (name: string, target: string): void => {
      dir(`home/${name}`)
      file(`home/${name}/.git`, `gitdir: ${target}\n`)
    }
    pointer('gitdir-nas', at('vol/nas/repo/.git'))
    pointer('gitdir-relative', '../../vol/nas/repo/.git')
    pointer('gitdir-dots', `${at('vol/work')}/../nas/repo/.git`)
    pointer('gitdir-data', `${DATA}${at('vol/nas/repo/.git')}`)
    pointer('gitdir-gone', at('vol/nas/gone/.git'))
    pointer('gitdir-ssh', at('home/.ssh/repo/.git'))
    pointer('gitdir-mail', at('home/Library/Mail/repo/.git'))
    link('home/to-nas-repo', '@vol/nas/repo')
    pointer('gitdir-link', at('home/to-nas-repo/.git'))
    dir('home/git-link')
    link('home/git-link/.git', '@vol/nas/repo/.git')
    dir('home/up/a/b')
    file('home/up/.git', `gitdir: ${at('vol/nas/repo/.git')}\n`)
    file(`${copy('commondir')}/.git/commondir`, `${at('vol/nas/repo/.git')}\n`)
    for (const name of ['objects', 'refs']) {
      const repo = copy(`${name}-nas`)
      rmSync(at(`${repo}/.git/${name}`), { recursive: true })
      link(`${repo}/.git/${name}`, `@vol/nas/repo/.git/${name}`)
    }
    for (const name of ['HEAD', 'config', 'index']) {
      const repo = copy(`${name}-nas`)
      rmSync(at(`${repo}/.git/${name}`))
      link(`${repo}/.git/${name}`, `@vol/nas/repo/.git/${name}`)
    }
    copy('exclude-link')
    rmSync(at('home/exclude-link/.git/info/exclude'), { force: true })
    dir('home/exclude-link/.git/info')
    link('home/exclude-link/.git/info/exclude', '@vol/nas/config')
    config(copy('include-nas'), `[include]\n\tpath = ${at('vol/nas/config')}\n`)
    config(copy('include-if'), `[includeIf "onbranch:never"]\n\tpath = "${at('vol/nas/config')}"\n`)
    config(copy('include-tilde'), `[include]\n\tpath = ~/Library/Mail/config\n`)
    config(copy('include-nested'), `[include]\n\tpath = ${at('home/nested.config')}\n`)
    config(copy('worktree-nas'), `[core]\n\tworktree = ${at('vol/nas/repo')}\n`)
    config(copy('excludes-nas'), `[core] excludesFile = ${at('vol/nas/config')}\n`)
    config(copy('order-nas'), `[diff]\n\torderFile = ${at('vol/nas/config')}\n`)
    execFileSync('mkfifo', [at('home/fifo')])
    config(copy('config-fifo'), `[include]\n\tpath = ${at('home/fifo')}\n`)
    copy('alternates-fifo')
    execFileSync('mkfifo', [at('home/alternates-fifo/.git/objects/info/alternates')])
    // How a repository may be written (review of TODO 1475 2): the check has to read each of these the way git does, or refuse.
    link('vol/startup', '@home')
    link('vol/alias', '@vol/nas')
    const oid = String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: at('home/plain') })).trim()
    const nasInclude = `[include]\n\tpath = ${at('vol/nas/config')}\n`
    file(`${copy('head-upper')}/.git/HEAD`, `${oid.toUpperCase()}\n`)
    file(`${copy('head-upper-nas')}/.git/HEAD`, `${oid.toUpperCase()}\n`)
    config('home/head-upper-nas', nasInclude)
    file(`${copy('head-big-nas')}/.git/HEAD`, `ref: refs/heads/main\n${'x'.repeat(200_000)}`)
    config('home/head-big-nas', nasInclude)
    file(`${copy('head-junk')}/.git/HEAD`, 'junk\n')
    execFileSync('cp', ['-R', at('home/head-junk'), at('home/plain/junk')])
    file(`${copy('head-junk-common')}/.git/HEAD`, 'junk\n')
    file('home/head-junk-common/.git/commondir', `${at('vol/nas/repo/.git')}\n`)
    rmSync(at(`${copy('head-fifo')}/.git/HEAD`))
    execFileSync('mkfifo', [at('home/head-fifo/.git/HEAD')])
    dir('home/plain/tool/head')
    // Not a ref to git, which looks at this letter by letter: it goes on to `home/up`, whose `.git` names the refused volume.
    execFileSync('cp', ['-R', at('home/plain'), at('home/up/case')])
    file('home/up/case/.git/HEAD', 'REF: refs/heads/main\n')
    git(at('home'), 'init', '-q', '--separate-git-dir', at('home/store-out'), at('home/separate-out'))
    git(at('home'), 'init', '-q', '--separate-git-dir', at('home/separate-in/store'), at('home/separate-in'))
    git(at('home'), 'init', '-q', '--separate-git-dir', at('vol/nas/store'), at('home/separate-nas'))
    for (const name of ['crlf', 'startup']) git(at('home/plain'), 'worktree', 'add', '-q', at(`home/linked-${name}`))
    file('home/linked-crlf/.git', `gitdir: ${at('home/plain/.git/worktrees/linked-crlf')}\r\n\r\n`)
    file('home/plain/.git/worktrees/linked-crlf/commondir', '../..\r\n')
    file('home/linked-startup/.git', `gitdir: ${at('vol/startup/plain/.git/worktrees/linked-startup')}\n`)
    pointer('gitdir-space', ` ${at('vol/nas/repo/.git')}`)
    dir('home/gitdir-second')
    file('home/gitdir-second/.git', `x\ngitdir: ${at('vol/nas/repo/.git')}\n`)
    pointer('gitdir-nul', `${at('vol/nas/repo/.git')}\0/../x`)
    file(`${copy('commondir-space')}/.git/commondir`, ` ${at('vol/nas/repo/.git')}\n`)
    config(copy('latin1'), '')
    appendFileSync(at('home/latin1/.git/config'), Buffer.from('[user]\n\tname = Andr\xe9\n', 'latin1'))
    const up = '../'.repeat(20)
    config(copy('prefix-nas'), `[include]\n\tpath = "%(prefix)/${up}${at('vol/nas/config').slice(1)}"\n`)
    config(copy('prefix'), `[core]\n\tattributesFile = "%(prefix)/etc/gitattributes"\n`)
    dir('home/inc-a')
    dir('home/inc-b')
    file('home/inc-a/shared', '[include]\n\tpath = next\n')
    link('home/inc-b/shared', '../inc-a/shared')
    link('home/inc-b/next', '@vol/nas/config')
    config(copy('include-twice'), `[include]\n\tpath = ${at('home/inc-a/shared')}\n[include]\n\tpath = ${at('home/inc-b/shared')}\n`)
    config(copy('worktree-tilde'), `[core]\n\tworktree = ~/x\n`)
    dir('home/worktree-tilde/.git/~')
    link('home/worktree-tilde/.git/~/x', '@vol/nas/repo')
    dir('home/outer')
    execFileSync('cp', ['-R', at('home/plain/.git'), at('home/outer/inner-git')])
    dir('home/outer/in')
    execFileSync('mv', [at('home/outer/inner-git'), at('home/outer/in/.git')])
    config('home/outer/in', `[core]\n\tworktree = ../..\n\texcludesFile = ex\n`)
    link('home/outer/ex', '@vol/nas/config')
    // A `..` after a link: the kernel (and git) goes up from where the link leads; folded as text it is another folder, which names the refused volume.
    dir('home/far/deep')
    link('home/hop', '@home/far/deep')
    execFileSync('cp', ['-R', at('home/plain/.git'), at('home/far/store')])
    execFileSync('cp', ['-R', at('home/plain/.git'), at('home/store')])
    file('home/store/commondir', `${at('vol/nas/repo/.git')}\n`)
    pointer('gitdir-hop', `${at('home/hop')}/../store`)
    copy('commondir-hop')
    link('home/commondir-hop/.git/hop', '@home/far/deep')
    file('home/commondir-hop/.git/commondir', 'hop/../store\n')
    dir('home/commondir-hop/.git/store')
    link('home/commondir-hop/.git/store/config', '@vol/nas/config')
    // `objects` / `refs` that git cannot enter (`access(X_OK)`): not a git dir, so it goes on to `home/up`.
    for (const [name, part] of [['objects-file', 'objects'], ['refs-file', 'refs'], ['objects-shut', 'objects']] as const) {
      execFileSync('cp', ['-R', at('home/plain'), at(`home/up/${name}`)])
      if (name === 'objects-shut') chmodSync(at(`home/up/${name}/.git/${part}`), 0o644)
      else {
        rmSync(at(`home/up/${name}/.git/${part}`), { recursive: true })
        file(`home/up/${name}/.git/${part}`)
      }
    }
    // `:(optional)`: git 2.54 takes it off for the other keys and reads it as part of the name in an include.
    config(copy('optional-literal'), `[include]\n\tpath = :(optional)/to-nas/config\n`)
    dir('home/optional-literal/.git/:(optional)')
    link('home/optional-literal/.git/:(optional)/to-nas', '@vol/nas')
    config(copy('optional-include'), `[include]\n\tpath = :(optional)${at('vol/nas/config')}\n`)
    config(copy('optional-excludes'), `[core]\n\texcludesFile = :(optional)${at('vol/nas/config')}\n`)
    config(copy('optional-excludes-literal'), `[core]\n\texcludesFile = :(optional)/to-nas/config\n`)
    dir('home/optional-excludes-literal/:(optional)')
    link('home/optional-excludes-literal/:(optional)/to-nas', '@vol/nas')
    config(copy('optional-home'), `[include]\n\tpath = :(optional)${at('home/extra.config')}\n[core]\n\texcludesFile = :(optional)~/no-such-file-aios\n`)
    // The startup disk's name in the volumes folder (`/Volumes/Macintosh HD` -> `/`): judged by where it leads.
    file(`${copy('commondir-startup')}/.git/commondir`, `${at('vol/startup/commondir-startup/.git')}\n`)
    config(copy('worktree-startup'), `[core]\n\tworktree = ${at('vol/startup/worktree-startup')}\n`)
    config(copy('include-startup'), `[include]\n\tpath = ${at('vol/startup/extra.config')}\n`)
    pointer('gitdir-startup-mail', at('vol/startup/Library/Mail/repo/.git'))
    pointer('gitdir-startup-ssh', at('vol/startup/.ssh/repo/.git'))
    pointer('gitdir-alias', at('vol/alias/repo/.git'))
    file(`${copy('commondir-alias')}/.git/commondir`, `${at('vol/alias/repo/.git')}\n`)
    config(copy('worktree-alias'), `[core]\n\tworktree = ${at('vol/alias/repo')}\n`)
    config(copy('include-alias'), `[include]\n\tpath = ${at('vol/alias/config')}\n`)
    // ... and that name behind the data volume's (judged by its everyday name, `everydayPath`).
    pointer('gitdir-data-startup', `${DATA}${at('vol/startup/plain/.git')}`)
    file(`${copy('commondir-data-startup')}/.git/commondir`, `${DATA}${at('vol/startup/commondir-data-startup/.git')}\n`)
    config(copy('worktree-data-startup'), `[core]\n\tworktree = ${DATA}${at('vol/startup/worktree-data-startup')}\n`)
    config(copy('include-data-startup'), `[include]\n\tpath = ${DATA}${at('vol/startup/extra.config')}\n`)
    pointer('gitdir-data-alias', `${DATA}${at('vol/alias/repo/.git')}`)
    // A linked worktree whose back pointer names a refused place.
    git(at(copy('back-main')), 'worktree', 'add', '-q', at('home/back'))
    file('home/back-main/.git/worktrees/back/gitdir', `${at('vol/nas/repo/.git')}\n`)

    broker = new CapabilityBroker({
      scope: {
        get rules() {
          return access.exclusionRules
        }
      },
      forbiddenPlace: (path) => access.forbiddenPlace(path),
      refusedPlace: (step) => access.refusedPlace(step),
      audit: { record: () => undefined } as unknown as AuditLog,
      credentials: {} as CredentialStore,
      policyOf: (id) => ({
        id,
        declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: false, gitRead: true },
        consented: new Set(['git', 'fs'])
      }),
      index: { put: async () => undefined, remove: async () => undefined },
      notify: () => undefined,
      git: { run }
    })
  }, 60_000)

  afterAll(() => {
    vi.unstubAllEnvs()
    chmodSync(at('home/up/objects-shut/.git/objects'), 0o755)
  })

  const status = async (path: string): Promise<string> => {
    const repo = pathToUri(at(path))
    broker.grantRepository(PLUGIN, repo)
    touched.length = 0
    run.mockClear()
    try {
      await broker.handle(PLUGIN, { capability: 'git', op: 'status', repo })
      return 'pass'
    } catch (err) {
      return (err as { reason?: string }).reason ?? String(err)
    }
  }
  /** `[folder, answer]`. */
  const TABLE: readonly (readonly [string, string])[] = [
    ['home/plain', 'pass'],
    ['home/plain/sub', 'pass'],
    ['home/plain/hollow', 'pass'],
    ['home/plain-link', 'pass'],
    ['home/linked', 'pass'],
    ['vol/work/repo', 'pass'],
    ['home/work-link', 'pass'],
    ['home/linked-work', 'pass'],
    ['home/hooks', 'pass'],
    ['home/lfs', 'pass'],
    ['home/include-home', 'pass'],
    ['home/include-gone', 'pass'],
    ['home/attributes-home', 'pass'],
    ['home/super', 'pass'],
    ['home/super/module', 'unsupported-repo'],
    ['home/pointer', 'unsupported-repo'],
    ['home/bare', 'not-a-repo'],
    ['home/alternates', 'unsupported-repo'],
    // git is asked where the repository is, which reads none of what is planted here (a linked `HEAD` is not followed, the back pointer is ours to read).
    ['home/HEAD-nas', 'not-a-repo'],
    ['home/alternates-fifo', 'unsupported-repo'],
    ['home/back', 'unsupported-repo'],
    ['home/head-upper', 'pass'],
    ['home/head-junk', 'not-a-repo'],
    ['home/plain/junk', 'pass'], // git goes on to the repository around it
    ['home/plain/tool', 'pass'], // a folder named `head`
    ['home/separate-out', 'unsupported-repo'],
    ['home/separate-in', 'pass'],
    ['home/linked-crlf', 'pass'],
    ['home/linked-startup', 'pass'],
    ['home/commondir-startup', 'pass'],
    ['home/worktree-startup', 'pass'],
    ['home/include-startup', 'pass'],
    ['home/latin1', 'pass'],
    ['home/include-data-startup', 'pass'],
    ['home/worktree-data-startup', 'pass'],
    ['home/commondir-data-startup', 'pass'],
    ['home/gitdir-data-startup', 'unsupported-repo'],
    ['home/gitdir-hop', 'unsupported-repo'],
    ['home/commondir-hop', 'unsupported-repo'],
    ['home/optional-home', 'pass'],
    // Not read as that path by git, so there is nothing to refuse; nothing of ours may read it so either.
    ['home/gitdir-space', 'not-a-repo'],
    ['home/gitdir-second', 'not-a-repo'],
    ['home/commondir-space', 'not-a-repo'],
    // Below: git is not started at all. The answer before is named where it moved; `pass` before means git did read the refused place.
    ['home/linked-nas', 'excluded'],
    ['home/gitdir-nas', 'excluded'], // unsupported-repo
    ['home/gitdir-relative', 'excluded'], // unsupported-repo
    ['home/gitdir-dots', 'excluded'], // unsupported-repo
    ['home/gitdir-data', 'excluded'], // unsupported-repo
    ['home/gitdir-gone', 'excluded'], // not-a-repo
    ['home/gitdir-ssh', 'excluded'], // unsupported-repo
    ['home/gitdir-mail', 'excluded'], // not-a-repo
    ['home/gitdir-link', 'excluded'], // unsupported-repo
    ['home/git-link', 'excluded'], // unsupported-repo
    ['home/up/a/b', 'excluded'], // unsupported-repo
    ['home/commondir', 'excluded'], // unsupported-repo
    ['home/objects-nas', 'unsupported-repo'],
    ['home/refs-nas', 'unsupported-repo'],
    ['home/index-nas', 'unsupported-repo'],
    ['home/config-nas', 'unsupported-repo'], // pass
    ['home/exclude-link', 'unsupported-repo'], // pass
    ['home/include-nas', 'excluded'], // pass
    ['home/include-if', 'excluded'], // pass (the condition does not hold, so git did not read it)
    ['home/include-nested', 'excluded'], // pass
    ['home/include-tilde', 'excluded'], // pass
    ['home/worktree-nas', 'excluded'], // not-a-repo
    ['home/excludes-nas', 'excluded'], // pass
    ['home/order-nas', 'excluded'], // pass
    ['home/head-upper-nas', 'excluded'], // pass
    ['home/head-big-nas', 'excluded'], // pass
    ['home/head-junk-common', 'excluded'], // not-a-repo
    ['home/up/case', 'excluded'], // unsupported-repo
    ['home/head-fifo', 'unsupported-repo'], // timeout
    ['home/separate-nas', 'excluded'], // unsupported-repo
    ['home/gitdir-nul', 'unsupported-repo'],
    ['home/prefix-nas', 'excluded'], // pass
    ['home/prefix', 'excluded'], // pass
    ['home/include-twice', 'excluded'], // pass
    ['home/worktree-tilde', 'excluded'], // not-a-repo
    ['home/outer/in', 'excluded'], // pass
    ['home/gitdir-startup-mail', 'excluded'], // not-a-repo
    ['home/gitdir-startup-ssh', 'excluded'], // unsupported-repo
    ['home/gitdir-alias', 'excluded'], // unsupported-repo
    ['home/commondir-alias', 'excluded'], // unsupported-repo
    ['home/worktree-alias', 'excluded'], // not-a-repo
    ['home/include-alias', 'excluded'], // pass
    ['home/gitdir-data-alias', 'excluded'], // unsupported-repo
    ['home/up/objects-file', 'excluded'],
    ['home/up/refs-file', 'excluded'],
    ['home/up/objects-shut', 'excluded'],
    ['home/optional-literal', 'excluded'],
    ['home/optional-include', 'excluded'],
    ['home/optional-excludes', 'excluded'],
    ['home/optional-excludes-literal', 'excluded'],
    ['home/config-fifo', 'unsupported-repo'] // timeout (git waits for a writer)
  ]
  const started = TABLE.findIndex(([path]) => path === 'home/linked-nas')
  it.each(TABLE)('%s', async (path, expected) => {
    expect(await status(path)).toBe(expected)
    expect(forbiddenTouches()).toEqual([])
    // At `/`: one config file is listed by itself, no repository is looked for.
    const inRepository = run.mock.calls.filter(([, options]) => options.cwd !== '/')
    expect(inRepository.length > 0).toBe(TABLE.findIndex(([row]) => row === path) < started)
  })
  it('a `commondir` with a `..` after a link: nothing below the folder its text would fold to is looked at', async () => {
    expect(await status('home/commondir-hop')).toBe('unsupported-repo')
    expect(follows(at('home/commondir-hop/.git/store'))).toEqual([])
  })
  it('a plain repository starts no extra git process, though a branch is named like a key', async () => {
    config(copy('branchy'), '[branch "worktree-x"]\n\tremote = o\n')
    expect(await status('home/branchy')).toBe('pass')
    expect(run.mock.calls.map(([, options]) => options.cwd === '/')).toEqual([false, false])
  })
  it('a repository that lies in another home, or a link that goes there, is refused without a look', async () => {
    dir('home/gitdir-other')
    file('home/gitdir-other/.git', 'gitdir: /Users/someone-else/repo/.git\n')
    dir('home/objects-other')
    execFileSync('cp', ['-R', at('home/plain/.git'), at('home/objects-other/.git')])
    rmSync(at('home/objects-other/.git/objects'), { recursive: true })
    link('home/objects-other/.git/objects', '/net/host/objects')
    expect(await status('home/gitdir-other')).toBe('excluded')
    expect(await status('home/objects-other')).toBe('unsupported-repo')
    expect(touched.filter((call) => /^\/(net|Users\/someone-else)/.test(call.path))).toEqual([])
  })
})
