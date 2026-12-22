/**
 * TODO 1466: a place that is refused anyway (a volume that is not allowed, a TCC place) is refused by its string, before anything touches it.
 *
 * - The parent marker lookup (`project-marker.ts`) runs only for a path the string rules did not exclude, and the verdicts stay what they were
 *   (a table against the earlier formula; the one intended difference is `'handoff'` into a place that never gets I/O).
 * - `grantRepository` / `git` / `fs.read` of the Broker walk the links by string before `realpath` follows them.
 * `node:fs` is the real one, with the calls recorded. The "volumes folder" is a directory in a temp tree; no real volume or TCC place is touched.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { homedir } from 'node:os'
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

const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } = await import('node:fs')
const { classify, classifyAccess, classifyReference } = await import('../src/common/exclusions.js')
const { classifyAccessOnDisk, classifyOnDisk, classifyReferenceOnDisk, dirHasProjectMarker } = await import('../src/common/project-marker.js')
const { resolvePath } = await import('../src/common/fs-policy.js')
const { isSameOrUnderPath, pathToUri } = await import('../src/common/uri.js')
const { CapabilityBroker } = await import('../src/main/capability/broker.js')
const { ViewerBroker } = await import('../src/main/capability/viewer.js')
const { forbiddenPlaceOf } = await import('../src/main/fs/safe-real-path.js')
const { GIT_WORKTREE } = await import('../src/shared/plugin-git.js')
const { makeTestDir, testExclusions } = await import('./helpers/tmp.js')
type ExclusionRules = import('../src/common/exclusions.js').ExclusionRules
type PathAccess = import('../src/common/exclusions.js').PathAccess
type PluginPolicy = import('../src/main/capability/broker.js').PluginPolicy
type AuditLog = import('../src/main/capability/audit.js').AuditLog
type CredentialStore = import('../src/main/capability/credentials.js').CredentialStore

const PLUGIN = 'test.place'
let root: string
/** The home of the rules: a folder in the temp tree, so the `~/Library/...` rows (TCC) lie in it. */
let home: string
let volumes: string
let rules: ExclusionRules
const at = (...parts: string[]): string => join(root, ...parts)
/** The recorded calls whose argument is `dir`, under it, or goes through the link `link`. */
const touches = (...dirs: string[]): string[] =>
  touched.filter((call) => dirs.some((dir) => isSameOrUnderPath(call.path, dir))).map((call) => `${call.op} ${call.path}`)

beforeAll(() => {
  root = realpathSync(makeTestDir('no-touch'))
  home = at('home')
  volumes = at('vol')
  rules = testExclusions(home, { volumesDir: volumes, allowedVolumes: [at('vol', 'work')] })
  for (const base of [at('vol', 'nas', 'proj'), at('vol', 'work', 'proj'), join(home, 'proj'), join(home, 'Library', 'Mail', 'proj'), join(home, '.ssh', 'proj')]) {
    mkdirSync(join(base, 'build'), { recursive: true })
    mkdirSync(join(base, 'src'))
    writeFileSync(join(base, 'package.json'), '{}')
    writeFileSync(join(base, 'src', 'a.txt'), 'x')
  }
  mkdirSync(join(home, 'docs', 'build'), { recursive: true })
  symlinkSync(at('vol', 'nas', 'proj'), join(home, 'to-nas'))
  symlinkSync(at('vol', 'work', 'proj'), join(home, 'to-work'))
  symlinkSync(join(home, 'Library', 'Mail', 'proj'), join(home, 'to-mail'))
  symlinkSync(at('vol', 'nas', 'proj', 'src', 'a.txt'), join(home, 'nas-file.txt'))
  symlinkSync(at('vol', 'nas', 'proj'), join(home, 'proj', 'nested'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  touched.length = 0
})

describe('the parent marker is looked up only for a path the string rules let through', () => {
  it('a `build` on a volume that is not allowed, in a TCC place or in a credentials folder is refused without reading its parent', () => {
    for (const path of [at('vol', 'nas', 'proj', 'build'), join(home, 'Library', 'Mail', 'proj', 'build'), join(home, '.ssh', 'proj', 'build')]) {
      for (const access of ['read', 'write', 'edit', 'handoff'] as const) {
        expect(classifyAccessOnDisk(path, 'build', true, rules, access).excluded, `${path} ${access}`).toBe(true)
        expect(() => resolvePath(path, { rules }, true, access), `${path} ${access}`).toThrow('excluded')
      }
      expect(classifyOnDisk(path, 'build', true, rules).excluded).toBe(true)
      expect(classifyReferenceOnDisk(path, 'build', true, rules).excluded).toBe(true)
    }
    expect(touched).toEqual([])
  })

  it('a `build` that passes the string rules still gets the marker of its parent (one readdir)', () => {
    for (const path of [join(home, 'proj', 'build'), at('vol', 'work', 'proj', 'build')]) {
      touched.length = 0
      expect(classifyAccessOnDisk(path, 'build', true, rules, 'read')).toEqual({ excluded: true, reason: 'generated' })
      expect(touched.map((call) => call.op)).toEqual(['readdir'])
    }
    expect(classifyAccessOnDisk(join(home, 'docs', 'build'), 'build', true, rules, 'read').excluded).toBe(false)
  })

  it('table: every verdict equals the earlier formula, except a handoff into a place that never gets I/O', () => {
    // Rules that reach every branch of the exceptions: the temp tree itself plays the trash, `/tmp` and a system area in turn.
    const row = (dir: string, reason: string): ExclusionRules['prefixes'][number] => ({ prefix: dir.toLowerCase(), raw: dir, action: 'exclude', reason })
    const variants: [string, ExclusionRules][] = [
      ['plain', rules],
      ...(['system', 'cache', 'credentials', 'app-internal'] as const).map((reason): [string, ExclusionRules] => {
        const dir = join(home, 'proj')
        return [
          reason,
          {
            ...rules,
            prefixes: [row(dir, reason), ...rules.prefixes],
            openableDirs: reason === 'system' ? [dir.toLowerCase()] : rules.openableDirs,
            referenceableDirs: reason === 'system' ? [dir.toLowerCase()] : rules.referenceableDirs,
            readOnlyDirs: reason === 'cache' ? [dir.toLowerCase()] : rules.readOnlyDirs
          }
        ]
      })
    ]
    const bases = [
      join(home, 'proj'),
      join(home, 'docs'),
      at('vol', 'work', 'proj'),
      at('vol', 'nas', 'proj'),
      join(home, 'Library', 'Mail', 'proj'),
      join(home, '.ssh', 'proj'),
      join(home, 'repo', '.claude', 'worktrees', 'a'),
      join(home, 'missing')
    ]
    const differences = new Set<string>()
    let checked = 0
    for (const [variant, r] of variants) {
      for (const base of bases) {
        const marked = dirHasProjectMarker(base, r)
        for (const name of ['build', 'Dist', 'target', 'venv', 'node_modules', 'src', '.netrc', 'a.txt']) {
          for (const isDirectory of [true, false]) {
            const path = join(base, name)
            const marker = marked && isDirectory && r.projectDirNames.has(name.toLowerCase())
            const label = `${variant} ${path.slice(root.length)} dir=${isDirectory}`
            checked += 1
            expect(classifyOnDisk(path, name, isDirectory, r).excluded, label).toBe(classify(path, name, isDirectory, r, marker).excluded)
            expect(classifyReferenceOnDisk(path, name, isDirectory, r).excluded, label).toBe(classifyReference(path, name, isDirectory, r, marker).excluded)
            for (const access of ['read', 'write', 'edit', 'handoff'] as PathAccess[]) {
              const before = classifyAccess(path, name, isDirectory, r, access, marker).excluded
              const now = classifyAccessOnDisk(path, name, isDirectory, r, access).excluded
              if (before === now) continue
              // Only ever pass -> refuse, only for a handoff, and only where the string rules alone refuse.
              expect([access, before, now], label).toEqual(['handoff', false, true])
              expect(classifyAccess(path, name, isDirectory, r, access).excluded, label).toBe(true)
              differences.add(base.slice(root.length))
            }
          }
        }
      }
    }
    expect(checked).toBe(5 * 8 * 8 * 2)
    // `/home/proj` is the variant whose prefix rule makes it a credentials folder.
    expect([...differences].sort()).toEqual(['/home/.ssh/proj', '/home/Library/Mail/proj', '/home/proj', '/vol/nas/proj'])
  })
})

describe('Broker: a link into a forbidden place is refused before realpath follows it', () => {
  const run = vi.fn(async () => ({ error: null, stdout: Buffer.alloc(0), stderr: '' }))
  const make = (declared: Partial<PluginPolicy['declared']> = {}): InstanceType<typeof CapabilityBroker> =>
    new CapabilityBroker({
      scope: { rules },
      forbiddenPlace: forbiddenPlaceOf({ rules: () => rules, volumesDir: () => volumes, home }),
      audit: { record: () => undefined } as unknown as AuditLog,
      credentials: {} as CredentialStore,
      policyOf: (id) =>
        id === PLUGIN
          ? {
              id,
              declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: false, gitRead: true, ...declared },
              consented: new Set(['git', 'fs'])
            }
          : null,
      index: { put: async () => undefined, remove: async () => undefined },
      notify: () => undefined,
      git: { run: run as never }
    })
  /** Nothing resolved the link and nothing named a path in the forbidden trees. */
  const expectUntouched = (link: string): void => {
    expect(touched.filter((call) => call.op !== 'lstat' && call.op !== 'readlink' && isSameOrUnderPath(call.path, link))).toEqual([])
    expect(touches(at('vol', 'nas'), join(home, 'Library', 'Mail'))).toEqual([])
  }

  it('grantRepository: a volume that is not allowed and a TCC place are refused; a folder and an allowed volume pass', () => {
    const broker = make()
    for (const name of ['to-nas', 'to-mail']) {
      touched.length = 0
      expect(() => broker.grantRepository(PLUGIN, pathToUri(join(home, name))), name).toThrow('excluded')
      expectUntouched(join(home, name))
    }
    expect(() => broker.grantRepository(PLUGIN, pathToUri(join(home, 'proj')))).not.toThrow()
    expect(() => broker.grantRepository(PLUGIN, pathToUri(join(home, 'to-work')))).not.toThrow()
    // As before: gone -> not-found, a file -> not-a-directory.
    expect(() => broker.grantRepository(PLUGIN, pathToUri(join(home, 'nowhere')))).toThrow('not-found')
    expect(() => broker.grantRepository(PLUGIN, pathToUri(join(home, 'proj', 'package.json')))).toThrow('not-a-directory')
  })

  it('git: a granted link that was re-pointed into a volume that is not allowed is refused, and git is not started', async () => {
    const broker = make()
    const link = join(home, 'swap')
    symlinkSync(join(home, 'proj'), link)
    broker.grantRepository(PLUGIN, pathToUri(link))
    unlinkSync(link)
    symlinkSync(at('vol', 'nas', 'proj'), link)
    touched.length = 0
    run.mockClear()
    await expect(broker.handle(PLUGIN, { capability: 'git', op: 'status', repo: pathToUri(link) })).rejects.toThrow('excluded')
    expectUntouched(link)
    expect(run).not.toHaveBeenCalled()
  })

  it('git show of the working tree: a folder link inside the repository into such a volume is refused; the link itself is not', async () => {
    const broker = make()
    const repo = pathToUri(join(home, 'proj'))
    broker.grantRepository(PLUGIN, repo)
    touched.length = 0
    run.mockClear()
    await expect(broker.handle(PLUGIN, { capability: 'git', op: 'show', repo, rev: GIT_WORKTREE, path: 'nested/src/a.txt' })).rejects.toThrow('excluded')
    expectUntouched(join(home, 'proj', 'nested'))
    expect(run).not.toHaveBeenCalled()
    // The entry `nested` is a link git stores by its target text: that request still reaches git (the fake run answers "not a repository").
    await expect(broker.handle(PLUGIN, { capability: 'git', op: 'show', repo, rev: GIT_WORKTREE, path: 'nested' })).rejects.toThrow('not-a-repo')
    // Another version of the same path never reads the working tree, so it is not stopped here either.
    await expect(broker.handle(PLUGIN, { capability: 'git', op: 'show', repo, rev: 'HEAD', path: 'nested/src/a.txt' })).rejects.toThrow('not-a-repo')
  })

  it('fs.read: a link in the declared scope into such a volume is refused; a path outside the scope is refused without a walk', async () => {
    const broker = make({ fsRead: [home] })
    const read = (path: string): Promise<unknown> => broker.handle(PLUGIN, { capability: 'fs', op: 'read', uri: pathToUri(path) })
    for (const [path, link] of [
      [join(home, 'to-nas', 'src', 'a.txt'), join(home, 'to-nas')],
      [join(home, 'to-mail', 'src', 'a.txt'), join(home, 'to-mail')],
      [join(home, 'nas-file.txt'), join(home, 'nas-file.txt')]
    ] as const) {
      touched.length = 0
      await expect(read(path), path).rejects.toThrow('excluded')
      expectUntouched(link)
    }
    await expect(read(join(home, 'proj', 'src', 'a.txt'))).resolves.toMatchObject({ text: 'x' })
    await expect(read(join(home, 'proj', 'gone.txt'))).rejects.toThrow('not-found')
    touched.length = 0
    await expect(make({ fsRead: [join(home, 'docs')] }).handle(PLUGIN, { capability: 'fs', op: 'read', uri: pathToUri(join(home, 'proj', 'src', 'a.txt')) })).rejects.toThrow('outside-grant')
    expect(touched).toEqual([])
  })

  it('fs.read: a granted link re-pointed into such a volume is refused, and a granted file in an allowed volume is read', async () => {
    const broker = make()
    const link = join(home, 'swap.txt')
    symlinkSync(join(home, 'proj', 'src', 'a.txt'), link)
    broker.grantOpen(PLUGIN, pathToUri(link))
    const read = (path: string): Promise<unknown> => broker.handle(PLUGIN, { capability: 'fs', op: 'read', uri: pathToUri(path) })
    await expect(read(link)).resolves.toMatchObject({ text: 'x' })
    unlinkSync(link)
    symlinkSync(at('vol', 'nas', 'proj', 'src', 'a.txt'), link)
    touched.length = 0
    await expect(read(link)).rejects.toThrow('excluded')
    expectUntouched(link)
    const work = join(home, 'to-work', 'src', 'a.txt')
    broker.grantOpen(PLUGIN, pathToUri(work))
    await expect(read(work)).resolves.toMatchObject({ text: 'x' })
  })

  it('a path the string rules exclude is refused before the walk looks at its folders', () => {
    const broker = make()
    for (const path of [join(home, 'Library', 'Mail', 'proj'), join(home, '.ssh', 'proj'), '/net/host/share', '/Users/someone-else/repo']) {
      touched.length = 0
      expect(() => broker.grantRepository(PLUGIN, pathToUri(path)), path).toThrow('excluded')
      expect(() => broker.grantOpen(PLUGIN, pathToUri(join(path, 'a.txt'))), path).toThrow('excluded')
      expect(() => broker.hostImageUrlFor(pathToUri(join(path, 'a.png'))), path).toThrow('excluded')
      expect(touched, path).toEqual([])
    }
    expect(homedir()).not.toBe(home)
  })
})

/** TODO 1466 (fix Y): the save entry of the viewer (`ViewerBroker.write`, text and cell values) goes through the same gate. */
describe('ViewerBroker save: a granted path re-pointed into a forbidden place is refused before realpath follows it', () => {
  const make = (): { viewer: InstanceType<typeof ViewerBroker>; broker: InstanceType<typeof CapabilityBroker> } => {
    const audit = { record: () => undefined } as unknown as AuditLog
    const broker = new CapabilityBroker({
      scope: { rules },
      forbiddenPlace: forbiddenPlaceOf({ rules: () => rules, volumesDir: () => volumes, home }),
      audit,
      credentials: {} as CredentialStore,
      policyOf: (id) => ({
        id,
        declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: false },
        consented: new Set(['fs'])
      }),
      index: { put: async () => undefined, remove: async () => undefined },
      notify: () => undefined
    })
    const viewer = new ViewerBroker({
      broker,
      audit,
      scope: { rules },
      resolveViewer: (uri) => ({
        pluginId: PLUGIN,
        name: 'v',
        url: 'aios-plugin://test.place/v.html',
        editable: true,
        ...(uri.endsWith('.xlsx') ? { delivery: 'url' as const, cellEdits: true } : { delivery: 'text' as const })
      })
    })
    return { viewer, broker }
  }
  const draft = JSON.stringify({ format: 'aios.xlsx-cells/1', edits: [{ sheet: 'xl/worksheets/sheet1.xml', ref: 'A1', value: { t: 'n', v: 1 } }] })

  it.each([
    ['text', 'memo.txt', 'next', false],
    ['text, writing a gone file again', 'memo2.txt', 'next', true],
    ['cell values', 'memo.xlsx', draft, false]
  ] as const)('%s', async (_label, name, content, create) => {
    for (const target of [at('vol', 'nas', 'proj', 'src', 'a.txt'), join(home, 'Library', 'Mail', 'proj', 'src', 'a.txt'), at('vol', 'nas', 'proj', 'gone.txt')]) {
      const { viewer, broker } = make()
      const real = join(home, 'proj', 'src', `target-${name}`)
      writeFileSync(real, 'x')
      const link = join(home, name)
      rmSync(link, { force: true })
      symlinkSync(real, link)
      broker.grantOpen(PLUGIN, pathToUri(link))
      unlinkSync(link)
      symlinkSync(target, link)
      touched.length = 0
      const result = await viewer.write(PLUGIN, pathToUri(link), content, null, undefined, { create })
      expect(result, target).toMatchObject({ ok: false, reason: 'denied' })
      expect(touched.filter((call) => call.op !== 'lstat' && call.op !== 'readlink' && isSameOrUnderPath(call.path, link)), target).toEqual([])
      expect(touches(at('vol', 'nas'), join(home, 'Library', 'Mail')), target).toEqual([])
    }
  })

  it('what could be saved before still is: a plain file, a linked folder, an allowed volume, /tmp, a gone file and a new file', async () => {
    const { viewer, broker } = make()
    const folder = join(home, 'linked')
    symlinkSync(join(home, 'proj'), folder)
    const shortTmp = mkdtempSync('/tmp/aios-save-gate-')
    try {
      for (const path of [
        join(home, 'proj', 'src', 'plain.txt'),
        join(folder, 'src', 'through.txt'),
        join(home, 'to-work', 'src', 'work.txt'),
        join(shortTmp, 'tmp.txt')
      ]) {
        const uri = pathToUri(path)
        writeFileSync(path, 'old')
        broker.grantOpen(PLUGIN, uri)
        expect(await viewer.write(PLUGIN, uri, 'new', statSync(path).mtimeMs), path).toMatchObject({ ok: true })
        expect(readFileSync(path, 'utf8')).toBe('new')
        // Gone: written again as a new file (the stranded draft), also when the grant is made after it went away.
        unlinkSync(path)
        expect(await viewer.write(PLUGIN, uri, 'again', null), path).toMatchObject({ ok: false, reason: 'not-found' })
        expect(await viewer.write(PLUGIN, uri, 'again', null, undefined, { create: true }), path).toMatchObject({ ok: true })
        unlinkSync(path)
        const fresh = make()
        fresh.broker.grantOpen(PLUGIN, uri)
        expect(await fresh.viewer.write(PLUGIN, uri, 'fresh', null, undefined, { create: true }), path).toMatchObject({ ok: true })
        expect(readFileSync(path, 'utf8')).toBe('fresh')
      }
    } finally {
      rmSync(shortTmp, { recursive: true, force: true })
    }
  })
})
