/**
 * Git info for the BottomBar (TODO 51, `src/main/git/status.ts`).
 *
 * Calls the real `git` against a temporary repository (the model is not called). The URI gate injects `pathFromUri` instead of FsAccess, because with the real exclusion rules `tmpdir()` fails under `/var/folders` (a Phase 1 fact).
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToUri } from '../src/common/uri.js'
import { pathFromUri } from '../src/common/fs-policy.js'
import { GIT_CHANGED_FILES_MAX } from '../src/shared/git.js'
import { readChangedDiff } from '../src/main/git/changed-diff.js'
import { GitStatusReader, parsePorcelainV2 } from '../src/main/git/status.js'
import { describeGitStatus } from '../src/renderer/src/gitStatusStore.js'
import { translate } from '../src/renderer/src/i18n/index.js'

const t = (key: string, params?: Record<string, string | number>): string =>
  translate('ja', key, params)

const root = mkdtempSync(join(tmpdir(), 'aios-git-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** git that does not depend on the user's config. It does not read the global or system config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid'
    },
    stdio: ['ignore', 'pipe', 'ignore']
  })
}

type Gate = ConstructorParameters<typeof GitStatusReader>[0]['fs']
/** A gate that answers like the real one, with `refuse` in place of the rules. */
const gateOf = (refuse: (uri: string, asDirectory: boolean) => boolean): Gate => ({
  allowedInTime: async (uri, asDirectory) => {
    try {
      const path = pathFromUri(uri)
      const stats = statSync(path, { throwIfNoEntry: false })
      return refuse(uri, asDirectory) ? null : { path, kind: stats === undefined ? 'missing' : stats.isDirectory() ? 'directory' : 'file' }
    } catch {
      return null
    }
  }
})

function makeReader(extra: Partial<ConstructorParameters<typeof GitStatusReader>[0]> = {}) {
  return new GitStatusReader({ fs: gateOf(() => false), ...extra })
}

describe('parsePorcelainV2 (pure function)', () => {
  it('counts branch / ahead / behind / changes / untracked', () => {
    const text = [
      '# branch.oid 0123456789abcdef',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa aaa a.txt',
      '1 M. N... 100644 100644 100644 aaa bbb b.txt',
      '2 R. N... 100644 100644 100644 aaa aaa R100 new name.txt',
      'old.txt',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt',
      '? junk.txt',
      '? junk dir/',
      '! ignored.txt',
      ''
    ].join('\0')
    expect(parsePorcelainV2(text)).toEqual({
      branch: 'main',
      detached: false,
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      changed: 4,
      untracked: 2,
      entries: [
        { path: 'a.txt', change: 'modified', isDirectory: false },
        { path: 'b.txt', change: 'modified', isDirectory: false },
        { path: 'new name.txt', change: 'renamed', isDirectory: false, oldPath: 'old.txt' },
        { path: 'conflict.txt', change: 'conflict', isDirectory: false },
        { path: 'junk.txt', change: 'untracked', isDirectory: false },
        { path: 'junk dir', change: 'untracked', isDirectory: true }
      ]
    })
  })

  it('a file gone from either side is deleted, a copy is an added file, and a submodule is counted but not listed', () => {
    const text = [
      '1 AD N... 000000 100644 000000 aaa bbb made-and-gone.txt',
      '1 D. N... 100644 000000 000000 aaa bbb gone.txt',
      '1 A. N... 000000 100644 100644 aaa bbb new.txt',
      '2 C. N... 100644 100644 100644 aaa aaa C100 copy.txt',
      'gone.txt',
      '1 .M SC.. 160000 160000 160000 aaa bbb sub',
      ''
    ].join('\0')
    const parsed = parsePorcelainV2(text)
    expect(parsed.changed).toBe(5)
    expect(parsed.entries.map((e) => [e.path, e.change])).toEqual([
      ['made-and-gone.txt', 'deleted'],
      ['gone.txt', 'deleted'],
      ['new.txt', 'added'],
      ['copy.txt', 'added']
    ])
  })

  it('a detached HEAD is a short commit id, and with no upstream ahead / behind are 0', () => {
    const text = '# branch.oid 0123456789abcdef\0# branch.head (detached)\0'
    expect(parsePorcelainV2(text)).toMatchObject({
      branch: '0123456',
      detached: true,
      hasUpstream: false,
      ahead: 0,
      behind: 0
    })
  })

  it('a new repository with no commit still shows the branch name', () => {
    expect(parsePorcelainV2('# branch.oid (initial)\0# branch.head main\0')).toMatchObject({
      branch: 'main',
      detached: false
    })
  })
})

describe('GitStatusReader (real git)', () => {
  it('a directory not under git is null', async () => {
    const dir = join(root, 'plain')
    execFileSync('mkdir', ['-p', dir])
    expect(await makeReader().read(pathToUri(dir))).toBeNull()
  })

  it('no cwd / wrong type / a URI refused by the gate is null and does not throw', async () => {
    const reader = makeReader()
    expect(await reader.read(undefined)).toBeNull()
    expect(await reader.read('')).toBeNull()
    expect(await reader.read(42)).toBeNull()
    expect(await reader.read('thread://x')).toBeNull()
    expect(await reader.read(pathToUri(join(root, 'does-not-exist')))).toBeNull()
    const denying = new GitStatusReader({
      fs: gateOf(() => true)
    })
    expect(await denying.read(pathToUri(root))).toBeNull()
  })

  it('summarizes correctly in the order new repository, commit, changes and untracked, detached', async () => {
    const dir = join(root, 'repo')
    execFileSync('mkdir', ['-p', dir])
    git(dir, 'init', '-q', '-b', 'main')
    const reader = makeReader()
    const uri = pathToUri(dir)

    // The branch name appears even without a commit.
    expect(await reader.read(uri)).toMatchObject({ branch: 'main', changed: 0, untracked: 0 })

    writeFileSync(join(dir, 'a.txt'), 'a\n')
    git(dir, 'add', 'a.txt')
    git(dir, 'commit', '-q', '-m', 'first')
    expect(await reader.read(uri)).toMatchObject({
      branch: 'main',
      detached: false,
      hasUpstream: false,
      changed: 0,
      untracked: 0
    })

    writeFileSync(join(dir, 'a.txt'), 'b\n')
    writeFileSync(join(dir, 'new.txt'), 'n\n')
    expect(await reader.read(uri)).toMatchObject({ changed: 1, untracked: 1 })

    // Upstream: if a different branch of the same repository is the upstream, ahead can be counted (no remote needed).
    git(dir, 'branch', 'base')
    git(dir, 'branch', '--set-upstream-to=base')
    git(dir, 'add', 'a.txt')
    git(dir, 'commit', '-q', '-m', 'second')
    expect(await reader.read(uri)).toMatchObject({ hasUpstream: true, ahead: 1, behind: 0 })

    const oid = git(dir, 'rev-parse', 'HEAD').trim()
    git(dir, 'checkout', '-q', '--detach')
    expect(await reader.read(uri)).toMatchObject({ detached: true, branch: oid.slice(0, 7) })
  })

  it('if git is missing it is null and is not called afterwards (warn once)', async () => {
    const dir = join(root, 'repo')
    let calls = 0
    const reader = new GitStatusReader({
      fs: gateOf(() => {
        calls += 1
        return false
      }),
      gitCommand: join(root, 'no-such-git')
    })
    expect(await reader.read(pathToUri(dir))).toBeNull()
    expect(await reader.read(pathToUri(dir))).toBeNull()
    // The second time, it is `unavailable` and does not even reach the gate.
    expect(calls).toBe(1)
  })

  it('a timeout is null (e.g. the first run in a large repository)', async () => {
    const slow = join(root, 'slow-git')
    writeFileSync(slow, '#!/bin/sh\nsleep 5\n')
    chmodSync(slow, 0o755)
    const reader = makeReader({ gitCommand: slow, timeoutMs: 100 })
    const started = Date.now()
    expect(await reader.read(pathToUri(root))).toBeNull()
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('after dispose() it is null, and the running child process is stopped too (12.9)', async () => {
    const slow = join(root, 'slow-git')
    const reader = makeReader({ gitCommand: slow, timeoutMs: 10_000 })
    const started = Date.now()
    const pending = reader.read(pathToUri(root))
    reader.dispose()
    expect(await pending).toBeNull()
    expect(Date.now() - started).toBeLessThan(3000)
    expect(await reader.read(pathToUri(join(root, 'repo')))).toBeNull()
  })
})

describe('GitStatusReader: the changed files (TODO 1485)', () => {
  const dir = join(root, 'files')
  const top = pathToUri(dir)
  beforeAll(() => {
    mkdirSync(join(dir, 'src'), { recursive: true })
    git(dir, 'init', '-q', '-b', 'main')
    for (const name of ['mod.txt', 'gone.txt', 'old.txt', 'src/日本 語.txt']) writeFileSync(join(dir, name), `${name}\n`.repeat(5))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'first')
    writeFileSync(join(dir, 'mod.txt'), 'changed\n')
    writeFileSync(join(dir, 'src/日本 語.txt'), 'changed\n')
    rmSync(join(dir, 'gone.txt'))
    git(dir, 'mv', 'old.txt', 'renamed.txt')
    mkdirSync(join(dir, 'made'))
    writeFileSync(join(dir, 'made/a.txt'), 'x\n')
    writeFileSync(join(dir, 'new.txt'), 'x\n')
  })

  it('lists them as URIs with the path under the top folder, also from a folder inside and through a symlink', async () => {
    const want = (base: string): unknown[] => [
      { uri: `${base}/gone.txt`, path: 'gone.txt', change: 'deleted', isDirectory: false },
      { uri: `${base}/mod.txt`, path: 'mod.txt', change: 'modified', isDirectory: false },
      { uri: `${base}/renamed.txt`, path: 'renamed.txt', change: 'renamed', isDirectory: false, oldUri: `${base}/old.txt` },
      { uri: pathToUri(join(pathFromUri(base), 'src/日本 語.txt')), path: 'src/日本 語.txt', change: 'modified', isDirectory: false },
      { uri: `${base}/made`, path: 'made', change: 'untracked', isDirectory: true },
      { uri: `${base}/new.txt`, path: 'new.txt', change: 'untracked', isDirectory: false }
    ]
    const status = await makeReader().read(top, true)
    expect(status?.files).toEqual(want(top))
    expect(status?.moreFiles).toBe(0)
    expect((await makeReader().read(`${top}/src`, true))?.files).toEqual(want(top))
    // The cwd is a link: the URIs keep its spelling while it covers the top folder, and fall back to the real one when it does not.
    symlinkSync(dir, join(root, 'link'))
    symlinkSync(join(dir, 'src'), join(root, 'link-inside'))
    expect((await makeReader().read(pathToUri(join(root, 'link/src')), true))?.files).toEqual(want(pathToUri(join(root, 'link'))))
    expect((await makeReader().read(pathToUri(join(root, 'link-inside')), true))?.files).toEqual(want(pathToUri(realpathSync(dir))))
  })

  it('leaves out what the gate refuses; a rename from such a place is an added file', async () => {
    const reader = new GitStatusReader({
      fs: gateOf((uri, asDirectory) => /\/(mod|old)\.txt$/.test(uri) || (asDirectory && uri.endsWith('/made')))
    })
    const files = (await reader.read(top, true))?.files ?? []
    expect(files.map((f) => [f.path, f.change])).toEqual([
      ['gone.txt', 'deleted'],
      ['renamed.txt', 'added'],
      ['src/日本 語.txt', 'modified'],
      ['new.txt', 'untracked']
    ])
    expect(JSON.stringify(files)).not.toContain('old.txt')
  })

  it('carries a limited number and says how many are left', async () => {
    const many = join(root, 'many')
    mkdirSync(many)
    git(many, 'init', '-q', '-b', 'main')
    for (let i = 0; i < GIT_CHANGED_FILES_MAX + 3; i++) writeFileSync(join(many, `f${i}.txt`), 'x\n')
    const status = await makeReader().read(pathToUri(many), true)
    expect(status?.files).toHaveLength(GIT_CHANGED_FILES_MAX)
    expect(status?.moreFiles).toBe(3)
  })

  it('without being asked for the files it checks the working folder only, and with them a limited number', async () => {
    const asked = vi.fn(gateOf((uri) => /\/f\d+\.txt$/.test(uri)).allowedInTime)
    const reader = new GitStatusReader({ fs: { allowedInTime: asked } })
    const many = join(root, 'refused')
    mkdirSync(many)
    git(many, 'init', '-q', '-b', 'main')
    for (let i = 0; i < 100; i++) writeFileSync(join(many, `f${i}.txt`), 'x\n')
    expect(await reader.read(pathToUri(many))).toMatchObject({ untracked: 100, files: [], moreFiles: 0 })
    expect(asked).toHaveBeenCalledTimes(1)
    asked.mockClear()
    expect((await reader.read(pathToUri(many), true))?.files).toEqual([])
    expect(asked).toHaveBeenCalledTimes(1 + 3 * GIT_CHANGED_FILES_MAX)
  })

  it('readChangedDiff gives both sides: changed, renamed, deleted with its folder; and a reason when it cannot', async () => {
    const gate = { assertAllowed: (uri: string) => pathFromUri(uri) }
    const sides = async (request: unknown): Promise<unknown> => {
      const result = await readChangedDiff(request, gate)
      return result.ok ? [result.diff.before.name, result.diff.before.text, result.diff.after.name, result.diff.after.text] : result.reason
    }
    expect(await sides({ uri: `${top}/mod.txt` })).toEqual(['HEAD:mod.txt', 'mod.txt\n'.repeat(5), 'mod.txt', 'changed\n'])
    const old = 'old.txt\n'.repeat(5)
    expect(await sides({ uri: `${top}/renamed.txt`, oldUri: `${top}/old.txt` })).toEqual(['HEAD:old.txt', old, 'renamed.txt', old])
    expect(await sides({ uri: `${top}/gone.txt` })).toEqual(['HEAD:gone.txt', 'gone.txt\n'.repeat(5), 'gone.txt', ''])
    const deep = pathToUri(join(dir, 'src/日本 語.txt'))
    renameSync(join(dir, 'src'), join(dir, 'moved'))
    expect(await sides({ uri: deep })).toEqual(['HEAD:日本 語.txt', 'src/日本 語.txt\n'.repeat(5), '日本 語.txt', ''])
    renameSync(join(dir, 'moved'), join(dir, 'src'))

    expect(await sides({ uri: `${top}/never.txt` })).toBe('gone')
    writeFileSync(join(dir, 'mod.txt'), Buffer.from([1, 0, 2]))
    expect(await sides({ uri: `${top}/mod.txt` })).toBe('binary')
    for (const bad of [null, 'x', {}, { uri: 1 }, { uri: `${top}/mod.txt`, oldUri: 1 }, { uri: 'https://example.com/a' }]) expect(await sides(bad)).toBe('denied')
    const refuse = (name: string) => ({
      assertAllowed: (uri: string) => {
        if (uri.endsWith(name)) throw new Error('denied')
        return pathFromUri(uri)
      }
    })
    const renamed = { uri: `${top}/renamed.txt`, oldUri: `${top}/old.txt` }
    expect(await readChangedDiff(renamed, refuse('/old.txt'))).toEqual({ ok: false, reason: 'denied' })
    expect(await readChangedDiff(renamed, refuse('/renamed.txt'))).toEqual({ ok: false, reason: 'denied' })
  })

  it('a FIFO in place of a tracked file does not block the read', async () => {
    rmSync(join(dir, 'mod.txt'))
    execFileSync('mkfifo', [join(dir, 'mod.txt')])
    expect(await readChangedDiff({ uri: `${top}/mod.txt` }, { assertAllowed: (uri: string) => pathFromUri(uri) })).toEqual({ ok: false, reason: 'error' })
    rmSync(join(dir, 'mod.txt'))
  })
})

describe('describeGitStatus (BottomBar single line)', () => {
  const base = {
    branch: 'main',
    detached: false,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    changed: 0,
    untracked: 0,
    files: [],
    moreFiles: 0
  }
  it('with no changes, only the branch name', () => {
    expect(describeGitStatus(base, t).text).toBe('⎇ main')
  })
  it('lists ahead / behind / changes (tracked + untracked) in the VSCode order', () => {
    expect(
      describeGitStatus({ ...base, ahead: 2, behind: 1, changed: 3, untracked: 4 }, t).text
    ).toBe('⎇ main ↑2 ↓1 ✚7')
  })
  it('with no upstream, ahead / behind are not shown', () => {
    expect(describeGitStatus({ ...base, hasUpstream: false, ahead: 5 }, t).text).toBe('⎇ main')
  })
  it('title becomes text per language (TODO 66)', () => {
    const title = describeGitStatus({ ...base, ahead: 2, behind: 1, changed: 3, untracked: 4 }, t)
      .title
    expect(title).toContain('ブランチ main')
    expect(title).toContain('上流より 2 進み / 1 遅れ')
    expect(title).toContain('変更 3 件 / 未追跡 4 件')
  })
})
