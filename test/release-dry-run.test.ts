// TODO 1549 (15): `release.mjs --dry-run` runs the checks that write nothing, including "out/ was not built from the current HEAD".
// The script runs on a throwaway copy of the repository's release scripts, never on the real working tree, with ad-hoc signing
// (`AIOS_SIGN_IDENTITY=-`) and only with --dry-run.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
let repo: string

const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim()

function put(path: string, text: string): void {
  mkdirSync(join(repo, path, '..'), { recursive: true })
  writeFileSync(join(repo, path), text)
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'release-dry-'))
  cpSync(join(root, 'scripts'), join(repo, 'scripts'), { recursive: true })
  cpSync(join(root, 'src', 'shared', 'product.json'), join(repo, 'src', 'shared', 'product.json'), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(repo, 'node_modules'))
  put('package.json', '{"version":"0.0.1","type":"module"}\n')
  put('.gitignore', 'node_modules\nout\ndist\n')
  git('init', '-q')
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  // What a release build of that commit would have left, plus something in dist/ that a dry run must not remove.
  for (const helper of ['speech', 'pdf', 'vision', 'input-source', 'network-cost']) put(`out/${helper}-helper/${helper}-helper`, '')
  put('out/plugins/keep', '')
  put('out/main/index.js', 'const build = {"commit":"unknown"}\n')
  put('out/main/chunks/a.js', '')
  put('out/.release-head', `${git('rev-parse', 'HEAD')}\n`)
  put('dist/keep', '')
})
afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

const dryRun = (...args: string[]) =>
  spawnSync(process.execPath, [join(repo, 'scripts', 'release.mjs'), '--dry-run', '--allow-dev-signing', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], AIOS_SIGN_IDENTITY: '-' }
  })

describe.runIf(process.platform === 'darwin' && process.arch === 'arm64')('release.mjs --dry-run', () => {
  it('passes the out/ checks of --skip-build and leaves out/ and dist/ alone', () => {
    const r = dryRun('--skip-build')
    expect(r.stderr).not.toContain('out/ is not a release build')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('--dry-run: stopping here')
    expect(existsSync(join(repo, 'dist', 'keep'))).toBe(true)
  })

  it('stops when out/ was built from an older commit', () => {
    put('later.txt', 'x\n')
    git('add', 'later.txt')
    git('commit', '-q', '-m', 'two')
    const r = dryRun('--skip-build')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('out/ is not a release build made from the current HEAD')
  })

  it('without --skip-build stops before the build, emptying nothing', () => {
    const r = dryRun()
    expect(r.status).toBe(0)
    expect(r.stdout).not.toContain('npm run build')
    expect(existsSync(join(repo, 'dist', 'keep'))).toBe(true)
    expect(existsSync(join(repo, 'out', '.release-head'))).toBe(true)
  })

  it('stops on uncommitted changes, as a release would', () => {
    put('package.json', '{"version":"0.0.2","type":"module"}\n')
    const r = dryRun()
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('uncommitted changes')
  })

  it('only reports a wave in progress', () => {
    put('TODO.working.md', 'wave\n')
    const r = dryRun('--skip-build')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('a release would stop here')
  })
})
