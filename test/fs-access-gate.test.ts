/**
 * TODO 1475 1: `FsAccess.assertAllowed`, the one gate for paths from the renderer, as a table of "shape of the path x answer".
 *
 * The table was written against the code before the change; a row whose answer the change moved says so (`moved from`).
 * `node:fs` is the real one with the calls recorded, so the second half can check that a refused link was never followed into the place it
 * points at. The "volumes folder" and the TCC / cloud folders are directories in a temp tree; no real volume is touched.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'

const touched = vi.hoisted(() => [] as { readonly op: string; readonly path: string }[])

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const spy =
    (op: string, call: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      touched.push({ op, path: String(args[0]) })
      return call(...(args as never[]))
    }
  const realpathSync = Object.assign(spy('realpath', fs.realpathSync as never), { native: spy('realpath', fs.realpathSync.native as never) })
  return {
    ...fs,
    readdirSync: spy('readdir', fs.readdirSync as never),
    lstatSync: spy('lstat', fs.lstatSync as never),
    statSync: spy('stat', fs.statSync as never),
    readlinkSync: spy('readlink', fs.readlinkSync as never),
    realpathSync
  }
})

const { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
const { PathDenied } = await import('../src/common/fs-policy.js')
const { isSameOrUnderPath, pathToUri } = await import('../src/common/uri.js')
const { FsAccess } = await import('../src/main/fs/access.js')
const { safeRealPath, safeRealPathSync } = await import('../src/main/fs/safe-real-path.js')
const { ThumbnailCache } = await import('../src/main/recent/thumbnail.js')
const { listDirectoryGuarded } = await import('../src/main/ipc/handlers.js')
const { FileDescriber } = await import('../src/main/fs/describe.js')
const { makeTestDir } = await import('./helpers/tmp.js')
type PathAccess = import('../src/common/exclusions.js').PathAccess

let root: string
let access: InstanceType<typeof FsAccess>
/** The home itself lies on a volume that is not allowed (`/Volumes/Ext/me`). */
let onVolume: InstanceType<typeof FsAccess>
/** The home is a link to a folder on an allowed volume (`users/me` -> `vol/work/me`). */
let movedHome: InstanceType<typeof FsAccess>

const ACCESSES = ['read', 'write', 'edit', 'handoff'] as const satisfies readonly PathAccess[]

const answer = (fs: InstanceType<typeof FsAccess>, uri: string, asDirectory: boolean, kind: PathAccess): string => {
  try {
    fs.assertAllowed(uri, asDirectory, kind)
    return 'pass'
  } catch (err) {
    if (!(err instanceof PathDenied)) throw err
    return err.reason
  }
}

beforeAll(() => {
  root = realpathSync(makeTestDir('access-gate'))
  const dir = (path: string): void => void mkdirSync(join(root, path), { recursive: true })
  const file = (path: string): void => writeFileSync(join(root, path), 'x')
  /** `target` starting with `@` is relative to the temp root; anything else is written into the link as it is. */
  const link = (path: string, target: string): void => symlinkSync(target.startsWith('@') ? join(root, target.slice(1)) : target, join(root, path))

  for (const base of ['home/proj', 'vol/nas/proj', 'vol/work/proj', 'home/Library/Mail/proj', 'home/Library/CloudStorage/Drive/proj', 'home/.ssh/proj', 'vol/ext/me/proj']) {
    dir(`${base}/sub`)
    dir(`${base}/node_modules/pkg`)
    dir(`${base}/build`)
    file(`${base}/package.json`)
    file(`${base}/a.txt`)
    file(`${base}/sub/b.txt`)
    file(`${base}/node_modules/pkg/index.js`)
  }
  dir('home/docs/build')
  dir('home/Library/Mobile Documents/com~apple~CloudDocs')
  file('home/Library/Mobile Documents/com~apple~CloudDocs/i.txt')
  file('home/.netrc')

  link('home/to-proj', '@home/proj')
  link('home/to-file', '@home/proj/a.txt')
  link('home/to-work', '@vol/work/proj')
  link('home/to-work-file', '@vol/work/proj/a.txt')
  link('home/to-nas', '@vol/nas/proj')
  link('home/to-nas-file', '@vol/nas/proj/a.txt')
  link('home/to-nas-gone', '@vol/nas/proj/gone.txt')
  link('home/to-unmounted', '@vol/away/proj')
  link('home/to-mail', '@home/Library/Mail/proj')
  link('home/to-cloud', '@home/Library/CloudStorage/Drive/proj')
  link('home/to-ssh', '@home/.ssh/proj')
  link('home/to-icloud', '@home/Library/Mobile Documents/com~apple~CloudDocs')
  link('home/chain-1', 'chain-2')
  link('home/chain-2', 'to-proj')
  link('home/chain-nas-1', 'chain-nas-2')
  link('home/chain-nas-2', 'to-nas')
  link('home/broken', '@home/nowhere/x')
  link('home/loop', 'loop')
  // `..` after a link is taken from where the link leads, not from how it is written: this one is `<vol>/work/proj`, not `<home>/proj`.
  link('home/dotdot-work', 'to-work/../proj')
  dir('home/deep/side')
  link('home/deep/hop', '@home/deep/side')
  link('home/deep/side-nas', '@vol/nas/proj')
  link('home/dotdot-nas', 'deep/hop/../side-nas')
  // The shape of `/Volumes/Macintosh HD`: an entry of the volumes folder that is a link back to the startup disk.
  link('vol/startup', '@home')
  link('home/to-startup', '@vol/startup/proj')
  link('home/to-startup-mail', '@vol/startup/Library/Mail/proj')
  // An entry of the volumes folder that is a link to a volume that is not allowed.
  link('vol/alias', '@vol/nas')
  link('home/to-alias', '@vol/alias/proj')
  // From a volume that is allowed into one that is not, and back.
  link('vol/work/to-nas', '@vol/nas/proj')
  link('vol/ext/me/link', '@vol/ext/me/proj')
  // A cloud folder that leads back into the home.
  link('home/Library/CloudStorage/Drive/my', '@home/proj')
  link('home/drive', '@home/Library/CloudStorage/Drive/my')
  // The cloud folder of the home that lies on a volume.
  dir('vol/ext/me/Library/CloudStorage/Drive')
  file('vol/ext/me/Library/CloudStorage/Drive/a.png')
  link('vol/ext/me/to-cloud', '@vol/ext/me/Library/CloudStorage/Drive')
  // Another user's home and the autofs mounts. Only the links are made; nothing there is touched.
  link('home/to-net', '/net/host/share')
  link('home/to-autohome', '/home/someone/x')
  link('home/to-network', '/Network/Servers/x')
  link('home/to-other', '/Users/someone-else/repo')
  link('home/to-other-chain', 'to-other')
  link('home/to-data-volume', '/System/Volumes/Data/Volumes/NAS/x')
  // A home that is itself a link to an allowed volume, with a link written with the name of the home.
  dir('vol/work/me/Library/CloudStorage/Drive')
  file('vol/work/me/Library/CloudStorage/Drive/a.png')
  dir('users')
  link('users/me', '@vol/work/me')
  link('vol/work/me/pics', '@users/me/Library/CloudStorage/Drive')
  // The same with a `..` in the target (`join` would fold it, so it is written by hand).
  dir('vol/work/me/x')
  symlinkSync(`${root}/users/me/x/../Library/CloudStorage/Drive`, join(root, 'vol/work/me/dotpics'))
  // Folded as a string this is `<home>/Library/Mail`; it really leads to `<home>/deep/Mail`.
  dir('home/deep/Mail')
  file('home/deep/Mail/a.txt')
  link('home/Library/hop', '@home/deep/side')
  link('home/fold-mail', 'Library/hop/../Mail')

  access = new FsAccess(join(root, 'home'))
  access.rebuildRules([join(root, 'vol', 'work')], join(root, 'vol'))
  movedHome = new FsAccess(join(root, 'users', 'me'))
  movedHome.rebuildRules([join(root, 'vol', 'work')], join(root, 'vol'))
  onVolume = new FsAccess(join(root, 'vol', 'ext', 'me'))
  onVolume.rebuildRules([], join(root, 'vol'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  touched.length = 0
})

/** `[path, answer]`: the same answer for all four accesses, as a file and as a folder, unless an object says otherwise. */
type Answer = string | { readonly file?: string; readonly folder?: string; readonly handoff?: string; readonly rest?: string }
const expected = (value: Answer, asDirectory: boolean, kind: PathAccess): string | undefined => {
  if (typeof value === 'string') return value
  if (kind === 'handoff' && value.handoff !== undefined) return value.handoff
  return (asDirectory ? value.folder : value.file) ?? value.rest
}

const TABLE: readonly (readonly [string, Answer])[] = [
  // Plain paths.
  ['home', 'pass'],
  ['home/proj', 'pass'],
  ['home/proj/a.txt', 'pass'],
  ['home/proj/sub/b.txt', 'pass'],
  // Gone: a file, a folder on the way, a file used as a folder. The callers report it themselves (a stranded draft needs this).
  ['home/proj/gone.txt', 'pass'],
  ['home/gone/gone.txt', 'pass'],
  ['home/proj/a.txt/below', 'pass'],
  // Exclusions by name and by place.
  ['home/proj/node_modules', { file: 'excluded', folder: 'excluded', handoff: 'pass' }],
  ['home/proj/node_modules/pkg/index.js', 'pass'],
  ['home/proj/build', { file: 'excluded', folder: 'excluded', handoff: 'pass' }],
  ['home/docs/build', 'pass'],
  ['home/.ssh/proj/a.txt', 'excluded'],
  ['home/Library/Mail/proj/a.txt', 'excluded'],
  ['home/Library/CloudStorage/Drive/proj/a.txt', { rest: 'excluded', handoff: 'pass' }],
  ['home/Library/Mobile Documents/com~apple~CloudDocs/i.txt', 'pass'],
  // Volumes.
  ['vol/work/proj/a.txt', 'pass'],
  ['vol/work/proj/gone.txt', 'pass'],
  ['vol/work/proj/node_modules/pkg/index.js', 'pass'],
  ['vol/nas/proj/a.txt', 'excluded'],
  ['vol/away/proj/a.txt', 'excluded'],
  // Links that stay in the home.
  ['home/to-proj', 'pass'],
  ['home/to-proj/a.txt', 'pass'],
  ['home/to-proj/gone.txt', 'pass'],
  ['home/to-file', 'pass'],
  ['home/chain-1', 'pass'],
  ['home/chain-1/sub/b.txt', 'pass'],
  ['home/to-icloud/i.txt', 'pass'],
  ['home/broken', 'symlink-escape'],
  ['home/broken/below', 'pass'],
  ['home/loop', 'symlink-escape'],
  ['home/loop/below', 'pass'],
  // Links into an allowed volume.
  ['home/to-work', 'pass'],
  ['home/to-work/a.txt', 'pass'],
  ['home/to-work/gone.txt', 'pass'],
  ['home/to-work/node_modules/pkg/index.js', 'pass'],
  ['home/to-work-file', 'pass'],
  ['home/dotdot-work/a.txt', 'pass'],
  // Links into a place that is refused. TODO 1475 moved the marked rows: whether anything is there cannot be known without touching the place,
  // so a folder that is gone (or a volume that is not mounted) is refused like the rest. Before, `realpath` failed there and the path passed as "gone".
  ['home/to-nas', 'symlink-escape'],
  ['home/to-nas/a.txt', 'symlink-escape'],
  ['home/to-nas/sub/b.txt', 'symlink-escape'],
  ['home/to-nas/gone.txt', 'symlink-escape'],
  ['home/to-nas/gone/gone.txt', 'symlink-escape'], // moved from `pass`
  // Moved from `excluded` (only the reason): that a `build` lies beside a project marker, or is a folder at all, was read from the volume.
  ['home/to-nas/build', 'symlink-escape'],
  ['home/to-nas-file', 'symlink-escape'],
  ['home/to-nas-gone', 'symlink-escape'],
  ['home/to-unmounted', 'symlink-escape'],
  ['home/to-unmounted/a.txt', 'symlink-escape'], // moved from `pass`
  // The link of the startup disk leads back into the home; written directly it is refused as any path under the volumes folder.
  ['home/to-startup', 'pass'],
  ['home/to-startup/a.txt', 'pass'],
  ['home/to-startup/gone.txt', 'pass'],
  ['vol/startup/proj/a.txt', 'excluded'],
  ['home/chain-nas-1/a.txt', 'symlink-escape'],
  ['home/dotdot-nas/a.txt', 'symlink-escape'],
  ['vol/work/to-nas/a.txt', 'symlink-escape'],
  ['home/to-mail', 'symlink-escape'],
  ['home/to-mail/a.txt', 'symlink-escape'],
  ['home/to-mail/gone/gone.txt', 'symlink-escape'], // moved from `pass`
  ['home/to-ssh/a.txt', 'symlink-escape'],
  ['home/to-cloud/a.txt', { rest: 'symlink-escape', handoff: 'pass' }],
  ['home/to-cloud/gone/gone.txt', { rest: 'symlink-escape', handoff: 'pass' }], // moved from `pass`
  // Moved from `pass`: it comes back into the home, but the way there is a file of the cloud folder (the Broker refuses it too).
  ['home/drive/a.txt', { rest: 'symlink-escape', handoff: 'pass' }],
  // Moved from `pass`: a target with `..` is also judged folded as a string, though this one leads elsewhere (the walk always did so in the Broker).
  ['home/fold-mail/a.txt', 'symlink-escape'],
  ['home/to-other-chain/a.txt', 'symlink-escape'] // moved from `pass`: nobody there, so it passed as "gone"
]

describe('FsAccess.assertAllowed: the answers', () => {
  it.each(TABLE)('%s', (path, value) => {
    for (const asDirectory of [false, true]) {
      for (const kind of ACCESSES) {
        expect(answer(access, pathToUri(join(root, path)), asDirectory, kind), `${kind} dir=${asDirectory}`).toBe(expected(value, asDirectory, kind))
      }
    }
  })

  it('TODO 1491: refused only because an allowed volume is not there says so, for every access, and still touches nothing on it', () => {
    const away = new FsAccess(join(root, 'home'))
    away.rebuildRules([], join(root, 'vol'))
    away.setConfiguredVolumes(() => [join(root, 'vol', 'nas'), join(root, 'home')])
    const rows: readonly (readonly [string, string])[] = [
      ['vol/nas/proj/a.txt', 'volume-away'],
      ['home/to-nas/a.txt', 'volume-away'],
      ['home/to-nas-file', 'volume-away'],
      ['home/chain-nas-1/a.txt', 'volume-away'],
      // Not a volume the user allowed, or a place refused anyway.
      ['vol/work/proj/a.txt', 'excluded'],
      ['home/to-work/a.txt', 'symlink-escape'],
      ['home/to-mail/a.txt', 'symlink-escape'],
      ['home/.ssh/proj/a.txt', 'excluded'],
      ['home/proj/a.txt', 'pass']
    ]
    for (const [path, value] of rows) {
      for (const kind of ['read', 'write', 'edit'] as const) expect(answer(away, pathToUri(join(root, path)), false, kind), `${path} ${kind}`).toBe(value)
    }
    expect(touched.filter((call) => isSameOrUnderPath(call.path, join(root, 'vol', 'nas')))).toEqual([])
  })

  it('returns the path as it was written, not where the link leads', () => {
    for (const path of ['home/to-proj/a.txt', 'home/to-work/a.txt', 'home/chain-1']) {
      expect(access.assertAllowed(pathToUri(join(root, path)), false)).toBe(join(root, path))
    }
  })

  it('anything that is not a file URI is refused, a credentials file name is refused as a file, and `/` passes', () => {
    for (const uri of ['', 'relative/a.txt', '/abs/a.txt', 'thread://1', 'https://example.com/a', 'FILE:///a']) {
      expect(answer(access, uri, false, 'read'), uri).toBe('not-a-file-uri')
    }
    expect(answer(access, pathToUri(join(root, 'home/.netrc')), false, 'read')).toBe('excluded')
    expect(answer(access, pathToUri('/'), true, 'read')).toBe('pass')
  })

  it('a home that lies on a volume that is not allowed still opens', () => {
    for (const path of ['vol/ext/me', 'vol/ext/me/proj/a.txt', 'vol/ext/me/link/a.txt', 'vol/ext/me/link/node_modules/pkg/index.js', 'vol/ext/me/proj/gone.txt']) {
      for (const kind of ACCESSES) expect(answer(onVolume, pathToUri(join(root, path)), false, kind), `${path} ${kind}`).toBe('pass')
    }
    expect(answer(onVolume, pathToUri(join(root, 'vol/ext/other.txt')), false, 'read')).toBe('excluded')
  })

  it('a home that is a link to an allowed volume: its files open, and a link written with its name into the cloud folder is refused', () => {
    const uri = (path: string): string => pathToUri(join(root, 'users/me', path))
    expect(answer(movedHome, uri('gone.txt'), false, 'read')).toBe('pass')
    expect(answer(movedHome, uri('Library/CloudStorage/Drive/a.png'), false, 'read')).toBe('excluded')
    // Moved from `pass`: the real path (`<vol>/work/me/Library/...`) matches no rule, only the target as it is written does.
    expect(answer(movedHome, uri('pics/a.png'), false, 'read')).toBe('symlink-escape')
    expect(answer(movedHome, uri('pics/a.png'), false, 'handoff')).toBe('pass')
  })

  it('a folder under a link through the startup disk\'s name in the volumes folder is listed, and its files show the name only on hover', async () => {
    const uri = (path: string): string => pathToUri(join(root, path))
    const listing = { uri: uri('home/to-startup'), entries: [], live: true, reason: null }
    const listDirectory = vi.fn(async () => listing)
    expect(await listDirectoryGuarded(access, { listDirectory }, uri('home/to-startup'), {})).toBe(listing)
    expect(listDirectory).toHaveBeenCalledOnce()
    const describeImpl = vi.fn()
    expect(await new FileDescriber(access, { describe: describeImpl }).describe(uri('home/to-startup/a.txt'))).toEqual({ status: 'skipped' })
    expect(describeImpl).not.toHaveBeenCalled()
  })

  it('stat: an entry, a link as itself, null for a gone one, and a throw for a refused one', () => {
    const stat = (path: string): unknown => access.stat(pathToUri(join(root, path)))
    expect(stat('home/proj')).toMatchObject({ isDirectory: true, name: 'proj' })
    expect(stat('home/to-work/a.txt')).toMatchObject({ isDirectory: false, size: 1 })
    expect(stat('home/to-proj')).toMatchObject({ isDirectory: false })
    expect(stat('home/proj/gone.txt')).toBeNull()
    expect(() => stat('home/to-nas')).toThrow('symlink-escape')
  })
})

describe('FsAccess.assertAllowed: a refused place is not touched (TODO 1475)', () => {
  /** The calls that name a path in `dirs`, and the calls other than `lstat` / `readlink` that name the link itself (those follow it). */
  const touches = (dirs: readonly string[], links: readonly string[]): string[] =>
    touched
      .filter(
        (call) =>
          dirs.some((dir) => isSameOrUnderPath(call.path, join(root, dir))) ||
          (links.some((link) => isSameOrUnderPath(call.path, join(root, link))) &&
            !(links.some((link) => call.path === join(root, link)) && (call.op === 'lstat' || call.op === 'readlink')))
      )
      .map((call) => `${call.op} ${call.path.slice(root.length)}`)

  it.each([
    ['home/to-nas', 'home/to-nas'],
    ['home/to-nas/a.txt', 'home/to-nas'],
    ['home/to-nas/build', 'home/to-nas'],
    ['home/to-nas/gone/gone.txt', 'home/to-nas'],
    ['home/to-nas-file', 'home/to-nas-file'],
    ['home/to-nas-gone', 'home/to-nas-gone'],
    ['home/to-unmounted/a.txt', 'home/to-unmounted'],
    ['home/chain-nas-1/a.txt', 'home/chain-nas-1'],
    ['home/dotdot-nas/a.txt', 'home/dotdot-nas'],
    ['vol/work/to-nas/a.txt', 'vol/work/to-nas'],
    ['home/to-startup-mail/a.txt', 'home/to-startup-mail'],
    ['home/to-alias/a.txt', 'home/to-alias'],
    ['home/to-mail', 'home/to-mail'],
    ['home/to-mail/a.txt', 'home/to-mail'],
    ['home/to-cloud/a.txt', 'home/to-cloud']
  ])('%s', (path, link) => {
    for (const asDirectory of [false, true]) {
      for (const kind of ACCESSES) {
        // Handing a cloud file to an outside app is allowed, so it is resolved like any other path.
        if (kind === 'handoff' && link === 'home/to-cloud') continue
        touched.length = 0
        expect(answer(access, pathToUri(join(root, path)), asDirectory, kind), `${kind} dir=${asDirectory}`).toBe('symlink-escape')
        expect(touches(['vol/nas', 'vol/away', 'home/Library/Mail', 'home/Library/CloudStorage'], [link]), `${kind} dir=${asDirectory}`).toEqual([])
      }
    }
    touched.length = 0
    expect(() => access.stat(pathToUri(join(root, path)))).toThrow('symlink-escape')
    expect(touches(['vol/nas', 'vol/away', 'home/Library/Mail', 'home/Library/CloudStorage'], [link])).toEqual([])
  })

  it.each(['to-net', 'to-autohome', 'to-network', 'to-other', 'to-other-chain', 'to-data-volume'])('a link into an autofs mount or another home: %s', (name) => {
    for (const kind of ACCESSES) {
      // A system area is handed to an outside app as before; only the autofs mounts and other homes are not.
      if (kind === 'handoff' && name === 'to-data-volume') continue
      for (const path of [`home/${name}`, `home/${name}/a.txt`]) {
        touched.length = 0
        expect(answer(access, pathToUri(join(root, path)), false, kind), `${path} ${kind}`).toBe('symlink-escape')
        expect(touches([], [`home/${name}`]), `${path} ${kind}`).toEqual([])
        expect(touched.filter((call) => /^\/(net|home|network|system|users\/someone-else)(\/|$)/i.test(call.path)), `${path} ${kind}`).toEqual([])
      }
    }
  })

  it('the cloud folder of a home that lies on a volume', () => {
    for (const path of ['vol/ext/me/to-cloud', 'vol/ext/me/to-cloud/a.png', 'vol/ext/me/to-cloud/gone/a.png']) {
      for (const kind of ['read', 'write', 'edit'] as const) {
        touched.length = 0
        expect(answer(onVolume, pathToUri(join(root, path)), false, kind), `${path} ${kind}`).toBe('symlink-escape')
        expect(touches(['vol/ext/me/Library/CloudStorage'], ['vol/ext/me/to-cloud']), `${path} ${kind}`).toEqual([])
      }
      expect(answer(onVolume, pathToUri(join(root, path)), false, 'handoff'), path).toBe('pass')
    }
  })

  it('a path refused as it is written touches nothing at all', () => {
    for (const path of [join(root, 'vol/nas/proj/a.txt'), join(root, 'home/Library/Mail/proj'), join(root, 'home/.ssh/proj/a.txt'), '/net/host/share', '/Users/someone-else/repo']) {
      touched.length = 0
      for (const kind of ACCESSES) expect(answer(access, pathToUri(path), true, kind), path).toBe('excluded')
      expect(touched, path).toEqual([])
    }
  })

  it('a chain as long as the two `realpath` calls of `resolvePath` can follow together is still walked to its end', () => {
    // 25 links for the folder and 25 for the file: each is under the limit of one `realpath` (32), the sum is over the 40 of `safeRealPath`.
    const long = join(root, 'home', 'long')
    const end = join(long, 'end')
    mkdirSync(end, { recursive: true })
    for (let i = 0; i < 25; i += 1) {
      symlinkSync(i === 24 ? end : `d${i + 1}`, join(long, `d${i}`))
      symlinkSync(i === 24 ? join(root, 'vol/nas/proj/a.txt') : `f${i + 1}`, join(end, `f${i}`))
    }
    touched.length = 0
    expect(answer(access, pathToUri(join(long, 'd0', 'f0')), false, 'read')).toBe('symlink-escape')
    expect(touched.filter((call) => call.op === 'realpath')).toEqual([])
  })

  it('an allowed volume that is taken back is refused through the link from then on, without a touch', () => {
    const fs = new FsAccess(join(root, 'home'))
    const uri = pathToUri(join(root, 'home/to-work/a.txt'))
    fs.rebuildRules([join(root, 'vol', 'work')], join(root, 'vol'))
    expect(answer(fs, uri, false, 'read')).toBe('pass')
    fs.rebuildRules([], join(root, 'vol'))
    touched.length = 0
    expect(answer(fs, uri, false, 'read')).toBe('symlink-escape')
    expect(touches(['vol/work'], ['home/to-work'])).toEqual([])
  })
})

describe('safeRealPath / safeRealPathSync: a `..` in a link target is taken from where the walk stands (TODO 1475)', () => {
  it('both follow it to the same place as the kernel, and both stop before a forbidden step', async () => {
    const forbidden = (path: string): boolean => isSameOrUnderPath(path, join(root, 'vol/nas'))
    for (const [path, target] of [
      ['home/dotdot-work/a.txt', 'vol/work/proj/a.txt'],
      ['home/chain-1/a.txt', 'home/proj/a.txt'],
      ['home/dotdot-nas/a.txt', null]
    ] as const) {
      const real = target === null ? null : join(root, target)
      // `.native`: the plain `realpathSync` of Node folds the `..` as a string and names another file.
      if (real !== null) expect(realpathSync.native(join(root, path))).toBe(real)
      expect(safeRealPathSync(join(root, path), forbidden), path).toBe(real)
      expect(await safeRealPath(join(root, path), forbidden), path).toBe(real)
    }
  })
  it.each(['pics', 'dotpics'])('a link written with the name of a linked home into the cloud folder is refused by both, and no thumbnail is loaded: %s', async (name) => {
    const path = join(root, 'users/me', name, 'a.png')
    const forbidden = (step: string): boolean => movedHome.forbiddenPlace(step)
    expect(safeRealPathSync(path, forbidden)).toBeNull()
    expect(await safeRealPath(path, forbidden)).toBeNull()
    const load = vi.fn(async () => 'data:image/png;base64,AA==')
    // The gate of the URI is left open here, so that the place check of the thumbnail itself is what refuses.
    const cache = new ThumbnailCache({ assertAllowed: () => path }, load, undefined, undefined, undefined, forbidden)
    expect(await cache.thumbnailFor(pathToUri(path))).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })
})
