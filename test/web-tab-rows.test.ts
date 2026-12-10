/**
 * TODO 1329: main's per-conversation tab rows (`WebTabRows`), one window's view of them (`WebTabs.setThread`), their memory
 * (`web.threadTabs`, `WebTabRowsMemory`), the tickets of the AI's `openUrl` (`AgentOpenTickets`), and what an earlier version reads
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
  AGENT_OPEN_TICKET_MS,
  AgentOpenTickets,
  openTabWithTicket,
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

  it("the handoff copy: only into an empty row, with new ids, without local pages; the AI's tab is carried as released (1388 review fix 1); the source keeps its row", () => {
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
    // Never carried as the AI's (the new conversation's AI does not get it), and not as a person's either (its page is not loaded with
    // the person's sign-ins or read by the AI until the person loads it).
    expect(copied.map((tab) => tab.opener)).toEqual(['released', undefined])
    expect(copied.some((tab) => source.some((item) => item.id === tab.id))).toBe(false)
    expect(rows.tabs('from')).toBe(source)
    expect(rows.copy('from', 'to')).toBe(false)
    expect(rows.copy('to', 'to')).toBe(false)
    expect(rows.copy('nothing', 'other')).toBe(false)
  })
})

describe('main/web/tabs: who opened a tab (TODO 1329, for 1388)', () => {
  const ticketsAt = (clock: { now: number }): AgentOpenTickets => {
    let serial = 0
    return new AgentOpenTickets(() => `k${(serial += 1)}`, () => clock.now, () => 0)
  }

  it("a ticket of the AI's openUrl works only for the windows it was sent to, that conversation and that page (ignoring #), for 10 seconds", () => {
    const clock = { now: 1_000 }
    const tickets = ticketsAt(clock)
    const ticket = tickets.issue('th', `${A}#x`, [7, 9]) ?? ''
    expect(ticket).not.toBe('')
    expect(tickets.redeem(ticket, 8, 'th', A)).toEqual({ kind: 'none' })
    expect(tickets.redeem(ticket, 7, 'other', A)).toEqual({ kind: 'none' })
    expect(tickets.redeem(ticket, 7, null, A)).toEqual({ kind: 'none' })
    expect(tickets.redeem(ticket, 7, 'th', B)).toEqual({ kind: 'none' })
    expect(tickets.redeem('forged', 7, 'th', A)).toEqual({ kind: 'none' })
    expect(tickets.redeem(42, 7, 'th', A)).toEqual({ kind: 'none' })
    expect(tickets.redeem(ticket, 7, 'th', A)).toEqual({ kind: 'new' })
    tickets.opened(ticket, 't-ai')
    // A second window with the same ticket gets the tab the first one made.
    expect(tickets.redeem(ticket, 9, 'th', A)).toEqual({ kind: 'existing', tabId: 't-ai' })
    clock.now += AGENT_OPEN_TICKET_MS
    expect(tickets.redeem(ticket, 9, 'th', A)).toEqual({ kind: 'none' })
    // Only http(s) pages of a conversation, sent to some window, get a ticket.
    expect(tickets.issue('th', 'file:///etc/passwd', [7])).toBeNull()
    expect(tickets.issue('th', 'aios-local://0123456789abcdef0123456789abcdef/page.html', [7])).toBeNull()
    expect(tickets.issue('th', A, [])).toBeNull()
    expect(tickets.issue('', A, [7])).toBeNull()
  })

  it('waitTab resolves with the tab a window made, or null after the wait', async () => {
    const clock = { now: 0 }
    const timers: (() => void)[] = []
    let serial = 0
    const tickets = new AgentOpenTickets(() => `k${(serial += 1)}`, () => clock.now, (fn) => timers.push(fn))
    const made = tickets.issue('th', A, [7]) ?? ''
    const waiting = tickets.waitTab(made, 3_000)
    tickets.opened(made, 't5')
    await expect(waiting).resolves.toBe('t5')
    await expect(tickets.waitTab(made, 3_000)).resolves.toBe('t5')
    const never = tickets.issue('th', B, [7]) ?? ''
    const late = tickets.waitTab(never, 3_000)
    for (const fire of timers) fire()
    await expect(late).resolves.toBeNull()
    await expect(tickets.waitTab('unknown', 3_000)).resolves.toBeNull()
  })

  const openers = (rows: WebTabRows, threadId: string): [string, string | undefined][] =>
    rows.tabs(threadId).map((tab) => [tab.url, tab.opener])

  /** Two windows (`webContents.id` 7 and 9) and main's tickets, wired as `src/main/web/register.ts` does (`web.newTab` -> `openTabWithTicket`). */
  function mainOf(): {
    rows: WebTabRows
    w7: WebTabs
    w9: WebTabs
    tickets: AgentOpenTickets
    newTab: (view: 7 | 9, url: string | null, ticket?: string) => void
  } {
    const rows = new WebTabRows()
    const w7 = windowOn(rows).tabs
    const w9 = windowOn(rows).tabs
    const tickets = ticketsAt({ now: 0 })
    return {
      rows,
      w7,
      w9,
      tickets,
      newTab: (view, url, ticket) => {
        openTabWithTicket(view === 7 ? w7 : w9, tickets, view, url, ticket)
      }
    }
  }

  it("the AI's openUrl makes the AI's tab only through its ticket; the user's next tab of the page is theirs", () => {
    const main = mainOf()
    main.w7.setThread('th')
    const ticket = main.tickets.issue('th', A, [7]) ?? ''
    main.newTab(7, A, ticket)
    main.w7.willLoad(A)
    main.newTab(7, A)
    expect(openers(main.rows, 'th')).toEqual([
      [A, 'agent'],
      [A, undefined]
    ])
  })

  it("1329 (b): a person's new tab of the same page made between the command and the renderer's newTab stays the person's", () => {
    const main = mainOf()
    main.w7.setThread('th')
    const ticket = main.tickets.issue('th', A, [7]) ?? ''
    // The person opens the page in a new tab (no ticket) before the renderer acts on the AI's command.
    main.newTab(7, A)
    main.newTab(7, A, ticket)
    expect(openers(main.rows, 'th')).toEqual([
      [A, undefined],
      [A, 'agent']
    ])
  })

  it('1329 (a): two windows on one conversation make one AI tab between them; the second brings it to its front', () => {
    const main = mainOf()
    main.w7.setThread('th')
    main.w9.setThread('th')
    const ticket = main.tickets.issue('th', A, [7, 9]) ?? ''
    main.newTab(9, A, ticket)
    main.newTab(7, A, ticket)
    expect(openers(main.rows, 'th')).toEqual([[A, 'agent']])
    const id = main.rows.tabs('th')[0]?.id
    expect(main.w7.activeTab?.id).toBe(id)
    expect(main.w9.activeTab?.id).toBe(id)
  })

  it('when in doubt no mark: another conversation, a closed AI tab, a forged or missing ticket', () => {
    const main = mainOf()
    // Sent for 'th', but the window shows another conversation by the time it acts.
    main.w7.setThread('other')
    const early = main.tickets.issue('th', A, [7]) ?? ''
    main.newTab(7, A, early)
    expect(openers(main.rows, 'other')).toEqual([[A, undefined]])
    // The AI tab of a ticket was closed before the second window acted: that window's tab is a person's.
    main.w7.setThread('th')
    main.w9.setThread('th')
    const ticket = main.tickets.issue('th', B, [7, 9]) ?? ''
    main.newTab(7, B, ticket)
    main.w7.close(main.w7.activeTab?.id)
    main.newTab(9, B, ticket)
    main.newTab(9, C, 'forged')
    main.newTab(9, `${C}#x`)
    expect(openers(main.rows, 'th')).toEqual([
      [B, undefined],
      [C, undefined],
      [`${C}#x`, undefined]
    ])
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
