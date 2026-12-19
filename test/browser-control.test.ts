/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10): browser control on the AI's own tabs - the site consent and its key, the debugger allowlist,
 * the snapshot that never returns a password, the host's AI tabs (own session, shown-only, the AI's input mark, navigation through the
 * one check) and the gateway flow (no window, a person's tab, consent asked once, a redirect to a site without consent, the touched note).
 * Neither the model nor Electron is used.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { AgentHostConsents, agentCookieUrlOf, agentHostKeyOf, agentSiteForgetPlan, isPlainHttp } from '../src/main/web/agent-hosts.js'
import { MAX_AGENT_HOSTS, sanitizeAgentHostConsents, type AgentHostConsent } from '../src/shared/agent-browser.js'
import { WEB_AGENT_HOSTS } from '../src/common/settings-keys.js'
import {
  AGENT_CDP_METHODS,
  AgentCdp,
  AgentCdpError,
  readAgentSnapshot,
  summarizeAxTree,
  type AxNodeLike,
  type DebuggerLike
} from '../src/main/web/agent-snapshot.js'
import { agentTabsOf, pickAgentTab, type AgentTab } from '../src/main/web/agent-tabs.js'
import { AGENT_INPUT_GRACE_MS, WebViewHost, type NavigationHistoryLike, type WebViewLike } from '../src/main/web/host.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'
import {
  BROWSER_NO_WINDOW_MESSAGE,
  BROWSER_PAGE_UNKNOWN_MESSAGE,
  agentHostConsentSummary,
  listedAgentTab,
  runBrowserTool,
  type BrowserToolDeps,
  type GatewayAgentBrowser
} from '../src/main/session/gateway-browser.js'
import type { Thread, ViewerCommand } from '../src/shared/thread.js'
import { GatewayRequests, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import type { WebTab } from '../src/shared/web-tabs.js'

// ---------------------------------------------------------------------------
// The site consent
// ---------------------------------------------------------------------------

describe('the key of a site consent (registrable domain; an address keeps host and port)', () => {
  it('merges the hosts of one registrable domain and keeps private suffixes apart', () => {
    expect(agentHostKeyOf('https://mail.google.com/mail/u/0/')).toBe('google.com')
    expect(agentHostKeyOf('https://accounts.google.com/signin')).toBe('google.com')
    expect(agentHostKeyOf('http://www.example.co.uk/a')).toBe('example.co.uk')
    expect(agentHostKeyOf('https://foo.github.io/')).toBe('foo.github.io')
    expect(agentHostKeyOf('https://bar.github.io/')).toBe('bar.github.io')
  })

  it('a private address, localhost or an intranet name is its own key with the port (a public consent never covers it)', () => {
    expect(agentHostKeyOf('http://192.168.1.10:8080/admin')).toBe('192.168.1.10:8080')
    expect(agentHostKeyOf('http://10.0.0.1/')).toBe('10.0.0.1:80')
    // TODO 1413 (7) (R5): the scheme's default port is part of the key, so http: and https: of one address are two consents.
    expect(agentHostKeyOf('https://10.0.0.1/')).toBe('10.0.0.1:443')
    expect(agentHostKeyOf('http://10.0.0.1:443/')).toBe('10.0.0.1:443')
    expect(agentHostKeyOf('http://localhost:3000/')).toBe('localhost:3000')
    expect(agentHostKeyOf('http://[::1]:8080/')).toBe('[::1]:8080')
    expect(agentHostKeyOf('http://intranet/wiki')).toBe('intranet:80')
    expect(agentHostKeyOf('http://app.localhost/')).toBe('app.localhost:80')
  })

  it('anything the Web view would not show has no key: file:, data:, aios-local:, credentials', () => {
    for (const url of ['file:///etc/passwd', 'data:text/html,<b>x</b>', 'aios-local://abcd/plot.html', 'https://user:pw@example.com/', 'javascript:alert(1)', 42, null]) {
      expect([url, agentHostKeyOf(url)]).toEqual([url, null])
    }
  })

  it('tells plain http apart (the card says it is not encrypted)', () => {
    expect(isPlainHttp('http://example.com/')).toBe(true)
    expect(isPlainHttp('https://example.com/')).toBe(false)
    expect(agentHostConsentSummary('example.com', true)).toContain('not encrypted')
    expect(agentHostConsentSummary('example.com', false)).not.toContain('not encrypted')
  })
})

describe('the remembered sites (web.agentHosts)', () => {
  it('is owned by main, defaults to empty and drops malformed entries', () => {
    expect(WEB_AGENT_HOSTS.owner).toBe('main')
    expect(WEB_AGENT_HOSTS.parse(null)).toEqual([])
    expect(
      sanitizeAgentHostConsents([
        { domain: 'example.com', grantedAt: 1 },
        { domain: 'Bad Host', grantedAt: 1 },
        { domain: 'x.test', grantedAt: 'no' },
        { domain: 'example.com', grantedAt: 2 },
        'junk'
      ])
    ).toEqual([{ domain: 'example.com', grantedAt: 2 }])
  })

  it('grant / has / revoke; the oldest goes past the limit', () => {
    let stored: readonly AgentHostConsent[] = []
    const consents = new AgentHostConsents({ read: () => stored, write: (list) => (stored = list), now: () => 7 })
    expect(consents.has('example.com')).toBe(false)
    consents.grant('example.com')
    expect(consents.has('example.com')).toBe(true)
    expect(consents.has(null)).toBe(false)
    expect(consents.revoke('nope.test')).toEqual([{ domain: 'example.com', grantedAt: 7 }])
    expect(consents.revoke('example.com')).toEqual([])
    expect(consents.has('example.com')).toBe(false)
    for (let i = 0; i < MAX_AGENT_HOSTS + 5; i += 1) consents.grant(`s${i}.test`)
    expect(stored).toHaveLength(MAX_AGENT_HOSTS)
    expect(consents.has('s0.test')).toBe(false)
    expect(consents.has(`s${MAX_AGENT_HOSTS + 4}.test`)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// The debugger allowlist and the snapshot
// ---------------------------------------------------------------------------

class FakeDebugger implements DebuggerLike {
  attached = true
  sent: { method: string; params?: Record<string, unknown> }[] = []
  constructor(private readonly answer: (method: string, params?: Record<string, unknown>) => unknown) {}
  isAttached(): boolean {
    return this.attached
  }
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, ...(params === undefined ? {} : { params }) })
    return Promise.resolve(this.answer(method, params))
  }
}

describe('AgentCdp: a fixed allowlist of methods', () => {
  it('no navigation, no free JS, no network / storage / target in the list (stage 2 input and interception are fixed, see browser-operate)', () => {
    for (const method of AGENT_CDP_METHODS) {
      expect(method).toMatch(/^(Accessibility|DOM|Page|Input|Fetch|Runtime)\./)
    }
    for (const forbidden of [
      'Page.navigate',
      'Page.reload',
      'Runtime.evaluate',
      'Runtime.enable',
      'Runtime.compileScript',
      'Network.getCookies',
      'Network.enable',
      'Storage.getCookies',
      'Emulation.setUserAgentOverride',
      'Browser.close',
      'Target.createTarget',
      'Target.setAutoAttach',
      'Fetch.fulfillRequest',
      'Fetch.continueWithAuth',
      'Page.addScriptToEvaluateOnNewDocument',
      'DOM.setAttributeValue',
      'DOM.setFileInputFiles',
      'DOM.getOuterHTML'
    ]) {
      expect(AGENT_CDP_METHODS.has(forbidden)).toBe(false)
    }
  })

  it('refuses anything outside the list, and a document read that would pierce into the password field', async () => {
    const target = new FakeDebugger(() => ({}))
    const cdp = new AgentCdp(target)
    await expect(cdp.send('Page.navigate', { url: 'file:///etc/passwd' })).rejects.toMatchObject({ reason: 'not-allowed' })
    await expect(cdp.send('Runtime.evaluate', { expression: '1' })).rejects.toMatchObject({ reason: 'not-allowed' })
    await expect(cdp.send('DOM.getDocument', { depth: -1, pierce: true })).rejects.toMatchObject({ reason: 'not-allowed' })
    await expect(cdp.send('DOM.getDocument', { depth: 0, pierce: true })).rejects.toMatchObject({ reason: 'not-allowed' })
    await expect(cdp.send('DOM.describeNode', { nodeId: 1, depth: -1 })).rejects.toMatchObject({ reason: 'not-allowed' })
    expect(target.sent).toEqual([])
    await cdp.send('DOM.getDocument', { depth: 0 })
    expect(target.sent).toEqual([{ method: 'DOM.getDocument', params: { depth: 0 } }])
  })

  it('a detached debugger and a page that never answers are refusals, not hangs', async () => {
    const detached = new FakeDebugger(() => ({}))
    detached.attached = false
    await expect(new AgentCdp(detached).send('Accessibility.getFullAXTree')).rejects.toMatchObject({ reason: 'detached' })
    const silent: DebuggerLike = { isAttached: () => true, sendCommand: () => new Promise(() => undefined) }
    let fire: (() => void) | null = null
    const cdp = new AgentCdp(silent, 10, (fn) => {
      fire = fn
      return 1
    }, () => undefined)
    const pending = cdp.send('Accessibility.getFullAXTree')
    fire!()
    await expect(pending).rejects.toBeInstanceOf(AgentCdpError)
    await expect(pending).rejects.toMatchObject({ reason: 'timeout' })
  })
})

const SECRET = 'hunter2-SECRET'

/** A small page: a heading, a link, a search box with a value, a password field (masked) and a "shown" password field. */
function pageTree(): AxNodeLike[] {
  return [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Sign in' }, childIds: ['2', '3', '4', '5', '6', '7', '8'] },
    { nodeId: '2', parentId: '1', role: { value: 'heading' }, name: { value: 'Welcome' }, properties: [{ name: 'level', value: { value: 1 } }], childIds: ['2t'] },
    { nodeId: '2t', parentId: '2', role: { value: 'StaticText' }, name: { value: 'Welcome' } },
    { nodeId: '3', parentId: '1', role: { value: 'link' }, name: { value: 'Help' } },
    { nodeId: '4', parentId: '1', role: { value: 'searchbox' }, name: { value: 'Search' }, value: { value: 'invoices' } },
    // A password field: the tree masks the value as bullets (spike 45 (b)).
    { nodeId: '5', parentId: '1', role: { value: 'textbox' }, name: { value: 'Password' }, value: { value: '•'.repeat(14) }, backendDOMNodeId: 50 },
    // The page switched a field to type=text ("show password"): the value is in clear. Found by the DOM query (autocomplete), not by its name.
    { nodeId: '6', parentId: '1', role: { value: 'textbox' }, name: { value: 'Code' }, value: { value: SECRET }, backendDOMNodeId: 60, childIds: ['6t'] },
    { nodeId: '6t', parentId: '6', role: { value: 'StaticText' }, name: { value: SECRET } },
    { nodeId: '7', parentId: '1', role: { value: 'StaticText' }, name: { value: 'Forgot it?' } },
    { nodeId: '8', parentId: '1', role: { value: 'button' }, name: { value: 'Sign in' }, properties: [{ name: 'disabled', value: { value: true } }] }
  ]
}

describe('the snapshot never returns a password', () => {
  it('interactive: one element per line; masked, queried and password-named fields are [protected] without value or length', () => {
    const summary = summarizeAxTree(pageTree(), { mode: 'interactive', protectedNodes: new Set([60]) })
    // Only elements with a DOM node get a ref (stage 2); the two password fields have one, the others in this tree do not.
    expect(summary.text.split('\n')).toEqual([
      'link "Help"',
      'searchbox "Search" = "invoices"',
      'textbox "Password" [protected] [e1]',
      'textbox "Code" [protected] [e2]',
      'button "Sign in" [disabled]'
    ])
    expect(summary.protectedFields).toBe(2)
    expect(summary.text).not.toContain(SECRET)
    expect(summary.text).not.toContain('•')
  })

  it('outline adds headings and text, indented under landmarks; a field subtree is never walked', () => {
    const summary = summarizeAxTree(pageTree(), { mode: 'outline', protectedNodes: new Set([60]) })
    expect(summary.text).toContain('heading 1 "Welcome"')
    expect(summary.text).toContain('text "Forgot it?"')
    // The heading's own text is not repeated, and the secret's text node below the field is never reached.
    expect(summary.text.match(/Welcome/g)).toHaveLength(1)
    expect(summary.text).not.toContain(SECRET)
  })

  it('a field named like a password is protected even if the page shows it as text and the DOM query missed it', () => {
    const nodes: AxNodeLike[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'] },
      { nodeId: '2', parentId: '1', role: { value: 'textbox' }, name: { value: 'パスワード' }, value: { value: SECRET } },
      { nodeId: '3', parentId: '1', role: { value: 'textbox' }, name: { value: 'PIN' }, value: { value: '1234' } }
    ]
    const text = summarizeAxTree(nodes, { mode: 'interactive', protectedNodes: new Set() }).text
    expect(text).toBe('textbox "パスワード" [protected]\ntextbox "PIN" [protected]')
  })

  it('stops at the byte limit and says so', () => {
    const many: AxNodeLike[] = [{ nodeId: 'r', role: { value: 'RootWebArea' }, childIds: [] }]
    for (let i = 0; i < 200; i += 1) {
      ;(many[0]!.childIds as string[]).push(`l${i}`)
      many.push({ nodeId: `l${i}`, parentId: 'r', role: { value: 'link' }, name: { value: `Link number ${i}` } })
    }
    const summary = summarizeAxTree(many, { mode: 'interactive', protectedNodes: new Set(), maxBytes: 500 })
    expect(summary.clipped).toBe(true)
    expect(Buffer.byteLength(summary.text)).toBeLessThanOrEqual(500)
  })

  it('end to end over a fake debugger: the protected query, then the tree; the secret is nowhere in the outcome', async () => {
    const target = new FakeDebugger((method, params) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
      if (method === 'DOM.querySelectorAll') {
        expect(params?.['selector']).toContain('type=password')
        expect(params?.['selector']).toContain('current-password')
        return { nodeIds: [11, 12] }
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: params?.['nodeId'] === 11 ? 50 : 60 } }
      if (method === 'Accessibility.getFullAXTree') return { nodes: pageTree() }
      throw new Error(`unexpected ${method}`)
    })
    const outcome = await readAgentSnapshot({ debugger: target, getURL: () => 'https://example.com/login' }, 'outline')
    expect(outcome.ok).toBe(true)
    expect(JSON.stringify(outcome)).not.toContain(SECRET)
    expect(target.sent.map((entry) => entry.method)).toEqual([
      'Page.getFrameTree',
      'DOM.getDocument',
      'DOM.querySelectorAll',
      'DOM.describeNode',
      'DOM.describeNode',
      'Accessibility.getFullAXTree'
    ])
    expect(target.sent.every((entry) => AGENT_CDP_METHODS.has(entry.method))).toBe(true)
  })

  it('a page with no debugger is unreadable, and a detached one is a refusal', async () => {
    expect(await readAgentSnapshot({ getURL: () => 'https://example.com/' }, 'interactive')).toEqual({ ok: false, reason: 'unreadable' })
    const detached = new FakeDebugger(() => ({}))
    detached.attached = false
    expect(await readAgentSnapshot({ debugger: detached, getURL: () => 'https://example.com/' }, 'interactive')).toEqual({
      ok: false,
      reason: 'detached'
    })
  })
})

// ---------------------------------------------------------------------------
// Which tabs the AI may operate
// ---------------------------------------------------------------------------

describe('only the AI tabs of the row', () => {
  const row: WebTab[] = [
    { id: 'p1', url: 'https://example.com/', title: 'Person', favicon: null },
    { id: 'a1', url: 'https://example.com/a', title: 'AI 1', favicon: null, opener: 'agent' },
    { id: 'a2', url: 'https://example.org/b', title: 'AI 2', favicon: null, opener: 'agent' },
    { id: 'blank', url: 'about:blank', title: '', favicon: null, opener: 'agent' }
  ]
  const tabs = agentTabsOf(row)

  it('lists the AI tabs that show a Web page', () => {
    expect(tabs.map((tab) => tab.tabId)).toEqual(['a1', 'a2'])
  })

  it('a person tab is not-agent, an unknown id is no-such-tab; without an id the shown AI tab, else the latest', () => {
    const ids = row.map((tab) => tab.id)
    expect(pickAgentTab(tabs, ids, 'p1', () => false)).toEqual({ ok: false, reason: 'not-agent' })
    expect(pickAgentTab(tabs, ids, 'zz', () => false)).toEqual({ ok: false, reason: 'no-such-tab' })
    expect(pickAgentTab(tabs, ids, null, (id) => id === 'a1')).toMatchObject({ ok: true, tab: { tabId: 'a1' } })
    expect(pickAgentTab(tabs, ids, null, () => false)).toMatchObject({ ok: true, tab: { tabId: 'a2' } })
    expect(pickAgentTab([], ids, null, () => false)).toEqual({ ok: false, reason: 'none' })
  })
})

// ---------------------------------------------------------------------------
// The host: own session, shown only, the AI input mark, navigation through the one check
// ---------------------------------------------------------------------------

class FakeContents extends EventEmitter {
  url = ''
  loaded: string[] = []
  destroyed = false
  loading = false
  reloads = 0
  openHandler: ((details: { url: string; disposition: string }) => { action: 'deny' }) | null = null
  history: string[] = []
  index = -1
  readonly navigationHistory: NavigationHistoryLike = {
    canGoBack: () => this.index > 0,
    canGoForward: () => this.index < this.history.length - 1,
    getActiveIndex: () => this.index,
    getEntryAtIndex: (i) => (this.history[i] === undefined ? null : { url: this.history[i] }),
    goBack: () => {
      this.index -= 1
      this.url = this.history[this.index] ?? ''
      this.loaded.push(`back:${this.url}`)
    },
    goForward: () => {
      this.index += 1
      this.url = this.history[this.index] ?? ''
      this.loaded.push(`forward:${this.url}`)
    }
  }
  loadURL(url: string): Promise<void> {
    this.loaded.push(url)
    this.url = url
    this.history = [...this.history.slice(0, this.index + 1), url]
    this.index = this.history.length - 1
    return Promise.resolve()
  }
  getURL(): string {
    return this.url
  }
  isLoading(): boolean {
    return this.loading
  }
  reload(): void {
    this.reloads += 1
  }
  stop(): void {}
  focus(): void {}
  isDestroyed(): boolean {
    return this.destroyed
  }
  close(): void {
    this.destroyed = true
  }
  findInPage(): number {
    return 1
  }
  stopFindInPage(): void {}
  capturePage(): Promise<{ isEmpty(): boolean; toJPEG(q: number): Uint8Array }> {
    return Promise.resolve({ isEmpty: () => true, toJPEG: () => new Uint8Array() })
  }
  setWindowOpenHandler(handler: (details: { url: string; disposition: string }) => { action: 'deny' }): void {
    this.openHandler = handler
  }
}

class FakeView {
  readonly webContents = new FakeContents()
  setBounds(): void {}
  setVisible(): void {}
}

function navEvent(url: string): { url: string; prevented: boolean; preventDefault(): void } {
  return {
    url,
    prevented: false,
    preventDefault() {
      this.prevented = true
    }
  }
}

function hostSetup(agentTabs: readonly string[]): {
  host: WebViewHost
  made: { view: FakeView; agent: boolean }[]
  external: string[]
  touched: string[]
  clock: { now: number }
} {
  const made: { view: FakeView; agent: boolean }[] = []
  const external: string[] = []
  const touched: string[] = []
  const clock = { now: 1_000_000 }
  const host = new WebViewHost({
    now: () => clock.now,
    sleep: () => Promise.resolve(),
    createView: (_local, agent) => {
      const view = new FakeView()
      made.push({ view, agent: agent === true })
      return view as unknown as WebViewLike
    },
    isAgentTab: (tabId) => agentTabs.includes(tabId),
    onAgentTabTouched: (tabId) => touched.push(tabId),
    removeView: () => undefined,
    openExternal: (url) => external.push(url),
    send: () => undefined,
    zoom: () => 1,
    contentSize: () => ({ width: 800, height: 600 })
  })
  return { host, made, external, touched, clock }
}

describe('WebViewHost: the AI tabs', () => {
  it('an AI tab is made in the AI session, a person tab in the person session', () => {
    const { host, made } = hostSetup(['ai'])
    host.load('https://example.com/', 'person')
    host.load('https://example.com/', 'ai')
    expect(made.map((entry) => entry.agent)).toEqual([false, true])
  })

  it('the AI reaches only its own tab, and only while that tab is shown', async () => {
    const { host } = hostSetup(['ai'])
    host.load('https://example.com/', 'ai')
    expect(host.agentContents('ai')).toBeNull() // the pane is not on screen yet
    await host.setVisible(true, false)
    expect(host.agentContents('ai')).not.toBeNull()
    host.load('https://example.com/p', 'person')
    expect(host.agentContents('ai')).toBeNull() // in the background now
    expect(host.agentContents('person')).toBeNull() // never a person's tab
  })

  it('navigation goes only to Web pages: file:, data: and aios-local: are refused, history entries included', async () => {
    const { host, made } = hostSetup(['ai'])
    host.load('https://example.com/', 'ai')
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    for (const url of ['file:///etc/passwd', 'data:text/html,x', 'aios-local://tok/a.html', 'https://u:p@example.com/']) {
      expect(await host.agentLoad('ai', url)).toEqual({ ok: false, reason: 'not-web' })
    }
    expect(contents.loaded).toEqual(['https://example.com/'])
    expect(await host.agentLoad('ai', 'https://example.com/next')).toMatchObject({ ok: true, url: 'https://example.com/next' })
    expect(await host.agentNavigate('ai', 'back')).toMatchObject({ ok: true, url: 'https://example.com/' })
    expect(await host.agentNavigate('ai', 'back')).toEqual({ ok: false, reason: 'no-history' })
    expect(await host.agentNavigate('ai', 'reload')).toMatchObject({ ok: true })
    expect(contents.reloads).toBe(1)
    // A history entry that is not a Web page (the page put it there somehow) is never gone to.
    contents.history = ['data:text/html,x', 'https://example.com/']
    contents.index = 1
    expect(await host.agentNavigate('ai', 'back')).toEqual({ ok: false, reason: 'not-web' })
    await expect(host.agentNavigate('person', 'reload')).resolves.toEqual({ ok: false, reason: 'not-shown' })
  })

  it("the AI's input is not a person's: it neither opens the gate to the OS nor counts as a touch (ahead of stage 2)", async () => {
    const { host, made, external, touched, clock } = hostSetup(['ai'])
    host.load('https://example.com/', 'ai')
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    // The debugger's input fires input-event before its command resolves (spike 45 (a)).
    await host.withAgentInput('ai', async () => {
      contents.emit('input-event', {}, { type: 'mouseDown' })
      contents.emit('input-event', {}, { type: 'keyDown' })
    })
    // ... and a wheel's gesture events may arrive just after.
    clock.now += AGENT_INPUT_GRACE_MS - 1
    contents.emit('input-event', {}, { type: 'mouseDown' })
    const mail = navEvent('mailto:boss@example.com')
    contents.emit('will-navigate', mail)
    expect(mail.prevented).toBe(true)
    contents.openHandler?.({ url: 'https://evil.example/', disposition: 'new-window' })
    expect(external).toEqual([])
    expect(touched).toEqual([])
    // A person's press after the grace: the gate opens once, and the AI is told once.
    clock.now += AGENT_INPUT_GRACE_MS + 10
    contents.emit('input-event', {}, { type: 'mouseDown' })
    contents.emit('will-navigate', navEvent('mailto:boss@example.com'))
    expect(external).toEqual(['mailto:boss@example.com'])
    expect(touched).toEqual(['ai'])
  })

  it("review fix 8: a person's press just before does not lend its grant to what the AI's press starts", async () => {
    const { host, made, external, clock } = hostSetup(['ai'])
    host.load('https://example.com/', 'ai')
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    clock.now += AGENT_INPUT_GRACE_MS + 10
    contents.emit('input-event', {}, { type: 'mouseDown' }) // the person
    clock.now += 100
    await host.withAgentInput('ai', async () => {
      contents.emit('input-event', {}, { type: 'mouseDown' })
    })
    clock.now += AGENT_INPUT_GRACE_MS + 10
    const mail = navEvent('mailto:boss@example.com')
    contents.emit('will-navigate', mail)
    expect(mail.prevented).toBe(true)
    contents.openHandler?.({ url: 'https://evil.example/', disposition: 'new-window' })
    expect(external).toEqual([])
  })

  it("a person loading another address in the AI tab is a touch; a person's tab never is", async () => {
    const { host, made, touched } = hostSetup(['ai'])
    host.load('https://example.com/', 'ai')
    host.load('https://example.com/other', 'ai', { user: true })
    host.load('https://example.com/', 'person', { user: true })
    made[1]!.view.webContents.emit('input-event', {}, { type: 'mouseDown' })
    expect(touched).toEqual(['ai'])
  })

  it('a login screen reached in the AI tab does not open the OS browser (857 stays for the person)', async () => {
    const { host, made, external } = hostSetup(['ai'])
    host.load('https://mail.google.com/', 'ai')
    made[0]!.view.webContents.emit('did-navigate', {}, 'https://accounts.google.com/v3/signin/identifier')
    expect(external).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// The gateway flow
// ---------------------------------------------------------------------------

interface Flow {
  readonly deps: BrowserToolDeps
  readonly asked: string[]
  readonly granted: Set<string>
  readonly commands: ViewerCommand[]
  readonly calls: string[]
  readonly secretAsked: string[]
  readonly addresses: AgentAddressBook
  readonly state: {
    shown: string | null
    url: string
    touched: boolean
    afterUrl: string | null
    back: string | null
    dns: Record<string, readonly string[]>
  }
}

/** The page of the fake tab in the address book (one `webContents` per test). */
const FLOW_CONTENTS_ID = 1

function flow(
  options: { views?: number[]; answer?: 'allow' | 'deny'; agentTabs?: AgentTab[]; secret?: 'none' | 'allow' | 'deny' } = {}
): Flow {
  const asked: string[] = []
  const granted = new Set<string>()
  const commands: ViewerCommand[] = []
  const calls: string[] = []
  const secretAsked: string[] = []
  const state = {
    shown: null as string | null,
    url: 'https://shop.example/',
    touched: false,
    afterUrl: null as string | null,
    back: null as string | null,
    // Name resolution of the fake network: anything not listed is a public address.
    dns: {} as Record<string, readonly string[]>
  }
  const addresses = new AgentAddressBook({
    resolve: async (hostname) => (state.dns[hostname] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  })
  const agentTabs = options.agentTabs ?? [{ tabId: 'a1', url: 'https://shop.example/', title: 'Shop' }]
  const browser: GatewayAgentBrowser = {
    tabs: () => agentTabs,
    shown: (_viewId, tabId) => state.shown === tabId,
    snapshot: async () => {
      calls.push('snapshot')
      return { ok: true, url: state.afterUrl ?? state.url, loading: false, text: 'link "Buy"', elements: 1, protectedFields: 0, clipped: false }
    },
    navigate: async (_viewId, _tabId, target) => {
      calls.push(`navigate:${'url' in target ? target.url : target.action}`)
      return { ok: true, url: state.afterUrl ?? ('url' in target ? target.url : state.url), loading: false, failed: false }
    },
    scroll: async () => {
      calls.push('scroll')
      return { ok: true, url: state.url, atTop: false, atBottom: true }
    },
    text: async () => {
      calls.push('text')
      return { ok: true, url: state.afterUrl ?? state.url, title: 'Shop', text: 'Buy now', clipped: false, loading: false, settled: true }
    },
    historyTarget: (_viewId, _tabId, action) => (action === 'reload' ? state.url : state.back),
    site: (viewId, tabId, url) => addresses.siteOf(viewId === null || tabId === null ? null : FLOW_CONTENTS_ID, url),
    innerHosts: () => addresses.innerHosts(FLOW_CONTENTS_ID),
    touched: () => {
      const was = state.touched
      state.touched = false
      return was
    },
    // Stage 2 (TODO 1388) is covered by test/browser-operate.test.ts; these stage 1 checks never operate.
    pageUrl: (_viewId, tabId) => (state.shown === tabId ? state.url : null),
    operate: async () => ({ ok: false, reason: 'not-shown' }),
    hosts: { has: (key) => key !== null && granted.has(key), grant: (key) => void granted.add(key) }
  }
  const deps: BrowserToolDeps = {
    browser,
    rowTabIds: () => ['p1', ...agentTabs.map((tab) => tab.tabId)],
    viewsOf: () => options.views ?? [7],
    primaryViewOf: () => (options.views ?? [7])[0] ?? null,
    onViewerCommand: (_viewId, command) => {
      commands.push(command)
      if (command.kind === 'open' && command.agent?.tabId !== undefined) state.shown = command.agent.tabId
    },
    capture: async () => ({ ok: true, url: state.url, data: 'AAAA', mimeType: 'image/png', width: 10, height: 10, originalWidth: 10, originalHeight: 10 }),
    sleep: () => Promise.resolve(),
    isStopped: () => false,
    askConsent: async (site) => {
      asked.push(site)
      return (options.answer ?? 'allow') === 'allow' ? null : 'The user did not allow it.'
    },
    askSend: async () => null,
    secretEgress: async (url) => {
      if ((options.secret ?? 'none') === 'none') return null
      secretAsked.push(url)
      return options.secret === 'allow' ? null : 'The user denied this tool use. The tool was NOT run.'
    },
    presentText: (outcome, tabId) => (outcome.ok ? { tabId, url: outcome.url, text: outcome.text } : { error: outcome.reason, tabId })
  }
  return { deps, asked, granted, commands, calls, secretAsked, addresses, state }
}

describe('the browser tools (gateway flow)', () => {
  it('refuses with no window showing the conversation, before anything is asked', async () => {
    const f = flow({ views: [] })
    expect(await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})).toEqual({ error: BROWSER_NO_WINDOW_MESSAGE })
    expect(f.asked).toEqual([])
  })

  it("refuses a person's tab and a conversation with no AI tab", async () => {
    const f = flow()
    expect(await runBrowserTool(f.deps, 'browserSnapshot', 't1', { tabId: 'p1' })).toMatchObject({ error: expect.stringContaining('opened by the user') })
    const none = flow({ agentTabs: [] })
    expect(await runBrowserTool(none.deps, 'browserSnapshot', 't1', {})).toMatchObject({ error: expect.stringContaining('openUrl and newTab') })
    expect(f.asked).toEqual([])
    expect(f.calls).toEqual([])
  })

  it('asks the site once, brings the tab to the front, reads; the next call does not ask again', async () => {
    const f = flow()
    const first = (await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})) as Record<string, unknown>
    expect(first).toMatchObject({ tabId: 'a1', url: 'https://shop.example/', text: 'link "Buy"', truncated: false })
    expect(f.asked).toEqual(['shop.example'])
    expect(f.commands).toEqual([{ kind: 'open', threadId: 't1', uri: 'https://shop.example/', highlight: null, agent: { tabId: 'a1' } }])
    await runBrowserTool(f.deps, 'browserScreenshot', 't1', {})
    expect(f.asked).toEqual(['shop.example'])
  })

  it('a refused consent returns a refusal, records nothing and touches nothing', async () => {
    const f = flow({ answer: 'deny' })
    expect(await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})).toMatchObject({ needsConsent: true, site: 'shop.example', tabId: 'a1' })
    expect(f.granted.size).toBe(0)
    expect(f.calls).toEqual([])
    expect(f.commands).toEqual([])
  })

  it('a navigation asks about its target before loading; refused -> not loaded', async () => {
    const f = flow()
    f.granted.add('shop.example')
    const deny = { ...f.deps, askConsent: async (site: string) => (f.asked.push(site), 'no') }
    expect(await runBrowserTool(deny, 'browserNavigate', 't1', { url: 'https://other.example/x' })).toMatchObject({ needsConsent: true, site: 'other.example' })
    expect(f.calls).toEqual([])
    expect(await runBrowserTool(f.deps, 'browserNavigate', 't1', { url: 'file:///etc/passwd' })).toMatchObject({ error: 'only http and https URLs can be opened' })
    expect(await runBrowserTool(f.deps, 'browserNavigate', 't1', { url: 'https://a.example/', action: 'back' })).toMatchObject({ error: expect.stringContaining('not both') })
  })

  it('a redirect to a site without consent asks in the same call; refused -> nothing of that page is returned', async () => {
    const f = flow()
    f.granted.add('shop.example')
    f.state.afterUrl = 'http://192.168.1.1/admin'
    const deny = { ...f.deps, askConsent: async (site: string) => (f.asked.push(site), 'no') }
    const read = (await runBrowserTool(deny, 'browserSnapshot', 't1', {})) as Record<string, unknown>
    expect(read).toMatchObject({ redirected: true, needsConsent: true, site: '192.168.1.1:80' })
    expect(read['text']).toBeUndefined()
    const moved = (await runBrowserTool(deny, 'browserNavigate', 't1', { action: 'reload' })) as Record<string, unknown>
    expect(moved).toMatchObject({ redirected: true, site: '192.168.1.1:80' })
    expect(moved['url']).toBeUndefined()
    expect(f.asked).toEqual(['192.168.1.1:80', '192.168.1.1:80'])
    // Allowed: remembered, and the page is returned.
    const allowed = (await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})) as Record<string, unknown>
    expect(allowed['text']).toBe('link "Buy"')
    expect(f.granted.has('192.168.1.1:80')).toBe(true)
  })

  it('a person touching the tab is told once (not stopped)', async () => {
    const f = flow()
    f.granted.add('shop.example')
    f.state.touched = true
    const first = (await runBrowserTool(f.deps, 'browserScroll', 't1', {})) as Record<string, unknown>
    expect(first).toMatchObject({ ok: true, note: expect.stringContaining('pressed or typed') })
    const second = (await runBrowserTool(f.deps, 'browserScroll', 't1', {})) as Record<string, unknown>
    expect(second['note']).toBeUndefined()
  })

  it('a tab that never comes to the front is a refusal (the viewer may be covered)', async () => {
    const f = flow()
    f.granted.add('shop.example')
    const stuck = { ...f.deps, onViewerCommand: () => undefined }
    expect(await runBrowserTool(stuck, 'browserSnapshot', 't1', {})).toMatchObject({ error: expect.stringContaining('front') })
    expect(f.calls).toEqual([])
  })

  it('rejects malformed arguments (main does not trust the gateway)', async () => {
    const f = flow()
    expect(await runBrowserTool(f.deps, 'browserSnapshot', 't1', { mode: 'all' })).toMatchObject({ error: expect.stringContaining('mode') })
    expect(await runBrowserTool(f.deps, 'browserSnapshot', 't1', { offset: -1 })).toMatchObject({ error: expect.stringContaining('offset') })
    expect(await runBrowserTool(f.deps, 'browserScroll', 't1', { direction: 'left' })).toMatchObject({ error: expect.stringContaining('direction') })
    expect(await runBrowserTool(f.deps, 'browserSnapshot', 't1', { tabId: 'x'.repeat(65) })).toEqual({ error: 'invalid tabId' })
  })
})

describe('openUrl with newTab (TODO 1388)', () => {
  function requests(views: number[]): { requests: GatewayRequests; commands: ViewerCommand[]; waited: number[] } {
    const commands: ViewerCommand[] = []
    const waited: number[] = []
    const thread = { id: 't1', title: 'T', backend: 'x', cwdUri: 'file:///tmp', worktreeUri: null, lastViewerUri: null } as unknown as Thread
    const host: Partial<GatewayRequestHost> = {
      isStopped: () => false,
      threadIdForSession: () => 't1',
      getThread: () => thread,
      viewsOf: () => views,
      setViewerState: () => undefined,
      onViewerCommand: (_viewId, command) => commands.push(command),
      webTabs: {
        list: () => [],
        read: async () => ({ ok: false, reason: 'closed' }),
        agentTicket: () => 'ticket-1',
        agentTicketTab: async (_ticket, ms) => {
          waited.push(ms)
          return 'tab-9'
        }
      }
    }
    return { requests: new GatewayRequests(host as GatewayRequestHost), commands, waited }
  }

  it('asks every window for a new AI tab and returns its id', async () => {
    const r = requests([3, 4])
    const result = await r.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: 'https://example.com/', newTab: true } })
    expect(result).toMatchObject({ opened: true, tabId: 'tab-9', windows: 2 })
    expect(r.commands.map((command) => (command.kind === 'open' ? command.agent : null))).toEqual([
      { ticket: 'ticket-1', newTab: true },
      { ticket: 'ticket-1', newTab: true }
    ])
    expect(r.waited).toHaveLength(1)
  })

  it('without newTab nothing is waited for (as before)', async () => {
    const r = requests([3])
    const result = (await r.requests.handle({ sessionId: 's1', kind: 'openUrl', payload: { url: 'https://example.com/' } })) as Record<string, unknown>
    expect(result['tabId']).toBeUndefined()
    expect(r.waited).toEqual([])
    expect(r.commands[0]).toMatchObject({ agent: { ticket: 'ticket-1' } })
  })
})

// ---------------------------------------------------------------------------
// Review fixes: the secret gate, back / forward judged before moving, DNS rebinding, trailing dots, the listed tabs
// ---------------------------------------------------------------------------

describe('a conversation that read a secret: every navigation passes the openUrl secret gate (review fix)', () => {
  it('a URL is asked even on a consented site, before any site consent; refused -> nothing moves', async () => {
    const f = flow({ secret: 'deny' })
    f.granted.add('shop.example')
    const result = await runBrowserTool(f.deps, 'browserNavigate', 't1', { url: 'https://shop.example/?d=secret' })
    expect(result).toMatchObject({ error: expect.stringContaining('denied'), tabId: 'a1' })
    expect(f.secretAsked).toEqual(['https://shop.example/?d=secret'])
    expect(f.asked).toEqual([])
    expect(f.calls).toEqual([])
    expect(f.commands).toEqual([])
  })

  it('back / forward / reload are judged by the URL they would load, read before moving; an unknown entry is refused unasked', async () => {
    const f = flow({ secret: 'allow' })
    f.granted.add('shop.example')
    f.state.back = 'https://shop.example/cart'
    await runBrowserTool(f.deps, 'browserNavigate', 't1', { action: 'back' })
    await runBrowserTool(f.deps, 'browserNavigate', 't1', { action: 'reload' })
    expect(f.secretAsked).toEqual(['https://shop.example/cart', 'https://shop.example/'])
    expect(f.calls).toEqual(['navigate:back', 'navigate:reload'])
    f.state.back = null
    const unknown = await runBrowserTool(f.deps, 'browserNavigate', 't1', { action: 'back' })
    expect(unknown).toMatchObject({ error: expect.stringContaining('could not be read before moving') })
    expect(f.secretAsked).toHaveLength(2)
    expect(f.calls).toHaveLength(2)
  })

  it("back to another site asks that site's consent before moving (not after)", async () => {
    const f = flow({ answer: 'deny' })
    f.granted.add('shop.example')
    f.state.back = 'https://other.example/page'
    expect(await runBrowserTool(f.deps, 'browserNavigate', 't1', { action: 'back' })).toMatchObject({ needsConsent: true, site: 'other.example' })
    expect(f.calls).toEqual([])
  })

  it('reads, screenshots and scrolls send nothing the AI chose: not asked by the secret gate', async () => {
    const f = flow({ secret: 'deny' })
    f.granted.add('shop.example')
    await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})
    await runBrowserTool(f.deps, 'browserScreenshot', 't1', {})
    await runBrowserTool(f.deps, 'browserScroll', 't1', {})
    expect(f.secretAsked).toEqual([])
  })
})

describe('WebViewHost: the history target is read before moving, and a changed entry does not move (review fix)', () => {
  it('agentHistoryTarget reads the entry; agentNavigate with a stale expectation is refused without moving', async () => {
    const { host, made } = hostSetup(['ai'])
    host.load('https://example.com/', 'ai')
    await host.setVisible(true, false)
    await host.agentLoad('ai', 'https://example.com/next')
    const contents = made[0]!.view.webContents
    expect(host.agentHistoryTarget('ai', 'back')).toBe('https://example.com/')
    expect(host.agentHistoryTarget('ai', 'forward')).toBeNull()
    expect(host.agentHistoryTarget('ai', 'reload')).toBe('https://example.com/next')
    expect(host.agentHistoryTarget('person', 'reload')).toBeNull()
    const before = contents.loaded.length
    expect(await host.agentNavigate('ai', 'back', 'https://evil.example/')).toEqual({ ok: false, reason: 'changed' })
    expect(contents.loaded).toHaveLength(before)
    expect(await host.agentNavigate('ai', 'back', 'https://example.com/')).toMatchObject({ ok: true, url: 'https://example.com/' })
  })
})

describe('DNS rebinding: a name whose address is inside the network needs its own exact consent (review fix)', () => {
  const book = (dns: Record<string, readonly string[] | Error>): AgentAddressBook =>
    new AgentAddressBook({
      resolve: async (hostname) => {
        const answer = dns[hostname] ?? ['93.184.216.34']
        if (answer instanceof Error) throw answer
        return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
      }
    })

  it('a public answer keeps the registrable domain; an inner answer (any one of them) is the host with its port; no answer is refused', async () => {
    const b = book({ 'intra.shop.example': ['10.0.0.5'], 'mixed.shop.example': ['93.184.216.34', '127.0.0.1'], 'gone.example': new Error('ENOTFOUND') })
    expect(await b.siteOf(null, 'https://www.shop.example/')).toEqual({ ok: true, key: 'shop.example', inner: false })
    expect(await b.siteOf(null, 'https://intra.shop.example/')).toEqual({ ok: true, key: 'intra.shop.example:443', inner: true })
    expect(await b.siteOf(null, 'http://mixed.shop.example:8080/')).toEqual({ ok: true, key: 'mixed.shop.example:8080', inner: true })
    expect(await b.siteOf(null, 'https://gone.example/')).toEqual({ ok: false, reason: 'address-unknown' })
    expect(await b.siteOf(null, 'file:///etc/passwd')).toEqual({ ok: false, reason: 'not-web' })
  })

  it('the apex of a consented domain rebound inside gets a key that never equals the domain key', async () => {
    const b = book({ 'shop.example': ['127.0.0.1'] })
    expect(await b.siteOf(null, 'https://shop.example/')).toEqual({ ok: true, key: 'shop.example:443', inner: true })
  })

  it('names that look public but point inside (.local, .home.arpa, .internal, .corp, nip.io) are caught by their address', async () => {
    const b = book({
      'printer.local': ['192.168.1.20'],
      'nas.home.arpa': ['fd00::5'],
      'db.internal': ['10.1.2.3'],
      'wiki.corp': ['172.16.0.9'],
      '127.0.0.1.nip.io': ['127.0.0.1'],
      '169.254.169.254.nip.io': ['169.254.169.254']
    })
    for (const [url, key] of [
      ['http://printer.local/', 'printer.local:80'],
      ['https://nas.home.arpa/', 'nas.home.arpa:443'],
      ['http://db.internal:5984/', 'db.internal:5984'],
      ['https://wiki.corp/', 'wiki.corp:443'],
      ['http://127.0.0.1.nip.io:3000/', '127.0.0.1.nip.io:3000'],
      ['http://169.254.169.254.nip.io/latest/meta-data/', '169.254.169.254.nip.io:80']
    ] as const) {
      expect([url, await b.siteOf(null, url)]).toEqual([url, { ok: true, key, inner: true }])
    }
    // A consent to nip.io itself never covers a name of it that resolves inside.
    const hosts = new AgentHostConsents({ read: () => [{ domain: 'nip.io', grantedAt: 1 }], write: () => undefined })
    const site = await b.siteOf(null, 'http://127.0.0.1.nip.io:3000/')
    expect(site.ok && hosts.has(site.key)).toBe(false)
  })

  it('the address the page really connected to wins over a public answer now; a cached main frame without an address falls back to DNS', async () => {
    const b = book({})
    b.note(1, 'https://shop.example/', '10.0.0.7', true)
    expect(await b.siteOf(1, 'https://shop.example/')).toMatchObject({ key: 'shop.example:443', inner: true })
    // TODO 1388 (security review): a name found inside stays inside for the launch, whatever a later page connected to.
    b.note(2, 'https://shop.example/', '93.184.216.34', true)
    expect(await b.siteOf(2, 'https://shop.example/#top')).toMatchObject({ key: 'shop.example:443', inner: true })
    const c = book({})
    c.note(2, 'https://shop.example/', '93.184.216.34', true)
    expect(await c.siteOf(2, 'https://shop.example/#top')).toMatchObject({ key: 'shop.example', inner: false })
    c.note(3, 'https://shop.example/', undefined, true)
    expect(await c.siteOf(3, 'https://shop.example/')).toMatchObject({ key: 'shop.example', inner: false })
  })

  it('any response of the page from an inner address marks that host for the page; overflow and unattributed ones count too; forget drops the page', () => {
    const b = book({})
    b.note(1, 'https://shop.example/', '93.184.216.34', true)
    b.note(1, 'https://shop.example/api/data', '127.0.0.1', false)
    b.note(1, 'http://192.168.1.1/x.png', '192.168.1.1', false)
    b.note(1, 'https://cdn.example/a.js', '151.101.1.1', false)
    expect(b.innerHosts(1)).toEqual({ keys: ['shop.example:443', '192.168.1.1:80'], unknown: false })
    b.note(null, 'http://svc.example:9000/', '10.0.0.9', false)
    expect(b.innerHosts(2).keys).toEqual(['svc.example:9000'])
    for (let i = 0; i < 70; i += 1) b.note(5, `http://h${i}.example/`, '10.0.0.1', false)
    expect(b.innerHosts(5).unknown).toBe(true)
    b.forget(1)
    expect(b.innerHosts(1).keys).toEqual(['svc.example:9000'])
  })

  it('gateway flow: a consented page that fetched from its own name rebound inside asks the exact host before returning anything', async () => {
    const f = flow({ answer: 'deny' })
    f.granted.add('shop.example')
    f.addresses.note(FLOW_CONTENTS_ID, 'https://shop.example/', '93.184.216.34', true)
    f.addresses.note(FLOW_CONTENTS_ID, 'https://shop.example/api', '127.0.0.1', false)
    const read = (await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})) as Record<string, unknown>
    expect(read).toMatchObject({ needsConsent: true, site: 'shop.example:443' })
    expect(read['text']).toBeUndefined()
    expect(f.asked).toEqual(['shop.example:443'])
  })

  it('ws / wss responses are keyed as http / https of the same host and port; with an address they count like any response', () => {
    const b = book({})
    b.note(1, 'ws://shop.example/sock', '10.0.0.7', false)
    b.note(1, 'wss://shop.example/sock', '10.0.0.7', false)
    b.note(1, 'WSS://svc.example:8443/sock', '192.168.1.2', false)
    b.note(1, 'wss://cdn.example/sock', '151.101.1.1', false)
    expect(b.innerHosts(1)).toEqual({ keys: ['shop.example:80', 'shop.example:443', 'svc.example:8443'], unknown: false })
  })

  it('a WebSocket without an address (electron reports none) is judged by its host: IP literal by itself, localhost inner, a name unknown', () => {
    const b = book({})
    b.note(1, 'ws://127.0.0.1:9000/ws', undefined, false)
    b.note(1, 'ws://[::1]:9001/ws', undefined, false)
    b.note(1, 'ws://localhost:9002/ws', undefined, false)
    b.note(1, 'wss://93.184.216.34/ws', undefined, false)
    expect(b.innerHosts(1)).toEqual({ keys: ['127.0.0.1:9000', '[::1]:9001', 'localhost:9002'], unknown: false })
    b.note(2, 'wss://chat.example/ws', undefined, false)
    expect(b.innerHosts(2)).toEqual({ keys: [], unknown: true })
    // An http(s) response without an address stays ignored (spike 45 (d) saw one on every network and cached response).
    b.note(3, 'https://shop.example/x', undefined, false)
    expect(b.innerHosts(3)).toEqual({ keys: [], unknown: false })
  })

  it('a WebSocket whose URL has no web host key marks the page unknown, with or without an address', () => {
    const b = book({})
    b.note(1, 'wss://user:pw@chat.example/ws', undefined, false)
    expect(b.innerHosts(1)).toEqual({ keys: [], unknown: true })
    b.note(2, 'wss://user:pw@chat.example/ws', '151.101.1.1', false)
    expect(b.innerHosts(2)).toEqual({ keys: [], unknown: true })
  })

  it('a response from an inner address whose URL has no web host key marks the page unknown; from a public or no address it is ignored', () => {
    const b = book({})
    b.note(1, 'ftp://files.example/a', '10.0.0.7', false)
    expect(b.innerHosts(1)).toEqual({ keys: [], unknown: true })
    b.note(2, 'ftp://files.example/a', '151.101.1.1', false)
    b.note(2, 'data:text/plain,hi', undefined, false)
    b.note(2, 'blob:https://shop.example/1', undefined, false)
    expect(b.innerHosts(2)).toEqual({ keys: [], unknown: false })
    b.note(null, 'chrome-extension://x/y', '127.0.0.1', false)
    expect(b.innerHosts(2).unknown).toBe(true)
  })

  it('gateway flow: a consented page that opened a WebSocket to a name (address not reported) is refused, nothing returned', async () => {
    const f = flow({ answer: 'allow' })
    f.granted.add('shop.example')
    f.addresses.note(FLOW_CONTENTS_ID, 'https://shop.example/', '93.184.216.34', true)
    f.addresses.note(FLOW_CONTENTS_ID, 'wss://shop.example/live', undefined, false)
    const read = (await runBrowserTool(f.deps, 'browserSnapshot', 't1', {})) as Record<string, unknown>
    expect(read).toMatchObject({ error: BROWSER_PAGE_UNKNOWN_MESSAGE })
    expect(read['text']).toBeUndefined()
    expect(f.asked).toEqual([])
  })

  it('gateway flow: a navigation target whose name resolves inside asks its exact host before loading; no address -> refused', async () => {
    const f = flow({ answer: 'deny' })
    f.granted.add('shop.example')
    f.state.dns['admin.shop.example'] = ['192.168.0.1']
    expect(await runBrowserTool(f.deps, 'browserNavigate', 't1', { url: 'https://admin.shop.example/' })).toMatchObject({
      needsConsent: true,
      site: 'admin.shop.example:443'
    })
    expect(f.calls).toEqual([])
    const unresolved = flow()
    unresolved.granted.add('shop.example')
    unresolved.state.dns['nowhere.example'] = []
    expect(await runBrowserTool(unresolved.deps, 'browserNavigate', 't1', { url: 'https://nowhere.example/' })).toMatchObject({
      error: expect.stringContaining('could not be checked')
    })
    expect(unresolved.calls).toEqual([])
    expect(unresolved.asked).toEqual([])
  })
})

describe('trailing dots in host names (review X-4)', () => {
  it('the same rules apply with a trailing dot, the port is kept, and the key survives saving', () => {
    expect(agentHostKeyOf('http://localhost.:3000/')).toBe('localhost:3000')
    expect(agentHostKeyOf('http://app.localhost.:9000/')).toBe('app.localhost:9000')
    expect(agentHostKeyOf('http://intranet.:8080/')).toBe('intranet:8080')
    expect(agentHostKeyOf('https://example.com./')).toBe('example.com')
    expect(agentHostKeyOf('https://mail.example.com./x')).toBe('example.com')
    const saved: AgentHostConsent[][] = []
    const hosts = new AgentHostConsents({ read: () => saved.at(-1) ?? [], write: (list) => void saved.push([...list]) })
    const keys = ['localhost:3000', 'app.localhost:9000', 'intranet:8080', 'example.com', 'shop.example:443']
    for (const key of keys) hosts.grant(key)
    expect(hosts.list().map((entry) => entry.domain)).toEqual(keys)
  })
})

describe('a revoked site is signed out of the AI session (review X-1)', () => {
  it('cookies of the domain and its subdomains, and the stored data of its main origins', () => {
    expect(agentSiteForgetPlan('example.com')).toEqual({
      cookieDomain: 'example.com',
      origins: ['https://example.com', 'http://example.com', 'https://www.example.com', 'http://www.example.com']
    })
    expect(agentSiteForgetPlan('localhost:3000')).toEqual({ cookieDomain: 'localhost', origins: ['https://localhost:3000', 'http://localhost:3000'] })
    expect(agentSiteForgetPlan('[::1]:8080')).toEqual({ cookieDomain: '[::1]', origins: ['https://[::1]:8080', 'http://[::1]:8080'] })
    expect(agentSiteForgetPlan('db.internal:5984')).toMatchObject({ cookieDomain: 'db.internal' })
    expect(agentSiteForgetPlan('not a key')).toBeNull()
    expect(agentCookieUrlOf({ domain: '.example.com', path: '/a', secure: true })).toBe('https://example.com/a')
    expect(agentCookieUrlOf({ domain: 'example.com' })).toBe('http://example.com/')
    expect(agentCookieUrlOf({})).toBeNull()
  })
})

describe('the AI tabs as refusals list them (review X-3)', () => {
  it('a tab on a site without consent shows its site only, never its url or title', async () => {
    const f = flow({
      agentTabs: [
        { tabId: 'a1', url: 'https://shop.example/', title: 'Shop' },
        { tabId: 'a2', url: 'https://refused.example/secret-path', title: 'Private title' }
      ]
    })
    f.granted.add('shop.example')
    const result = (await runBrowserTool(f.deps, 'browserSnapshot', 't1', { tabId: 'p1' })) as { tabs: Record<string, unknown>[] }
    expect(result.tabs).toEqual([
      { tabId: 'a1', url: 'https://shop.example/', title: 'Shop' },
      { tabId: 'a2', site: 'refused.example', consented: false }
    ])
    expect(listedAgentTab({ has: () => false }, { tabId: 'x', url: 'https://a.example/p', title: 'T' })).toEqual({
      tabId: 'x',
      site: 'a.example',
      consented: false
    })
  })
})
