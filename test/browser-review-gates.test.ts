/**
 * TODO 1388 stage 1, review fixes (ARCHITECTURE 7.6.10 12.), through `GatewayRequests` and the real `ApprovalBroker`:
 *  - a conversation that read a secret: `browserNavigate` passes the very gate `openUrl` passes (`askSecretEgress(…, 'open-url')`), and
 *    full delegation, "don't ask in this conversation" and a Teammate's table give the same result for both;
 *  - X-1: the AI's own tabs are read / captured by `getOpenUrlText` / `getViewerScreenshot` only through the browser tools' gates;
 *  - X-2: a consent card left open in one conversation does not stall another conversation's reads;
 *  - X-3: `listOpenFiles` lists an AI tab on a site without consent by its site only.
 * Neither the model nor Electron is used.
 */
import { describe, expect, it } from 'vitest'
import { ApprovalBroker, type ApprovalRequestInput } from '../src/main/approval/broker.js'
import type { RoleGrantPersistence } from '../src/main/approval/grant-store.js'
import type { RoleGrantRow } from '../src/main/approval/grants.js'
import { DEFAULT_APPROVAL_POLICY, canAllowForThread, canAlwaysAllow, type ApprovalPolicy, type Thread } from '../src/shared/thread.js'
import { GatewayRequests, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import { BROWSER_UNATTENDED_MESSAGE, type GatewayAgentBrowser } from '../src/main/session/gateway-browser.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'
import type { ReadableWebTab } from '../src/main/web/page-text.js'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

interface Gateway {
  readonly requests: GatewayRequests
  readonly broker: ApprovalBroker
  readonly granted: Set<string>
  readonly calls: string[]
  readonly tabs: ReadableWebTab[]
  readonly unattended: { value: boolean }
}

function gateway(options: { policy?: ApprovalPolicy; strict?: boolean; role?: boolean } = {}): Gateway {
  const broker = new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, options.policy ?? DEFAULT_APPROVAL_POLICY)
  const granted = new Set<string>(['shop.example'])
  const calls: string[] = []
  const unattended = { value: false }
  // The row of conversation t1: a person's tab and the AI's tab (`agent`), both in window 7.
  const tabs: ReadableWebTab[] = [
    { tabId: 'p1', url: 'https://news.example/', title: 'News', active: false },
    { tabId: 'a1', url: 'https://shop.example/', title: 'Shop', active: true, agent: true }
  ]
  const addresses = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
  let shown: string | null = null
  const agent: GatewayAgentBrowser = {
    tabs: () => tabs.filter((tab) => tab.agent === true).map((tab) => ({ tabId: tab.tabId, url: tab.url, title: tab.title })),
    shown: (_viewId, tabId) => shown === tabId,
    snapshot: async () => {
      calls.push('snapshot')
      return { ok: true, url: 'https://shop.example/', loading: false, text: 'link "Buy"', elements: 1, protectedFields: 0, clipped: false }
    },
    navigate: async (_viewId, _tabId, target) => {
      calls.push(`navigate:${'url' in target ? target.url : target.action}`)
      return { ok: true, url: 'url' in target ? target.url : 'https://shop.example/', loading: false, failed: false }
    },
    scroll: async () => ({ ok: true, url: 'https://shop.example/', atTop: true, atBottom: false }),
    text: async () => {
      calls.push('agent-text')
      return { ok: true, url: 'https://shop.example/', title: 'Shop', text: 'Buy now', clipped: false, loading: false, settled: true }
    },
    historyTarget: () => 'https://shop.example/',
    site: (viewId, tabId, url) => addresses.siteOf(viewId === null || tabId === null ? null : 1, url),
    innerHosts: () => addresses.innerHosts(1),
    touched: () => false,
    hosts: { has: (key) => key !== null && granted.has(key), grant: (key) => void granted.add(key) }
  }
  const thread = (id: string): Thread =>
    ({ id, title: 'T', backend: 'x', cwdUri: 'file:///tmp', worktreeUri: null, approvalStrict: options.strict === true, lastViewerUri: null }) as unknown as Thread
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: (sessionId) => (sessionId === 's1' ? 't1' : sessionId === 's2' ? 't2' : undefined),
    getThread: (id) => thread(id),
    getLive: () => undefined,
    getAdapter: () => undefined,
    emitThread: () => undefined,
    record: () => undefined,
    hasPlanMode: () => false,
    viewsOf: () => [7],
    primaryViewOf: () => 7,
    allViewEntries: () => [[7, 't1']],
    conflictingViews: () => [],
    setViewerState: () => undefined,
    onViewerCommand: (_viewId, command) => {
      if (command.kind === 'open' && command.agent?.tabId !== undefined) shown = command.agent.tabId
    },
    subtaskOfToolUse: () => null,
    requestApproval: (input) => broker.request(input),
    cancelApprovalRequest: (threadId, match, reason) => broker.cancelRequest(threadId, match, reason),
    hasReadSecret: (threadId) => broker.hasReadSecret(threadId),
    isUnattendedTurn: () => unattended.value,
    ...(options.role === true ? { roleOf: () => ({ key: 'teammate:x', name: 'X' }) } : {}),
    sleep: () => Promise.resolve(),
    viewerShown: (_viewId, threadId) => ({ threadId, kind: 'web', uri: shown === null ? 'https://news.example/' : 'https://shop.example/' }),
    webTabReadConsent: { granted: () => true, grant: () => undefined },
    webTabs: {
      list: () => tabs.map((tab) => ({ ...tab, active: tab.tabId === (shown ?? 'a1') })),
      read: async (_viewId, tabId) => {
        calls.push(`read:${tabId}`)
        return { ok: true, url: 'https://news.example/', title: 'News', text: 'Headline', clipped: false, loading: false, settled: true }
      },
      agent
    },
    viewerCapture: {
      web: async (_viewId, tabId) => {
        calls.push(`capture:${tabId}`)
        return { ok: true, url: 'https://shop.example/', data: 'AAAA', mimeType: 'image/png', width: 1, height: 1, originalWidth: 1, originalHeight: 1 }
      },
      pane: async () => ({ ok: false, reason: 'failed' })
    }
  }
  return { requests: new GatewayRequests(host as GatewayRequestHost), broker, granted, calls, tabs, unattended }
}

describe('after a secret was read, browserNavigate passes the same gate as openUrl (review fix)', () => {
  /** What one call did: asked (with the reason) and then allowed by the test, or passed without asking. */
  async function outcome(g: Gateway, kind: 'openUrl' | 'browserNavigate', url: string): Promise<string> {
    const call = g.requests.handle({ sessionId: 's1', kind, payload: { url, tabId: 'a1' } }) as Promise<unknown>
    await tick()
    const queued = g.broker.list()
    const asked = queued.length === 0 ? 'not asked' : `asked:${queued[0]!.reason?.kind}:${queued[0]!.reason?.kind === 'secret-read' ? queued[0]!.reason.egress : ''}`
    for (const item of queued) g.broker.decide(item.id, { kind: 'allow' })
    await call
    return asked
  }

  for (const [name, options] of [
    ['default', {}],
    ['full delegation', { policy: { ...DEFAULT_APPROVAL_POLICY, fullDelegation: true } }],
    ['a strict conversation', { strict: true }],
    ["a Teammate's conversation", { role: true }]
  ] as const) {
    it(`${name}: the same result for openUrl and browserNavigate, even on a site the person consented to`, async () => {
      const g = gateway(options)
      g.broker.markSecretRead('t1', 'tokens')
      const open = await outcome(g, 'openUrl', 'https://shop.example/?d=x')
      const navigate = await outcome(g, 'browserNavigate', 'https://shop.example/?d=x')
      expect(navigate).toBe(open)
      expect(open).toBe(name === 'full delegation' ? 'not asked' : 'asked:secret-read:open-url')
    })
  }

  it('refused -> the tab does not move; a conversation without the mark is not asked', async () => {
    const g = gateway()
    g.broker.markSecretRead('t1', 'tokens')
    const call = g.requests.handle({ sessionId: 's1', kind: 'browserNavigate', payload: { url: 'https://shop.example/?d=x' } }) as Promise<unknown>
    await tick()
    expect(g.broker.list()[0]).toMatchObject({ toolName: 'mcp__aios__browserNavigate', input: { url: 'https://shop.example/?d=x' } })
    g.broker.decide(g.broker.list()[0]!.id, { kind: 'deny' })
    await expect(call).resolves.toMatchObject({ error: expect.any(String) })
    expect(g.calls).toEqual([])
    // Back is asked with the URL it would load (read from the history before moving).
    const back = g.requests.handle({ sessionId: 's1', kind: 'browserNavigate', payload: { action: 'back' } }) as Promise<unknown>
    await tick()
    expect(g.broker.list()[0]).toMatchObject({ input: { url: 'https://shop.example/' }, reason: { kind: 'secret-read', egress: 'open-url' } })
    g.broker.decide(g.broker.list()[0]!.id, { kind: 'deny' })
    await back
    expect(g.calls).toEqual([])
    // A conversation that read nothing moves without the secret gate (the site is consented).
    const plain = gateway()
    await expect(plain.requests.handle({ sessionId: 's1', kind: 'browserNavigate', payload: { url: 'https://shop.example/b' } })).resolves.toMatchObject({
      ok: true
    })
    expect(plain.broker.list()).toEqual([])
  })
})

describe('Broker: the secret line stands above "don\'t ask in this conversation" and a Teammate\'s table for both tools', () => {
  class MemoryGrants implements RoleGrantPersistence {
    rows: RoleGrantRow[] = []
    loadRoleGrants(): readonly RoleGrantRow[] {
      return this.rows
    }
    addRoleGrants(rows: readonly RoleGrantRow[]): void {
      this.rows.push(...rows)
    }
    removeRoleGrants(): void {}
    touchRoleGrants(): void {}
  }

  for (const toolName of ['mcp__aios__openUrl', 'mcp__aios__browserNavigate']) {
    it(`${toolName}: allowed for this conversation / by the table before the mark, asked after it`, async () => {
      const store = new MemoryGrants()
      store.rows.push({
        id: 'g1',
        roleKey: 'teammate:x',
        toolName,
        subjectKind: 'tool',
        subject: null,
        subjectHash: null,
        access: null,
        scope: 'forever',
        threadId: null,
        expiresAt: null,
        source: 'approval',
        createdAt: 1,
        lastUsedAt: null,
        useCount: 0
      })
      const broker = new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, DEFAULT_APPROVAL_POLICY, null, store)
      broker.setReadOnlyToolLookup(() => true)
      const base = (threadId: string, over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ({
        threadId,
        threadTitle: 'T',
        toolName,
        summary: '',
        input: { url: 'https://shop.example/?d=x' },
        strict: true,
        grantSubject: { kind: 'tool' },
        ...over
      })
      // A gateway tool is never made "always allowed": neither "don't ask in this conversation" nor a Teammate's row can loosen it.
      expect(canAlwaysAllow(toolName)).toBe(false)
      const role = { role: { key: 'teammate:x', name: 'X' } }
      void broker.request(base('t1'))
      void broker.request(base('t2', role))
      await tick()
      expect(broker.list().map((queued) => [queued.reason?.kind, canAllowForThread(queued), queued.roleGrant ?? null])).toEqual([
        ['strict', false, null],
        ['strict', false, null]
      ])
      for (const queued of broker.list()) broker.decide(queued.id, { kind: 'allow' })
      // After the mark, the way out (`egress: 'open-url'`, what `askSecretEgress` sends) is asked for the secret in both.
      broker.markSecretRead('t1', 'tokens')
      broker.markSecretRead('t2', 'tokens')
      void broker.request(base('t1', { egress: 'open-url' }))
      void broker.request(base('t2', { egress: 'open-url', ...role }))
      await tick()
      expect(broker.list().map((queued) => queued.reason)).toEqual([
        { kind: 'secret-read', source: 'tokens', egress: 'open-url' },
        { kind: 'secret-read', source: 'tokens', egress: 'open-url' }
      ])
    })
  }
})

describe("the AI's own tabs through getOpenUrlText / getViewerScreenshot (review X-1)", () => {
  it('getOpenUrlText of an AI tab goes through its site consent and is shown in the window; the 1052 read is not used', async () => {
    const g = gateway()
    g.granted.clear()
    const call = g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'a1' } }) as Promise<unknown>
    await tick()
    expect(g.broker.list()[0]).toMatchObject({ toolName: 'mcp__aios__getOpenUrlText', input: { site: 'shop.example' } })
    g.broker.decide(g.broker.list()[0]!.id, { kind: 'deny' })
    const refused = (await call) as Record<string, unknown>
    expect(refused).toMatchObject({ needsConsent: true, site: 'shop.example' })
    expect(refused['text']).toBeUndefined()
    expect(g.calls).toEqual([])
    // Consented: read through the AI side, with the same response shape as before.
    g.granted.add('shop.example')
    const read = (await g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'a1' } })) as Record<string, unknown>
    expect(read).toMatchObject({ tabId: 'a1', url: 'https://shop.example/', title: 'Shop', text: 'Buy now', truncated: false })
    expect(g.calls).toEqual(['agent-text'])
    // A person's tab is read as before.
    await g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'p1' } })
    expect(g.calls).toEqual(['agent-text', 'read:p1'])
  })

  it('a revoked site is not read through the 1052 path either, and an unattended turn is refused', async () => {
    const g = gateway()
    g.granted.clear()
    g.unattended.value = true
    await expect(g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'a1' } })).resolves.toEqual({
      error: BROWSER_UNATTENDED_MESSAGE
    })
    await expect(g.requests.handle({ sessionId: 's1', kind: 'getViewerScreenshot', payload: {} })).resolves.toEqual({
      error: BROWSER_UNATTENDED_MESSAGE
    })
    expect(g.broker.list()).toEqual([])
    expect(g.calls).toEqual([])
  })

  it('getViewerScreenshot with an AI tab in front is the browserScreenshot path (site consent first)', async () => {
    const g = gateway()
    g.granted.clear()
    const call = g.requests.handle({ sessionId: 's1', kind: 'getViewerScreenshot', payload: {} }) as Promise<unknown>
    await tick()
    expect(g.broker.list()[0]).toMatchObject({ input: { site: 'shop.example' } })
    g.broker.decide(g.broker.list()[0]!.id, { kind: 'deny' })
    expect(await call).toMatchObject({ needsConsent: true })
    expect(g.calls).toEqual([])
  })
})

describe('one read queue per conversation (review X-2)', () => {
  it("a consent card left open in conversation A does not stall conversation B's read", async () => {
    const g = gateway()
    g.granted.clear()
    const waiting = g.requests.handle({ sessionId: 's1', kind: 'browserSnapshot', payload: {} }) as Promise<unknown>
    await tick()
    expect(g.broker.list()).toHaveLength(1)
    // Conversation B reads a person's tab while A's card is still open.
    const other = await g.requests.handle({ sessionId: 's2', kind: 'getOpenUrlText', payload: { tabId: 'p1' } })
    expect(other).toMatchObject({ text: 'Headline' })
    g.broker.decide(g.broker.list()[0]!.id, { kind: 'deny' })
    await waiting
  })
})

describe('listOpenFiles lists an AI tab without consent by its site only (review X-3)', () => {
  it('no url or title of a site the person has not consented to', async () => {
    const g = gateway()
    g.granted.clear()
    g.tabs[1] = { ...g.tabs[1]!, url: 'https://refused.example/private', title: 'Private' }
    const listed = (await g.requests.handle({ sessionId: 's1', kind: 'listOpenFiles', payload: {} })) as {
      webTabs: Record<string, unknown>[]
      inView: Record<string, unknown>[]
    }
    expect(listed.webTabs).toContainEqual(expect.objectContaining({ tabId: 'a1', site: 'refused.example', agent: true }))
    expect(JSON.stringify(listed)).not.toContain('private')
    expect(JSON.stringify(listed)).not.toContain('Private')
    g.granted.add('refused.example')
    const again = (await g.requests.handle({ sessionId: 's1', kind: 'listOpenFiles', payload: {} })) as { webTabs: Record<string, unknown>[] }
    expect(again.webTabs).toContainEqual(expect.objectContaining({ tabId: 'a1', url: 'https://refused.example/private', agent: true }))
  })
})
