/**
 * TODO 1329: main's per-conversation tab rows (`WebTabRows`), one window's view of them (`WebTabs.setThread`), their memory
 * (`web.threadTabs`, `WebTabRowsMemory`), the marks of the AI's `openUrl` (`AgentOpenMarks`), and what an earlier version reads
 * (`web.tabs` with the earlier parser, copied below). Neither the model nor electron is used.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_STORED_WEB_TAB_ROWS,
  MAX_WEB_ROW_KEY,
  WEB_BLANK_URL,
  cleanWebTitle,
  parseStoredWebTabRows,
  persistableWebUrl,
  upsertStoredTabRow,
  type StoredWebTab,
  type StoredWebTabRow,
  type StoredWebTabSet,
  type WebTabsState
} from '../src/shared/web-tabs.js'
import {
  AGENT_OPEN_MARK_MS,
  AgentOpenMarks,
  WebTabRows,
  WebTabRowsMemory,
  WebTabs,
  WebTabsMemory,
  WEB_TABS_SAVE_DELAY_MS
} from '../src/main/web/tabs.js'

const A = 'https://a.example/'
const B = 'https://b.example/'
const C = 'https://c.example/'

function windowOn(rows: WebTabRows): { tabs: WebTabs; sent: WebTabsState[]; own: WebTabsState[] } {
  const sent: WebTabsState[] = []
  const own: WebTabsState[] = []
  const tabs = new WebTabs({ rows, onChange: (state) => sent.push(state), onOwnChange: (state) => own.push(state) })
  return { tabs, sent, own }
}

const urls = (state: WebTabsState): string[] => state.tabs.map((tab) => tab.url)

describe('main/web/tabs: one row per conversation (TODO 1329)', () => {
  it("a window sees only the row of the conversation it shows; its own row comes back when it shows none", () => {
    const rows = new WebTabRows()
    const { tabs, sent } = windowOn(rows)
    tabs.open(A)
    expect(tabs.current).toMatchObject({ threadId: null })
    expect(urls(tabs.current)).toEqual([A])
    tabs.setThread('th1')
    expect(tabs.current).toEqual({ tabs: [], activeId: null, threadId: 'th1' })
    tabs.open(B)
    expect(urls(tabs.current)).toEqual([B])
    tabs.setThread('th2')
    expect(tabs.current.tabs).toEqual([])
    tabs.setThread(null)
    expect(urls(tabs.current)).toEqual([A])
    expect(tabs.current.activeId).toBeNull()
    tabs.setThread('th1')
    expect(urls(tabs.current)).toEqual([B])
    // Every switch is told to the window, with the conversation of the row.
    expect(sent.at(-1)?.threadId).toBe('th1')
  })

  it('a switch leaves no current tab, and the next load picks the tab of that row showing the page (never another row)', () => {
    const rows = new WebTabRows()
    const { tabs } = windowOn(rows)
    tabs.setThread('th1')
    const a1 = tabs.willLoad(A)
    tabs.setThread('th2')
    expect(tabs.activeTab).toBeNull()
    // th2 has no tab for A: a new one in th2 (th1's tab is neither taken nor overwritten).
    const a2 = tabs.willLoad(A)
    expect(a2).not.toBe(a1)
    expect(rows.tabs('th1').map((tab) => [tab.id, tab.url])).toEqual([[a1, A]])
    expect(rows.tabs('th2').map((tab) => tab.url)).toEqual([A])
    // Back to th1: its own tab again, no second one.
    tabs.setThread('th1')
    expect(tabs.willLoad(A)).toBe(a1)
    expect(rows.tabs('th1')).toHaveLength(1)
  })

  it('anything that is not a conversation id is "no conversation"', () => {
    const { tabs } = windowOn(new WebTabRows())
    tabs.setThread('th1')
    for (const bad of [null, undefined, '', 42, 'x'.repeat(MAX_WEB_ROW_KEY + 1), {}]) {
      tabs.setThread('th1')
      expect(tabs.setThread(bad).threadId).toBeNull()
    }
    expect(tabs.setThread('x'.repeat(MAX_WEB_ROW_KEY)).threadId).toHaveLength(MAX_WEB_ROW_KEY)
  })

  it('two windows on one conversation share the row; the current tab and the view target stay per window', () => {
    const rows = new WebTabRows()
    const one = windowOn(rows)
    const two = windowOn(rows)
    one.tabs.setThread('th')
    two.tabs.setThread('th')
    const a = one.tabs.willLoad(A) ?? ''
    expect(urls(two.tabs.current)).toEqual([A])
    expect(two.tabs.current.activeId).toBeNull()
    two.tabs.willLoad(A)
    const b = two.tabs.open(B)?.activeId ?? ''
    // Window one's current tab did not move; it was told of the new tab.
    expect(one.tabs.current.activeId).toBe(a)
    expect(urls(one.sent.at(-1)!)).toEqual([A, B])
    // A navigation of window one's view lands on its tab, seen by both.
    one.tabs.navigated('https://a.example/next', true, a)
    expect(urls(two.tabs.current)).toEqual(['https://a.example/next', B])
    // Window two closes the tab window one has in front: gone for both, and window one has no current tab.
    expect(two.tabs.close(a)).toBe(true)
    expect(urls(one.tabs.current)).toEqual([B])
    expect(one.tabs.current.activeId).toBeNull()
    expect(one.sent.at(-1)).toMatchObject({ activeId: null, threadId: 'th' })
    expect(two.tabs.current.activeId).toBe(b)
  })

  it("a tab of a row the window does not show cannot be activated or closed from it, but its view's notices still land on it", () => {
    const rows = new WebTabRows()
    const { tabs } = windowOn(rows)
    tabs.setThread('th1')
    const a = tabs.willLoad(A) ?? ''
    tabs.setThread('th2')
    expect(tabs.activate(a)).toBe(false)
    expect(tabs.close(a)).toBe(false)
    expect(rows.tabs('th1')).toHaveLength(1)
    // The hidden view of th1's tab finished loading: its title goes to th1's row.
    tabs.titled('A page', a)
    expect(rows.tabs('th1')[0]?.title).toBe('A page')
    expect(tabs.tab(a)?.title).toBe('A page')
    expect(tabs.current.tabs).toEqual([])
  })

  it("the window's own row is what `web.tabs` keeps (its memory is told only of its own row)", () => {
    const rows = new WebTabRows()
    const { tabs, own } = windowOn(rows)
    tabs.restore([{ url: A, title: 'A' }], 0)
    expect(tabs.current.activeId).not.toBeNull()
    tabs.setThread('th1')
    tabs.open(B)
    expect(own).toEqual([])
    tabs.setThread(null)
    tabs.open(C)
    expect(urls(own.at(-1)!)).toEqual([A, C])
    expect(urls(tabs.ownState)).toEqual([A, C])
  })

  it('the handoff copy: only into an empty row, with new ids, without local pages or who opened them; the source keeps its row', () => {
    const rows = new WebTabRows()
    const { tabs } = windowOn(rows)
    tabs.setThread('from')
    tabs.open(A, 'agent')
    tabs.open(null)
    tabs.open('aios-local://0123456789abcdef0123456789abcdef/page.html')
    const source = rows.tabs('from')
    expect(rows.copy('from', 'to')).toBe(true)
    const copied = rows.tabs('to')
    expect(copied.map((tab) => tab.url)).toEqual([A, WEB_BLANK_URL])
    expect(copied.every((tab) => tab.opener === undefined)).toBe(true)
    expect(copied.some((tab) => source.some((item) => item.id === tab.id))).toBe(false)
    expect(rows.tabs('from')).toBe(source)
    expect(rows.copy('from', 'to')).toBe(false)
    expect(rows.copy('to', 'to')).toBe(false)
    expect(rows.copy('nothing', 'other')).toBe(false)
  })
})

describe('main/web/tabs: who opened a tab (TODO 1329, for 1388)', () => {
  it("a mark of the AI's openUrl is used once, by the same window, conversation and page (ignoring #), within 10 seconds", () => {
    let now = 1_000
    const marks = new AgentOpenMarks(() => now)
    marks.note(7, 'th', `${A}#x`)
    expect(marks.take(8, 'th', A)).toBe(false)
    expect(marks.take(7, 'other', A)).toBe(false)
    expect(marks.take(7, null, A)).toBe(false)
    expect(marks.take(7, 'th', B)).toBe(false)
    expect(marks.take(7, 'th', A)).toBe(true)
    expect(marks.take(7, 'th', A)).toBe(false)
    marks.note(7, 'th', A)
    now += AGENT_OPEN_MARK_MS
    expect(marks.take(7, 'th', A)).toBe(false)
    marks.note(7, 'th', A)
    marks.forgetView(7)
    expect(marks.take(7, 'th', A)).toBe(false)
    // Only http(s) pages are marked.
    marks.note(7, 'th', 'file:///etc/passwd')
    expect(marks.take(7, 'th', 'file:///etc/passwd')).toBe(false)
  })

  /**
   * The order of `src/main/web/register.ts`: `noteAgentOpen` (from the `openUrl` sent to window 7) notes only if `agentWouldOpen`;
   * `web.newTab` takes; `web.load` drops after `willLoad`; `web.activateTab` drops the activated tab's page; `web.setThread` forgets the
   * window's marks.
   */
  function mainOf(): {
    rows: WebTabRows
    tabs: WebTabs
    marks: AgentOpenMarks
    openUrl: (threadId: string, url: string) => void
    newTab: (url: string | null) => void
    load: (url: string) => void
    activate: (id: string) => void
    setThread: (threadId: string | null) => void
  } {
    const rows = new WebTabRows()
    const { tabs } = windowOn(rows)
    const marks = new AgentOpenMarks()
    return {
      rows,
      tabs,
      marks,
      openUrl: (threadId, url) => {
        if (tabs.agentWouldOpen(threadId, url)) marks.note(7, threadId, url)
      },
      newTab: (url) => {
        tabs.open(url, marks.take(7, tabs.thread, url) ? 'agent' : undefined)
      },
      load: (url) => {
        tabs.willLoad(url)
        marks.drop(7, tabs.thread, url)
      },
      activate: (id) => {
        if (tabs.activate(id)) marks.drop(7, tabs.thread, tabs.activeTab?.url)
        else marks.forgetView(7)
      },
      setThread: (threadId) => {
        marks.forgetView(7)
        tabs.setThread(threadId)
      }
    }
  }

  const openers = (rows: WebTabRows, threadId: string): [string, string | undefined][] =>
    rows.tabs(threadId).map((tab) => [tab.url, tab.opener])

  it("the AI's openUrl that opens a new tab marks that tab (and only that one)", () => {
    const main = mainOf()
    main.setThread('th')
    main.openUrl('th', A)
    main.newTab(A)
    main.load(A)
    // The user's next tab of the same page is theirs.
    main.newTab(A)
    expect(openers(main.rows, 'th')).toEqual([
      [A, 'agent'],
      [A, undefined]
    ])
  })

  it('review: openUrl of a page the row already shows moves to that tab and leaves no mark for the user\'s next new tab', () => {
    const main = mainOf()
    main.setThread('th')
    main.load(A)
    const human = main.tabs.activeTab?.id ?? ''
    main.newTab(B)
    // (a) The renderer activates the existing tab and loads it.
    main.openUrl('th', A)
    main.activate(human)
    main.load(A)
    main.newTab(A)
    // (b) The tab is already in front: the renderer sends nothing at all.
    main.openUrl('th', A)
    main.newTab(A)
    expect(main.marks.take(7, 'th', A)).toBe(false)
    expect(openers(main.rows, 'th').every(([, opener]) => opener === undefined)).toBe(true)
    expect(main.rows.tabs('th')).toHaveLength(4)
  })

  it('review: the mark is not made, or is dropped, whenever no new tab of that openUrl follows', () => {
    const main = mainOf()
    // Main does not see the window on that conversation (another one, or none yet).
    main.setThread('other')
    main.openUrl('th', A)
    main.setThread('th')
    main.newTab(A)
    // Sent, then the window switched conversations before the renderer acted on it: back again, the user's tab is theirs.
    main.openUrl('th', B)
    main.setThread('other')
    main.setThread('th')
    main.newTab(B)
    // Sent, but the page arrived by a load (a restore, History, the URL field): never the AI's, and the mark is used up.
    main.openUrl('th', C)
    main.load(C)
    main.newTab(C)
    // The renderer moved to a tab main no longer has (its copy was behind): no mark survives.
    main.openUrl('th', 'https://d.example/')
    main.activate('t-gone')
    main.newTab('https://d.example/')
    // `#` does not make it another page.
    main.openUrl('th', `${A}#x`)
    expect(main.marks.take(7, 'th', A)).toBe(false)
    expect(openers(main.rows, 'th').every(([, opener]) => opener === undefined)).toBe(true)
    // A file or a local page is never marked.
    expect(main.tabs.agentWouldOpen('th', 'file:///etc/hosts')).toBe(false)
    expect(main.tabs.agentWouldOpen('th', 'aios-local://0123456789abcdef0123456789abcdef/page.html')).toBe(false)
  })

  it('a person is the default; the agent mark is kept only on a page tab, through the memory', () => {
    const rows = new WebTabRows()
    const { tabs } = windowOn(rows)
    tabs.setThread('th')
    tabs.open(A)
    tabs.open(B, 'agent')
    tabs.open(null, 'agent')
    expect(rows.tabs('th').map((tab) => tab.opener)).toEqual([undefined, 'agent', undefined])
    const written: StoredWebTabRow[][] = []
    const memory = new WebTabRowsMemory({ read: () => [], write: (next) => written.push([...next]), setTimer: () => 0 })
    memory.save('th', rows.tabs('th'))
    memory.flush()
    expect(written.at(-1)?.[0]?.tabs).toEqual([
      { url: A, title: '' },
      { url: B, title: '', opener: 'agent' },
      { url: WEB_BLANK_URL, title: '' }
    ])
    const restored = new WebTabRows({ stored: (id) => memory.stored(id) })
    expect(restored.tabs('th').map((tab) => tab.opener)).toEqual([undefined, 'agent', undefined])
  })
})

describe('main/web/tabs: WebTabRowsMemory (`web.threadTabs`)', () => {
  it('reads once, writes in batches, and an emptied row goes away', () => {
    let reads = 0
    const written: (readonly StoredWebTabRow[])[] = []
    let timer: (() => void) | null = null
    const stored: StoredWebTabRow[] = [{ threadId: 'old', tabs: [{ url: C, title: 'C' }], updatedAt: 1 }]
    const memory = new WebTabRowsMemory({
      read: () => {
        reads += 1
        return stored
      },
      write: (rows) => written.push(rows),
      now: () => 50,
      setTimer: (fn, ms) => {
        expect(ms).toBe(WEB_TABS_SAVE_DELAY_MS)
        timer = fn
        return 1
      }
    })
    const rows = new WebTabRows({ stored: (id) => memory.stored(id), save: (id, tabs) => memory.save(id, tabs) })
    expect(rows.tabs('old').map((tab) => tab.url)).toEqual([C])
    const { tabs } = windowOn(rows)
    tabs.setThread('new')
    tabs.open(A)
    tabs.titled('A', tabs.activeTab?.id)
    expect(written).toEqual([])
    ;(timer as unknown as () => void)()
    expect(reads).toBe(1)
    expect(written.at(-1)).toEqual([
      { threadId: 'new', tabs: [{ url: A, title: 'A' }], updatedAt: 50 },
      { threadId: 'old', tabs: [{ url: C, title: 'C' }], updatedAt: 1 }
    ])
    tabs.close(tabs.activeTab?.id)
    memory.shutdown()
    expect(written.at(-1)?.map((row) => row.threadId)).toEqual(['old'])
    // Nothing is written after shutdown (12.9).
    tabs.open(B)
    memory.flush()
    expect(written.at(-1)?.map((row) => row.threadId)).toEqual(['old'])
  })

  it('a failed read writes nothing in this launch (the stored rows are not replaced by the few changed ones)', () => {
    const written: unknown[] = []
    const memory = new WebTabRowsMemory({
      read: () => {
        throw new Error('locked')
      },
      write: (rows) => written.push(rows),
      setTimer: () => 0
    })
    const rows = new WebTabRows({ stored: (id) => memory.stored(id), save: (id, tabs) => memory.save(id, tabs) })
    const { tabs } = windowOn(rows)
    tabs.setThread('th')
    tabs.open(A)
    memory.shutdown()
    expect(written).toEqual([])
    // The row still works in memory.
    expect(urls(tabs.current)).toEqual([A])
  })

  it('parse: drops broken rows, unkeepable URLs, empty rows and repeats; keeps at most 100 conversations', () => {
    expect(parseStoredWebTabRows('x')).toEqual([])
    expect(
      parseStoredWebTabRows([
        { threadId: 'a', tabs: [{ url: A, title: 'A', opener: 'agent' }, { url: 'javascript:1' }], updatedAt: 3 },
        { threadId: 'a', tabs: [{ url: B, title: 'B' }] },
        { threadId: '', tabs: [{ url: B }] },
        { threadId: 'b', tabs: [] },
        { threadId: 'c', tabs: [{ url: 'https://x.example/?token=abcdefghijklmnop', opener: 'someone' }] },
        'nope'
      ])
    ).toEqual([
      { threadId: 'a', tabs: [{ url: A, title: 'A', opener: 'agent' }], updatedAt: 3 },
      { threadId: 'c', tabs: [{ url: 'https://x.example/', title: '' }], updatedAt: 0 }
    ])
    const many = Array.from({ length: MAX_STORED_WEB_TAB_ROWS + 5 }, (_, i) => ({ threadId: `t${i}`, tabs: [{ url: A }] }))
    expect(parseStoredWebTabRows(many)).toHaveLength(MAX_STORED_WEB_TAB_ROWS)
  })

  it('upsert: the changed row first; past the limit the least recently changed go', () => {
    const rows: StoredWebTabRow[] = Array.from({ length: MAX_STORED_WEB_TAB_ROWS }, (_, i) => ({
      threadId: `t${i}`,
      tabs: [{ url: A, title: '' }],
      updatedAt: 100 + i
    }))
    const next = upsertStoredTabRow(rows, 'new', [{ url: B, title: '' }], 1_000)
    expect(next).toHaveLength(MAX_STORED_WEB_TAB_ROWS)
    expect(next[0]?.threadId).toBe('new')
    expect(next.some((row) => row.threadId === 't0')).toBe(false)
    expect(upsertStoredTabRow(next, 'new', [], 1_001).some((row) => row.threadId === 'new')).toBe(false)
  })
})

/**
 * The parser of `web.tabs` as it was before TODO 1329 (v0.116, `src/shared/web-tabs.ts`), copied as it was. An earlier version (`hold`)
 * reads the windows' own rows with it; it never reads `web.threadTabs`.
 */
function previousParseStoredWebTabSets(value: unknown): readonly StoredWebTabSet[] {
  if (!Array.isArray(value)) return []
  const out: StoredWebTabSet[] = []
  for (const item of value.slice(0, 8)) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (!Array.isArray(record['tabs'])) continue
    const tabs: StoredWebTab[] = []
    for (const raw of (record['tabs'] as unknown[]).slice(0, 50)) {
      if (typeof raw !== 'object' || raw === null) continue
      const tab = raw as Record<string, unknown>
      const url = tab['url'] === WEB_BLANK_URL ? WEB_BLANK_URL : persistableWebUrl(tab['url'])
      if (url === null) continue
      tabs.push({ url, title: cleanWebTitle(tab['title']) })
    }
    if (tabs.length === 0) continue
    const active = record['active']
    const updatedAt = record['updatedAt']
    const closedAt = record['closedAt']
    out.push({
      owner: typeof record['owner'] === 'string' ? record['owner'].slice(0, 64) : '',
      tabs,
      active: typeof active === 'number' && Number.isInteger(active) && active >= 0 && active < tabs.length ? active : 0,
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0,
      closedAt: typeof closedAt === 'number' && Number.isFinite(closedAt) ? closedAt : null
    })
  }
  return out
}

describe('what an earlier version reads (TODO 1329)', () => {
  it("the windows' own rows are written to `web.tabs` in the earlier shape; the earlier parser reads them as before", () => {
    let stored: unknown = [
      // A row written by an earlier version: the new version takes it over as the window's own row.
      { owner: 'w1-old', tabs: [{ url: A, title: 'A' }, { url: B, title: 'B' }], active: 1, updatedAt: 5, closedAt: null }
    ]
    const memory = new WebTabsMemory({
      read: () => previousParseStoredWebTabSets(stored),
      write: (sets) => {
        stored = JSON.parse(JSON.stringify(sets)) as unknown
      },
      setTimer: () => 0
    })
    const rows = new WebTabRows()
    const window = new WebTabs({ rows, onChange: () => {}, onOwnChange: (state) => memory.save('w2', state) })
    const adopted = memory.adopt('w2')
    expect(adopted?.tabs.map((tab) => tab.url)).toEqual([A, B])
    window.restore(adopted?.tabs ?? [], adopted?.active ?? 0)
    // The window's own row is not split among conversations: a conversation starts with its own empty row.
    window.setThread('th')
    expect(window.current.tabs).toEqual([])
    window.open(C, 'agent')
    window.setThread(null)
    window.open(C)
    memory.shutdown()
    const earlier = previousParseStoredWebTabSets(stored)
    expect(earlier).toHaveLength(1)
    expect(earlier[0]?.tabs.map((tab) => tab.url)).toEqual([A, B, C])
    // The conversation's row is not in `web.tabs` at all (an earlier version never sees it).
    expect(JSON.stringify(stored)).not.toContain('agent')
  })
})
