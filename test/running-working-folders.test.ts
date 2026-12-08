/**
 * TODO 1394 review: `SessionManager.runningWorkingFolders` returns the folder a running conversation really works in. A conversation that moved to a worktree
 * runs there, and the worktree usually sits inside the original folder, so both must come back (the Files tree refuses to move either to the Trash).
 * The method reads only `live` and `store`, so it is called on a minimal stand-in. Neither the model nor Electron is started.
 */
import { describe, expect, it } from 'vitest'
import { SessionManager } from '../src/main/session/manager.js'

interface FakeThread {
  readonly cwdUri: string
  readonly worktreeUri?: string
}

function foldersOf(live: Record<string, { alive: boolean; state: string }>, threads: Record<string, FakeThread>): readonly string[] {
  const stand = {
    live: new Map(Object.entries(live).map(([threadId, value]) => [threadId, { threadId, session: { alive: value.alive }, state: value.state }])),
    store: { getThread: (id: string) => threads[id] ?? null }
  }
  return SessionManager.prototype.runningWorkingFolders.call(stand as unknown as SessionManager)
}

describe('SessionManager.runningWorkingFolders (TODO 1394 review)', () => {
  it('returns the original folder and the worktree the process runs in', () => {
    const folders = foldersOf(
      { t1: { alive: true, state: 'idle' } },
      { t1: { cwdUri: 'file:///w/repo', worktreeUri: 'file:///w/repo/.worktrees/t1' } }
    )
    expect(folders).toEqual(['/w/repo', '/w/repo/.worktrees/t1'])
  })

  it('returns the folder once when there is no worktree, and skips a conversation that is idle with no process', () => {
    const folders = foldersOf(
      { a: { alive: true, state: 'idle' }, b: { alive: false, state: 'idle' }, c: { alive: false, state: 'running' } },
      { a: { cwdUri: 'file:///w/a' }, b: { cwdUri: 'file:///w/b' }, c: { cwdUri: 'file:///w/c' } }
    )
    expect(folders).toEqual(['/w/a', '/w/c'])
  })
})
