/** TODO 1554: which conversations work in a worktree (`src/main/session/worktree-users.ts`). Real symlinks in a temporary folder, no DB. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorktreeUserFinder, type FolderUser } from '../src/main/session/worktree-users.js'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return { ...actual, realpath: vi.fn(actual.realpath) }
})

let tmp: string
let worktree: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'aios-wt-users-')))
  worktree = join(tmp, 'wt')
  mkdirSync(worktree)
  vi.mocked(fsPromises.realpath).mockClear()
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('WorktreeUserFinder', () => {
  it('counts the folder itself, a trailing slash and folders below, not the parent or a longer name', async () => {
    const at = (path: string): Promise<readonly string[]> =>
      new WorktreeUserFinder(() => [{ threadId: 't', path }]).usersOf([worktree])
    expect(await at(worktree)).toEqual(['t'])
    expect(await at(`${worktree}/`)).toEqual(['t'])
    expect(await at(join(worktree, 'gone', 'sub'))).toEqual(['t'])
    expect(await at(tmp)).toEqual([])
    expect(await at(`${worktree}-2`)).toEqual([])
  })

  it('notices a conversation that appears while real paths are being resolved', async () => {
    const users: FolderUser[] = [{ threadId: 'other', path: tmp }]
    const finder = new WorktreeUserFinder(() => users)
    const asking = finder.usersOf([worktree])
    const link = join(tmp, 'link')
    symlinkSync(worktree, link)
    users.push({ threadId: 'late', path: link })
    expect(await asking).toEqual(['late'])
  })

  it('does not touch folders on another volume or an automounted place, and resolves each folder once', async () => {
    const users: FolderUser[] = [
      { threadId: 'nas', path: '/Volumes/aios-no-such-volume/repo' },
      { threadId: 'net', path: '/net/host/repo' },
      { threadId: 'plain', path: tmp }
    ]
    const finder = new WorktreeUserFinder(() => users)
    expect(await finder.usersOf([worktree])).toEqual([])
    expect(await finder.usersOf([worktree])).toEqual([])
    expect(vi.mocked(fsPromises.realpath).mock.calls.map((call) => call[0])).toEqual([worktree, tmp])
  })

  // Asking the list and comparing every folder again after each real path took 24 seconds of the main thread for 3,000 conversations.
  it('a large number of conversations takes a few list reads and little time', async () => {
    const users: FolderUser[] = Array.from({ length: 3_000 }, (_, i) => {
      const path = join(tmp, 'folders', `project-${i}`)
      mkdirSync(path, { recursive: true })
      return { threadId: `t${i}`, path }
    })
    const list = vi.fn(() => users)
    const finder = new WorktreeUserFinder(list)
    const cpu = process.cpuUsage()
    expect(await finder.usersOf([worktree])).toEqual([])
    const used = process.cpuUsage(cpu)
    expect(list.mock.calls.length).toBeLessThanOrEqual(3)
    // CPU time, not the clock: other processes running at the same time must not fail this. It is about 0.2 s; the old way was over 20 s.
    expect((used.user + used.system) / 1_000_000).toBeLessThan(5)
    list.mockClear()
    expect(await finder.usersOf([worktree])).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('reads the list again after the last wait, also for a conversation that appears in a later round', async () => {
    const link = join(tmp, 'link')
    symlinkSync(worktree, link)
    const rounds: FolderUser[][] = [
      [{ threadId: 'a', path: tmp }],
      [{ threadId: 'a', path: tmp }, { threadId: 'b', path: join(tmp, 'b') }],
      [{ threadId: 'a', path: tmp }, { threadId: 'c', path: link }]
    ]
    let round = 0
    const finder = new WorktreeUserFinder(() => rounds[Math.min(round++, 2)]!)
    expect(await finder.usersOf([worktree])).toEqual(['c'])
  })
})
