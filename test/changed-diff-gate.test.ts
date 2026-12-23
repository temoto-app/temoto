/**
 * TODO 1485 (security review): `readChangedDiff` with the real gate. The folder git runs in for a deleted or renamed file is found on disk,
 * so it has to pass the gate too, before it is touched. Real git, with its calls and those of `node:fs` recorded.
 */
import { execFileSync } from 'node:child_process'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'

const seen = vi.hoisted(() => ({ git: [] as string[], touched: [] as string[] }))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const spy =
    (call: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      seen.touched.push(String(args[0]))
      return call(...(args as never[]))
    }
  const realpathSync = Object.assign(spy(fs.realpathSync as never), { native: spy(fs.realpathSync.native as never) })
  return { ...fs, lstatSync: spy(fs.lstatSync as never), statSync: spy(fs.statSync as never), existsSync: spy(fs.existsSync as never), realpathSync }
})
vi.mock('../src/main/git/run.js', async (importOriginal) => {
  const run = await importOriginal<typeof import('../src/main/git/run.js')>()
  return {
    ...run,
    runGit: (args: readonly string[], options: Parameters<typeof run.runGit>[1]) => {
      seen.git.push(String(options.cwd))
      return run.runGit(args, options)
    }
  }
})

const { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
const { pathToUri } = await import('../src/common/uri.js')
const { FsAccess } = await import('../src/main/fs/access.js')
const { readChangedDiff } = await import('../src/main/git/changed-diff.js')
const { makeTestDir } = await import('./helpers/tmp.js')

let home: string
let repo: string
let access: InstanceType<typeof FsAccess>

const git = (cwd: string, ...args: string[]): void =>
  void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' })
const commitTree = (top: string, names: readonly string[]): void => {
  mkdirSync(top, { recursive: true })
  git(top, 'init', '-q')
  for (const name of names) {
    mkdirSync(join(top, name, '..'), { recursive: true })
    writeFileSync(join(top, name), `${name}\n`)
  }
  git(top, 'add', '-A', '-f')
  git(top, 'commit', '-q', '-m', 'first')
}
const ask = async (path: string, oldPath?: string): Promise<unknown> => {
  seen.git.length = 0
  seen.touched.length = 0
  const result = await readChangedDiff({ uri: pathToUri(path), ...(oldPath === undefined ? {} : { oldUri: pathToUri(oldPath) }) }, access)
  return result.ok ? [result.diff.before.text, result.diff.after.text] : result.reason
}

beforeAll(() => {
  home = realpathSync(makeTestDir('changed-diff-gate'))
  repo = join(home, 'repo')
  commitTree(repo, ['mod.txt', 'dir/deep/gone.txt', 'build/out.txt', 'old/name.txt', 'plain/in.txt', 'swap/a.txt'])
  commitTree(join(home, 'other'), ['a.txt', 'deep/gone.txt'])
  commitTree(join(home, '.ssh'), ['deep/gone.txt'])
  commitTree(join(home, 'Library/Mail'), ['deep/gone.txt'])
  for (const place of ['.ssh', 'Library/Mail', 'other']) rmSync(join(home, place, 'deep'), { recursive: true })
  access = new FsAccess(home)
})
beforeEach(() => {
  for (const name of ['dir', 'build', 'old', 'plain', 'swap', 'renamed.txt']) rmSync(join(repo, name), { recursive: true, force: true })
  git(repo, 'checkout', '-q', '--', '.')
})

describe('readChangedDiff and the gate (TODO 1485)', () => {
  it.each([
    ['an excluded place', '.ssh'],
    ['a place that is never touched', 'Library/Mail'],
    ['another repository that may be read', 'other']
  ])('a deleted file behind a link to %s is denied, and git does not run', async (_name, target) => {
    rmSync(join(repo, 'dir'), { recursive: true })
    symlinkSync(join(home, target), join(repo, 'dir'))
    expect(await ask(join(repo, 'dir/deep/gone.txt'))).toBe('denied')
    expect(await ask(join(repo, 'mod.txt'), join(repo, 'dir/deep/gone.txt'))).toBe('denied')
    expect(await ask(join(repo, 'dir/deep/gone.txt'), join(repo, 'mod.txt'))).toBe('denied')
    expect(seen.git).toEqual([])
    if (target === 'Library/Mail') expect(seen.touched.filter((path) => path.startsWith(join(home, target)))).toEqual([])
  })

  it('a link to a folder of the same repository, and a file that is a link itself, are denied too', async () => {
    rmSync(join(repo, 'dir'), { recursive: true })
    symlinkSync(join(repo, 'plain'), join(repo, 'dir'))
    expect(await ask(join(repo, 'dir/deep/gone.txt'))).toBe('denied')
    rmSync(join(repo, 'swap/a.txt'))
    symlinkSync(join(repo, 'mod.txt'), join(repo, 'swap/a.txt'))
    expect(await ask(join(repo, 'swap/a.txt'))).toBe('denied')
    expect(seen.git).toEqual([])
  })

  it('an ordinary delete, a delete with its folders, a file in `build` and a rename still open', async () => {
    writeFileSync(join(repo, 'mod.txt'), 'changed\n')
    expect(await ask(join(repo, 'mod.txt'))).toEqual(['mod.txt\n', 'changed\n'])
    rmSync(join(repo, 'swap/a.txt'))
    expect(await ask(join(repo, 'swap/a.txt'))).toEqual(['swap/a.txt\n', ''])
    rmSync(join(repo, 'dir'), { recursive: true })
    expect(await ask(join(repo, 'dir/deep/gone.txt'))).toEqual(['dir/deep/gone.txt\n', ''])
    expect(seen.git).toEqual([repo])
    rmSync(join(repo, 'build/out.txt'))
    expect(await ask(join(repo, 'build/out.txt'))).toEqual(['build/out.txt\n', ''])
    renameSync(join(repo, 'old/name.txt'), join(repo, 'renamed.txt'))
    expect(await ask(join(repo, 'renamed.txt'), join(repo, 'old/name.txt'))).toEqual(['old/name.txt\n', 'old/name.txt\n'])
  })

  it('a repository reached through a link opens as before; outside any repository git does not run', async () => {
    symlinkSync(repo, join(home, 'to-repo'))
    rmSync(join(repo, 'dir'), { recursive: true })
    expect(await ask(join(home, 'to-repo/dir/deep/gone.txt'))).toEqual(['dir/deep/gone.txt\n', ''])
    expect(await ask(join(home, 'nowhere/gone.txt'))).toBe('error')
    expect(seen.git).toEqual([])
  })
})
