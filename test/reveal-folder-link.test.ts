/**
 * @vitest-environment jsdom
 *
 * TODO 1470: a folder link in an answer that switched to Files and then showed nothing. The real store's `reveal`, with a stub in place of
 * the listing entry point (`window.aios.fs`).
 *
 * - The folder was made after its parent was listed (a folder under `/tmp` has no watcher, so the kept listing never learns of it).
 * - The link is spelled with the real path of a root that is a symlink (`/private/tmp` for `/tmp`).
 * - The tree has no way to the folder (an excluded folder on the way): the band says so and offers "Show in Finder".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryListing, FileEntry } from '../src/shared/types.js'
import { parseReason } from '../src/shared/reason.js'
import { selectRows, useStore } from '../src/renderer/src/store.js'
import { useLinkNotice } from '../src/renderer/src/linkNoticeStore.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { revealFolderInFiles } from '../src/renderer/src/shortcut-actions.js'
import { treeUriOf } from '../src/renderer/src/reveal.js'

const TMP = 'file:///tmp'

function entry(uri: string, extra: Partial<FileEntry> = {}): FileEntry {
  return { uri, parentUri: uri.slice(0, uri.lastIndexOf('/')), name: uri.slice(uri.lastIndexOf('/') + 1), isDirectory: true, size: 0, mtimeMs: 0, ext: '', ...extra }
}

/** The stand-in for the disk: folder URI -> names of its subfolders. A folder that is not here is refused (excluded). */
let disk: Record<string, string[]>
let calls: string[]
let hold: Record<string, Promise<void>>

async function list(uri: string): Promise<DirectoryListing> {
  calls.push(uri)
  await hold[uri]
  const names = disk[uri]
  if (names === undefined) return { uri, entries: [], live: true, reason: 'path-excluded' }
  const base = uri.endsWith('/') ? uri : `${uri}/`
  return { uri, entries: names.map((name) => entry(`${base}${name}`)), live: true, reason: null }
}

const visible = (uri: string): boolean => selectRows(useStore.getState()).some((row) => row.entry.uri === uri)
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

beforeEach(() => {
  calls = []
  hold = {}
  disk = { [TMP]: ['old'], [`${TMP}/old`]: [], 'file:///': ['opt'], 'file:///opt': [] }
  ;(window as unknown as { aios: unknown }).aios = { fs: { listDirectory: vi.fn(list), stat: vi.fn(async () => null) } }
  useStore.setState({
    roots: [entry(TMP, { parentUri: null, shortcut: 'tmp', realUri: 'file:///private/tmp' }), entry('file:///', { parentUri: null, name: '/' })],
    children: {},
    expanded: new Set(),
    loading: new Set(),
    showAll: new Set(),
    revealedUri: null,
    revealTarget: null,
    revealTick: 0,
    selectedUri: null
  })
  useThreads.setState({ mode: 'threads', sidebarCollapsed: false, error: null })
  useLinkNotice.setState({ notice: null })
})

describe('TODO 1470: reveal of a folder the kept listing does not know', () => {
  it('a folder made after its parent was listed appears and is selected', async () => {
    await useStore.getState().expand(TMP)
    disk[TMP]!.push('ax3d')
    disk[`${TMP}/ax3d`] = ['sub']
    revealFolderInFiles(`${TMP}/ax3d`)
    await settle()
    expect(visible(`${TMP}/ax3d`)).toBe(true)
    expect(visible(`${TMP}/ax3d/sub`)).toBe(true)
    expect(useStore.getState().revealedUri).toBe(`${TMP}/ax3d`)
    expect(useLinkNotice.getState().notice).toBeNull()
  })

  it('a missing link in the middle of the way is asked for again too', async () => {
    await useStore.getState().expand(TMP)
    disk[TMP]!.push('a')
    disk[`${TMP}/a`] = ['b']
    disk[`${TMP}/a/b`] = []
    expect(await useStore.getState().reveal(`${TMP}/a/b`)).toBe('shown')
    expect(visible(`${TMP}/a/b`)).toBe(true)
  })

  it('pressing the link of a folder that is already open lists its contents again', async () => {
    await useStore.getState().reveal(`${TMP}/old`)
    disk[`${TMP}/old`] = ['made-later']
    disk[`${TMP}/old/made-later`] = []
    await useStore.getState().reveal(`${TMP}/old`)
    await settle()
    expect(visible(`${TMP}/old/made-later`)).toBe(true)
  })

  it('does not ask a parent again when its listing already has the folder', async () => {
    await useStore.getState().expand(TMP)
    calls = []
    await useStore.getState().reveal(`${TMP}/old`)
    expect(calls).toEqual([`${TMP}/old`])
  })
})

describe('TODO 1470: the real path of a symlinked root', () => {
  it('/private/tmp/x opens as /tmp/x', async () => {
    disk[`${TMP}/old`] = ['in']
    revealFolderInFiles('file:///private/tmp/old')
    await settle()
    expect(useStore.getState().revealedUri).toBe(`${TMP}/old`)
    expect(visible(`${TMP}/old/in`)).toBe(true)
    expect(useLinkNotice.getState().notice).toBeNull()
  })

  it('treeUriOf only rewrites what is under the real path', () => {
    const roots = [{ uri: TMP, realUri: 'file:///private/tmp' }, { uri: 'file:///' }]
    expect(treeUriOf(roots, 'file:///private/tmp')).toBe(TMP)
    expect(treeUriOf(roots, 'file:///private/tmp/')).toBe(`${TMP}/`)
    expect(treeUriOf(roots, 'file:///private/tmp/a/b')).toBe(`${TMP}/a/b`)
    expect(treeUriOf(roots, 'file:///private/tmpx/a')).toBe('file:///private/tmpx/a')
    expect(treeUriOf(roots, 'file:///opt')).toBe('file:///opt')
  })
})

describe('TODO 1470: a folder the tree has no way to', () => {
  it('says so in the band with "show in Finder", and selects nothing', async () => {
    revealFolderInFiles('file:///usr/local/bin')
    await settle()
    const notice = useLinkNotice.getState().notice
    expect(parseReason(notice?.reason ?? '')).toEqual({ code: 'link-not-in-tree', params: { name: 'bin' } })
    expect(notice?.handoffUri).toBe('file:///usr/local/bin')
    expect(notice?.handoffDirectory).toBe(true)
    expect(useStore.getState().revealedUri).toBeNull()
    // The tree is opened as far as it goes, and the last row it could reach is brought into view without being picked.
    expect(useStore.getState().revealTarget).toEqual({ uri: 'file:///', always: false, clearFilter: true })
  })

  it('a folder inside an .app has no row either', async () => {
    disk['file:///'] = ['opt', 'X.app']
    disk['file:///X.app'] = ['Contents']
    disk['file:///X.app/Contents'] = []
    expect(await useStore.getState().reveal('file:///X.app/Contents')).toBe('unreachable')
    expect(await useStore.getState().reveal('file:///X.app')).toBe('shown')
  })

  it('an older press that a newer one overtook shows no band', async () => {
    let release = (): void => {}
    hold['file:///usr'] = new Promise((resolve) => (release = resolve))
    revealFolderInFiles('file:///usr/local/bin')
    await settle()
    revealFolderInFiles(`${TMP}/old`)
    await settle()
    release()
    await settle()
    expect(useLinkNotice.getState().notice).toBeNull()
    expect(useStore.getState().revealedUri).toBe(`${TMP}/old`)
  })
})
