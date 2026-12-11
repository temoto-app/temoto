/**
 * TODO 1388 (owner decision 2026-12-11, ARCHITECTURE 7.6.10 13.2): the AI's `openUrl` while no window shows the conversation is not
 * loaded - not then, and not by itself when the person comes back. The flow from the outermost entries: the gateway's `openUrl` with no
 * window (`GatewayRequests`) -> the person selects the conversation (`WebTabs.setThread` + the restore's `web.load` of the remembered
 * URL through `willLoadBy`, as `register.ts` does) -> the tab waits with "Load" (`releasedFrontReason`), the AI cannot read, capture or
 * list it beyond its site, and only the person's own load opens it. Also the boundaries: a window that drops the command (it switched
 * conversations), the window going away while a card is open, a restart, the handoff copy. Neither the model nor Electron is used.
 */
import { describe, expect, it } from 'vitest'
import { ApprovalBroker } from '../src/main/approval/broker.js'
import { DEFAULT_APPROVAL_POLICY, type Thread } from '../src/shared/thread.js'
import { GatewayRequests, RELEASED_TAB_ERROR, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import type { GatewayAgentBrowser } from '../src/main/session/gateway-browser.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'
import { AgentHostConsents } from '../src/main/web/agent-hosts.js'
import { WebTabRows, WebTabRowsMemory, WebTabs } from '../src/main/web/tabs.js'
import type { ReadableWebTab } from '../src/main/web/page-text.js'
import { MAX_WEB_TABS, WEB_BLANK_URL, releasedFrontReason, type StoredWebTabRow, type WebTab, type WebTabsState } from '../src/shared/web-tabs.js'
import type { ViewerCommand } from '../src/shared/thread.js'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const PAGE = 'https://mail.example/inbox'

interface App {
  readonly requests: GatewayRequests
  readonly broker: ApprovalBroker
  readonly rows: WebTabRows
  /** The one window (it shows `windowShows`, or nothing). */
  readonly tabs: WebTabs
  /** The conversation memory main keeps (`setViewerState`). */
  readonly memory: Map<string, string | null>
  readonly commands: ViewerCommand[]
  readonly reads: string[]
  /** Which conversation the window shows (null: none, i.e. no window shows t1). */
  windowShows: string | null
  /** The person selects `threadId` in the window: what the renderer and main do on a switch. Returns what `web.load` answered. */
  select(threadId: string): string | null | false
  /** What the row memory wrote (`web.threadTabs`), and writing the pending rows now. */
  readonly saved: { rows: readonly StoredWebTabRow[] }
  flush(): void
}

function app(options: { stored?: StoredWebTabRow[]; unreadable?: boolean } = {}): App {
  const broker = new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, DEFAULT_APPROVAL_POLICY)
  const saved: { rows: readonly StoredWebTabRow[] } = { rows: options.stored ?? [] }
  let clock = 1_000
  const memoryOfRows = new WebTabRowsMemory({
    read: () => {
      if (options.unreadable === true) throw new Error('unreadable')
      return saved.rows
    },
    write: (rows) => void (saved.rows = rows),
    setTimer: () => 0,
    now: () => (clock += 1)
  })
  const rows = new WebTabRows({ stored: (id) => memoryOfRows.stored(id), save: (id, list) => memoryOfRows.save(id, list) })
  const tabs = new WebTabs({ rows, onChange: () => undefined })
  const memory = new Map<string, string | null>()
  const commands: ViewerCommand[] = []
  const reads: string[] = []
  const hosts = new AgentHostConsents({ read: () => [], write: () => undefined })
  const addresses = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
  const agent = {
    tabs: () => [],
    shown: () => false,
    site: (_viewId: number | null, _tabId: string | null, url: string) => addresses.siteOf(null, url),
    hosts: { has: (key: string | null) => hosts.has(key), grant: (key: string) => hosts.grant(key) }
  } as unknown as GatewayAgentBrowser
  /** The tabs of t1's row as `register.ts` lists them (`released` from main's own mark). */
  const listed = (threadId: string): ReadableWebTab[] =>
    rows.tabs(threadId).map((tab: WebTab) => ({
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      active: tabs.thread === threadId && tab.id === tabs.current.activeId,
      ...(tab.opener === 'agent' ? { agent: true } : tab.opener === 'released' ? { released: true } : {})
    }))
  const state = { windowShows: null as string | null }
  const thread = (id: string): Thread =>
    ({ id, title: 'T', backend: 'x', cwdUri: 'file:///tmp', worktreeUri: null, approvalStrict: false, lastViewerUri: null }) as unknown as Thread
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: (sessionId) => (sessionId === 's1' ? 't1' : undefined),
    getThread: (id) => thread(id),
    getLive: () => undefined,
    getAdapter: () => undefined,
    emitThread: () => undefined,
    record: () => undefined,
    hasPlanMode: () => false,
    viewsOf: (id) => (state.windowShows === id ? [7] : []),
    primaryViewOf: (id) => (state.windowShows === id ? 7 : null),
    allViewEntries: () => (state.windowShows === null ? [] : [[7, state.windowShows]]),
    conflictingViews: () => [],
    setViewerState: (id, uri) => void memory.set(id, uri),
    onViewerCommand: (_viewId, command) => void commands.push(command),
    subtaskOfToolUse: () => null,
    requestApproval: (input) => broker.request(input),
    approvalCancelEpoch: (id) => broker.cancelEpoch(id),
    cancelApprovalRequest: (id, match, reason) => broker.cancelRequest(id, match, reason),
    hasReadSecret: () => false,
    isUnattendedTurn: () => false,
    sleep: () => Promise.resolve(),
    viewerShown: (_viewId, threadId) => {
      const front = tabs.activeTab
      return { threadId, kind: 'web', uri: front?.url ?? null }
    },
    webTabReadConsent: { granted: () => true, grant: () => undefined },
    webTabs: {
      list: (_viewId, threadId) => listed(threadId),
      read: async (_viewId, tabId) => {
        reads.push(tabId)
        return { ok: true, url: PAGE, title: 'Inbox', text: 'secret mail', clipped: false, loading: false, settled: true }
      },
      holdRequestedTab: (threadId, url) => rows.hold(threadId, url),
      agent
    },
    viewerCapture: {
      web: async (_viewId, tabId) => {
        reads.push(`capture:${tabId}`)
        return { ok: true, url: PAGE, data: 'AAAA', mimeType: 'image/png', width: 1, height: 1, originalWidth: 1, originalHeight: 1 }
      },
      pane: async () => ({ ok: false, reason: 'failed' })
    }
  }
  const result: App = {
    requests: new GatewayRequests(host as GatewayRequestHost),
    broker,
    rows,
    tabs,
    memory,
    commands,
    reads,
    saved,
    flush: () => memoryOfRows.flush(),
    get windowShows() {
      return state.windowShows
    },
    set windowShows(value) {
      state.windowShows = value
    },
    select: (threadId) => {
      state.windowShows = threadId
      tabs.setThread(threadId)
      // The restore selects the remembered page; `WebViewerPane` then asks main to load it (not the person's own load).
      const remembered = memory.get(threadId) ?? null
      return remembered === null ? null : tabs.willLoadBy(remembered, false)
    }
  }
  return result
}

const frontOf = (tabs: WebTabs): WebTabsState => tabs.current

describe("openUrl while no window shows the conversation: the page waits for the person's own load", () => {
  it('nothing loads when the person comes back; the tab shows "Load" with the reason; the AI cannot read or capture it', async () => {
    const a = app()
    const opened = (await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })) as Record<string, unknown>
    expect(opened).toMatchObject({ opened: false, waiting: true, windows: 0, url: PAGE })
    expect(a.commands).toEqual([])
    expect(a.rows.tabs('t1')).toEqual([expect.objectContaining({ url: PAGE, opener: 'released', requested: true })])
    expect(a.memory.get('t1')).toBe(PAGE)

    // The person selects the conversation: the restore's load is refused, and the waiting tab is in front with "Load".
    expect(a.select('t1')).toBe(false)
    expect(a.tabs.activeTab).toMatchObject({ url: PAGE, opener: 'released', requested: true })
    expect(releasedFrontReason(frontOf(a.tabs), PAGE)).toBe('requested')

    // The AI reads, captures and lists nothing of it (the same refusal as a tab taken back from the AI).
    await expect(a.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { url: PAGE } })).resolves.toMatchObject({ error: RELEASED_TAB_ERROR })
    await expect(a.requests.handle({ sessionId: 's1', kind: 'getViewerScreenshot', payload: {} })).resolves.toMatchObject({ error: RELEASED_TAB_ERROR })
    const listedTabs = (await a.requests.handle({ sessionId: 's1', kind: 'listOpenFiles', payload: {} })) as { webTabs: Record<string, unknown>[] }
    expect(listedTabs.webTabs).toEqual([expect.objectContaining({ released: true, site: 'mail.example', consented: false })])
    expect(JSON.stringify(listedTabs)).not.toContain('inbox')
    expect(a.reads).toEqual([])

    // The person's own load opens it: from then on it is an ordinary person's tab.
    const id = a.tabs.willLoadBy(PAGE, true)
    expect(typeof id).toBe('string')
    expect(a.tabs.activeTab).not.toHaveProperty('opener')
    expect(a.tabs.activeTab).not.toHaveProperty('requested')
    await expect(a.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { url: PAGE } })).resolves.toMatchObject({ text: 'secret mail' })
  })

  it('with a window, the page opens in front of the person as before, and main does not write the memory itself', async () => {
    const a = app()
    a.windowShows = 't1'
    const opened = await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    expect(opened).toMatchObject({ opened: true, windows: 1 })
    expect(a.commands).toEqual([expect.objectContaining({ kind: 'open', threadId: 't1', uri: PAGE })])
    expect(a.memory.has('t1')).toBe(false)
    expect(a.rows.tabs('t1')).toEqual([])
  })

  it('a window that drops the command (it switched to another conversation meanwhile) leaves nothing to load later', async () => {
    const a = app()
    a.windowShows = 't1'
    await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    // The window had already gone to t2 and ignored the command (`planViewerCommand`); coming back to t1 restores nothing new.
    a.select('t2')
    expect(a.select('t1')).toBeNull()
    expect(a.rows.tabs('t1')).toEqual([])
  })

  it('newTab with no window waits the same way (no AI tab is made without a window)', async () => {
    const a = app()
    const opened = await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE, newTab: true } })
    expect(opened).toMatchObject({ waiting: true })
    expect(opened).not.toHaveProperty('tabId')
    expect(a.rows.tabs('t1')).toEqual([expect.objectContaining({ opener: 'released', requested: true })])
  })

  it('the window closing while the inner-address card is open: the page is held, not loaded', async () => {
    const a = app()
    a.windowShows = 't1'
    const call = a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: 'http://localhost:8080/' } }) as Promise<Record<string, unknown>>
    for (let round = 0; round < 3; round++) await tick()
    expect(a.broker.list()).toHaveLength(1)
    a.windowShows = null
    a.broker.decide(a.broker.list()[0]!.id, { kind: 'allow' })
    expect(await call).toMatchObject({ waiting: true, windows: 0 })
    expect(a.commands).toEqual([])
    expect(a.select('t1')).toBe(false)
  })

  it("a person's tab of the same page does not stand in for the waiting one on the way back", async () => {
    const a = app()
    a.select('t1')
    a.tabs.open(PAGE)
    a.select('t2')
    await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    expect(a.select('t1')).toBe(false)
    expect(a.tabs.activeTab).toMatchObject({ opener: 'released', requested: true })
  })

  it('asked twice for the same page: one waiting tab; a full row keeps and remembers nothing', async () => {
    const a = app()
    await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    expect(a.rows.tabs('t1')).toHaveLength(1)
    const b = app()
    b.select('t1')
    for (let i = 0; i < MAX_WEB_TABS; i++) b.tabs.open(`https://site${i}.example/`)
    b.select('t2')
    const full = await b.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    expect(full).toMatchObject({ opened: false, windows: 0, error: expect.any(String) })
    expect(b.memory.has('t1')).toBe(false)
  })

  it('a restart keeps the wait (the mark is remembered with the row)', async () => {
    const a = app()
    await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    const saved: { rows: readonly StoredWebTabRow[] } = { rows: [] }
    const memoryOfRows = new WebTabRowsMemory({ read: () => [], write: (rows) => void (saved.rows = rows), setTimer: () => 0 })
    memoryOfRows.save('t1', a.rows.tabs('t1'))
    memoryOfRows.flush()
    expect(saved.rows[0]?.tabs).toEqual([{ url: PAGE, title: '', opener: 'released', requested: true }])
    const after = app({ stored: [...saved.rows] })
    after.memory.set('t1', PAGE)
    expect(after.select('t1')).toBe(false)
    expect(releasedFrontReason(frontOf(after.tabs), PAGE)).toBe('requested')
  })

  it('the handoff to a lighter conversation carries the wait and its reason', () => {
    const rows = new WebTabRows()
    expect(rows.hold('t1', PAGE)).toBe(true)
    expect(rows.copy('t1', 't9')).toBe(true)
    expect(rows.tabs('t9')).toEqual([expect.objectContaining({ url: PAGE, opener: 'released', requested: true })])
    // Only an http(s) page is held; a blank or local page is not.
    expect(rows.hold('t1', WEB_BLANK_URL)).toBe(false)
    expect(rows.hold('t1', 'file:///etc/hosts')).toBe(false)
  })

  it('releasedFrontReason: a tab taken back with Stop says so; a requested one says it was asked for; others wait for nothing', () => {
    const state = (tab: Partial<WebTab>): WebTabsState => ({ tabs: [{ id: 'x', url: PAGE, title: '', favicon: null, ...tab }], activeId: 'x' })
    expect(releasedFrontReason(state({ opener: 'released' }), PAGE)).toBe('released')
    expect(releasedFrontReason(state({ opener: 'released', requested: true }), PAGE)).toBe('requested')
    expect(releasedFrontReason(state({ opener: 'agent' }), PAGE)).toBeNull()
    expect(releasedFrontReason(state({}), PAGE)).toBeNull()
    expect(releasedFrontReason(state({ opener: 'released' }), 'https://other.example/')).toBeNull()
  })

  it('review [high]: 101 conversations change their rows after the wait - the waiting row stays; a restart keeps the wait', async () => {
    const a = app()
    await a.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: PAGE } })
    a.flush()
    for (let at = 0; at < 101; at++) {
      a.select(`other-${at}`)
      a.tabs.open(`https://site${at}.example/`)
      a.flush()
    }
    expect(a.saved.rows).toHaveLength(100)
    expect(a.saved.rows.some((row) => row.threadId === 't1')).toBe(true)
    const after = app({ stored: [...a.saved.rows] })
    after.memory.set('t1', PAGE)
    expect(after.select('t1')).toBe(false)
    expect(releasedFrontReason(frontOf(after.tabs), PAGE)).toBe('requested')
  })

  it('review [high]: a tab taken back with Stop keeps its row through 101 conversations the same way', () => {
    const a = app()
    a.select('t1')
    a.tabs.open(PAGE, 'agent')
    const front = a.tabs.current.activeId!
    expect(a.tabs.releaseAgent(front)).toBe(true)
    a.memory.set('t1', PAGE)
    a.flush()
    for (let at = 0; at < 101; at++) {
      a.select(`other-${at}`)
      a.tabs.open(`https://site${at}.example/`)
      a.flush()
    }
    const after = app({ stored: [...a.saved.rows] })
    after.memory.set('t1', PAGE)
    expect(after.select('t1')).toBe(false)
    expect(releasedFrontReason(frontOf(after.tabs), PAGE)).toBe('released')
  })

  it("review [high]: a remembered page whose tab is gone from the memory (dropped or never there) is not loaded: it waits with 'unverified'", () => {
    // The row is gone (more waiting rows than the limit, or the copy to a lighter conversation wrote the memory but not the tabs).
    const after = app({ stored: [] })
    after.memory.set('t1', PAGE)
    expect(after.select('t1')).toBe(false)
    expect(after.tabs.activeTab).toMatchObject({ url: PAGE, opener: 'released', unverified: true })
    expect(releasedFrontReason(frontOf(after.tabs), PAGE)).toBe('unverified')
    // The person's own load opens it as their page.
    expect(typeof after.tabs.willLoadBy(PAGE, true)).toBe('string')
    expect(after.tabs.activeTab).not.toHaveProperty('unverified')
    expect(after.tabs.activeTab).not.toHaveProperty('opener')
  })

  it("review [high]: a launch that cannot read the row memory does not load a remembered page either", () => {
    const after = app({ unreadable: true })
    after.memory.set('t1', PAGE)
    expect(after.select('t1')).toBe(false)
    expect(releasedFrontReason(frontOf(after.tabs), PAGE)).toBe('unverified')
  })

  it("the person's own remembered page with its tab in the row still loads on the way back (also when only the # differs)", () => {
    const a = app()
    a.select('t1')
    a.tabs.open(PAGE)
    a.memory.set('t1', PAGE)
    a.flush()
    const after = app({ stored: [...a.saved.rows] })
    after.memory.set('t1', PAGE)
    expect(typeof after.select('t1')).toBe('string')
    const hashed = app({ stored: [...a.saved.rows] })
    hashed.memory.set('t1', `${PAGE}#top`)
    expect(typeof hashed.select('t1')).toBe('string')
  })
})
