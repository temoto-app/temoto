/**
 * TODO 1394: moving Files tree rows to the Trash (main's `trashEntries`). The OS Trash is replaced by a move into a scratch folder, so nothing real is
 * touched. In a real temporary directory under `~/.aios-test`. Calls neither the model nor Electron.
 *
 * Pinned here: the happy paths (file / folder / symlink as the link itself / a folder with something inside it requested too), the protection table (every row of
 * the table in `trash.ts` refuses and never reaches `trash`), a failing Trash leaves the entry in place with `trash-failed` (no fallback), and the source has no
 * permanent-delete call.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { FsAccess } from '../src/main/fs/access.js'
import { appEntrancePaths, trashEntries, trashProtection, type TrashDeps, type TrashPolicy } from '../src/main/fs/trash.js'
import { TRASH_MAX_ITEMS } from '../src/shared/trash.js'
import { isReasonCode } from '../src/shared/reason.js'
import { pathFromUri } from '../src/common/fs-policy.js'
import { pathToUri } from '../src/common/uri.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

describe('trashEntries: real temporary directory (TODO 1394)', () => {
  let home: string
  let bin: string
  let gate: FsAccess
  let trash: ReturnType<typeof vi.fn<(path: string) => Promise<void>>>
  let working: string[]
  let keepTrees: string[]
  let keepExact: string[]
  let counter = 0

  const policy = (): TrashPolicy => ({
    home,
    keepExact: () => keepExact,
    keepTrees,
    workingFolders: () => working
  })
  const deps = (): TrashDeps => ({ gate, policy: policy(), trash })
  const uriOf = (...parts: string[]): string => pathToUri(join(home, ...parts))

  beforeAll(() => {
    home = makeTestDir('fs-trash')
    bin = makeTestDir('fs-trash-bin')
    gate = new FsAccess(home, [home])
  })
  afterAll(() => {
    removeTestDir(home)
    removeTestDir(bin)
  })
  beforeEach(() => {
    working = []
    keepTrees = []
    keepExact = []
    // The fake Trash: a move into the scratch folder (a unique name per call).
    trash = vi.fn(async (path: string) => {
      renameSync(path, join(bin, `${counter++}-${basename(path)}`))
    })
    for (const dir of ['proj', 'proj/sub', 'Downloads', 'Library/Caches', 'wrap/userdata/inner', 'work/app', 'roots/r1', 'roots/r1/child', '.ssh']) {
      mkdirSync(join(home, dir), { recursive: true })
    }
    writeFileSync(join(home, 'proj', 'a.txt'), 'A\n')
    writeFileSync(join(home, 'proj', 'b.txt'), 'B\n')
    writeFileSync(join(home, 'proj', 'sub', 'in.txt'), 'inner\n')
    writeFileSync(join(home, 'proj', 'target.txt'), 'target\n')
    writeFileSync(join(home, 'work', 'app', 'file.txt'), 'w\n')
    writeFileSync(join(home, 'roots', 'r1', 'child', 'c.txt'), 'c\n')
  })

  it('moves a file to the Trash and reports ok; the original is gone', async () => {
    const result = await trashEntries(deps(), [uriOf('proj', 'a.txt')])
    expect(result.outcomes).toEqual([{ uri: uriOf('proj', 'a.txt'), ok: true, reason: null }])
    expect(trash).toHaveBeenCalledWith(join(home, 'proj', 'a.txt'))
    expect(existsSync(join(home, 'proj', 'a.txt'))).toBe(false)
    expect(readdirSync(bin).some((name) => name.endsWith('a.txt'))).toBe(true)
  })

  it('moves a folder with its contents as one item', async () => {
    const result = await trashEntries(deps(), [uriOf('proj', 'sub')])
    expect(result.outcomes[0]).toMatchObject({ ok: true })
    expect(trash).toHaveBeenCalledTimes(1)
    expect(existsSync(join(home, 'proj', 'sub'))).toBe(false)
  })

  it('a folder and something inside it requested together: the folder moves once and the inner one is reported as moved', async () => {
    const result = await trashEntries(deps(), [uriOf('proj', 'sub', 'in.txt'), uriOf('proj', 'sub')])
    expect(result.outcomes.map((o) => o.ok)).toEqual([true, true])
    expect(trash).toHaveBeenCalledTimes(1)
    expect(trash).toHaveBeenCalledWith(join(home, 'proj', 'sub'))
  })

  it('a symlink is moved as the link itself; its target stays', async () => {
    symlinkSync(join(home, 'proj', 'target.txt'), join(home, 'proj', 'link.txt'))
    const result = await trashEntries(deps(), [uriOf('proj', 'link.txt')])
    expect(result.outcomes[0]).toMatchObject({ ok: true })
    expect(trash).toHaveBeenCalledWith(join(home, 'proj', 'link.txt'))
    expect(() => lstatSync(join(home, 'proj', 'link.txt'))).toThrow()
    expect(readFileSync(join(home, 'proj', 'target.txt'), 'utf8')).toBe('target\n')
    const movedLink = readdirSync(bin).find((name) => name.endsWith('link.txt'))
    expect(movedLink).toBeDefined()
    expect(readlinkSync(join(bin, movedLink ?? ''))).toBe(join(home, 'proj', 'target.txt'))
  })

  it('a failing Trash leaves the entry where it was with trash-failed, and nothing else is tried (no permanent delete)', async () => {
    trash.mockRejectedValueOnce(new Error('no trash on this volume'))
    const result = await trashEntries(deps(), [uriOf('proj', 'b.txt')])
    expect(result.outcomes[0]).toEqual({ uri: uriOf('proj', 'b.txt'), ok: false, reason: 'trash-failed' })
    expect(existsSync(join(home, 'proj', 'b.txt'))).toBe(true)
    expect(trash).toHaveBeenCalledTimes(1)
    expect(isReasonCode('trash-failed')).toBe(true)
  })

  it('every outcome is independent: one refusal does not stop the next', async () => {
    const result = await trashEntries(deps(), [uriOf('Downloads'), uriOf('proj', 'a.txt')])
    expect(result.outcomes.map((o) => o.ok)).toEqual([false, true])
  })

  it('refuses a missing entry, an excluded path and a bad request without calling the Trash', async () => {
    const missing = await trashEntries(deps(), [uriOf('proj', 'nope.txt')])
    expect(missing.outcomes[0]).toMatchObject({ ok: false, reason: 'path-not-found' })
    mkdirSync(join(home, 'proj', 'node_modules'), { recursive: true })
    const excluded = await trashEntries(deps(), [uriOf('proj', 'node_modules')])
    expect(excluded.outcomes[0]?.ok).toBe(false)
    expect((await trashEntries(deps(), 'x')).outcomes[0]).toMatchObject({ ok: false, reason: 'invalid-value' })
    expect((await trashEntries(deps(), [])).outcomes[0]).toMatchObject({ ok: false, reason: 'invalid-value' })
    const tooMany = Array.from({ length: TRASH_MAX_ITEMS + 1 }, (_, i) => uriOf('proj', `f${i}`))
    expect((await trashEntries(deps(), tooMany)).outcomes[0]).toMatchObject({ ok: false, reason: 'invalid-value' })
    expect((await trashEntries(deps(), [42])).outcomes[0]).toMatchObject({ ok: false, reason: 'invalid-value' })
    expect((await trashEntries(deps(), ['proj/relative.txt'])).outcomes[0]?.ok).toBe(false)
    expect((await trashEntries(deps(), ['https://example.com/a'])).outcomes[0]?.ok).toBe(false)
    expect(trash).not.toHaveBeenCalled()
  })

  describe('the protection table (the policy sees real paths; the gate is open so the table itself is what refuses)', () => {
    const open: Pick<FsAccess, 'assertAllowed'> = { assertAllowed: (uri) => pathFromUri(uri) }
    const openDeps = (): TrashDeps => ({ gate: open, policy: policy(), trash })

    it.each([
      ['the home', () => home],
      ['an ancestor of the home', () => join(home, '..')],
      ['Downloads directly under the home', () => join(home, 'Downloads')],
      ['a dot entry directly under the home', () => join(home, '.ssh')],
      ['~/Library', () => join(home, 'Library')],
      ['a folder directly under ~/Library', () => join(home, 'Library', 'Caches')],
      ['the filesystem root', () => '/'],
      ['a folder directly under the root', () => '/Users']
    ])('refuses %s', async (_name, pathOf) => {
      const result = await trashEntries(openDeps(), [pathToUri(pathOf())])
      expect(result.outcomes[0]).toMatchObject({ ok: false, reason: 'trash-protected' })
      expect(trash).not.toHaveBeenCalled()
    })

    it('refuses a sidebar root itself but not what is inside it', async () => {
      keepExact = [join(home, 'roots', 'r1')]
      expect((await trashEntries(openDeps(), [uriOf('roots', 'r1')])).outcomes[0]).toMatchObject({ ok: false, reason: 'trash-protected' })
      expect((await trashEntries(openDeps(), [uriOf('roots', 'r1', 'child')])).outcomes[0]).toMatchObject({ ok: true })
    })

    it("refuses the app's own data folder, what is inside it and a folder that contains it", async () => {
      keepTrees = [join(home, 'wrap', 'userdata')]
      for (const parts of [['wrap', 'userdata'], ['wrap', 'userdata', 'inner'], ['wrap']]) {
        const result = await trashEntries(openDeps(), [uriOf(...parts)])
        expect(result.outcomes[0], parts.join('/')).toMatchObject({ ok: false, reason: 'trash-protected' })
      }
      expect(trash).not.toHaveBeenCalled()
    })

    it('refuses the working folder of a running conversation and a folder that contains it, but not a file inside it', async () => {
      working = [join(home, 'work', 'app')]
      expect((await trashEntries(openDeps(), [uriOf('work', 'app')])).outcomes[0]).toMatchObject({ ok: false, reason: 'trash-working-folder' })
      expect((await trashEntries(openDeps(), [uriOf('work')])).outcomes[0]).toMatchObject({ ok: false, reason: 'trash-working-folder' })
      expect((await trashEntries(openDeps(), [uriOf('work', 'app', 'file.txt')])).outcomes[0]).toMatchObject({ ok: true })
    })

    it('a path reached through a symlinked parent or with different letter case is still protected', async () => {
      symlinkSync(join(home, 'Library'), join(home, 'libalias'))
      // `libalias/Caches` is `~/Library/Caches` through a link: the parent is resolved before comparing.
      expect(trashProtection(join(home, 'libalias', 'Caches'), policy())).toBe('trash-protected')
      expect(trashProtection(join(home, 'DOWNLOADS'), policy())).toBe('trash-protected')
    })
  })

  it('the installed app entrance is protected whether it is a symlink to a version folder or a real copy (TODO 1394 review)', async () => {
    mkdirSync(join(home, 'Applications'), { recursive: true })
    mkdirSync(join(home, 'share', 'versions', '1.0', 'Temoto.app'), { recursive: true })
    symlinkSync(join(home, 'share', 'versions', '1.0', 'Temoto.app'), join(home, 'Applications', 'Temoto.app'))
    mkdirSync(join(home, 'Applications', 'aios.app'), { recursive: true })
    keepExact = [...appEntrancePaths(home, ['Temoto.app', 'aios.app'], [])]
    const open: Pick<FsAccess, 'assertAllowed'> = { assertAllowed: (uri) => pathFromUri(uri) }
    for (const name of ['Temoto.app', 'aios.app']) {
      const result = await trashEntries({ gate: open, policy: policy(), trash }, [uriOf('Applications', name)])
      expect(result.outcomes[0], name).toMatchObject({ ok: false, reason: 'trash-protected' })
    }
    expect(appEntrancePaths('/h', ['Temoto.app'], ['/x/Temoto.app'])).toEqual(['/x/Temoto.app', '/h/Applications/Temoto.app', '/Applications/Temoto.app'])
    expect(trash).not.toHaveBeenCalled()
  })

  it('a policy that throws (a sidebar root that is not a file: URI) refuses instead of throwing out of trashEntries', async () => {
    const broken: TrashDeps = {
      gate,
      policy: { ...policy(), keepExact: () => { throw new Error('not a file: URI') } },
      trash
    }
    const result = await trashEntries(broken, [uriOf('proj', 'a.txt')])
    expect(result.outcomes[0]).toMatchObject({ ok: false, reason: 'trash-protected' })
    expect(existsSync(join(home, 'proj', 'a.txt'))).toBe(true)
    expect(trash).not.toHaveBeenCalled()
  })

  it('has no permanent-delete call in its source (the only way out of a place is the injected Trash)', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'main', 'fs', 'trash.ts'), 'utf8')
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(code).not.toMatch(/unlink|rmSync|rmdir|\brm\(|\.rm\b|fs\/promises|rimraf|removeSync/)
  })
})
