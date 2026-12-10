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
import { GatewayRequests, RELEASED_TAB_ERROR, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import { BROWSER_UNATTENDED_MESSAGE, type GatewayAgentBrowser } from '../src/main/session/gateway-browser.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'
import type { ReadableWebTab } from '../src/main/web/page-text.js'
import type { HeldRequest } from '../src/main/web/agent-operate.js'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

interface Gateway {
  readonly requests: GatewayRequests
  readonly broker: ApprovalBroker
  readonly granted: Set<string>
  readonly calls: string[]
  readonly tabs: ReadableWebTab[]
  readonly unattended: { value: boolean }
  readonly operate: Set<string>
  readonly operation: { sends: HeldRequest[]; during?: () => void }
  readonly front: { released(): void; person(): void }
}

function gateway(options: { policy?: ApprovalPolicy; strict?: boolean; role?: boolean; readConsent?: boolean } = {}): Gateway {
  const broker = new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, options.policy ?? DEFAULT_APPROVAL_POLICY)
  const granted = new Set<string>(['shop.example'])
  /** TODO 1407 (3): the sites with the operate level (none at first: the read consent above never covers pressing and typing). */
  const operate = new Set<string>()
  const operation: Gateway['operation'] = { sends: [] }
  const calls: string[] = []
  const unattended = { value: false }
  // The row of conversation t1: a person's tab and the AI's tab (`agent`), both in window 7.
  const tabs: ReadableWebTab[] = [
    { tabId: 'p1', url: 'https://news.example/', title: 'News', active: false },
    { tabId: 'a1', url: 'https://shop.example/', title: 'Shop', active: true, agent: true }
  ]
  /** TODO 1388 review fix 1: the tab of the row the person took back from the AI (in front when `front.released`). */
  const released: ReadableWebTab = { tabId: 'r1', url: 'https://shop.example/account', title: 'Account', active: false, released: true }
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
    pageUrl: (_viewId, tabId) => (shown === tabId ? 'https://shop.example/' : null),
    // TODO 1388 stage 2: a press that makes the page send `sends` (held and asked through the guard), then lands where it started.
    operate: async (_viewId, _tabId, op, guard) => {
      calls.push(`operate:${op.kind}`)
      operation.during?.()
      calls.push(`stopped:${guard.stopped()}`)
      const n = operation.sends.length
      const allowed = n === 0 ? false : await guard.send(operation.sends)
      const sent = n === 0 ? null : { count: n, allowed, passed: allowed ? n : 0, refused: allowed ? 0 : n }
      return { ok: true, url: 'https://shop.example/', loading: false, navigated: false, dialog: null, sent, blocked: [], fileChooser: false, unsettled: false }
    },
    hosts: {
      has: (key, level) => key !== null && (level === 'operate' ? operate.has(key) : granted.has(key) || operate.has(key)),
      grant: (key, level) => void (level === 'operate' ? operate : granted).add(key)
    }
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
    approvalCancelEpoch: (threadId) => broker.cancelEpoch(threadId),
    cancelApprovalRequest: (threadId, match, reason) => broker.cancelRequest(threadId, match, reason),
    hasReadSecret: (threadId) => broker.hasReadSecret(threadId),
    isUnattendedTurn: () => unattended.value,
    ...(options.role === true ? { roleOf: () => ({ key: 'teammate:x', name: 'X' }) } : {}),
    sleep: () => Promise.resolve(),
    viewerShown: (_viewId, threadId) => ({ threadId, kind: 'web', uri: shown === null ? 'https://news.example/' : 'https://shop.example/' }),
    webTabReadConsent: { granted: () => options.readConsent !== false, grant: () => undefined },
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
  const front = {
    released: (): void => {
      tabs.push(released)
      shown = 'r1'
    },
    person: (): void => {
      shown = 'p1'
    }
  }
  return { requests: new GatewayRequests(host as GatewayRequestHost), broker, granted, calls, tabs, unattended, operate, operation, front }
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

  it('review fix 2-3: a tab taken back from the AI keeps the same filter (in the list, in front, and in an error listing)', async () => {
    const g = gateway()
    g.granted.clear()
    g.front.released()
    g.tabs[2] = { ...g.tabs[2]!, url: 'https://refused.example/private?token=abc', title: 'Private' }
    const listed = await g.requests.handle({ sessionId: 's1', kind: 'listOpenFiles', payload: {} })
    expect((listed as { webTabs: unknown[] }).webTabs).toContainEqual(expect.objectContaining({ tabId: 'r1', site: 'refused.example', released: true }))
    const missing = await g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'nope' } })
    for (const shown of [listed, missing]) {
      expect(JSON.stringify(shown)).not.toContain('private')
      expect(JSON.stringify(shown)).not.toContain('Private')
    }
  })
})

describe('TODO 1388 stage 2 / 1407 (3): the operate consent and the send card through the real Broker', () => {
  /** Starts a call, lets it reach the inbox, answers every queued card with `answer`, and returns what was asked (tool input). */
  async function answered(g: Gateway, kind: string, payload: Record<string, unknown>, answer: 'allow' | 'deny'): Promise<{ asked: unknown[]; result: unknown }> {
    const call = g.requests.handle({ sessionId: 's1', kind, payload }) as Promise<unknown>
    const asked: unknown[] = []
    for (let round = 0; round < 5; round++) {
      await tick()
      for (const item of g.broker.list()) {
        asked.push(item.input)
        g.broker.decide(item.id, { kind: answer })
      }
    }
    return { asked, result: await call }
  }

  const delegated = { policy: { ...DEFAULT_APPROVAL_POLICY, fullDelegation: true } }

  it('full delegation: reading a new site passes without a card, but the first press on it is asked once', async () => {
    const g = gateway(delegated)
    g.granted.clear()
    expect((await answered(g, 'browserSnapshot', { tabId: 'a1' }, 'allow')).asked).toEqual([])
    expect(g.granted.has('shop.example')).toBe(true)
    const first = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'allow')
    expect(first.asked).toEqual([expect.objectContaining({ site: 'shop.example', level: 'operate' })])
    expect(first.result).toMatchObject({ ok: true })
    expect(g.operate.has('shop.example')).toBe(true)
    expect((await answered(g, 'browserPressKey', { tabId: 'a1', key: 'Enter' }, 'allow')).asked).toEqual([])
    expect(g.calls.filter((call) => call.startsWith('operate:'))).toEqual(['operate:click', 'operate:key'])
  })

  it('full delegation: the operate card refused -> nothing pressed, and the site keeps only reading', async () => {
    const g = gateway(delegated)
    const refused = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'deny')
    expect(refused.result).toMatchObject({ needsConsent: true, level: 'operate' })
    expect(g.calls.filter((call) => call.startsWith('operate:'))).toEqual([])
    expect(g.operate.has('shop.example')).toBe(false)
  })

  for (const [name, options] of [
    ['default', {}],
    ['a strict conversation', { strict: true }]
  ] as const) {
    it(`${name}: the operate consent is its own card; the page's same-site send is asked every time`, async () => {
      const g = gateway(options)
      const first = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'allow')
      expect(first.asked).toEqual([expect.objectContaining({ level: 'operate' })])
      g.operation.sends.push({ method: 'POST', url: 'https://shop.example/order', resourceType: 'Document' })
      for (let i = 0; i < 2; i++) {
        const press = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'allow')
        expect(press.asked).toEqual([expect.objectContaining({ site: 'shop.example', action: 'press', ref: 'e1' })])
        expect(press.result).toMatchObject({ ok: true, sent: { count: 1, allowed: true } })
      }
      const refused = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'deny')
      expect(refused.result).toMatchObject({ ok: true, sent: { count: 1, allowed: false } })
    })
  }

  it('full delegation: the send card is not asked (owner decision: asked every time except in fully delegated conversations)', async () => {
    const g = gateway(delegated)
    g.operate.add('shop.example')
    g.operation.sends.push({ method: 'POST', url: 'https://shop.example/order', resourceType: 'XHR' })
    const press = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'deny')
    expect(press.asked).toEqual([])
    expect(press.result).toMatchObject({ ok: true, sent: { count: 1, allowed: true } })
  })

  it('a conversation that read a secret: browserType is asked as openUrl with the text, before anything is typed', async () => {
    const g = gateway()
    g.operate.add('shop.example')
    g.broker.markSecretRead('t1', 'tokens')
    const call = g.requests.handle({ sessionId: 's1', kind: 'browserType', payload: { tabId: 'a1', ref: 'e2', text: 'sk-123', submit: true } }) as Promise<unknown>
    await tick()
    await tick()
    expect(g.broker.list()[0]).toMatchObject({
      toolName: 'mcp__aios__browserType',
      input: { url: 'https://shop.example/', text: 'sk-123' },
      reason: { kind: 'secret-read', egress: 'open-url' }
    })
    g.broker.decide(g.broker.list()[0]!.id, { kind: 'deny' })
    await expect(call).resolves.toMatchObject({ error: expect.any(String) })
    expect(g.calls.filter((entry) => entry.startsWith('operate:'))).toEqual([])
  })

  it('an unattended turn is refused before any card', async () => {
    const g = gateway()
    g.unattended.value = true
    const result = await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'allow')
    expect(result.asked).toEqual([])
    expect(result.result).toMatchObject({ error: BROWSER_UNATTENDED_MESSAGE })
  })
})

describe('TODO 1388 review fix 4: a stopped / interrupted / removed conversation stops the browser call in progress', () => {
  it('the turn is stopped while a consent card is open: no press, and the call queued behind it is not run', async () => {
    const g = gateway()
    const first = g.requests.handle({ sessionId: 's1', kind: 'browserClick', payload: { tabId: 'a1', ref: 'e1' } }) as Promise<unknown>
    const second = g.requests.handle({ sessionId: 's1', kind: 'browserClick', payload: { tabId: 'a1', ref: 'e2' } }) as Promise<unknown>
    await tick()
    await tick()
    expect(g.broker.list()).toHaveLength(1)
    g.broker.cancelThread('t1', 'session-exited')
    for (let round = 0; round < 5; round++) {
      await tick()
      for (const item of g.broker.list()) g.broker.decide(item.id, { kind: 'allow' })
    }
    expect(await first).toMatchObject({ error: expect.any(String) })
    expect(await second).toMatchObject({ error: expect.stringContaining('stopped') })
    expect(g.calls.filter((call) => call.startsWith('operate:'))).toEqual([])
  })

  it('the turn is stopped during the operation: the guard says stopped (held requests are refused, no further input)', async () => {
    const g = gateway()
    g.operate.add('shop.example')
    g.operation.during = () => g.broker.cancelThread('t1', 'session-exited')
    const result = await g.requests.handle({ sessionId: 's1', kind: 'browserClick', payload: { tabId: 'a1', ref: 'e1' } })
    expect(g.calls).toContain('operate:click')
    expect(g.calls).toContain('stopped:true')
    expect(result).toMatchObject({ error: expect.stringContaining('stopped') })
  })

  it('a call that arrives after the stop is a new turn and runs', async () => {
    const g = gateway()
    g.operate.add('shop.example')
    g.broker.cancelThread('t1', 'session-exited')
    const result = await g.requests.handle({ sessionId: 's1', kind: 'browserClick', payload: { tabId: 'a1', ref: 'e1' } })
    expect(result).toMatchObject({ ok: true })
    expect(g.calls).toContain('stopped:false')
  })
})

describe('TODO 1388 review fix 9: the send card keeps the host and the path of each request only', () => {
  it('no query and no fragment in the recorded input', async () => {
    const g = gateway()
    g.operate.add('shop.example')
    g.operation.sends.push({ method: 'POST', url: 'https://shop.example/order?token=abc123&email=a%40b.example#frag', resourceType: 'XHR' })
    const call = g.requests.handle({ sessionId: 's1', kind: 'browserClick', payload: { tabId: 'a1', ref: 'e1' } }) as Promise<unknown>
    const inputs: unknown[] = []
    for (let round = 0; round < 5; round++) {
      await tick()
      for (const item of g.broker.list()) {
        inputs.push(item.input)
        g.broker.decide(item.id, { kind: 'allow' })
      }
    }
    await call
    expect(inputs).toEqual([expect.objectContaining({ requests: [{ method: 'POST', url: 'https://shop.example/order' }] })])
    expect(JSON.stringify(inputs)).not.toContain('abc123')
  })
})

describe('TODO 1388 review fix 1: a tab taken back from the AI is neither read nor captured until the person loads it', () => {
  it('getOpenUrlText by tabId or by URL, and getViewerScreenshot with it in front, are refused without a card or a read', async () => {
    const g = gateway()
    g.front.released()
    const byId = await g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'r1' } })
    expect(byId).toMatchObject({ error: RELEASED_TAB_ERROR })
    const byUrl = await g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { url: 'https://shop.example/account' } })
    expect(byUrl).toMatchObject({ error: RELEASED_TAB_ERROR })
    const shot = await g.requests.handle({ sessionId: 's1', kind: 'getViewerScreenshot', payload: {} })
    expect(shot).toMatchObject({ error: RELEASED_TAB_ERROR })
    expect(g.broker.list()).toEqual([])
    expect(g.calls.filter((call) => call.startsWith('read:') || call.startsWith('capture:') || call === 'agent-text')).toEqual([])
  })

  it('the browser tools do not treat it as an AI tab either', async () => {
    const g = gateway()
    g.front.released()
    g.operate.add('shop.example')
    const result = await g.requests.handle({ sessionId: 's1', kind: 'browserSnapshot', payload: { tabId: 'r1' } })
    expect(result).toMatchObject({ error: expect.any(String) })
    expect(g.calls).toEqual([])
  })
})

describe('TODO 1388 review fix 2-7: the 1052 reads of a person\'s tab look at the stop too', () => {
  it('stopped while the first-time consent card is open: the read behind it in the queue shows no card and reads nothing', async () => {
    const g = gateway({ readConsent: false })
    g.front.person()
    const first = g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'p1' } }) as Promise<unknown>
    const second = g.requests.handle({ sessionId: 's1', kind: 'getViewerScreenshot', payload: {} }) as Promise<unknown>
    const third = g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'p1' } }) as Promise<unknown>
    await tick()
    await tick()
    expect(g.broker.list()).toHaveLength(1)
    g.broker.cancelThread('t1', 'session-exited')
    const cards: string[] = []
    for (let round = 0; round < 5; round++) {
      await tick()
      for (const item of g.broker.list()) {
        cards.push(item.toolName)
        g.broker.decide(item.id, { kind: 'allow' })
      }
    }
    expect(await first).toMatchObject({ error: expect.any(String) })
    expect(await second).toMatchObject({ error: expect.stringContaining('stopped') })
    expect(await third).toMatchObject({ error: expect.stringContaining('stopped') })
    expect(cards).toEqual([])
    expect(g.calls.filter((call) => call.startsWith('read:') || call.startsWith('capture:'))).toEqual([])
  })

  it('the reverse: a conversation stopped earlier reads normally in its next turn (the epoch is the one the call noted)', async () => {
    const g = gateway()
    g.front.person()
    g.broker.bumpCancelEpoch('t1')
    g.broker.cancelThread('t1', 'session-exited')
    expect(await g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'p1' } })).toMatchObject({ text: 'Headline' })
    expect(await g.requests.handle({ sessionId: 's1', kind: 'getViewerScreenshot', payload: {} })).not.toHaveProperty('error')
    expect(g.calls).toEqual(['read:p1', 'capture:p1'])
  })

  it('a turn stopped while the read waited in the queue (no card open) reads nothing', async () => {
    const g = gateway()
    g.broker.bumpCancelEpoch('t0')
    const call = g.requests.handle({ sessionId: 's1', kind: 'getOpenUrlText', payload: { tabId: 'p1' } }) as Promise<unknown>
    g.broker.bumpCancelEpoch('t1')
    expect(await call).toMatchObject({ error: expect.stringContaining('stopped') })
    expect(g.calls).toEqual([])
  })
})
