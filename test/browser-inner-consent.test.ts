/**
 * TODO 1388 (owner decision 2026-12-11, ARCHITECTURE 7.6.10 13.): a consent for a host inside the network is asked even in a fully
 * delegated conversation, through `GatewayRequests` (the gateway's tool call), the real `ApprovalBroker`, the real `AgentHostConsents`
 * and the real `AgentAddressBook`. Covers every entry that decides "inner" (an address literal in any spelling, `localhost` and its
 * aliases, a single label, a name that resolves inside, a name that connected inside after resolving public, a WebSocket, a navigation
 * or a frame a press started), the other ways a card passes on its own (the role table, strict, a non-person answer), and the stored
 * entries from before the decision. Neither the model nor Electron is used.
 */
import { describe, expect, it } from 'vitest'
import { ApprovalBroker, type ApprovalResult } from '../src/main/approval/broker.js'
import type { RoleGrantPersistence } from '../src/main/approval/grant-store.js'
import type { RoleGrantRow } from '../src/main/approval/grants.js'
import { DEFAULT_APPROVAL_POLICY, type ApprovalPolicy, type Thread } from '../src/shared/thread.js'
import { GatewayRequests, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import type { GatewayAgentBrowser } from '../src/main/session/gateway-browser.js'
import { AgentAddressBook, MAX_AGENT_INNER_NAMES, MAX_AGENT_INNER_NAMES_PER_DOMAIN, UNATTRIBUTED_INNER_MS } from '../src/main/web/agent-address.js'
import {
  AgentRequestGate,
  LOOKUP_TIMEOUT_MS,
  MAX_LOOKUPS,
  MAX_NAMES_PER_PAGE,
  MAX_QUEUED_LOOKUPS,
  PUBLIC_ANSWER_MS,
  QUEUE_WAIT_MS,
  REFUSAL_LOG_MS
} from '../src/main/web/agent-request-gate.js'
import { AgentHostConsents, agentHostKeyOf, innerAgentHostKeyOf, isInnerAgentHostKey } from '../src/main/web/agent-hosts.js'
import type { AgentHostConsent } from '../src/shared/agent-browser.js'
import type { ReadableWebTab } from '../src/main/web/page-text.js'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** What name resolution answers now (anything not listed is public). */
const RESOLVES: Readonly<Record<string, string>> = {
  'router.example.org': '192.168.0.1',
  'printer.local': '10.1.1.1',
  'rebind.example.com': '127.0.0.1',
  'nas.home.arpa': 'fd00::5'
}

interface Fixture {
  readonly requests: GatewayRequests
  readonly broker: ApprovalBroker
  readonly stored: { list: AgentHostConsent[] }
  readonly hosts: AgentHostConsents
  readonly addresses: AgentAddressBook
  readonly calls: string[]
  /** The address Chromium really connected to for a host (what `onResponseStarted` reports), when it differs from the resolver's. */
  readonly served: Map<string, string>
  /** What a press makes the page do (through the operation guard). */
  readonly press: { navigate?: string; frame?: string }
  /** The `open` commands sent to the window (what `openUrl` asked the window to load). */
  readonly opened: string[]
  /** Security review: what Chromium does on its own after a move - redirects (URL -> next URL) and the frames a page loads. */
  readonly redirects: Map<string, string>
  readonly frames: Map<string, string[]>
  /** Every request that reached a server (after the session's request gate let it out). */
  readonly hits: string[]
  /** Answers name resolution gives in turn (the last one stays): the gateway's lookup and Chromium's connect each draw one. */
  readonly lookups: Map<string, string[]>
  readonly gate: AgentRequestGate
}

function fixture(
  options: {
    policy?: ApprovalPolicy
    strict?: boolean
    role?: boolean
    stored?: AgentHostConsent[]
    grants?: RoleGrantPersistence
    approve?: (input: Parameters<ApprovalBroker['request']>[0]) => Promise<ApprovalResult>
  } = {}
): Fixture {
  const broker = new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, options.policy ?? DEFAULT_APPROVAL_POLICY, null, options.grants)
  const stored = { list: [...(options.stored ?? [{ domain: 'shop.example', grantedAt: 1, operate: true as const }])] }
  const hosts = new AgentHostConsents({ read: () => stored.list, write: (list) => void (stored.list = [...list]) })
  const lookups = new Map<string, string[]>()
  /** One name resolution (the gateway's or Chromium's): a queued answer first, else the table, else public. */
  const lookup = (hostname: string): string => {
    const queued = lookups.get(hostname)
    if (queued !== undefined && queued.length > 0) return queued.length > 1 ? queued.shift()! : queued[0]!
    return RESOLVES[hostname] ?? '93.184.216.34'
  }
  const resolve = async (hostname: string): Promise<{ address: string; family: number }[]> => {
    if (hostname === 'nowhere.example') throw new Error('ENOTFOUND')
    return [{ address: lookup(hostname), family: 4 }]
  }
  const addresses = new AgentAddressBook({ resolve })
  const served = new Map<string, string>()
  const calls: string[] = []
  const opened: string[] = []
  const press: Fixture['press'] = {}
  let page = 'https://shop.example/'
  let shown: string | null = null
  /** The page's main frame answered from where Chromium connected (the record `after` reads). */
  const land = (url: string): void => {
    page = url
    const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    addresses.note(1, url, served.get(hostname) ?? RESOLVES[hostname] ?? (/^[\d.]+$|:/.test(hostname) ? hostname : '93.184.216.34'), true)
  }
  land(page)
  const gate = new AgentRequestGate({ book: addresses, allowed: (key) => hosts.has(key, 'read'), resolve })
  const redirects = new Map<string, string>()
  const frames = new Map<string, string[]>()
  const hits: string[] = []
  /** Where Chromium connects for `url`: an address literal is itself; a name is resolved again (its own lookup). */
  const connectedOf = (url: string): string => {
    const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
    return served.get(hostname) ?? (/^[\d.]+$|:/.test(hostname) ? hostname : lookup(hostname))
  }
  let requestIds = 0
  /**
   * One request as Chromium makes it: the gate before it, the server, the gate at the headers, then the redirect. Null: refused. A main
   * frame is the browser's own move (no initiator, the AI's navigation); anything else is the page's (`initiatorOrigin`). Every hop of
   * one request keeps its id (as electron's `details.id`).
   */
  const request = async (url: string, mainFrame: boolean, initiatorOrigin?: string): Promise<string | null> => {
    let current = url
    const requestId = ++requestIds
    for (let hop = 0; hop < 5; hop++) {
      const facts = { contentsId: 1, url: current, requestId, mainFrame, ...(initiatorOrigin !== undefined ? { initiatorOrigin } : {}) }
      if (await gate.beforeRequest(facts)) return null
      hits.push(current)
      const ip = connectedOf(current)
      if (gate.atHeaders({ contentsId: 1, url: current, ip, mainFrame })) return null
      addresses.note(1, current, ip, mainFrame)
      const next = redirects.get(current)
      if (next === undefined) return current
      current = next
    }
    return null
  }
  const tabs: ReadableWebTab[] = [{ tabId: 'a1', url: page, title: 'Shop', active: true, agent: true }]
  const agent: GatewayAgentBrowser = {
    tabs: () => [{ tabId: 'a1', url: page, title: 'Shop' }],
    shown: (_viewId, tabId) => shown === tabId,
    snapshot: async () => {
      calls.push('snapshot')
      return { ok: true, url: page, loading: false, text: 'button "Go"', elements: 1, protectedFields: 0, clipped: false }
    },
    navigate: async (_viewId, _tabId, target) => {
      const url = 'url' in target ? target.url : page
      calls.push(`navigate:${url}`)
      // The AI's own load goes through main's `load`, which tells the gate (review 2); back / forward / reload do not.
      if ('url' in target) gate.browserChoseLoad(1, url)
      const landed = await request(url, true)
      // A refused request leaves the tab on Chromium's error page for the URL (no body of the page reached it).
      if (landed === null) {
        page = url
        return { ok: true, url, loading: false, failed: true }
      }
      page = landed
      for (const frame of frames.get(landed) ?? []) await request(frame, false, new URL(landed).origin)
      return { ok: true, url: landed, loading: false, failed: false }
    },
    scroll: async () => ({ ok: true, url: page, atTop: true, atBottom: false }),
    text: async () => ({ ok: true, url: page, title: 'Shop', text: 'x', clipped: false, loading: false, settled: true }),
    historyTarget: () => page,
    site: (viewId, tabId, url) => addresses.siteOf(viewId === null || tabId === null ? null : 1, url),
    innerHosts: () => addresses.innerHosts(1),
    touched: () => false,
    pageUrl: (_viewId, tabId) => (shown === tabId ? page : null),
    operate: async (_viewId, _tabId, op, guard) => {
      calls.push(`operate:${op.kind}`)
      const blocked: string[] = []
      if (press.navigate !== undefined) {
        if (await guard.navigation(press.navigate)) land(press.navigate)
        else blocked.push(press.navigate)
      }
      if (press.frame !== undefined && !(await guard.frameNavigation(press.frame))) blocked.push(press.frame)
      return { ok: true, url: page, loading: false, navigated: false, dialog: null, sent: null, blocked, fileChooser: false, unsettled: false }
    },
    hosts: { has: (key, level) => hosts.has(key, level), grant: (key, level) => hosts.grant(key, level) }
  }
  const thread = (id: string): Thread =>
    ({ id, title: 'T', backend: 'x', cwdUri: 'file:///tmp', worktreeUri: null, approvalStrict: options.strict === true, lastViewerUri: null }) as unknown as Thread
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: (sessionId) => (sessionId === 's1' ? 't1' : undefined),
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
      else if (command.kind === 'open' && command.uri !== null) opened.push(command.uri)
    },
    subtaskOfToolUse: () => null,
    requestApproval: options.approve ?? ((input) => broker.request(input)),
    approvalCancelEpoch: (threadId) => broker.cancelEpoch(threadId),
    cancelApprovalRequest: (threadId, match, reason) => broker.cancelRequest(threadId, match, reason),
    hasReadSecret: (threadId) => broker.hasReadSecret(threadId),
    isUnattendedTurn: () => false,
    ...(options.role === true ? { roleOf: () => ({ key: 'teammate:x', name: 'X' }) } : {}),
    sleep: () => Promise.resolve(),
    viewerShown: (_viewId, threadId) => ({ threadId, kind: 'web', uri: page }),
    webTabReadConsent: { granted: () => true, grant: () => undefined },
    webTabs: { list: () => tabs, read: async () => ({ ok: false, reason: 'closed' }), agent }
  }
  return {
    requests: new GatewayRequests(host as GatewayRequestHost),
    broker,
    stored,
    hosts,
    addresses,
    calls,
    served,
    press,
    opened,
    redirects,
    frames,
    hits,
    lookups,
    gate
  }
}

/** Starts a call, answers every card it stands with `answer`, and returns what was asked (the card's tool input) and the result. */
async function answered(
  f: Fixture,
  kind: string,
  payload: Record<string, unknown>,
  answer: 'allow' | 'deny'
): Promise<{ asked: Record<string, unknown>[]; reasons: (string | undefined)[]; result: Record<string, unknown> }> {
  const call = f.requests.handle({ sessionId: 's1', kind, payload }) as Promise<Record<string, unknown>>
  const asked: Record<string, unknown>[] = []
  const reasons: (string | undefined)[] = []
  for (let round = 0; round < 6; round++) {
    await tick()
    for (const item of f.broker.list()) {
      asked.push(item.input as Record<string, unknown>)
      reasons.push(item.reason?.kind)
      f.broker.decide(item.id, { kind: answer })
    }
  }
  return { asked, reasons, result: await call }
}

const delegated = { policy: { ...DEFAULT_APPROVAL_POLICY, fullDelegation: true } }

/** URLs whose host is inside the network, in the spellings that reach the same address, with the key the person is asked about. */
const INNER: readonly (readonly [string, string])[] = [
  ['http://127.0.0.1:8080/', '127.0.0.1:8080'],
  ['http://0x7f.0.0.1/', '127.0.0.1:80'],
  ['http://2130706433/', '127.0.0.1:80'],
  ['http://017700000001:9000/', '127.0.0.1:9000'],
  ['http://127.1/', '127.0.0.1:80'],
  ['http://0/', '0.0.0.0:80'],
  ['http://[::1]:3000/', '[::1]:3000'],
  ['http://[::ffff:127.0.0.1]/', '[::ffff:7f00:1]:80'],
  ['http://[::ffff:192.168.1.1]:8443/', '[::ffff:c0a8:101]:8443'],
  ['http://[fe80::1]/', '[fe80::1]:80'],
  ['http://192.168.1.1/', '192.168.1.1:80'],
  ['http://10.0.0.1:8000/', '10.0.0.1:8000'],
  ['http://169.254.169.254/', '169.254.169.254:80'],
  ['http://localhost:5173/', 'localhost:5173'],
  ['http://LOCALHOST.:5173/', 'localhost:5173'],
  ['http://app.localhost/', 'app.localhost:80'],
  ['http://intranet/', 'intranet:80'],
  ['http://intranet.:8080/', 'intranet:8080'],
  ['https://router.example.org/', 'router.example.org:443'],
  ['http://printer.local:631/', 'printer.local:631'],
  ['https://rebind.example.com./', 'rebind.example.com:443'],
  ['http://nas.home.arpa/', 'nas.home.arpa:80']
]

/** Public hosts: reading them still passes in full delegation (as before). */
const PUBLIC: readonly (readonly [string, string])[] = [
  ['https://news.example/', 'news.example'],
  ['https://www.news.example:8443/a', 'news.example'],
  ['http://8.8.8.8/', '8.8.8.8:80'],
  ['https://[2606:4700::1111]/', '[2606:4700::1111]:443']
]

describe('which keys are inside the network (one function for the judgment and the key)', () => {
  it('every spelling of an inner address is keyed as that address, and the key is inner; public keys are not', () => {
    for (const [url, key] of INNER) {
      // A name found inside is keyed by `innerAgentHostKeyOf`; an address-like host by its name key already.
      const made = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+\.?$/.test(new URL(url).hostname) && !new URL(url).hostname.endsWith('localhost') ? innerAgentHostKeyOf(url) : agentHostKeyOf(url)
      expect(made, url).toBe(key)
      expect(isInnerAgentHostKey(key), key).toBe(true)
    }
    for (const [url, key] of PUBLIC) {
      expect(agentHostKeyOf(url), url).toBe(key)
      expect(isInnerAgentHostKey(key), key).toBe(false)
    }
    // A public name's key never carries a port, so it can never equal the inner key of the same name.
    expect(agentHostKeyOf('https://shop.example/')).toBe('shop.example')
    expect(innerAgentHostKeyOf('https://shop.example/')).toBe('shop.example:443')
    for (const bad of ['', 'not a key', 'a b', null, 42]) expect(isInnerAgentHostKey(bad)).toBe(true)
  })

  it('the address book labels a site inner exactly when its key is', async () => {
    const book = new AgentAddressBook({ resolve: async (hostname) => [{ address: RESOLVES[hostname] ?? '93.184.216.34', family: 4 }] })
    for (const [url, key] of INNER) await expect(book.siteOf(null, url), url).resolves.toEqual({ ok: true, key, inner: true })
    for (const [url, key] of PUBLIC) await expect(book.siteOf(null, url), url).resolves.toEqual({ ok: true, key, inner: false })
  })
})

describe('full delegation asks the person before the AI goes inside the network (owner decision 2026-12-11)', () => {
  for (const [url, key] of INNER) {
    it(`browserNavigate to ${url}: asked (key ${key}); refused -> not moved; allowed -> moved and remembered as the person's`, async () => {
      const refused = fixture(delegated)
      const no = await answered(refused, 'browserNavigate', { tabId: 'a1', url }, 'deny')
      expect(no.asked).toEqual([expect.objectContaining({ site: key, level: 'read', inside: true })])
      expect(no.reasons).toEqual(['site-consent'])
      expect(no.result).toMatchObject({ needsConsent: true, site: key })
      expect(refused.calls).toEqual([])
      expect(refused.hosts.has(key)).toBe(false)

      const allowed = fixture(delegated)
      const yes = await answered(allowed, 'browserNavigate', { tabId: 'a1', url }, 'allow')
      expect(yes.asked).toHaveLength(1)
      expect(yes.result).toMatchObject({ ok: true })
      expect(allowed.stored.list).toContainEqual(expect.objectContaining({ domain: key, asked: true }))
      // Once the person allowed it, the next visit does not ask again.
      expect((await answered(allowed, 'browserNavigate', { tabId: 'a1', url }, 'deny')).asked).toEqual([])
    })
  }

  for (const [url, key] of PUBLIC) {
    it(`browserNavigate to the public ${url}: no card, as before`, async () => {
      const f = fixture(delegated)
      const result = await answered(f, 'browserNavigate', { tabId: 'a1', url }, 'deny')
      expect(result.asked).toEqual([])
      expect(result.result).toMatchObject({ ok: true })
      expect(f.stored.list.find((entry) => entry.domain === key)).not.toHaveProperty('asked')
    })
  }

  it('DNS rebinding: a public site passed automatically, then its name answers from inside - asked, and the public consent does not cover it', async () => {
    const f = fixture({ ...delegated, stored: [] })
    // Reading the public site passes on its own in full delegation.
    expect((await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://cdn.example/' }, 'deny')).asked).toEqual([])
    expect(f.hosts.has('cdn.example')).toBe(true)
    // The resolver still says public, but Chromium connected inside (the main frame's response reports 127.0.0.1).
    f.served.set('cdn.example', '127.0.0.1')
    const rebound = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://cdn.example/admin' }, 'deny')
    expect(rebound.asked).toEqual([expect.objectContaining({ site: 'cdn.example:443', inside: true })])
    expect(rebound.result).toMatchObject({ needsConsent: true, site: 'cdn.example:443' })
    expect(rebound.result['text']).toBeUndefined()
    expect(f.hosts.has('cdn.example:443')).toBe(false)
  })

  it('a WebSocket or a sub-resource answered from an inner address asks for that host before the page is read', async () => {
    const f = fixture(delegated)
    f.addresses.note(1, 'ws://127.0.0.1:9000/socket', undefined, false)
    f.addresses.note(1, 'http://10.0.0.7/api', '10.0.0.7', false)
    const read = await answered(f, 'browserSnapshot', { tabId: 'a1' }, 'deny')
    expect(read.asked).toEqual([expect.objectContaining({ site: '127.0.0.1:9000', inside: true })])
    expect(read.result).toMatchObject({ needsConsent: true, innerAddress: true })
    expect(f.calls).toEqual(['snapshot'])
    expect(read.result['text']).toBeUndefined()
  })

  it('a press that navigates the page, or a frame in it, inside the network is asked before it is requested; refused -> blocked', async () => {
    const f = fixture(delegated)
    f.press.navigate = 'http://192.168.1.1/admin'
    f.press.frame = 'http://localhost:8080/frame'
    const pressed = await answered(f, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'deny')
    expect(pressed.asked.map((input) => input['site'])).toEqual(['192.168.1.1:80', 'localhost:8080'])
    expect(pressed.result).toMatchObject({ ok: true, blocked: ['http://192.168.1.1/admin', 'http://localhost:8080/frame'] })
    // A public frame and a public navigation still pass on their own.
    const g = fixture(delegated)
    g.press.navigate = 'https://news.example/next'
    g.press.frame = 'https://ads.example/frame'
    expect((await answered(g, 'browserClick', { tabId: 'a1', ref: 'e1' }, 'deny')).asked).toEqual([])
  })
})

describe("openUrl makes the AI's tab: an address inside the network is the same entry as browserNavigate", () => {
  for (const newTab of [true, false]) {
    it(`newTab ${newTab}: full delegation asks before the window is told to open it; refused -> nothing opened`, async () => {
      const f = fixture(delegated)
      const no = await answered(f, 'openUrl', { url: 'http://192.168.1.1/setup?x=1', newTab }, 'deny')
      expect(no.asked).toEqual([expect.objectContaining({ site: '192.168.1.1:80', inside: true, url: 'http://192.168.1.1/setup' })])
      expect(no.result).toMatchObject({ opened: false, needsConsent: true, site: '192.168.1.1:80' })
      expect(f.opened).toEqual([])
      const yes = await answered(f, 'openUrl', { url: 'http://192.168.1.1/setup', newTab }, 'allow')
      expect(yes.result).toMatchObject({ opened: true })
      expect(f.opened).toEqual(['http://192.168.1.1/setup'])
      expect(f.hosts.has('192.168.1.1:80')).toBe(true)
    })
  }

  it('a public site opens unasked (owner decision 2026-10-15); a name that does not resolve is not opened', async () => {
    const f = fixture(delegated)
    expect((await answered(f, 'openUrl', { url: 'https://news.example/' }, 'deny')).asked).toEqual([])
    expect(f.opened).toEqual(['https://news.example/'])
    const missing = await answered(f, 'openUrl', { url: 'https://nowhere.example/' }, 'deny')
    expect(missing.asked).toEqual([])
    expect(missing.result).toMatchObject({ opened: false, error: expect.stringContaining('could not be checked') })
    expect(f.opened).toEqual(['https://news.example/'])
  })

  it('a stop while the card is open: nothing is opened even if the card is then allowed', async () => {
    const f = fixture(delegated)
    const call = f.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: 'http://localhost:3000/' } }) as Promise<Record<string, unknown>>
    for (let round = 0; round < 3; round++) await tick()
    expect(f.broker.list()).toHaveLength(1)
    f.broker.bumpCancelEpoch('t1')
    f.broker.decide(f.broker.list()[0]!.id, { kind: 'allow' })
    expect(await call).toMatchObject({ opened: false })
    expect(f.opened).toEqual([])
  })
})

describe('no other way passes an inner consent on its own', () => {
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

  it("default, strict, a Teammate's table row for the tool, and full delegation with strict: the card is queued", async () => {
    const grants = new MemoryGrants()
    grants.rows.push({
      id: 'g1',
      roleKey: 'teammate:x',
      toolName: 'mcp__aios__browserNavigate',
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
    for (const options of [{}, { strict: true }, { role: true, grants }, { ...delegated, strict: true }, { ...delegated, role: true, grants }]) {
      const f = fixture(options)
      const result = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'http://192.168.1.1/' }, 'deny')
      expect(result.asked, JSON.stringify(Object.keys(options))).toEqual([expect.objectContaining({ site: '192.168.1.1:80', inside: true })])
      expect(f.calls).toEqual([])
    }
  })

  it("an allow that was not the person's own answer does not grant an inner key (a public key it does)", async () => {
    const f = fixture({ approve: async () => ({ allowed: true, by: 'default', message: '' }) })
    const inner = (await f.requests.handle({ sessionId: 's1', kind: 'browserNavigate', payload: { tabId: 'a1', url: 'http://192.168.1.1/' } })) as Record<string, unknown>
    expect(inner).toMatchObject({ needsConsent: true, site: '192.168.1.1:80' })
    expect(f.hosts.has('192.168.1.1:80')).toBe(false)
    expect(f.calls).toEqual([])
    await expect(f.requests.handle({ sessionId: 's1', kind: 'browserNavigate', payload: { tabId: 'a1', url: 'https://news.example/' } })).resolves.toMatchObject({ ok: true })
    expect(f.hosts.has('news.example')).toBe(true)
  })
})

describe('stored consents from before the decision', () => {
  it("an inner key without the person's mark is asked again (full delegation may have passed it); operate and public entries stay", async () => {
    const stored: AgentHostConsent[] = [
      { domain: 'shop.example', grantedAt: 1, operate: true },
      { domain: '192.168.1.1:80', grantedAt: 1 },
      { domain: 'router.example.org:443', grantedAt: 1 },
      { domain: 'localhost:3000', grantedAt: 1, operate: true },
      { domain: 'news.example', grantedAt: 1 }
    ]
    const f = fixture({ stored })
    expect(f.hosts.list().map((entry) => entry.domain)).toEqual(['shop.example', 'localhost:3000', 'news.example'])
    for (const [url, asks] of [
      ['http://192.168.1.1/', true],
      ['https://router.example.org/', true],
      ['http://localhost:3000/', false],
      ['https://news.example/', false]
    ] as const) {
      expect((await answered(f, 'browserNavigate', { tabId: 'a1', url }, 'allow')).asked.length, url).toBe(asks ? 1 : 0)
    }
    // What the person allowed now carries the mark, and taking back operating keeps it.
    expect(f.stored.list).toContainEqual({ domain: '192.168.1.1:80', grantedAt: expect.any(Number), asked: true })
    f.hosts.revoke('localhost:3000', 'operate')
    expect(f.hosts.has('localhost:3000')).toBe(true)
    expect(f.hosts.has('localhost:3000', 'operate')).toBe(false)
  })

  it('TODO 1413 (7) (R5): a consent to http: of an address is not one to https: (the default port is in the key); an old portless key is asked again', async () => {
    const f = fixture({ stored: [{ domain: 'shop.example', grantedAt: 1, operate: true }, { domain: '192.168.1.1:80', grantedAt: 1, asked: true }] })
    expect((await answered(f, 'browserNavigate', { tabId: 'a1', url: 'http://192.168.1.1/' }, 'deny')).asked).toEqual([])
    const secure = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://192.168.1.1/' }, 'deny')
    expect(secure.asked).toEqual([expect.objectContaining({ site: '192.168.1.1:443', inside: true })])
    // Stored before the port was written: it stood for both schemes, so it is in force for neither (even with the person's mark),
    // whether inner (an address, localhost, a single label) or a public address.
    const old = fixture({
      stored: [
        { domain: 'shop.example', grantedAt: 1, operate: true },
        { domain: '192.168.1.1', grantedAt: 1, asked: true },
        { domain: 'localhost', grantedAt: 1, operate: true },
        { domain: 'intranet', grantedAt: 1, asked: true },
        { domain: '[fe80::1]', grantedAt: 1, asked: true },
        { domain: '8.8.8.8', grantedAt: 1 },
        { domain: 'news.example', grantedAt: 1 }
      ]
    })
    expect(old.hosts.list().map((entry) => entry.domain)).toEqual(['shop.example', 'news.example'])
    for (const url of ['http://192.168.1.1/', 'https://192.168.1.1/']) {
      expect((await answered(old, 'browserNavigate', { tabId: 'a1', url }, 'deny')).asked, url).toHaveLength(1)
    }
  })

  it('the sanitizer keeps only a literal true mark', () => {
    const f = fixture({ stored: [{ domain: '10.0.0.1:80', grantedAt: 1, asked: 'yes' } as unknown as AgentHostConsent] })
    expect(f.hosts.has('10.0.0.1:80')).toBe(false)
  })
})

describe("the AI's session checks each request itself (security review: Chromium's own lookup, redirects, a page's sub-requests)", () => {
  it('a public page redirecting the main frame inside: the redirect target is refused before it is requested (nothing reached it, so nothing is asked)', async () => {
    const f = fixture(delegated)
    f.redirects.set('https://jump.example/go', 'http://localhost:8080/admin')
    const no = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://jump.example/go' }, 'deny')
    expect(f.hits).toEqual(['https://jump.example/go'])
    expect(no.asked).toEqual([])
    expect(no.result).toMatchObject({ ok: true, failed: true })
    // Going there on purpose is the gateway's own move: asked before it is requested (full delegation too); allowed -> it reaches.
    const direct = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'http://localhost:8080/admin' }, 'allow')
    expect(direct.asked).toEqual([expect.objectContaining({ site: 'localhost:8080', inside: true })])
    expect(f.hits).toEqual(['https://jump.example/go', 'http://localhost:8080/admin'])
    // TODO 1413 (4): the person's consent is for the AI's own move and the page at that address, not for a redirect another server
    // chose - the same redirect is still refused before it is requested.
    await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://jump.example/go' }, 'deny')
    expect(f.hits).toEqual(['https://jump.example/go', 'http://localhost:8080/admin', 'https://jump.example/go'])
  })

  it('a frame of a public page redirected inside: refused before the request; the page is read without asking (the frame brought nothing)', async () => {
    const f = fixture(delegated)
    f.frames.set('https://news.example/', ['https://ads.example/frame'])
    f.redirects.set('https://ads.example/frame', 'http://192.168.1.1/reboot')
    const read = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://news.example/' }, 'deny')
    expect(f.hits).toEqual(['https://news.example/', 'https://ads.example/frame'])
    expect(read.asked).toEqual([])
    expect(read.result).toMatchObject({ ok: true })
  })

  it("a name public for the gateway and for the session's own lookup, inside only for Chromium's: the response is withheld, the name is inside from then on", async () => {
    const f = fixture(delegated)
    // Lookups in turn: the gateway's check, the session gate's check, Chromium's connect.
    f.lookups.set('flip.example', ['93.184.216.34', '93.184.216.34', '10.0.0.9'])
    const first = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://flip.example/admin' }, 'deny')
    // The limit (7.6.10 13.1): the one request reached the inner host; its response did not reach the page or the AI.
    expect(f.hits).toEqual(['https://flip.example/admin'])
    expect(first.asked).toEqual([expect.objectContaining({ site: 'flip.example:443', inside: true })])
    expect(first.result).toMatchObject({ needsConsent: true, site: 'flip.example:443' })
    expect(first.result['text']).toBeUndefined()
    // The next move is asked before anything is requested, and any request of the session to that name is refused before it leaves.
    const again = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://flip.example/admin' }, 'deny')
    expect(again.asked).toEqual([expect.objectContaining({ site: 'flip.example:443', inside: true })])
    expect(await f.gate.beforeRequest({ contentsId: 2, url: 'https://flip.example/api?x=1' })).toBe(true)
    expect(f.hits).toEqual(['https://flip.example/admin'])
    // Allowed by the person: it goes through.
    await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://flip.example/admin' }, 'allow')
    expect(f.hits).toEqual(['https://flip.example/admin', 'https://flip.example/admin'])
  })

  it('the same rebinding in a stricter mode, for a role, or without delegation is asked too (no mode passes an inner key on its own)', async () => {
    // The public site is already allowed, so the only card left is the one for the inner key.
    const stored: AgentHostConsent[] = [
      { domain: 'shop.example', grantedAt: 1 },
      { domain: 'flip.example', grantedAt: 1 }
    ]
    for (const options of [{ ...delegated, strict: true }, { ...delegated, role: true }, {}]) {
      const f = fixture({ ...options, stored })
      f.lookups.set('flip.example', ['93.184.216.34', '93.184.216.34', '10.0.0.9'])
      const result = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://flip.example/' }, 'deny')
      expect(result.asked).toEqual([expect.objectContaining({ site: 'flip.example:443', inside: true })])
      expect(result.result).toMatchObject({ needsConsent: true, site: 'flip.example:443' })
      expect(f.hits).toEqual(['https://flip.example/'])
    }
  })

  const inner = [
    'http://127.0.0.1:9000/x',
    'http://0x7f.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:192.168.0.1]/',
    'http://localhost:3000/',
    'http://LOCALHOST.:3000/',
    'http://app.localhost/',
    'http://intranet/',
    'ws://127.0.0.1:9000/socket',
    'wss://localhost/socket',
    'http://user:pw@192.168.1.1/'
  ]
  for (const url of inner) {
    it(`a request of the session to ${url} without the person's consent is refused before it leaves`, async () => {
      const f = fixture(delegated)
      expect(await f.gate.beforeRequest({ contentsId: 1, url })).toBe(true)
    })
  }

  it("the person's consent for the exact key lets the request out; a public request and other schemes pass", async () => {
    const f = fixture({ ...delegated, stored: [{ domain: '127.0.0.1:9000', grantedAt: 1, asked: true }] })
    const own = { initiatorOrigin: 'http://127.0.0.1:9000' }
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/x', ...own })).toBe(false)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'ws://127.0.0.1:9000/socket', ...own })).toBe(false)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/', requestId: 1, mainFrame: true })).toBe(false)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9001/x' })).toBe(true)
    for (const url of ['https://news.example/', 'http://8.8.8.8/', 'data:text/plain,x', 'blob:https://news.example/1', 'chrome-extension://x/y']) {
      expect(await f.gate.beforeRequest({ contentsId: 1, url }), url).toBe(false)
    }
    // An entry from before the decision without the person's mark does not count.
    const g = fixture({ ...delegated, stored: [{ domain: '127.0.0.1:9000', grantedAt: 1 }] })
    expect(await g.gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/x', ...own })).toBe(true)
  })

  it('a WebSocket to a name is resolved before its handshake (it reports no address): inside or unresolvable -> refused, not counted', async () => {
    const f = fixture(delegated)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'wss://router.example.org/socket' })).toBe(true)
    expect(f.addresses.isKnownInnerHost('router.example.org')).toBe(true)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'wss://nowhere.example/socket' })).toBe(true)
    expect(f.addresses.innerHosts(1)).toEqual({ keys: [], unknown: false })
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'wss://news.example/socket' })).toBe(false)
  })

  it('a response from an inner address is cancelled at its headers unless the person consented; public or absent addresses pass', async () => {
    const f = fixture(delegated)
    expect(f.gate.atHeaders({ contentsId: 1, url: 'https://cdn.example/a.js', ip: '10.0.0.5', mainFrame: false })).toBe(true)
    expect(f.addresses.isKnownInnerHost('cdn.example')).toBe(true)
    expect(f.addresses.innerHosts(1).keys).toContain('cdn.example:443')
    expect(f.gate.atHeaders({ contentsId: 1, url: 'https://cdn.example/a.js', ip: '[::1]', mainFrame: false })).toBe(true)
    expect(f.gate.atHeaders({ contentsId: 1, url: 'https://news.example/', ip: '93.184.216.34', mainFrame: true })).toBe(false)
    expect(f.gate.atHeaders({ contentsId: 1, url: 'wss://news.example/socket', ip: undefined, mainFrame: false })).toBe(false)
    f.hosts.grant('cdn.example:443')
    // TODO 1413 (4): a consent counts at the headers only for a request the gate let out on it (the page at that address itself).
    expect(f.gate.atHeaders({ contentsId: 1, url: 'https://cdn.example/a.js', ip: '10.0.0.5', mainFrame: false })).toBe(true)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'https://cdn.example/a.js', initiatorOrigin: 'https://cdn.example' })).toBe(false)
    expect(f.gate.atHeaders({ contentsId: 1, url: 'https://cdn.example/a.js', ip: '10.0.0.5', mainFrame: false })).toBe(false)
  })

  it('second review [HIGH]: a name never seen before is resolved before its request; an inner answer refuses it (any request type)', async () => {
    const f = fixture(delegated)
    f.frames.set('https://news.example/', ['https://printer.local:631/status'])
    const read = await answered(f, 'browserNavigate', { tabId: 'a1', url: 'https://news.example/' }, 'deny')
    expect(f.hits).toEqual(['https://news.example/'])
    expect(read.asked).toEqual([])
    // A plain sub-resource or fetch of a first-seen name: the same, and the name is inside from then on.
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'https://nas.home.arpa/api' })).toBe(true)
    expect(f.addresses.isKnownInnerHost('nas.home.arpa')).toBe(true)
    expect(f.addresses.innerHosts(1).keys).toEqual([])
    // The session's own lookup answers inside for the main frame although the gateway's said public: refused before it is requested.
    const g = fixture(delegated)
    g.lookups.set('flip.example', ['93.184.216.34', '10.0.0.9'])
    const moved = await answered(g, 'browserNavigate', { tabId: 'a1', url: 'https://flip.example/' }, 'deny')
    expect(g.hits).toEqual([])
    expect(moved.asked).toEqual([expect.objectContaining({ site: 'flip.example:443', inside: true })])
  })

  it('second review [HIGH]: a name that cannot be resolved now is refused but not asked about; public answers are reused, lookups shared', async () => {
    const resolved: string[] = []
    let now = 1_000
    const book = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
    const gate = new AgentRequestGate({
      book,
      allowed: () => false,
      now: () => now,
      resolve: async (hostname) => {
        resolved.push(hostname)
        if (hostname === 'nowhere.example') throw new Error('ENOTFOUND')
        return [{ address: '93.184.216.34', family: 4 }]
      }
    })
    expect(await gate.beforeRequest({ contentsId: 1, url: 'https://nowhere.example/' })).toBe(true)
    expect(book.innerHosts(1).keys).toEqual([])
    // 100 requests of a page to 5 names at once: 5 lookups.
    const burst = Array.from({ length: 100 }, (_, at) => gate.beforeRequest({ contentsId: 1, url: `https://h${at % 5}.example/r${at}` }))
    expect(await Promise.all(burst)).toEqual(Array.from({ length: 100 }, () => false))
    expect(resolved.filter((name) => name !== 'nowhere.example').sort()).toEqual(['h0.example', 'h1.example', 'h2.example', 'h3.example', 'h4.example'])
    await gate.beforeRequest({ contentsId: 1, url: 'https://h0.example/again' })
    expect(resolved).toHaveLength(6)
    now += PUBLIC_ANSWER_MS + 1
    await gate.beforeRequest({ contentsId: 1, url: 'https://h0.example/later' })
    expect(resolved).toHaveLength(7)
  })

  it('second review [MEDIUM]: user info does not change the host the gate judges or the key it asks about', async () => {
    const f = fixture({ ...delegated, stored: [] })
    f.addresses.noteInnerHost('inner.example')
    for (const url of ['http://a@inner.example:8080/', 'http://a:b@inner.example:8080/x', 'https://x@router.example.org/', 'http://u@192.168.1.1/']) {
      expect(await f.gate.beforeRequest({ contentsId: 1, url }), url).toBe(true)
    }
    f.hosts.grant('inner.example:8080')
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'http://a@inner.example:8080/', initiatorOrigin: 'http://inner.example:8080' })).toBe(false)
    // An inner response of such a URL is cancelled and keyed the same way.
    expect(f.gate.atHeaders({ contentsId: 1, url: 'http://a@cdn.example:81/', ip: '10.0.0.5', mainFrame: false })).toBe(true)
    expect(f.addresses.isKnownInnerHost('cdn.example')).toBe(true)
    // With the person's consent for that key, the user info does not stand in the way either.
    f.hosts.grant('cdn.example:81')
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'http://a@cdn.example:81/', initiatorOrigin: 'http://cdn.example:81' })).toBe(false)
    expect(f.gate.atHeaders({ contentsId: 1, url: 'http://a@cdn.example:81/', ip: '10.0.0.5', mainFrame: false })).toBe(false)
  })

  it('review of bundle E [2]: probing local ports or a service worker probing inside counts nothing; only a response that reached an inner host is counted', async () => {
    const f = fixture(delegated)
    for (let port = 5000; port < 5100; port++) expect(await f.gate.beforeRequest({ contentsId: 1, url: `http://127.0.0.1:${port}/` })).toBe(true)
    for (let at = 0; at < 80; at++) expect(await f.gate.beforeRequest({ contentsId: null, url: `http://10.0.0.${at}/` })).toBe(true)
    expect(f.addresses.innerHosts(1)).toEqual({ keys: [], unknown: false })
    expect(f.addresses.innerHosts(2)).toEqual({ keys: [], unknown: false })
    // The page reads without a card.
    const read = await answered(f, 'browserSnapshot', { tabId: 'a1' }, 'deny')
    expect(read.asked).toEqual([])
    expect(read.result).toMatchObject({ text: 'button "Go"' })
    expect(read.result['needsConsent']).toBeUndefined()
  })

  it("security review of the review fix: for a service worker, only cancelled inner responses stop counting after a while; what reached it or cannot be checked stays", async () => {
    let now = 1_000
    const book = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }], now: () => now })
    const gate = new AgentRequestGate({ book, allowed: (key) => key === 'ok.example:443', resolve: async () => [{ address: '93.184.216.34', family: 4 }], now: () => now })
    // A worker's request reached an inner host and its response was cancelled at its headers.
    expect(gate.atHeaders({ contentsId: null, url: 'https://cdn.example/sw.js', ip: '10.0.0.5', mainFrame: false })).toBe(true)
    // A worker's response from an inner host the person allowed reached the worker (a request of that site's own worker).
    expect(await gate.beforeRequest({ contentsId: null, url: 'https://ok.example/feed', initiatorOrigin: 'https://ok.example' })).toBe(false)
    expect(gate.atHeaders({ contentsId: null, url: 'https://ok.example/feed', ip: '10.0.0.7', mainFrame: false })).toBe(false)
    book.note(null, 'https://ok.example/feed', '10.0.0.7', false)
    expect(book.innerHosts(1)).toEqual({ keys: expect.arrayContaining(['cdn.example:443', 'ok.example:443']), unknown: false })
    now += UNATTRIBUTED_INNER_MS - 1
    expect(gate.atHeaders({ contentsId: null, url: 'https://cdn2.example/sw.js', ip: '10.0.0.6', mainFrame: false })).toBe(true)
    expect(book.innerHosts(1).keys).toHaveLength(3)
    // A worker's WebSocket to a name: its address cannot be checked (the connection may stay open).
    book.note(null, 'wss://live.example/socket', undefined, false)
    expect(book.innerHosts(1).unknown).toBe(true)
    // Later ones do not extend the while; after it only the cancelled keys are gone.
    now += 2
    expect(book.innerHosts(1)).toEqual({ keys: ['ok.example:443'], unknown: true })
    now += 24 * 60 * 60_000
    expect(book.innerHosts(1)).toEqual({ keys: ['ok.example:443'], unknown: true })
    // Nothing turns to the passing side once the cancelled keys are forgotten: the names stay inside for the launch, so their
    // requests are refused before they leave and the gateway keys them as inner.
    expect(await gate.beforeRequest({ contentsId: 1, url: 'https://cdn.example/sw.js' })).toBe(true)
    expect(await gate.beforeRequest({ contentsId: 1, url: 'wss://cdn2.example/x' })).toBe(true)
    expect(await book.siteOf(1, 'https://cdn.example/page')).toEqual({ ok: true, key: 'cdn.example:443', inner: true })
  })

  it('review of bundle E [3]: lookups run at most 3 at a time; a full queue or a long wait refuses; a hung lookup times out; a page has a name limit', async () => {
    const timers: { fn: () => void; ms: number; done: boolean }[] = []
    let running = 0
    let most = 0
    const gate = new AgentRequestGate({
      book: new AgentAddressBook({ resolve: async () => [] }),
      allowed: () => false,
      setTimer: (fn, ms) => {
        const timer = { fn, ms, done: false }
        timers.push(timer)
        return timer
      },
      clearTimer: (handle) => void ((handle as { done: boolean }).done = true),
      // Every lookup hangs (a resolver that never answers).
      resolve: () =>
        new Promise(() => {
          running += 1
          most = Math.max(most, running)
        })
    })
    const fire = (ms: number): void => {
      for (const timer of timers.filter((item) => !item.done && item.ms === ms)) {
        timer.done = true
        timer.fn()
      }
    }
    // 500 different names at once: 3 lookups run, 64 wait, the rest are refused at once.
    const calls = Array.from({ length: 500 }, (_, at) => gate.beforeRequest({ contentsId: at % 2 === 0 ? 1 : 2, url: `https://n${at}.example/` }))
    await tick()
    expect(most).toBe(MAX_LOOKUPS)
    expect(timers.filter((timer) => timer.ms === QUEUE_WAIT_MS)).toHaveLength(MAX_QUEUED_LOOKUPS)
    // The waiting ones give up after their wait; the running ones time out.
    fire(QUEUE_WAIT_MS)
    fire(LOOKUP_TIMEOUT_MS)
    const results = await Promise.all(calls)
    expect(results.every((refused) => refused)).toBe(true)
    expect(most).toBe(MAX_LOOKUPS)
    // A page may look up only so many names.
    const quick = new AgentRequestGate({
      book: new AgentAddressBook({ resolve: async () => [] }),
      allowed: () => false,
      resolve: async () => [{ address: '93.184.216.34', family: 4 }]
    })
    for (let at = 0; at < MAX_NAMES_PER_PAGE; at++) expect(await quick.beforeRequest({ contentsId: 9, url: `https://p${at}.example/` })).toBe(false)
    expect(await quick.beforeRequest({ contentsId: 9, url: 'https://one-more.example/' })).toBe(true)
    expect(await quick.beforeRequest({ contentsId: 9, url: 'https://p0.example/again' })).toBe(false)
    quick.forget(9)
    expect(await quick.beforeRequest({ contentsId: 9, url: 'https://one-more.example/' })).toBe(false)
  })

  it('review of bundle E [4]: refusals are logged once per host and stage a minute, with the host only', async () => {
    let now = 1_000
    const lines: unknown[] = []
    const gate = new AgentRequestGate({
      book: new AgentAddressBook({ resolve: async () => [] }),
      allowed: () => false,
      now: () => now,
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      logRefusal: (entry) => void lines.push(entry)
    })
    for (let at = 0; at < 50; at++) await gate.beforeRequest({ contentsId: 1, url: `http://127.0.0.1:9000/secret?token=${at}` })
    expect(lines).toEqual([{ host: '127.0.0.1', stage: 'request', reason: 'inside', more: 0 }])
    now += REFUSAL_LOG_MS
    await gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/x' })
    expect(lines).toHaveLength(2)
    expect(lines[1]).toEqual({ host: '127.0.0.1', stage: 'request', reason: 'inside', more: 49 })
    expect(JSON.stringify(lines)).not.toContain('token')
  })

  it('review of bundle E [4]: the consent list is read once and kept; a grant or a revoke takes effect on the next request', async () => {
    let reads = 0
    let stored: AgentHostConsent[] = []
    const hosts = new AgentHostConsents({
      read: () => {
        reads += 1
        return stored
      },
      write: (list) => void (stored = [...list]),
      cache: true
    })
    const gate = new AgentRequestGate({ book: new AgentAddressBook({ resolve: async () => [] }), allowed: (key) => hosts.has(key, 'read'), resolve: async () => [] })
    for (let at = 0; at < 20; at++) expect(await gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/' })).toBe(true)
    expect(reads).toBe(1)
    hosts.grant('127.0.0.1:9000')
    expect(await gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/', initiatorOrigin: 'http://127.0.0.1:9000' })).toBe(false)
    hosts.revoke('127.0.0.1:9000')
    expect(await gate.beforeRequest({ contentsId: 1, url: 'http://127.0.0.1:9000/' })).toBe(true)
    expect(reads).toBeLessThanOrEqual(3)
  })

  it('review of bundle E [5]: a network URL whose host cannot be read is refused; other schemes reach no host and pass', async () => {
    const f = fixture(delegated)
    for (const url of ['http://localhost../', 'http://127.0.0.1../', 'ws://intranet..:8080/']) {
      expect(await f.gate.beforeRequest({ contentsId: 1, url }), url).toBe(true)
    }
    for (const url of ['data:text/plain,x', 'blob:https://news.example/1', 'about:blank']) expect(await f.gate.beforeRequest({ contentsId: 1, url }), url).toBe(false)
  })

  it('a name found inside is inside on every port and scheme; the consent is still per exact key', async () => {
    const f = fixture({ ...delegated, stored: [{ domain: 'cdn.example:443', grantedAt: 1, asked: true }] })
    const own = { initiatorOrigin: 'https://cdn.example' }
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'https://cdn.example/a.js', ...own })).toBe(false)
    expect(f.gate.atHeaders({ contentsId: 1, url: 'https://cdn.example/a.js', ip: '10.0.0.5', mainFrame: false })).toBe(false)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'https://cdn.example/b.js', ...own })).toBe(false)
    expect(await f.gate.beforeRequest({ contentsId: 1, url: 'wss://cdn.example/socket', ...own })).toBe(false)
    for (const url of ['http://cdn.example/', 'http://cdn.example:8080/', 'ws://cdn.example/s', 'wss://cdn.example:9443/s', 'https://CDN.example.:8443/']) {
      expect(await f.gate.beforeRequest({ contentsId: 1, url }), url).toBe(true)
    }
  })

  it('second review [MEDIUM]: made-up names cannot push a known inner name out; too many under one domain make the domain inside; a full memory makes every name inside', () => {
    const book = new AgentAddressBook({ resolve: async () => [] })
    book.noteInnerHost('router.example.org')
    for (let at = 0; at < MAX_AGENT_INNER_NAMES_PER_DOMAIN + 5; at++) book.noteInnerHost(`n${at}.attacker.example`)
    expect(book.isKnownInnerHost('router.example.org')).toBe(true)
    expect(book.isKnownInnerHost('never-seen.attacker.example')).toBe(true)
    expect(book.isKnownInnerHost('news.example')).toBe(false)
    for (let at = 0; at < MAX_AGENT_INNER_NAMES; at++) book.noteInnerHost(`x.d${at}.example`)
    expect(book.isKnownInnerHost('router.example.org')).toBe(true)
    expect(book.isKnownInnerHost('news.example')).toBe(true)
  })
})
