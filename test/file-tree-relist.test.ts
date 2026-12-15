/**
 * @vitest-environment jsdom
 *
 * The renderer tree follows changes made outside the app (TODO 1423).
 *
 * - Opening a folder again asks its listing again (the kept one shows at once): changes made while it was closed get no watch refresh.
 * - An open folder that is renamed / removed outside the app is listed again on the delete diff, so the old path does not keep its
 *   last children.
 *
 * Stubs only the minimum of `window.aios.fs` (the index side is in `renamed-folder-tree.test.ts`).
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { DirectoryListing, FileChangeBatch, FileEntry } from '../src/shared/types.js'

const HOME = 'file:///Users/me'
const OLD = `${HOME}/pkg_11`
const NEW = `${HOME}/pkg_14`

function entry(uri: string, isDirectory = true): FileEntry {
  const name = uri.slice(uri.lastIndexOf('/') + 1)
  return { uri, parentUri: uri.slice(0, uri.lastIndexOf('/')), name, isDirectory, size: 0, mtimeMs: 0, ext: '' }
}

/** Stands in for the disk; tests rewrite it. */
const disk: Record<string, readonly FileEntry[]> = {
  [HOME]: [entry(OLD)],
  [OLD]: [entry(`${OLD}/a.txt`, false)]
}
let emit: ((batch: FileChangeBatch) => void) | null = null
const listDirectory = vi.fn(
  (uri: string): Promise<DirectoryListing> =>
    Promise.resolve({ uri, entries: disk[uri] ?? [], live: false, reason: null })
)

beforeAll(() => {
  ;(globalThis as { window: typeof window }).window = globalThis.window ?? ({} as typeof window)
  Object.defineProperty(window, 'aios', {
    configurable: true,
    value: {
      app: { getInfo: vi.fn().mockResolvedValue({}) },
      fs: {
        roots: vi.fn().mockResolvedValue([entry(HOME)]),
        getScanStatus: vi.fn().mockResolvedValue(null),
        onScanStatus: vi.fn().mockReturnValue(() => {}),
        onFileChanges: vi.fn((listener: (batch: FileChangeBatch) => void) => {
          emit = listener
          return () => {}
        }),
        listDirectory,
        getShowHidden: vi.fn(() => Promise.resolve(true)),
        setShowHidden: vi.fn(),
        onShowHiddenChanged: vi.fn(() => () => {})
      },
      search: {},
      threads: {}
    }
  })
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await new Promise((done) => setTimeout(done, 0))
}
const names = (children: readonly FileEntry[] | undefined): string[] => (children ?? []).map((e) => e.name)

describe('tree follows outside changes (TODO 1423)', () => {
  it('closing and opening a folder brings its listing up to date', async () => {
    const { useStore } = await import('../src/renderer/src/store.js')
    await useStore.getState().init()
    await useStore.getState().expand(OLD)
    expect(names(useStore.getState().children[OLD])).toEqual(['a.txt'])
    await useStore.getState().toggle(OLD)

    // Changed while closed: no diff reaches a closed folder.
    disk[OLD] = [entry(`${OLD}/a.txt`, false), entry(`${OLD}/b.txt`, false)]
    await useStore.getState().toggle(OLD)
    await settle()
    expect(names(useStore.getState().children[OLD])).toEqual(['a.txt', 'b.txt'])
  })

  it('an open folder renamed outside the app does not keep its children under the old path', async () => {
    const { useStore } = await import('../src/renderer/src/store.js')
    expect(useStore.getState().expanded.has(OLD)).toBe(true)
    // `mv pkg_11 pkg_14`: the watch reports delete (old) + create (new).
    disk[HOME] = [entry(NEW)]
    disk[NEW] = disk[OLD] ?? []
    delete disk[OLD]
    emit?.({
      at: Date.now(),
      changes: [
        { type: 'delete', uri: OLD, parentUri: HOME, entry: null },
        { type: 'create', uri: NEW, parentUri: HOME, entry: entry(NEW) }
      ]
    })
    await settle()
    expect(names(useStore.getState().children[HOME])).toEqual(['pkg_14'])
    expect(useStore.getState().children[OLD]).toEqual([])
    await useStore.getState().expand(NEW)
    expect(names(useStore.getState().children[NEW])).toEqual(['a.txt', 'b.txt'])
  })

  it('an older answer that arrives last does not overwrite a newer listing', async () => {
    const { useStore } = await import('../src/renderer/src/store.js')
    let releaseOld!: () => void
    const gate = new Promise<void>((done) => {
      releaseOld = done
    })
    // The first request (the refresh behind a re-open) answers late with what the disk held then.
    listDirectory.mockImplementationOnce(async (uri: string) => {
      const entries = [entry(`${NEW}/a.txt`, false)]
      await gate
      return { uri, entries, live: false, reason: null }
    })
    disk[NEW] = [entry(`${NEW}/a.txt`, false), entry(`${NEW}/b.txt`, false), entry(`${NEW}/c.txt`, false)]
    const older = useStore.getState().refresh(NEW)
    // A watch refresh asked later answers first.
    await useStore.getState().refresh(NEW)
    expect(names(useStore.getState().children[NEW])).toEqual(['a.txt', 'b.txt', 'c.txt'])
    releaseOld()
    await older
    expect(names(useStore.getState().children[NEW])).toEqual(['a.txt', 'b.txt', 'c.txt'])
  })
})
