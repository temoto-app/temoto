// @vitest-environment jsdom
/**
 * TODO 1485: the viewer's start screen (nothing open). The actions with the keys that are really assigned, the changed files from the
 * BottomBar's git summary, what pressing one opens, and a file dropped on the empty viewer. Neither main nor the model is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { GitChangedDiff, GitChangedFile, GitDiffRequest, GitStatus } from '../src/shared/git.js'
import type { ViewerRecent } from '../src/shared/viewer-recents.js'
import { useGitStatus } from '../src/renderer/src/gitStatusStore.js'
import { useKeybindings } from '../src/renderer/src/keybindingStore.js'
import { useLocale } from '../src/renderer/src/localeStore.js'
import { setKeybindings } from '../src/renderer/src/shortcuts.js'
import { useSearch } from '../src/renderer/src/searchStore.js'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Object.defineProperty(window.navigator, 'platform', { configurable: true, value: 'MacIntel' })
window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const file = (path: string, change: GitChangedFile['change'], more: Partial<GitChangedFile> = {}): GitChangedFile => ({
  uri: `file:///repo/${path}`,
  path,
  change,
  isDirectory: false,
  ...more
})
const status = (files: readonly GitChangedFile[], moreFiles = 0): GitStatus => ({
  branch: 'main',
  detached: false,
  hasUpstream: false,
  ahead: 0,
  behind: 0,
  changed: files.length,
  untracked: 0,
  files,
  moreFiles
})
const DIFF: GitChangedDiff = {
  ok: true,
  diff: { kind: 'diff', before: { name: 'HEAD:a.ts', text: 'a', language: null }, after: { name: 'a.ts', text: 'b', language: null } }
}

let container: HTMLDivElement
let root: Root
let asked: GitDiffRequest[]
let answer: () => Promise<GitChangedDiff>
let statusOf: (withFiles: boolean) => GitStatus | null | undefined
let recentOf: (threadId: string) => Promise<readonly ViewerRecent[]>
let cleared: () => void
let ownRows: boolean
let clearedFor: string[]

function fakeAios(): unknown {
  const deep = (path: string): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => (typeof key === 'string' ? deep(`${path}.${key}`) : undefined),
      apply: () => (path.includes('.on') ? () => undefined : Promise.resolve(null))
    })
  const own = {
    threads: new Proxy(
      {
        viewerRecents: (threadId: string) => recentOf(threadId),
        hasViewerRecents: async () => ownRows,
        clearViewerHistory: async (threadId: string) => {
          clearedFor.push(threadId)
          ownRows = false
          recentOf = async () => []
          cleared()
        },
        onViewerHistoryCleared: (listener: () => void) => {
          cleared = listener
          return () => undefined
        }
      },
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : deep(`threads.${String(key)}`)) }
    ),
    git: {
      status: async (_cwdUri: string, withFiles: boolean) => statusOf(withFiles),
      diff: (request: GitDiffRequest) => {
        asked.push(request)
        return answer()
      }
    },
    drop: {
      uriFor: (dropped: File) => `file:///drop/${dropped.name}`,
      checkLinks: async (uris: readonly string[]) => ({ allowed: uris.map((uri) => ({ uri, isDirectory: false })), denied: [] }),
      trace: () => undefined
    },
    // The Web pane's own answers do not matter here: they stay pending.
    web: new Proxy({}, { get: (_target, key) => (String(key).startsWith('on') ? () => () => undefined : () => new Promise(() => undefined)) })
  }
  return new Proxy(own, { get: (target, key) => (key in target ? target[key as keyof typeof target] : deep(String(key))) })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
}
async function press(text: string): Promise<void> {
  const row = [...container.querySelectorAll<HTMLElement>('button.start-row')].find((e) => e.textContent?.includes(text))
  if (row === undefined) throw new Error(`no row ${text}: ${container.textContent}`)
  await act(async () => row.click())
  await settle()
}
const headings = (): string[] => [...container.querySelectorAll('.start-section h2')].map((e) => e.textContent ?? '')

beforeEach(async () => {
  asked = []
  answer = async () => DIFF
  recentOf = async () => []
  ownRows = false
  clearedFor = []
  statusOf = () => null
  ;(window as unknown as { aios: unknown }).aios = fakeAios()
  useLocale.setState({ resolved: 'en' })
  useThreads.setState({ activeThreadId: 't1', mode: 'threads', sidebarCollapsed: false })
  useStore.setState({ selectedUri: null, transient: null, highlightQuery: null, viewerDrafts: {}, viewerHistories: {}, roots: [] })
  useGitStatus.setState({ cwdUri: null, status: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const { ViewerPane } = await import('../src/renderer/src/components/ViewerPane.js')
  await act(async () => root.render(createElement(ViewerPane)))
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  setKeybindings({})
  useKeybindings.setState({ overrides: {} })
  vi.restoreAllMocks()
})

describe('the start screen (TODO 1485)', () => {
  it('with nothing open, a right-click on "recent" clears this conversation\'s rows; greyed when it has none (TODO 1511)', async () => {
    recentOf = async () => [{ uri: 'file:///repo/a.ts', name: 'a.ts', detail: '' }]
    await act(async () => window.dispatchEvent(new Event('focus')))
    await settle()
    const rightClick = async (): Promise<HTMLElement> => {
      const section = container.querySelector('.start-recent')!
      await act(async () => section.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
      await settle()
      return [...document.querySelectorAll<HTMLElement>('.context-menu [role=menuitem]')].find((e) => e.textContent === 'Clear Viewer History')!
    }
    const press = async (item: HTMLElement): Promise<void> => {
      await act(async () => item.click())
      await settle()
    }
    // Only another conversation's rows: nothing to clear from here.
    await press(await rightClick())
    expect(clearedFor).toEqual([])
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    ownRows = true
    await press(await rightClick())
    expect(clearedFor).toEqual(['t1'])
    expect(headings()).toEqual(['Start'])
  })

  it('outside git only the actions are there, with the assigned keys; a changed key is followed and a removed one is not shown', async () => {
    expect(headings()).toEqual(['Start'])
    const keys = (): (string | null)[] => [...container.querySelectorAll('kbd')].map((e) => e.textContent)
    expect(keys()).toEqual(['⌘P', '⌘T'])
    await act(async () => {
      setKeybindings({ 'search.names': 'CmdOrCtrl+Shift+J', 'web.newTab': null })
      useKeybindings.setState({ overrides: { 'search.names': 'CmdOrCtrl+Shift+J', 'web.newTab': null } })
    })
    expect(keys()).toEqual(['⇧⌘J'])
    expect(container.textContent).toContain('Drop a file here')
  })

  it('"Open a file by name" goes to the file-name search, "Open a URL" to a blank Web tab', async () => {
    const focus = vi.spyOn(useSearch.getState(), 'requestFocus')
    await press('Open a file by name')
    expect(useThreads.getState().mode).toBe('search')
    expect(focus).toHaveBeenCalledWith('names')
    await press('Open a URL')
    expect(useStore.getState().selectedUri).toBe('about:blank')
  })

  it('lists the changed files with their folder, the letter and the rest as a number; a clean repository has no section', async () => {
    await act(async () => useGitStatus.setState({ status: status([]) }))
    expect(headings()).toEqual(['Start'])
    await act(async () => useGitStatus.setState({ status: status([file('src/deep/a.ts', 'modified'), file('made', 'untracked', { isDirectory: true })], 7) }))
    expect(headings()).toEqual(['Start', 'Changed files'])
    const rows = [...container.querySelectorAll('.start-changed li')].map((e) => [...e.querySelectorAll('span')].map((s) => s.textContent))
    expect(rows).toEqual([
      ['a.ts', 'src/deep', 'M'],
      ['made/', '', 'U']
    ])
    expect(container.textContent).toContain('7 more')
  })

  it('a press opens the diff; a file HEAD does not have, or cannot be compared, opens itself; a folder opens in Files', async () => {
    const files = [file('a.ts', 'modified'), file('b.ts', 'renamed', { oldUri: 'file:///repo/old.ts' }), file('n.ts', 'untracked'), file('i.png', 'modified'), file('made', 'untracked', { isDirectory: true })]
    await act(async () => useGitStatus.setState({ status: status(files) }))
    const reset = async (): Promise<void> => act(async () => useStore.setState({ selectedUri: null, transient: null }))
    await press('a.ts')
    expect(useStore.getState().transient).toMatchObject({ kind: 'diff', before: { text: 'a' }, after: { text: 'b' } })
    expect(useStore.getState().selectedUri).toBeNull()
    await reset()
    await press('b.ts')
    expect(asked).toEqual([{ uri: 'file:///repo/a.ts' }, { uri: 'file:///repo/b.ts', oldUri: 'file:///repo/old.ts' }])
    await reset()
    await press('n.ts')
    expect(useStore.getState().selectedUri).toBe('file:///repo/n.ts')
    expect(asked).toHaveLength(2)
    await reset()
    answer = async () => ({ ok: false, reason: 'binary' })
    await press('i.png')
    expect(useStore.getState().selectedUri).toBe('file:///repo/i.png')
    await reset()
    await press('made/')
    expect(useThreads.getState().mode).toBe('files')
    expect(useStore.getState().selectedUri).toBeNull()
  })

  it('a deleted file whose diff cannot be made says so; an answer that comes after the person moved on is dropped', async () => {
    await act(async () => useGitStatus.setState({ status: status([file('gone.png', 'deleted'), file('a.ts', 'modified')]) }))
    answer = () => Promise.reject(new Error('x'))
    await press('gone.png')
    expect(container.querySelector('[role=alert]')?.textContent).toContain('gone.png')
    let late: (value: GitChangedDiff) => void = () => undefined
    answer = () => new Promise((resolve) => (late = resolve))
    await press('a.ts')
    expect(container.querySelector('[role=alert]')).toBeNull()
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    late(DIFF)
    await settle()
    expect(useStore.getState().transient).toBeNull()
  })

  it('the files are asked for only while the screen is there', async () => {
    const asked: boolean[] = []
    statusOf = (withFiles) => {
      asked.push(withFiles)
      return status(withFiles ? [file('a.ts', 'modified')] : [])
    }
    await act(async () => useGitStatus.getState().setCwd('file:///repo'))
    await settle()
    expect(headings()).toEqual(['Start', 'Changed files'])
    await act(async () => useStore.setState({ selectedUri: 'file:///repo/a.ts' }))
    await act(async () => useGitStatus.getState().refresh())
    await act(async () => useStore.setState({ selectedUri: null }))
    await settle()
    expect(asked).toEqual([true, false, true])
    expect(headings()).toEqual(['Start', 'Changed files'])
    useGitStatus.getState().stop()
  })

  it('an answer from a main that is shutting down (undefined) does not break the screen', async () => {
    statusOf = () => undefined
    recentOf = async () => undefined as unknown as readonly ViewerRecent[]
    await act(async () => useGitStatus.getState().setCwd('file:///repo'))
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    await settle()
    expect(useGitStatus.getState().status).toBeNull()
    expect(headings()).toEqual(['Start'])
    useGitStatus.getState().stop()
  })

  it('lists what was opened recently in the folder; a file and a Web page open, and the list is read again on focus and after a clear', async () => {
    const page: ViewerRecent = { uri: 'https://example.com/a', name: 'A page', detail: 'example.com' }
    recentOf = async (id) => (id === 't2' ? [{ uri: 'file:///repo/src/r.ts', name: 'r.ts', detail: 'src' }, page] : [])
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    await settle()
    expect(headings()).toEqual(['Start', 'Recent'])
    expect([...container.querySelectorAll('.start-recent li')].map((e) => [...e.querySelectorAll('span')].map((s) => s.textContent))).toEqual([
      ['r.ts', 'src'],
      ['A page', 'example.com']
    ])
    await press('r.ts')
    expect(useStore.getState().selectedUri).toBe('file:///repo/src/r.ts')
    await act(async () => useStore.setState({ selectedUri: null }))
    await settle()
    await press('A page')
    expect(useStore.getState().selectedUri).toBe('https://example.com/a')
    await act(async () => useStore.setState({ selectedUri: null }))
    await settle()
    recentOf = async () => [page]
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await settle()
    expect(container.querySelectorAll('.start-recent li')).toHaveLength(1)
    recentOf = async () => []
    await act(async () => cleared())
    await settle()
    expect(headings()).toEqual(['Start'])
  })

  it('the list of the conversation before is not shown while the next one is read, nor when its answer comes late', async () => {
    const waiting = new Map<string, (items: readonly ViewerRecent[]) => void>()
    recentOf = (id) => new Promise((resolve) => waiting.set(id, resolve))
    const row = (name: string): ViewerRecent[] => [{ uri: `file:///repo/${name}`, name, detail: '' }]
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    await act(async () => useThreads.setState({ activeThreadId: 't3' }))
    waiting.get('t3')?.(row('three.ts'))
    waiting.get('t2')?.(row('two.ts'))
    await settle()
    expect(container.querySelector('.start-recent')?.textContent).toBe('Recentthree.ts')
    await act(async () => useThreads.setState({ activeThreadId: 't4' }))
    expect(container.querySelector('.start-recent')).toBeNull()
    await act(async () => useThreads.setState({ activeThreadId: null }))
    await settle()
    expect(headings()).toEqual(['Start'])
  })

  it('a file dropped on the empty viewer opens', async () => {
    const data = { types: ['Files'], files: [new File(['x'], 'x.txt')], items: [], getData: () => '', dropEffect: 'none', effectAllowed: 'all' }
    const send = async (type: string): Promise<void> => {
      const target = container.querySelector('.viewer-drop-overlay') ?? container.querySelector('.viewer-body')
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', { value: data })
      await act(async () => target?.dispatchEvent(event))
      await settle()
    }
    await send('dragover')
    expect(container.querySelector('.viewer-drop-overlay')).not.toBeNull()
    await send('drop')
    expect(useStore.getState().selectedUri).toBe('file:///drop/x.txt')
  })
})
