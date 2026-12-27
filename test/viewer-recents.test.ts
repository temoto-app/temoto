/**
 * TODO 1485 stage 2: what was opened recently in a working folder (migration 55, `viewer-recents.ts`).
 * The DB is a real in-memory one and the files are real. Neither the model nor electron is used.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { FsAccess } from '../src/main/fs/access.js'
import { GitStatusReader } from '../src/main/git/status.js'
import { ThreadStore } from '../src/main/session/store.js'
import { ViewerHistoryService } from '../src/main/session/viewer-history.js'
import { RECENTS_PER_THREAD, ViewerRecents, recentChange } from '../src/main/session/viewer-recents.js'
import { WebDataStore } from '../src/main/web/data.js'
import { VIEWER_RECENTS_MAX } from '../src/shared/viewer-recents.js'
import type { ViewerHistorySnapshot } from '../src/shared/viewer-history.js'
import { makeTestDir } from './helpers/tmp.js'

/** Every path `node:fs` is asked about, and the places whose `lstat` never comes back. */
const disk = vi.hoisted(() => ({ touched: [] as string[], stuck: [] as string[] }))
const underStuck = (path: string): boolean => disk.stuck.some((place) => path.startsWith(place))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const spy =
    (call: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      disk.touched.push(String(args[0]))
      if (underStuck(String(args[0]))) throw new Error(`main would hang on ${String(args[0])}`)
      return call(...(args as never[]))
    }
  const realpathSync = Object.assign(spy(fs.realpathSync as never), { native: spy(fs.realpathSync.native as never) })
  return { ...fs, lstatSync: spy(fs.lstatSync as never), statSync: spy(fs.statSync as never), readlinkSync: spy(fs.readlinkSync as never), realpathSync }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  const spy =
    (call: (path: string) => Promise<unknown>) =>
    (path: string): Promise<unknown> => {
      disk.touched.push(path)
      return underStuck(path) ? new Promise(() => undefined) : call(path)
    }
  return { ...fs, lstat: spy(fs.lstat as never), stat: spy(fs.stat as never), readlink: spy(fs.readlink as never), realpath: spy(fs.realpath as never) }
})

const snapshot = (uris: readonly string[], index = uris.length - 1): ViewerHistorySnapshot => ({
  entries: uris.map((uri) => ({ uri, highlight: null })),
  index
})

describe('recentChange', () => {
  it.each([
    ['the first save', null, snapshot(['a']), ['a'], null],
    ['a new step', snapshot(['a']), snapshot(['a', 'b']), ['b'], null],
    ['a new step after going back', snapshot(['a', 'b', 'c'], 0), snapshot(['a', 'd']), ['d'], null],
    ['several steps in one save, the current one last', snapshot(['a']), snapshot(['a', 'b', 'c', 'd'], 2), ['b', 'd', 'c'], null],
    ['back to an older step', snapshot(['a', 'b']), snapshot(['a', 'b'], 0), ['a'], null],
    ['only a position was reported', snapshot(['a', 'b']), snapshot(['a', 'b']), [], null],
    ['the view in front was closed', snapshot(['a', 'b']), snapshot(['a']), [], null],
    ['a redirect', snapshot(['a', 'b']), snapshot(['a', 'c']), ['c'], 'b'],
    ['the oldest step fell off', snapshot(['a', 'b', 'c']), snapshot(['b', 'c', 'd']), ['d'], null]
  ])('%s', (_name, previous, next, opened, replaced) => {
    expect(recentChange(previous, next)).toEqual({ opened, replaced })
  })
})

describe('ViewerRecents (migration 55)', () => {
  let home: string
  let work: string
  let db: Db
  let store: ThreadStore
  let access: FsAccess
  let history: ViewerHistoryService
  let recents: ViewerRecents
  let clock: number

  const create = (id: string, cwd = work): void =>
    void store.createThread({ id, title: '', titleAuto: true, cwd, allowedDirs: [cwd], retention: 'forever', backend: 'fake', modelId: null, thinking: null })
  const file = (name: string): string => {
    const path = join(work, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, 'x')
    return pathToUri(path)
  }
  const show = (id: string, uris: readonly string[], index?: number): void => history.set(id, snapshot(uris, index), (clock += 1000))
  const names = async (id: string): Promise<string[]> => (await recents.list(id)).map((item) => item.name)

  beforeEach(() => {
    home = realpathSync(makeTestDir('viewer-recents'))
    work = join(home, 'work')
    mkdirSync(work, { recursive: true })
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    store = new ThreadStore(db, home)
    access = new FsAccess(home)
    history = new ViewerHistoryService({ store, fs: access })
    recents = new ViewerRecents({ store, fs: access, home })
    clock = 1_000_000
  })
  afterEach(() => {
    disk.stuck.length = 0
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  it('is per working folder: another conversation in it sees the same list, newest first, each file once; another folder does not', async () => {
    const [a, b] = [file('a.txt'), file('sub/b.txt')]
    for (const id of ['t1', 't2']) create(id)
    create('other', home)
    show('t1', [a])
    show('t1', [a, b])
    show('t2', [a])
    expect(await recents.list('t2')).toEqual([
      { uri: a, name: 'a.txt', detail: '' },
      { uri: b, name: 'b.txt', detail: 'sub' }
    ])
    expect(await names('t1')).toEqual(['a.txt', 'b.txt'])
    expect(await names('other')).toEqual([])
    expect(await names('ghost')).toEqual([])
    show('other', [a])
    expect((await recents.list('other'))[0]?.detail).toBe('work')
  })

  it('does not list the Source Control view of a folder (TODO 1508)', async () => {
    const a = file('a.txt')
    create('t1')
    show('t1', [a, a.replace('file://', 'aios-git://').replace('/a.txt', '')])
    expect(await names('t1')).toEqual(['a.txt'])
    expect(history.get('t1')?.entries).toHaveLength(2)
  })

  it('what was closed stays listed, also when everything was closed', async () => {
    const [a, b] = [file('a.txt'), file('b.txt')]
    create('t1')
    show('t1', [a, b])
    show('t1', [a])
    show('t1', [])
    expect(history.get('t1')).toBeNull()
    expect(await names('t1')).toEqual(['b.txt', 'a.txt'])
  })

  it('a deleted conversation drops out and comes back on restore; its rows go with the physical delete', async () => {
    create('t1')
    create('t2')
    show('t1', [file('a.txt')])
    store.removeThread('t1')
    expect(await names('t2')).toEqual([])
    store.restoreThread('t1')
    expect(await names('t2')).toEqual(['a.txt'])
    db.prepare(`DELETE FROM threads WHERE id = 't1'`).run()
    expect(db.prepare('SELECT COUNT(*) AS n FROM thread_viewer_recents').get()).toEqual({ n: 0 })
  })

  it('a gone file, a folder in its place and a file excluded later are left out; the rest fill the list', async () => {
    const [a, gone, folder] = [file('a.txt'), file('gone.txt'), file('folder.txt')]
    create('t1')
    show('t1', [a, gone, folder])
    rmSync(join(work, 'gone.txt'))
    rmSync(join(work, 'folder.txt'))
    mkdirSync(join(work, 'folder.txt'))
    store.noteViewerRecents('t1', [pathToUri(join(home, '.ssh/id_rsa')), 'file:///Volumes/away/x.txt', 'file:relative', 'aios-local://x/'], null, 20, (clock += 1))
    expect(await names('t1')).toEqual(['a.txt'])
    file('gone.txt')
    expect(await names('t1')).toEqual(['gone.txt', 'a.txt'])
  })

  it.each(['Library/Mail', 'volumes/nas', 'Library/CloudStorage/Drive'])(
    'a folder on the way that has become a link into a refused place (%s) hides the file, and nothing there is touched',
    async (place) => {
      const [a, below] = [file('a.txt'), file('sub/deep/b.txt')]
      create('t1')
      show('t1', [a, below])
      access.rebuildRules([], join(home, 'volumes'))
      mkdirSync(join(home, place, 'deep'), { recursive: true })
      writeFileSync(join(home, place, 'deep/b.txt'), 'x')
      rmSync(join(work, 'sub'), { recursive: true })
      symlinkSync(join(home, place), join(work, 'sub'))
      disk.touched.length = 0
      expect(await names('t1')).toEqual(['a.txt'])
      expect(disk.touched).toContain(join(work, 'sub'))
      expect(disk.touched.filter((path) => path.startsWith(join(home, place)) || path.startsWith(join(work, 'sub/')))).toEqual([])
    }
  )

  it('a link to credentials hides the file too', async () => {
    create('t1')
    show('t1', [file('sub/b.txt')])
    mkdirSync(join(home, '.ssh'))
    writeFileSync(join(home, '.ssh/b.txt'), 'x')
    rmSync(join(work, 'sub'), { recursive: true })
    symlinkSync(join(home, '.ssh'), join(work, 'sub'))
    expect(await names('t1')).toEqual([])
  })

  it('an allowed place that does not answer is given up on and not asked again; main never waits for it, and other files behind the same folder stay', async () => {
    const volumes = realpathSync(makeTestDir('viewer-recents-volumes'))
    const nas = join(volumes, 'nas')
    mkdirSync(nas)
    writeFileSync(join(nas, 'far.txt'), 'x')
    access.rebuildRules([nas], volumes)
    symlinkSync(nas, join(work, 'far'))
    create('t1')
    show('t1', [file('a.txt'), pathToUri(join(work, 'far/far.txt'))])
    expect(await names('t1')).toEqual(['far.txt', 'a.txt'])
    disk.stuck.push(nas)
    disk.touched.length = 0
    expect(await names('t1')).toEqual(['a.txt'])
    expect(await names('t1')).toEqual(['a.txt'])
    expect(disk.touched.filter((path) => path.startsWith(nas))).toEqual([nas])
  })

  it('the git summary: a changed file behind a link to a place that does not answer is left out, and main never waits for it', async () => {
    const volumes = realpathSync(makeTestDir('viewer-recents-git'))
    const nas = join(volumes, 'nas')
    mkdirSync(nas)
    access.rebuildRules([nas], volumes)
    execFileSync('git', ['init', '-q'], { cwd: work })
    for (const name of ['one', 'two']) symlinkSync(nas, join(work, name))
    file('z.txt')
    disk.stuck.push(nas)
    disk.touched.length = 0
    const reader = new GitStatusReader({ fs: access })
    const listed = async (): Promise<string[] | undefined> => (await reader.read(pathToUri(work), true))?.files.map((item) => item.path)
    expect(await listed()).toEqual(['z.txt'])
    expect(await listed()).toEqual(['z.txt'])
    expect(disk.touched.filter((path) => path.startsWith(nas))).toEqual([nas])
    disk.touched.length = 0
    expect(await reader.read(pathToUri(work))).toMatchObject({ untracked: 3, files: [] })
    // `runGit` itself reads the config in `.git`.
    expect(disk.touched.filter((path) => path.startsWith(join(work, '/')) && !path.startsWith(join(work, '.git')))).toEqual([])
    // A working folder that itself does not answer: no summary, and main does not wait either.
    expect(await new GitStatusReader({ fs: access, timeoutMs: 50 }).read(pathToUri(nas), true)).toBeNull()
  })

  it('two lists read at the same time are both complete', async () => {
    create('t1')
    show('t1', [file('a.txt'), file('b.txt'), file('c.txt')])
    const [one, two] = await Promise.all([names('t1'), names('t1')])
    expect(one).toEqual(['c.txt', 'b.txt', 'a.txt'])
    expect(two).toEqual(one)
  })

  it('a Web page is listed with its title while it is in the Web history', async () => {
    create('t1')
    const web = new WebDataStore(db)
    web.recordVisit('https://example.com/a', 'A page')
    web.recordVisit('https://example.com/b', '')
    show('t1', ['https://example.com/a', 'https://example.com/b', 'https://example.com/not-visited', 'about:blank'])
    expect(await recents.list('t1')).toEqual([
      { uri: 'https://example.com/b', name: 'https://example.com/b', detail: 'example.com' },
      { uri: 'https://example.com/a', name: 'A page', detail: 'example.com' }
    ])
    web.clearHistory()
    expect(await recents.list('t1')).toEqual([])
  })

  it('keeps a limited number of rows per conversation and shows a limited number', async () => {
    create('t1')
    const all = Array.from({ length: RECENTS_PER_THREAD + 5 }, (_, i) => file(`f${i}.txt`))
    all.forEach((_, i) => show('t1', all.slice(0, i + 1)))
    expect(db.prepare('SELECT COUNT(*) AS n FROM thread_viewer_recents').get()).toEqual({ n: RECENTS_PER_THREAD })
    const listed = await names('t1')
    expect(listed).toHaveLength(VIEWER_RECENTS_MAX)
    expect(listed[0]).toBe(`f${all.length - 1}.txt`)
  })

  it('"Clear Viewer History" empties this conversation only; a rename re-points the rows, also under a folder', async () => {
    const [a, b] = [file('a.txt'), file('old/b.txt')]
    create('t1')
    create('t2')
    show('t1', [a])
    show('t2', [b])
    expect(store.hasViewerRecents('t1', null)).toBe(true)
    // The view on screen alone is nothing to clear.
    expect(store.hasViewerRecents('t1', a)).toBe(false)
    expect(store.hasViewerRecents('t1', b)).toBe(true)
    history.clear('t1')
    expect(store.hasViewerRecents('t1', null)).toBe(false)
    expect(store.hasViewerRecents('t2', null)).toBe(true)
    expect(history.get('t1')).toBeNull()
    expect(await names('t1')).toEqual(['b.txt'])
    const moved = file('new/b.txt')
    show('t2', [b, moved])
    history.renameUris(pathToUri(join(work, 'old')), pathToUri(join(work, 'new')))
    expect(await recents.list('t2')).toEqual([{ uri: moved, name: 'b.txt', detail: 'new' }])
  })
})
