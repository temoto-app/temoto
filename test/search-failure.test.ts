// @vitest-environment jsdom
/**
 * TODO 1484: a search that timed out (or failed) is not shown as "no hits".
 *
 * - searchStore: in all three fields a failure drops the previous hits and sets `*Failure`; it stays until the next search of that field.
 * - A failure of an overtaken search that arrives late does not touch the results shown now (also for the same term under another cwd).
 * - Screen: one line right below the field with a retry button.
 * - Index process: a slow search leaves one line with the time per stage, without the search term.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SearchHit, SearchResponse } from '../src/shared/search.js'
import type { FileSearchResult } from '../src/shared/types.js'
import { formatReason } from '../src/shared/reason.js'
import { setLogSink } from '../src/common/logger.js'
import { SLOW_SEARCH_MS, withSearchStages } from '../src/index-kernel/search-stages.js'
import { useSearch } from '../src/renderer/src/searchStore.js'
import { SearchMode } from '../src/renderer/src/components/SearchMode.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface Call {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
}

const BUSY = new Error(`Error invoking remote method 'x': Error: ${formatReason('index-busy', { seconds: 10 })}`)
const CRASHED = new Error("Error invoking remote method 'x': IndexProcessCrashed: index process exited")

let calls: Call[]
let send: ReturnType<typeof vi.fn>

const hit = (id: string): SearchHit => ({
  id,
  uri: `file:///w/${id}`,
  title: id,
  source: 'fs',
  kind: 'file',
  updatedAt: 0,
  score: 0,
  snippet: '',
  threadId: null,
  eventId: null,
  context: '',
  contextCode: null
})

const bodyAnswer = (id: string): SearchResponse => ({ hits: [hit(id)], total: 1, truncated: false, tookMs: 1 })
const nameAnswer = (id: string): FileSearchResult =>
  ({
    entries: [{ uri: `file:///w/${id}`, name: id, isDirectory: false, mtimeMs: 0, parentUri: 'file:///w' }],
    total: 1,
    truncated: false,
    scanTruncated: false,
    cwd: null,
    cancelled: false,
    tookMs: 1
  }) as unknown as FileSearchResult

const FIELDS = [
  {
    name: 'in-file',
    set: (q: string) => useSearch.getState().setFileQuery(q),
    hits: () => useSearch.getState().fileHits.map((h) => h.title),
    failure: () => useSearch.getState().fileFailure,
    answer: bodyAnswer
  },
  {
    name: 'file name',
    set: (q: string) => useSearch.getState().setNameQuery(q),
    hits: () => useSearch.getState().nameHits.map((h) => h.title),
    failure: () => useSearch.getState().nameFailure,
    answer: nameAnswer
  },
  {
    name: 'conversation',
    set: (q: string) => useSearch.getState().setConversationQuery(q),
    hits: () => useSearch.getState().conversationHits.map((h) => h.title),
    failure: () => useSearch.getState().conversationFailure,
    answer: bodyAnswer
  }
]

async function settle(index: number, how: (call: Call) => void): Promise<void> {
  const call = calls[index]
  if (call === undefined) throw new Error(`no call ${index}`)
  await act(async () => {
    how(call)
    await Promise.resolve()
  })
}

beforeEach(() => {
  calls = []
  send = vi.fn(() => new Promise((resolve, reject) => calls.push({ resolve, reject })))
  ;(window as unknown as { aios: unknown }).aios = {
    plugins: { list: async () => [], onChanged: () => () => undefined },
    editor: { reveal: vi.fn() },
    app: { onMenuCommand: () => () => undefined },
    settings: { getSearchHistory: async () => [] },
    search: { query: send, buildScope: vi.fn() },
    fs: { searchFiles: send }
  }
  for (const field of FIELDS) field.set('')
})

afterEach(() => {
  useSearch.getState().noteIndexAnswered()
  setLogSink(null)
})

describe.each(FIELDS)('a failed search is not "no hits" (TODO 1484): $name', ({ set, hits, failure, answer }) => {
  it('a timeout drops the previous hits and stays until the next search', async () => {
    set('one')
    await settle(0, (call) => call.resolve(answer('a')))
    expect(hits()).toEqual(['a'])
    expect(failure()).toBeNull()

    set('two')
    await settle(1, (call) => call.reject(BUSY))
    expect(failure()).toBe('timeout')
    expect(hits()).toEqual([])
    expect(useSearch.getState().searching).toBe(false)

    set('two')
    expect(failure()).toBeNull()
    await settle(2, (call) => call.resolve(answer('b')))
    expect(hits()).toEqual(['b'])
    expect(failure()).toBeNull()
  })

  it('another failure (the index process is down) is told apart from a timeout, and emptying the field clears it', async () => {
    set('one')
    await settle(0, (call) => call.reject(CRASHED))
    expect(failure()).toBe('failed')
    set('')
    expect(failure()).toBeNull()
  })

  it('the late failure of an overtaken search does not touch the current results', async () => {
    set('one')
    set('two')
    await settle(1, (call) => call.resolve(answer('b')))
    await settle(0, (call) => call.reject(BUSY))
    expect(hits()).toEqual(['b'])
    expect(failure()).toBeNull()
    expect(useSearch.getState().indexBusy).toBeNull()
  })

  it('the same term searched again (another cwd or scope) is told apart by its number', async () => {
    set('one')
    set('one')
    await settle(1, (call) => call.resolve(answer('b')))
    await settle(0, (call) => call.reject(BUSY))
    expect(hits()).toEqual(['b'])
    expect(failure()).toBeNull()
  })

  it('a late answer of an overtaken search does not hide the failure of the current one', async () => {
    set('one')
    set('two')
    await settle(1, (call) => call.reject(BUSY))
    await settle(0, (call) => call.resolve(answer('a')))
    expect(failure()).toBe('timeout')
    expect(hits()).toEqual([])
  })
})

describe('the line below the field (TODO 1484)', () => {
  let root: Root
  let host: HTMLDivElement

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  it.each([
    ['fileQuery', 'fileFailure', 0],
    ['nameQuery', 'nameFailure', 1],
    ['conversationQuery', 'conversationFailure', 2]
  ] as const)('%s: shown right after its field, and retry searches the same term', (query, failure, index) => {
    act(() => useSearch.setState({ [query]: 'needle', [failure]: 'timeout' }))
    act(() => root.render(createElement(SearchMode)))
    const lines = [...host.querySelectorAll<HTMLElement>('.search-failure')]
    expect(lines).toHaveLength(1)
    const wraps = [...host.querySelectorAll('.search-input-wrap')]
    expect(lines[0]?.previousElementSibling).toBe(wraps[index])
    expect(lines[0]?.textContent).toBe('The search timed out.Retry')

    const before = send.mock.calls.length
    act(() => lines[0]?.querySelector('button')?.click())
    expect(send.mock.calls.length).toBe(before + 1)
    expect(send.mock.calls.at(-1)?.[0]).toBe('needle')
    expect(host.querySelector('.search-failure')).toBeNull()
  })

  it('other failures have their own wording', () => {
    act(() => useSearch.setState({ fileQuery: 'needle', fileFailure: 'failed' }))
    act(() => root.render(createElement(SearchMode)))
    expect(host.querySelector('.search-failure')?.textContent).toBe('The search failed.Retry')
  })
})

describe('index.search.slow (TODO 1484)', () => {
  it('a slow search logs the wait and each stage; a fast one logs nothing', async () => {
    const lines: Record<string, unknown>[] = []
    setLogSink(() => undefined)
    setLogSink(null)
    setLogSink((line) => lines.push(JSON.parse(line) as Record<string, unknown>))
    let clock = 10_000
    const now = (): number => clock

    await withSearchStages('index.search', clock - 50, (stages) => {
      clock += 100
      stages.mark('queryAll')
    }, now)
    expect(lines).toEqual([])

    await withSearchStages('index.search', clock - 4000, (stages) => {
      clock += 20
      stages.mark('tokenizer')
      clock += SLOW_SEARCH_MS
      stages.mark('queryAll')
      clock += 5
      stages.mark('snippets')
    }, now)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'index.search.slow',
      method: 'index.search',
      waitedMs: 4000,
      totalMs: 4000 + 20 + SLOW_SEARCH_MS + 5,
      tokenizerMs: 20,
      queryAllMs: SLOW_SEARCH_MS,
      snippetsMs: 5
    })
  })
})
