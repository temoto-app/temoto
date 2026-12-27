// @vitest-environment jsdom
/**
 * TODO 1485: the viewer's start screen (nothing open). The input (TODO 1520) with its candidates and the keys that focus it, the changed files from the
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
import { openSearch, runWebTabShortcut, closeTabOrWindow } from '../src/renderer/src/shortcut-actions.js'
import { googleSearchUrl } from '../src/shared/web-tabs.js'
import type { SearchHit, SearchResponse } from '../src/shared/search.js'
import type { FileEntry, FileSearchResult } from '../src/shared/types.js'
import { useWeb } from '../src/renderer/src/webStore.js'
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

const entry = (path: string, isDirectory = false): FileEntry => ({
  uri: `file://${path}`,
  parentUri: `file://${path.slice(0, path.lastIndexOf('/'))}`,
  name: path.slice(path.lastIndexOf('/') + 1),
  isDirectory,
  size: 1,
  mtimeMs: 1,
  ext: ''
}) as FileEntry
const found = (paths: readonly string[], cancelled = false): FileSearchResult => ({
  entries: paths.map((path) => entry(path)),
  total: paths.length,
  truncated: false,
  scanTruncated: false,
  cwd: null,
  cancelled,
  tookMs: 1
})
const hit = (path: string, snippet: string): SearchHit =>
  ({ id: path, uri: `file://${path}`, title: path.slice(path.lastIndexOf('/') + 1), source: 'fs', kind: 'file', updatedAt: 1, score: 1, snippet, threadId: null, eventId: null, context: '', contextCode: null })

let container: HTMLDivElement
let root: Root
let asked: GitDiffRequest[]
let answer: () => Promise<GitChangedDiff>
let statusOf: (withFiles: boolean) => GitStatus | null | undefined
let recentOf: (threadId: string) => Promise<readonly ViewerRecent[]>
let cleared: () => void
let ownRows: boolean
let clearedFor: string[]
let names: (query: string) => Promise<FileSearchResult>
let contents: (query: string) => Promise<SearchResponse>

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
    fs: new Proxy(
      { searchFiles: (query: string) => names(query) },
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : deep(`fs.${String(key)}`)) }
    ),
    search: new Proxy(
      { query: (query: string) => contents(query) },
      { get: (target, key) => (key in target ? target[key as keyof typeof target] : deep(`search.${String(key)}`)) }
    ),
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
  names = async () => found([])
  contents = async () => ({ hits: [], total: 0, truncated: false, tookMs: 0 })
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
    expect(headings()).toEqual([])
  })

  it('lists the changed files with their folder, the letter and the rest as a number; a clean repository has no section', async () => {
    await act(async () => useGitStatus.setState({ status: status([]) }))
    expect(headings()).toEqual([])
    await act(async () => useGitStatus.setState({ status: status([file('src/deep/a.ts', 'modified'), file('made', 'untracked', { isDirectory: true })], 7) }))
    expect(headings()).toEqual(['Changed files'])
    const rows = [...container.querySelectorAll('.start-changed li')].map((e) => [...e.querySelectorAll('span:not(.start-row-icon)')].map((s) => s.textContent))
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
    expect(headings()).toEqual(['Changed files'])
    await act(async () => useStore.setState({ selectedUri: 'file:///repo/a.ts' }))
    await act(async () => useGitStatus.getState().refresh())
    await act(async () => useStore.setState({ selectedUri: null }))
    await settle()
    expect(asked).toEqual([true, false, true])
    expect(headings()).toEqual(['Changed files'])
    useGitStatus.getState().stop()
  })

  it('an answer from a main that is shutting down (undefined) does not break the screen', async () => {
    statusOf = () => undefined
    recentOf = async () => undefined as unknown as readonly ViewerRecent[]
    await act(async () => useGitStatus.getState().setCwd('file:///repo'))
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    await settle()
    expect(useGitStatus.getState().status).toBeNull()
    expect(headings()).toEqual([])
    useGitStatus.getState().stop()
  })

  it('lists what was opened recently in the folder; a file and a Web page open, and the list is read again on focus and after a clear', async () => {
    const page: ViewerRecent = { uri: 'https://example.com/a', name: 'A page', detail: 'example.com' }
    recentOf = async (id) => (id === 't2' ? [{ uri: 'file:///repo/src/r.ts', name: 'r.ts', detail: 'src' }, page] : [])
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    await settle()
    expect(headings()).toEqual(['Recent'])
    expect([...container.querySelectorAll('.start-recent li')].map((e) => [...e.querySelectorAll('span:not(.start-row-icon)')].map((s) => s.textContent))).toEqual([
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
    expect(headings()).toEqual([])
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
    expect(headings()).toEqual([])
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

describe('the input of the start screen (TODO 1520)', () => {
  const field = (): HTMLInputElement => container.querySelector('.start-input input')!
  const type = async (value: string): Promise<void> => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value)
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const key = async (name: string, more: KeyboardEventInit = {}): Promise<void> => {
    await act(async () => void field().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...more })))
  }
  const wait = async (ms: number): Promise<void> => act(async () => new Promise((resolve) => setTimeout(resolve, ms)))
  const rows = (): string[] => [...container.querySelectorAll('.start-candidates .start-row-name')].map((e) => e.textContent ?? '')
  const active = (): string | null => container.querySelector('.start-candidates .active .start-row-name')?.textContent ?? null
  const lists = (): boolean => container.querySelector<HTMLElement>('.start-lists')!.hidden === false

  it('is always there, with the assigned keys while it is empty; typing replaces the lists with candidates and Esc brings them back', async () => {
    const keys = (): string | null => container.querySelector('.start-input kbd')?.textContent ?? null
    expect(keys()).toBe('⌘P / ⌘T')
    await act(async () => {
      setKeybindings({ 'search.names': 'CmdOrCtrl+Shift+J', 'web.newTab': null })
      useKeybindings.setState({ overrides: { 'search.names': 'CmdOrCtrl+Shift+J', 'web.newTab': null } })
    })
    expect(keys()).toBe('⇧⌘J')
    expect(lists()).toBe(true)
    await type('note')
    expect(lists()).toBe(false)
    expect(keys()).toBeNull()
    expect(rows()).toEqual(['Search the web for “note”'])
    await key('Escape')
    expect(field().value).toBe('')
    expect(lists()).toBe(true)
    expect(rows()).toEqual([])
  })

  it('shows file names, then contents, then the Web search; Enter opens the first file and the arrows reach the others', async () => {
    names = async () => found(['/repo/note.md', '/repo/b/note.ts'])
    contents = async () => ({ hits: [hit('/repo/note.md', 'x'), hit('/repo/c.txt', 'a note here')], total: 2, truncated: false, tookMs: 1 })
    await type('note')
    await wait(400)
    expect(rows()).toEqual(['note.md', 'note.ts', 'c.txt', 'Search the web for “note”'])
    expect(active()).toBe('note.md')
    await key('ArrowUp')
    expect(active()).toBe('Search the web for “note”')
    await key('ArrowUp')
    await key('Enter')
    expect(useStore.getState()).toMatchObject({ selectedUri: 'file:///repo/c.txt', highlightQuery: 'note' })
    await act(async () => useStore.setState({ selectedUri: null, highlightQuery: null }))
    await type('note')
    await wait(200)
    await key('Enter')
    expect(useStore.getState().selectedUri).toBe('file:///repo/note.md')
  })

  it('without a file, Enter searches the Web; a match in the contents is not taken for a file', async () => {
    contents = async () => ({ hits: [hit('/repo/c.txt', 'how to')], total: 1, truncated: false, tookMs: 1 })
    await type('how to')
    await wait(400)
    expect(rows()).toHaveLength(2)
    await key('Enter')
    expect(useStore.getState().selectedUri).toBe(googleSearchUrl('how to'))
  })

  it('a URL opens at once, without a lookup', async () => {
    const asked = vi.fn(names)
    names = asked
    await type('https://example.com/a')
    await key('Enter')
    expect(useStore.getState().selectedUri).toBe('https://example.com/a')
    await wait(200)
    expect(asked).not.toHaveBeenCalled()
  })

  it('an answer to older words is dropped', async () => {
    const waiting = new Map<string, (result: FileSearchResult) => void>()
    names = (query) => new Promise((resolve) => waiting.set(query, resolve))
    await type('one')
    await wait(150)
    await type('two')
    await wait(150)
    waiting.get('two')!(found(['/repo/two.md']))
    await wait(0)
    waiting.get('one')!(found(['/repo/one.md']))
    await wait(0)
    expect(rows()).toEqual(['two.md', 'Search the web for “two”'])
  })

  it('a lookup is not made per keystroke, and one contents search runs at a time with only the latest words behind it', async () => {
    const asked: string[] = []
    const byName: string[] = []
    names = async (query) => (byName.push(query), found([]))
    let release: () => void = () => undefined
    contents = (query) => {
      asked.push(query)
      return new Promise((resolve) => (release = () => resolve({ hits: [hit(`/repo/${query}.txt`, query)], total: 1, truncated: false, tookMs: 1 })))
    }
    for (const text of ['a', 'ab', 'abc']) await type(text)
    await wait(350)
    expect([byName, asked]).toEqual([['abc'], ['abc']])
    await type('abcd')
    await wait(350)
    await type('abcde')
    await wait(350)
    expect(asked).toEqual(['abc'])
    release()
    await wait(0)
    expect(asked).toEqual(['abc', 'abcde'])
    expect(rows()).not.toContain('abc.txt')
    release()
    await wait(0)
    expect(rows()).toContain('abcde.txt')
  })

  it('a lookup that another search cancelled is asked again', async () => {
    let calls = 0
    names = async () => found(['/repo/note.md'], ++calls === 1)
    await type('note')
    await wait(700)
    expect(calls).toBe(2)
    expect(active()).toBe('note.md')
  })

  it('Enter before the file names have answered waits for them, and a further key takes it back', async () => {
    let answerNames: (result: FileSearchResult) => void = () => undefined
    names = () => new Promise((resolve) => (answerNames = resolve))
    await type('note')
    await key('Enter')
    await wait(150)
    await type('localhost')
    await wait(150)
    expect(useStore.getState().selectedUri).toBeNull()
    await type('note')
    await wait(150)
    await key('Enter')
    expect(useStore.getState().selectedUri).toBeNull()
    answerNames(found(['/repo/note.md']))
    await wait(0)
    expect(useStore.getState().selectedUri).toBe('file:///repo/note.md')
  })

  it('while the lookup has failed no Enter sends the words to the Web; choosing the Web row does (TODO 1525)', async () => {
    names = () => Promise.reject(new Error('x'))
    await type('secret plan')
    await key('Enter')
    await wait(200)
    expect(useStore.getState().selectedUri).toBeNull()
    expect(rows()).toEqual(['Search the web for “secret plan”'])
    expect(active()).toBeNull()
    await key('Enter')
    expect(useStore.getState().selectedUri).toBeNull()
    await key('ArrowDown')
    await key('Enter')
    expect(useStore.getState().selectedUri).toBe(googleSearchUrl('secret plan'))
  })

  it('a lookup that works again brings the default back, and the Enter pressed on the failure stays taken back (TODO 1525)', async () => {
    names = () => Promise.reject(new Error('x'))
    await type('secret')
    await key('Enter')
    await wait(200)
    names = async () => found([])
    await type('secret plan')
    await wait(200)
    expect(useStore.getState().selectedUri).toBeNull()
    expect(active()).toBe('Search the web for “secret plan”')
    await key('Enter')
    expect(useStore.getState().selectedUri).toBe(googleSearchUrl('secret plan'))
  })

  it.each([
    ['succeeds', 'file:///repo/a.md'],
    ['fails again', null]
  ] as const)('back on words whose lookup had failed, an Enter waits for the new lookup, which %s (TODO 1525)', async (outcome, opened) => {
    names = () => Promise.reject(new Error('x'))
    await type('a')
    await wait(200)
    let succeed: (result: FileSearchResult) => void = () => undefined
    let fail: (err: Error) => void = () => undefined
    names = () => new Promise((resolve, reject) => ((succeed = resolve), (fail = reject)))
    await type('ab')
    await type('a')
    await key('Enter')
    await wait(200)
    expect(useStore.getState().selectedUri).toBeNull()
    if (outcome === 'succeeds') succeed(found(['/repo/a.md']))
    else fail(new Error('x'))
    await wait(0)
    expect(useStore.getState().selectedUri).toBe(opened)
  })

  it('text that opens as an address still opens when the lookup fails (TODO 1525)', async () => {
    names = () => Promise.reject(new Error('x'))
    await type('example.com')
    await key('Enter')
    await wait(200)
    expect(useStore.getState().selectedUri).toBe('https://example.com')
  })

  it('the Enter that ends an IME composition opens nothing', async () => {
    await type('めも')
    await wait(200)
    await key('Enter', { isComposing: true })
    expect(useStore.getState().selectedUri).toBeNull()
  })

  it('another conversation starts empty', async () => {
    await type('note')
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    expect(field().value).toBe('')
    expect(lists()).toBe(true)
  })

  it('⌘P and ⌘T focus it while it is on screen; in a folded viewer ⌘P goes to the sidebar and ⌘T opens the viewer', async () => {
    for (const run of [() => openSearch('names'), () => runWebTabShortcut('webNewTab')]) {
      field().blur()
      await act(async () => run())
      expect(document.activeElement).toBe(field())
    }
    expect(useThreads.getState().mode).toBe('threads')
    expect(useStore.getState().selectedUri).toBeNull()
    await act(async () => useStore.setState({ viewerFolded: true }))
    await act(async () => openSearch('names'))
    expect(useThreads.getState().mode).toBe('search')
    const opens = useStore.getState().viewerOpens
    await act(async () => runWebTabShortcut('webNewTab'))
    expect(useStore.getState().selectedUri).toBeNull()
    expect(useStore.getState().viewerOpens).toBe(opens + 1)
    await act(async () => useStore.setState({ viewerFolded: false }))
  })

  it('⌘T from a file shows the start page as a new step and focuses the input; back returns to the file (TODO 1521)', async () => {
    await act(async () => useStore.getState().select('file:///repo/note.md'))
    await settle()
    await act(async () => runWebTabShortcut('webNewTab'))
    await settle()
    expect(useStore.getState().selectedUri).toBeNull()
    expect(document.activeElement).toBe(field())
    expect(container.querySelector<HTMLButtonElement>('.viewer-back')?.disabled).toBe(false)
    await act(async () => container.querySelector<HTMLButtonElement>('.viewer-back')!.click())
    await settle()
    expect(useStore.getState().selectedUri).toBe('file:///repo/note.md')
  })

  it('⌘W on the start page ⌘T opened goes back to the file instead of closing the window (TODO 1521)', async () => {
    const closeWindow = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    await act(async () => useStore.getState().select('file:///repo/note.md'))
    await settle()
    await act(async () => runWebTabShortcut('webNewTab'))
    await settle()
    await act(async () => closeTabOrWindow())
    await settle()
    expect(useStore.getState().selectedUri).toBe('file:///repo/note.md')
    expect(closeWindow).not.toHaveBeenCalled()
    closeWindow.mockRestore()
  })

  it('the heading\'s new-tab button does what ⌘T does: the start page as a step, input focused, ⌘W goes back (TODO 1525)', async () => {
    const closeWindow = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    const { ThreadHeaderActions } = await import('../src/renderer/src/components/ThreadHeaderActions.js')
    useThreads.setState({ threadsById: { t1: { thread: { cwdName: '', cwdUri: '' } } } as never })
    const host = document.createElement('div')
    document.body.append(host)
    const heading = createRoot(host)
    await act(async () => heading.render(createElement(ThreadHeaderActions, { threadId: 't1' })))
    await act(async () => useStore.getState().select('file:///repo/note.md'))
    await settle()
    await act(async () => host.querySelector<HTMLButtonElement>('.thread-action-viewer')!.click())
    await settle()
    expect(useStore.getState().selectedUri).toBeNull()
    expect(document.activeElement).toBe(field())
    await act(async () => closeTabOrWindow())
    await settle()
    expect(useStore.getState().selectedUri).toBe('file:///repo/note.md')
    expect(closeWindow).not.toHaveBeenCalled()
    await act(async () => heading.unmount())
    host.remove()
    useThreads.setState({ threadsById: {} })
    closeWindow.mockRestore()
  })

  it('a recent page has its favicon and a recent file its type icon, in the same slot', async () => {
    recentOf = async () => [
      { uri: 'https://example.com/a', name: 'A page', detail: 'example.com' },
      { uri: 'https://other.example/', name: 'No icon', detail: 'other.example' },
      { uri: 'file:///repo/r.ts', name: 'r.ts', detail: '' }
    ]
    await act(async () => useWeb.setState({ favicons: { 'example.com': 'data:image/png;base64,AA==' } }))
    await act(async () => useThreads.setState({ activeThreadId: 't2' }))
    await settle()
    const icons = [...container.querySelectorAll('.start-recent .start-row > .start-row-icon:first-child')]
    expect(icons.map((e) => e.querySelector('img')?.getAttribute('src') ?? e.querySelector('svg')?.getAttribute('data-icon') ?? 'mark')).toEqual([
      'data:image/png;base64,AA==',
      'mark',
      'typescript'
    ])
  })
})
