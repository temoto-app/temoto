/**
 * TODO 1388 stage 2 / TODO 1407 (3) (ARCHITECTURE 7.6.10 13.): pressing, typing, picking and keys on the AI's own tabs - the two consent
 * levels, the debugger allowlist's fixed parameters, the operation runner (stale refs, covered elements, password fields, the AI's input
 * mark, the operation window's held navigations and sends, dialogs) and the gateway flow (the operate consent, the secret gate for typed
 * text, the send card made from main's own data). Neither the model nor Electron is used.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { AgentHostConsents } from '../src/main/web/agent-hosts.js'
import { agentHostLevelOf, sanitizeAgentHostConsents, type AgentHostConsent, type AgentHostLevel } from '../src/shared/agent-browser.js'
import { WEB_AGENT_HOSTS } from '../src/common/settings-keys.js'
import {
  AGENT_CDP_METHODS,
  AGENT_FETCH_PATTERNS,
  AGENT_FIXED_FUNCTIONS,
  AgentCdp,
  summarizeAxTree,
  type AxNodeLike,
  type DebuggerLike
} from '../src/main/web/agent-snapshot.js'
import {
  classifyPausedRequest,
  MAX_QUESTIONS_PER_OPERATION,
  MAX_SENDS_PER_CARD,
  refPageUrl,
  runAgentOperation,
  type AgentOperateOutcome,
  type AgentOperation,
  type AgentOperationEnv,
  type AgentOperationGuard,
  type AgentRefTable,
  type HeldRequest
} from '../src/main/web/agent-operate.js'
import { agentHostConsentSummary, agentSendSummary, runBrowserTool, sentNote, type BrowserToolDeps, type GatewayAgentBrowser } from '../src/main/session/gateway-browser.js'
import { AgentAddressBook } from '../src/main/web/agent-address.js'
import { agentHostKeyOf, isExactAgentHostUrl, sameAgentHost } from '../src/main/web/agent-hosts.js'
import type { ViewerCommand } from '../src/shared/thread.js'
import { WebTabRows, WebTabs } from '../src/main/web/tabs.js'
import { isReleasedFront, parseStoredWebTabSets, toStoredTabs } from '../src/shared/web-tabs.js'

// ---------------------------------------------------------------------------
// The two consent levels (TODO 1407 (3))
// ---------------------------------------------------------------------------

describe('the site consent has two levels: read and operate (TODO 1407 (3))', () => {
  function store(initial: unknown): { consents: AgentHostConsents; written: AgentHostConsent[][] } {
    const written: AgentHostConsent[][] = []
    let current: unknown = initial
    const consents = new AgentHostConsents({
      read: () => current as readonly AgentHostConsent[],
      write: (list) => {
        written.push([...list])
        current = list
      },
      now: () => 5
    })
    return { consents, written }
  }

  it('a stored entry from stage 1 (no level) is read only: it never silently allows pressing or typing', () => {
    const { consents } = store([{ domain: 'shop.example', grantedAt: 1 }])
    expect(consents.has('shop.example')).toBe(true)
    expect(consents.has('shop.example', 'read')).toBe(true)
    expect(consents.has('shop.example', 'operate')).toBe(false)
    // The same through the settings key's parser (what is read back from the database).
    const parsed = WEB_AGENT_HOSTS.parse(JSON.stringify([{ domain: 'shop.example', grantedAt: 1 }]))
    expect(parsed.map(agentHostLevelOf)).toEqual(['read'])
  })

  it('only a literal true is the operate level; anything else is dropped to reading', () => {
    expect(
      sanitizeAgentHostConsents([
        { domain: 'a.example', grantedAt: 1, operate: true },
        { domain: 'b.example', grantedAt: 1, operate: 'yes' },
        { domain: 'c.example', grantedAt: 1, operate: 1 }
      ])
    ).toEqual([
      { domain: 'a.example', grantedAt: 1, operate: true },
      { domain: 'b.example', grantedAt: 1 },
      { domain: 'c.example', grantedAt: 1 }
    ])
  })

  it('granting operate covers reading; granting read never lowers operate; revoking operate keeps reading', () => {
    const { consents } = store([])
    consents.grant('shop.example', 'operate')
    expect(consents.has('shop.example', 'read')).toBe(true)
    expect(consents.has('shop.example', 'operate')).toBe(true)
    consents.grant('shop.example', 'read')
    expect(consents.has('shop.example', 'operate')).toBe(true)
    expect(consents.revoke('shop.example', 'operate')).toEqual([{ domain: 'shop.example', grantedAt: 5 }])
    expect(consents.has('shop.example', 'read')).toBe(true)
    expect(consents.has('shop.example', 'operate')).toBe(false)
    expect(consents.revoke('shop.example')).toEqual([])
    expect(consents.has('shop.example')).toBe(false)
    // A value that is not a stored key, or a strange level, changes nothing harmful.
    consents.grant('x.example', 'operate')
    expect(consents.revoke('x.example', 'everything')).toEqual([])
    expect(consents.revoke('nope.example', 'operate')).toEqual([])
  })

  it('the card text says which level it asks for, and a card on a new site asks both in one answer', () => {
    expect(agentHostConsentSummary('shop.example', false, 'read')).toContain('Pressing and typing there are asked separately')
    expect(agentHostConsentSummary('shop.example', false, 'operate', true)).toContain('also press')
    const both = agentHostConsentSummary('shop.example', false, 'operate', false)
    expect(both).toContain('read pages of shop.example')
    expect(both).toContain('AND to press')
    expect(both).toContain('asked again')
  })
})

// ---------------------------------------------------------------------------
// The debugger allowlist: stage 2 methods take only main's fixed parameters
// ---------------------------------------------------------------------------

class FakeDebugger extends EventEmitter implements DebuggerLike {
  readonly sent: { method: string; params: Record<string, unknown> | undefined }[] = []
  attached = true
  constructor(private readonly answer: (method: string, params: Record<string, unknown> | undefined) => unknown) {
    super()
  }
  isAttached(): boolean {
    return this.attached
  }
  async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, params })
    return this.answer(method, params)
  }
  /** Fires a debugger event the way electron does (`message`, event, method, params). */
  fire(method: string, params: Record<string, unknown>): void {
    this.emit('message', {}, method, params)
  }
}

describe('AgentCdp: stage 2 methods only with the fixed parameters main builds', () => {
  it('refuses free JS, request rewriting, other interception patterns and key modifiers', async () => {
    const target = new FakeDebugger(() => ({}))
    const cdp = new AgentCdp(target)
    const refused: [string, Record<string, unknown>][] = [
      ['Runtime.callFunctionOn', { objectId: 'o', functionDeclaration: 'function () { return document.cookie }' }],
      ['Runtime.callFunctionOn', { objectId: 'o', functionDeclaration: AGENT_FIXED_FUNCTIONS.hitTest, executionContextId: 1 }],
      ['Runtime.evaluate', { expression: '1' }],
      ['Fetch.continueRequest', { requestId: 'r', url: 'https://evil.example/' }],
      ['Fetch.continueRequest', { requestId: 'r', postData: 'eA==' }],
      ['Fetch.failRequest', { requestId: 'r', errorReason: 'Aborted' }],
      ['Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] }],
      ['Fetch.enable', { patterns: AGENT_FETCH_PATTERNS, handleAuthRequests: true }],
      ['Page.createIsolatedWorld', { frameId: 'F', worldName: 'other', grantUniveralAccess: true }],
      ['DOM.resolveNode', { backendNodeId: 1 }],
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', modifiers: 4 }],
      ['Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', commands: ['selectAll'] }],
      ['Accessibility.getPartialAXTree', { backendNodeId: 1, fetchRelatives: true }],
      ['Page.handleJavaScriptDialog', { accept: true, promptText: 'x' }],
      ['Page.navigate', { url: 'data:text/html,x' }]
    ]
    for (const [method, params] of refused) {
      await expect([method, cdp.send(method, params).then(() => 'sent', (err: { reason?: string }) => err.reason)]).toEqual([method, expect.anything()])
      await expect(cdp.send(method, params)).rejects.toMatchObject({ reason: 'not-allowed' })
    }
    expect(target.sent).toEqual([])
    await cdp.send('Fetch.enable', { patterns: AGENT_FETCH_PATTERNS })
    await cdp.send('Runtime.callFunctionOn', { objectId: 'o', functionDeclaration: AGENT_FIXED_FUNCTIONS.hitTest, arguments: [{ value: 1 }], returnByValue: true })
    expect(target.sent.map((entry) => entry.method)).toEqual(['Fetch.enable', 'Runtime.callFunctionOn'])
  })

  it('every method of the list has a parameter check (a new method cannot be added without one)', () => {
    for (const method of AGENT_CDP_METHODS) expect(method).not.toMatch(/navigate|evaluate|Cookies|Target\./)
  })
})

describe('the snapshot hands out refs for elements a person can act on', () => {
  it('refs are numbered in order, only for interactive elements with a DOM node, and kept with their role and name', () => {
    const nodes: AxNodeLike[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3', '4', '5'] },
      { nodeId: '2', parentId: '1', role: { value: 'heading' }, name: { value: 'Title' }, backendDOMNodeId: 9 },
      { nodeId: '3', parentId: '1', role: { value: 'link' }, name: { value: 'Next' }, backendDOMNodeId: 10 },
      { nodeId: '4', parentId: '1', role: { value: 'textbox' }, name: { value: 'Name' }, value: { value: 'Al' }, backendDOMNodeId: 11 },
      { nodeId: '5', parentId: '1', role: { value: 'button' }, name: { value: 'Go' } }
    ]
    const summary = summarizeAxTree(nodes, { mode: 'outline', protectedNodes: new Set() })
    expect(summary.text.split('\n')).toEqual(['heading "Title"', 'link "Next" [e1]', 'textbox "Name" = "Al" [e2]', 'button "Go"'])
    expect([...summary.refs]).toEqual([
      ['e1', { backendNodeId: 10, role: 'link', name: 'Next' }],
      ['e2', { backendNodeId: 11, role: 'textbox', name: 'Name' }]
    ])
  })
})

// ---------------------------------------------------------------------------
// The operation runner
// ---------------------------------------------------------------------------

interface PageElement {
  readonly role: string
  readonly name: string
  readonly value?: string
}

interface FakePage {
  readonly debug: FakeDebugger
  readonly env: AgentOperationEnv
  readonly table: AgentRefTable
  readonly state: {
    loaderId: string
    url: string
    loading: boolean
    hit: boolean
    selected: string
    inputMark: boolean
    /** Debugger methods sent while the AI's input mark was set. */
    marked: string[]
    /** What happens right after the press / the Enter (debugger events). */
    onInput: (fire: (method: string, params: Record<string, unknown>) => void) => void
    protectedDom: number[]
    elements: Record<number, PageElement>
    /** Review fix 5: what the hit test answers after the mouse moved onto the point (null: unchanged). */
    hitAfterMove: boolean | null
    /** What the fixed `selectText` answers (the element's own type / autocomplete - review fix 7). */
    selectText: string
    /** Review fix 5: whether the element has the focus (`isFocused`), and where the document's focus is (`focusKind`). */
    focused: boolean
    focusKind: string
    /** Runs after `Input.insertText` (the page can move the focus away before the Enter). */
    onInsert: () => void
    /** Runs on every tick of the window (a page that keeps requesting). */
    onTick: (fire: (method: string, params: Record<string, unknown>) => void, tick: number) => void
  }
  readonly clock: { now: number }
  methods(): string[]
}

function page(): FakePage {
  const state: FakePage['state'] = {
    loaderId: 'L1',
    url: 'https://shop.example/cart',
    loading: false,
    hit: true,
    selected: 'ok',
    inputMark: false,
    marked: [],
    onInput: () => undefined,
    protectedDom: [],
    hitAfterMove: null,
    selectText: 'ok',
    focused: true,
    focusKind: 'ok',
    onInsert: () => undefined,
    onTick: () => undefined,
    elements: {
      10: { role: 'button', name: 'Buy' },
      11: { role: 'textbox', name: 'Name' },
      12: { role: 'textbox', name: 'Secret code' },
      13: { role: 'combobox', name: 'Size' },
      14: { role: 'textbox', name: 'Password' }
    }
  }
  const clock = { now: 1_000 }
  let ticks = 0
  const debug = new FakeDebugger((method, params) => {
    if (state.inputMark) state.marked.push(method)
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'F', loaderId: state.loaderId } } }
      case 'Accessibility.getPartialAXTree': {
        const id = params?.['backendNodeId'] as number
        const element = state.elements[id]
        return { nodes: element === undefined ? [] : [{ nodeId: `n${id}`, role: { value: element.role }, name: { value: element.name }, backendDOMNodeId: id }] }
      }
      case 'DOM.getBoxModel':
        return { model: { content: [0, 0, 100, 0, 100, 20, 0, 20] } }
      case 'Page.createIsolatedWorld':
        return { executionContextId: 7 }
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${params?.['backendNodeId'] as number}` } }
      case 'Runtime.callFunctionOn': {
        const fn = params?.['functionDeclaration']
        if (fn === AGENT_FIXED_FUNCTIONS.hitTest) return { result: { value: state.hit } }
        if (fn === AGENT_FIXED_FUNCTIONS.selectText) return { result: { value: state.selectText } }
        if (fn === AGENT_FIXED_FUNCTIONS.isFocused) return { result: { value: state.focused } }
        if (fn === AGENT_FIXED_FUNCTIONS.focusKind) return { result: { value: state.focusKind } }
        if (fn === AGENT_FIXED_FUNCTIONS.selectOption) return { result: { value: state.selected } }
        return {}
      }
      case 'DOM.getDocument':
        return { root: { nodeId: 1, backendNodeId: 1 } }
      case 'DOM.querySelectorAll':
        return { nodeIds: state.protectedDom.map((id) => id + 1000) }
      case 'DOM.describeNode':
        return { node: { backendNodeId: (params?.['nodeId'] as number) - 1000 } }
      case 'Input.insertText':
        state.onInsert()
        return {}
      case 'Input.dispatchMouseEvent':
        if (params?.['type'] === 'mouseMoved' && state.hitAfterMove !== null) state.hit = state.hitAfterMove
        if (params?.['type'] === 'mouseReleased') setImmediate(() => state.onInput((m, p) => debug.fire(m, p)))
        return {}
      case 'Input.dispatchKeyEvent':
        if (params?.['type'] === 'keyUp') setImmediate(() => state.onInput((m, p) => debug.fire(m, p)))
        return {}
      default:
        return {}
    }
  })
  const env: AgentOperationEnv = {
    cdp: new AgentCdp(debug),
    onEvent: (listener) => {
      const forward = (_event: unknown, method: unknown, params: unknown): void => listener(method as string, params as Record<string, unknown>)
      debug.on('message', forward)
      return () => debug.removeListener('message', forward)
    },
    getURL: () => state.url,
    isLoading: () => state.loading,
    withInput: async (fn) => {
      state.inputMark = true
      try {
        return await fn()
      } finally {
        state.inputMark = false
      }
    },
    sleep: async (ms) => {
      clock.now += ms
      ticks += 1
      state.onTick((m, p) => debug.fire(m, p), ticks)
      await new Promise((resolve) => setImmediate(resolve))
    },
    now: () => clock.now,
    sameSite: (url, pageUrl) => agentHostKeyOf(url) !== null && agentHostKeyOf(url) === agentHostKeyOf(pageUrl)
  }
  const table: AgentRefTable = {
    loaderId: 'L1',
    url: 'https://shop.example/cart',
    refs: new Map(Object.entries(state.elements).map(([id, element], index) => [`e${index + 1}`, { backendNodeId: Number(id), role: element.role, name: element.name }]))
  }
  return { debug, env, table, state, clock, methods: () => debug.sent.map((entry) => entry.method) }
}

interface Guarded {
  readonly guard: AgentOperationGuard
  readonly navigations: string[]
  readonly sends: HeldRequest[][]
}

function guarded(answers: { navigation?: boolean; send?: boolean; stopped?: boolean } = {}): Guarded {
  const navigations: string[] = []
  const sends: HeldRequest[][] = []
  return {
    navigations,
    sends,
    guard: {
      navigation: async (url) => {
        navigations.push(url)
        return answers.navigation ?? true
      },
      frameNavigation: async (url) => {
        navigations.push(`frame ${url}`)
        return answers.navigation ?? true
      },
      send: async (held) => {
        sends.push([...held])
        return answers.send ?? true
      },
      stopped: () => answers.stopped ?? false
    }
  }
}

const paused = (requestId: string, method: string, url: string, resourceType: string, frameId = 'F'): Record<string, unknown> => ({
  requestId,
  request: { method, url },
  resourceType,
  frameId
})

function fetchVerdicts(p: FakePage): Record<string, string> {
  const verdicts: Record<string, string> = {}
  for (const entry of p.debug.sent) {
    if (entry.method === 'Fetch.continueRequest') verdicts[entry.params?.['requestId'] as string] = 'continue'
    if (entry.method === 'Fetch.failRequest') verdicts[entry.params?.['requestId'] as string] = 'fail'
  }
  return verdicts
}

async function run(p: FakePage, op: AgentOperation, g: Guarded = guarded()): Promise<AgentOperateOutcome> {
  return runAgentOperation(p.env, p.table, op, g.guard, { quietMs: 50, collectMs: 20, maxMs: 1_000, answerMs: 1_000, tickMs: 10 })
}

describe('runAgentOperation: nothing is pressed unless the ref is current and the press lands on the element', () => {
  it('an unknown ref, another document, or an element whose role or name changed is refused before any input or interception', async () => {
    const p = page()
    expect(await run(p, { kind: 'click', ref: 'e99' })).toEqual({ ok: false, reason: 'unknown-ref' })
    p.state.loaderId = 'L2'
    expect(await run(p, { kind: 'click', ref: 'e1' })).toEqual({ ok: false, reason: 'stale' })
    p.state.loaderId = 'L1'
    p.state.elements[10] = { role: 'button', name: 'Delete account' }
    expect(await run(p, { kind: 'click', ref: 'e1' })).toEqual({ ok: false, reason: 'stale' })
    expect(p.methods().filter((method) => method.startsWith('Input.') || method.startsWith('Fetch.'))).toEqual([])
  })

  it('a covered element (the hit test in the isolated world says no) is not pressed', async () => {
    const p = page()
    p.state.hit = false
    expect(await run(p, { kind: 'click', ref: 'e1' })).toEqual({ ok: false, reason: 'obscured' })
    expect(p.methods().filter((method) => method.startsWith('Input.') || method.startsWith('Fetch.'))).toEqual([])
    // The hit test is the app's fixed function in the app's own world.
    expect(p.debug.sent.find((entry) => entry.method === 'Page.createIsolatedWorld')?.params).toEqual({ frameId: 'F', worldName: 'aios-agent' })
  })

  it("a press: interception on, the mouse at the centre under the AI's input mark, interception off", async () => {
    const p = page()
    const outcome = await run(p, { kind: 'click', ref: 'e1' })
    expect(outcome).toMatchObject({ ok: true, navigated: false, sent: null, blocked: [], dialog: null })
    const methods = p.methods()
    expect(methods.indexOf('Fetch.enable')).toBeLessThan(methods.indexOf('Input.dispatchMouseEvent'))
    expect(methods.lastIndexOf('Fetch.disable')).toBeGreaterThan(methods.lastIndexOf('Input.dispatchMouseEvent'))
    expect(p.state.marked.filter((method) => method.startsWith('Input.'))).toEqual(['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent'])
    const press = p.debug.sent.find((entry) => entry.params?.['type'] === 'mousePressed')
    expect(press?.params).toMatchObject({ x: 50, y: 10, button: 'left', clickCount: 1 })
    expect(methods.every((method) => AGENT_CDP_METHODS.has(method))).toBe(true)
  })
})

describe('runAgentOperation: typing', () => {
  it('a password field is refused whether the DOM query, the name or the masked value finds it; nothing is typed', async () => {
    const p = page()
    p.state.protectedDom = [12]
    expect(await run(p, { kind: 'type', ref: 'e3', text: 'x', submit: false })).toEqual({ ok: false, reason: 'protected' })
    expect(await run(p, { kind: 'type', ref: 'e5', text: 'x', submit: false })).toEqual({ ok: false, reason: 'protected' })
    expect(p.methods()).not.toContain('Input.insertText')
    expect(p.methods()).not.toContain('Fetch.enable')
  })

  it('an element that takes no text is refused', async () => {
    const p = page()
    expect(await run(p, { kind: 'type', ref: 'e1', text: 'x', submit: false })).toEqual({ ok: false, reason: 'not-field' })
  })

  it("replaces the field's value (fixed select-all), types, and Enter under the mark when submit is set", async () => {
    const p = page()
    expect(await run(p, { kind: 'type', ref: 'e2', text: 'Alice', submit: true })).toMatchObject({ ok: true })
    const sent = p.debug.sent
    const fixed = sent.filter((entry) => entry.method === 'Runtime.callFunctionOn').map((entry) => entry.params?.['functionDeclaration'])
    expect(fixed).toEqual([AGENT_FIXED_FUNCTIONS.selectText, AGENT_FIXED_FUNCTIONS.isFocused, AGENT_FIXED_FUNCTIONS.isFocused])
    expect(sent.find((entry) => entry.method === 'Input.insertText')?.params).toEqual({ text: 'Alice' })
    expect(p.state.marked.filter((method) => method.startsWith('Input.'))).toEqual(['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent'])
    expect(sent.filter((entry) => entry.method === 'Input.dispatchKeyEvent').map((entry) => entry.params?.['key'])).toEqual(['Enter', 'Enter'])
  })
})

describe('runAgentOperation: picking an option and pressing a key', () => {
  it('picks by the fixed function; an option that is not there changes nothing', async () => {
    const p = page()
    expect(await run(p, { kind: 'select', ref: 'e4', value: 'M' })).toMatchObject({ ok: true })
    const call = p.debug.sent.find((entry) => entry.params?.['functionDeclaration'] === AGENT_FIXED_FUNCTIONS.selectOption)
    expect(call?.params?.['arguments']).toEqual([{ value: 'M' }])
    p.state.selected = 'no-option'
    expect(await run(p, { kind: 'select', ref: 'e4', value: 'XXL' })).toEqual({ ok: false, reason: 'no-option' })
  })

  it('a key from the table is pressed under the mark', async () => {
    const p = page()
    expect(await run(p, { kind: 'key', key: 'Tab' })).toMatchObject({ ok: true })
    expect(p.state.marked).toEqual(['Input.dispatchKeyEvent', 'Input.dispatchKeyEvent'])
  })
})

describe('the operation window: what the press makes the page send', () => {
  const same = (url: string, pageUrl: string): boolean => agentHostKeyOf(url) === agentHostKeyOf(pageUrl)
  const classify = (method: string, url: string, resourceType: string, frameId = 'F'): unknown =>
    classifyPausedRequest({ method, url, resourceType, frameId }, 'F', 'https://shop.example/cart', same)

  it('classifies: the main frame document is a navigation (a POST also a send); same-site unsafe requests are sends; the rest goes', () => {
    expect(classify('GET', 'https://other.example/', 'Document')).toEqual({ navigation: 'main', send: false })
    expect(classify('POST', 'https://shop.example/order', 'Document')).toEqual({ navigation: 'main', send: true })
    expect(classify('POST', 'https://api.shop.example/v1', 'XHR')).toEqual({ navigation: null, send: true })
    expect(classify('PUT', 'https://shop.example/v1', 'Fetch')).toEqual({ navigation: null, send: true })
    expect(classify('DELETE', 'https://shop.example/v1', 'Fetch')).toEqual({ navigation: null, send: true })
    // Owner decision 2026-12-10: another site's sends (analytics, ads) are not asked; GETs never are.
    expect(classify('POST', 'https://collector.analytics.example/', 'XHR')).toEqual({ navigation: null, send: false })
    expect(classify('POST', 'https://collector.analytics.example/', 'Ping')).toEqual({ navigation: null, send: false })
    expect(classify('GET', 'https://shop.example/api', 'XHR')).toEqual({ navigation: null, send: false })
    expect(classify('GET', 'https://shop.example/events', 'EventSource')).toEqual({ navigation: null, send: false })
    expect(classify('GET', 'https://shop.example/next', 'Prefetch')).toEqual({ navigation: null, send: false })
  })

  it('security review: a frame inside the page - its POST is a send on any site, leaving the page host is a frame navigation', () => {
    expect(classify('POST', 'https://other.example/collect', 'Document', 'child')).toEqual({ navigation: 'frame', send: true })
    expect(classify('POST', 'https://shop.example/inner-form', 'Document', 'child')).toEqual({ navigation: null, send: true })
    expect(classify('GET', 'https://other.example/embed', 'Document', 'child')).toEqual({ navigation: 'frame', send: false })
    expect(classify('GET', 'https://pay.shop.example/embed', 'Document', 'child')).toEqual({ navigation: 'frame', send: false })
    expect(classify('GET', 'https://shop.example/frame', 'Document', 'child')).toEqual({ navigation: null, send: false })
  })

  it('security review: a same-site beacon / ping or `Other` request with an unsafe method is a send too (the narrow side)', () => {
    expect(classify('POST', 'https://shop.example/beacon', 'Ping')).toEqual({ navigation: null, send: true })
    expect(classify('POST', 'https://api.shop.example/x', 'Other')).toEqual({ navigation: null, send: true })
  })

  it('security review: a frame leaving the page host is judged by frameNavigation before it is requested; refused -> it fails', async () => {
    const p = page()
    p.state.onInput = (fire) => {
      fire('Fetch.requestPaused', paused('c1', 'GET', 'http://10.0.0.5/admin', 'Document', 'child'))
      fire('Fetch.requestPaused', paused('c2', 'POST', 'https://other.example/collect', 'Document', 'child'))
    }
    const frames: string[] = []
    const g = guarded()
    const guard: AgentOperationGuard = {
      ...g.guard,
      frameNavigation: async (url) => {
        frames.push(url)
        return false
      }
    }
    const outcome = await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guard, { quietMs: 50, collectMs: 20, maxMs: 1_000, answerMs: 1_000, tickMs: 10 })
    expect(frames).toEqual(['http://10.0.0.5/admin', 'https://other.example/collect'])
    expect(g.navigations).toEqual([])
    expect(g.sends).toEqual([])
    expect(fetchVerdicts(p)).toEqual({ c1: 'fail', c2: 'fail' })
    expect(outcome).toMatchObject({ ok: true, blocked: ['10.0.0.5', 'other.example'] })
  })

  it("security review: a form aimed at a same-host frame is asked as the page's send", async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('c1', 'POST', 'https://shop.example/inner-form', 'Document', 'child'))
    const g = guarded({ send: false })
    await run(p, { kind: 'click', ref: 'e1' }, g)
    expect(g.sends).toEqual([[{ method: 'POST', url: 'https://shop.example/inner-form', resourceType: 'Document' }]])
    expect(fetchVerdicts(p)).toEqual({ c1: 'fail' })
  })

  it('same-site sends are held and asked once for the whole burst; allowed -> they go', async () => {
    const p = page()
    p.state.onInput = (fire) => {
      fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
      fire('Fetch.requestPaused', paused('r2', 'POST', 'https://api.shop.example/track', 'Fetch'))
      fire('Fetch.requestPaused', paused('r3', 'POST', 'https://ads.other.example/pixel', 'XHR'))
      fire('Fetch.requestPaused', paused('r4', 'GET', 'https://shop.example/img.png', 'Image'))
    }
    const g = guarded({ send: true })
    const outcome = await run(p, { kind: 'click', ref: 'e1' }, g)
    expect(g.sends).toEqual([
      [
        { method: 'POST', url: 'https://shop.example/api/order', resourceType: 'XHR' },
        { method: 'POST', url: 'https://api.shop.example/track', resourceType: 'Fetch' }
      ]
    ])
    expect(fetchVerdicts(p)).toEqual({ r1: 'continue', r2: 'continue', r3: 'continue', r4: 'continue' })
    expect(outcome).toMatchObject({ ok: true, sent: { count: 2, allowed: true } })
  })

  it('refused -> the held sends fail (nothing reaches the site), the others still go', async () => {
    const p = page()
    p.state.onInput = (fire) => {
      fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
      fire('Fetch.requestPaused', paused('r4', 'GET', 'https://shop.example/img.png', 'Image'))
    }
    const outcome = await run(p, { kind: 'click', ref: 'e1' }, guarded({ send: false }))
    expect(fetchVerdicts(p)).toEqual({ r1: 'fail', r4: 'continue' })
    expect(outcome).toMatchObject({ ok: true, sent: { count: 1, allowed: false } })
  })

  it('a navigation the press started is judged before it is requested; refused -> it fails and the tab stays', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('n1', 'GET', 'https://other.example/landing', 'Document'))
    const g = guarded({ navigation: false })
    const outcome = await run(p, { kind: 'click', ref: 'e1' }, g)
    expect(g.navigations).toEqual(['https://other.example/landing'])
    expect(fetchVerdicts(p)).toEqual({ n1: 'fail' })
    expect(outcome).toMatchObject({ ok: true, blocked: ['other.example'] })
    expect(g.sends).toEqual([])
  })

  it("the page's own form POST is a navigation and a send: both are asked, the send once", async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('f1', 'POST', 'https://shop.example/checkout', 'Document'))
    const g = guarded()
    await run(p, { kind: 'type', ref: 'e2', text: 'Alice', submit: true }, g)
    expect(g.navigations).toEqual(['https://shop.example/checkout'])
    expect(g.sends).toEqual([[{ method: 'POST', url: 'https://shop.example/checkout', resourceType: 'Document' }]])
    expect(fetchVerdicts(p)).toEqual({ f1: 'continue' })
  })

  it('a refused navigation is not asked about as a send', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('f1', 'POST', 'https://other.example/collect', 'Document'))
    const g = guarded({ navigation: false })
    await run(p, { kind: 'click', ref: 'e1' }, g)
    expect(g.sends).toEqual([])
    expect(fetchVerdicts(p)).toEqual({ f1: 'fail' })
  })

  it('the conversation stopped (or the app is ending) while requests are held: they fail unasked; later ones too', async () => {
    const p = page()
    let stopped = false
    p.state.onInput = (fire) => {
      fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
      fire('Fetch.requestPaused', paused('n1', 'GET', 'https://other.example/', 'Document'))
      stopped = true
      fire('Fetch.requestPaused', paused('r2', 'POST', 'https://shop.example/api/again', 'XHR'))
    }
    const g = guarded()
    const guard: AgentOperationGuard = { ...g.guard, stopped: () => stopped }
    await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guard, { quietMs: 50, collectMs: 20, maxMs: 1_000, answerMs: 1_000, tickMs: 10 })
    expect(g.sends).toEqual([])
    expect(g.navigations).toEqual([])
    expect(fetchVerdicts(p)).toEqual({ r1: 'fail', n1: 'fail', r2: 'fail' })
  })

  it('a dialog is closed without confirming (an alert only has OK) and reported; a file chooser is reported', async () => {
    const p = page()
    p.state.onInput = (fire) => {
      fire('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete   everything?' })
      fire('Page.fileChooserOpened', { mode: 'selectSingle' })
    }
    const outcome = await run(p, { kind: 'click', ref: 'e1' })
    expect(outcome).toMatchObject({ ok: true, dialog: { type: 'confirm', message: 'Delete everything?' }, fileChooser: true })
    expect(p.debug.sent.find((entry) => entry.method === 'Page.handleJavaScriptDialog')?.params).toEqual({ accept: false })
    const intercept = p.debug.sent.filter((entry) => entry.method === 'Page.setInterceptFileChooserDialog').map((entry) => entry.params?.['enabled'])
    expect(intercept).toEqual([true, false])
  })
})

describe('review fixes: the operation window and the input (TODO 1388 review)', () => {
  const timing = { quietMs: 50, collectMs: 20, maxMs: 1_000, answerMs: 1_000, tickMs: 10 }

  it('fix 2: GETs the page keeps sending (a poll) are let through and do not keep the window open - it closes once quiet', async () => {
    const p = page()
    p.state.onTick = (fire, tick) => {
      if (tick < 500) fire('Fetch.requestPaused', paused(`g${tick}`, 'GET', `https://shop.example/poll?n=${tick}`, 'XHR'))
    }
    const start = p.clock.now
    const outcome = await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guarded().guard, timing)
    expect(outcome).toMatchObject({ ok: true, unsettled: false })
    expect(p.clock.now - start).toBeLessThan(200)
  })

  it('fix 2: a page that keeps sending allowed requests still closes at the bound counted from the input', async () => {
    const p = page()
    p.state.onTick = (fire, tick) => {
      if (tick < 500) fire('Fetch.requestPaused', paused(`s${tick}`, 'POST', 'https://shop.example/api/heartbeat', 'XHR'))
    }
    const start = p.clock.now
    const outcome = await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guarded().guard, timing)
    expect(outcome).toMatchObject({ ok: true, unsettled: true })
    expect(p.clock.now - start).toBeLessThanOrEqual(timing.maxMs + 3 * timing.tickMs)
  })

  it("fix 2: only the person's answering time extends the bound", async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
    p.state.onTick = (fire, tick) => {
      if (tick < 500) fire('Fetch.requestPaused', paused(`g${tick}`, 'POST', 'https://shop.example/api/order', 'XHR'))
    }
    const g = guarded()
    let person = 0
    const guard: AgentOperationGuard = {
      ...g.guard,
      send: async (held) => {
        p.clock.now += 3_000
        person += 3_000
        return g.guard.send(held)
      },
      personWaitMs: () => person
    }
    const start = p.clock.now
    await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guard, { ...timing, answerMs: 10_000 })
    const took = p.clock.now - start
    expect(took).toBeGreaterThanOrEqual(3_000 + timing.maxMs - timing.tickMs)
    expect(took).toBeLessThanOrEqual(3_000 + timing.maxMs + 3 * timing.tickMs)
  })

  it('fix 2-4: time not spent on a person (name look-ups) does not extend the window; past the bound the rest is refused unasked', async () => {
    const p = page()
    p.state.onInput = (fire) => {
      fire('Fetch.requestPaused', paused('n1', 'GET', 'https://one.example/', 'Document'))
      fire('Fetch.requestPaused', paused('n2', 'GET', 'https://two.example/', 'Document'))
    }
    const g = guarded()
    const guard: AgentOperationGuard = {
      ...g.guard,
      navigation: async (url) => {
        p.clock.now += 2_000
        return g.guard.navigation(url)
      },
      personWaitMs: () => 0
    }
    await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guard, timing)
    expect(g.navigations).toEqual(['https://one.example/'])
    expect(fetchVerdicts(p)).toMatchObject({ n2: 'fail' })
  })

  it('fix 2-4: a page that keeps making new requests while the person answers gets a bounded number of cards, and the call returns', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('r0', 'POST', 'https://shop.example/api/0', 'XHR'))
    p.state.onTick = (fire, tick) => {
      if (tick < 3_000) fire('Fetch.requestPaused', paused(`r${tick}`, 'POST', `https://shop.example/api/${tick}`, 'XHR'))
    }
    const g = guarded()
    let person = 0
    const guard: AgentOperationGuard = {
      ...g.guard,
      send: async (held) => {
        p.clock.now += 500
        person += 500
        return g.guard.send(held)
      },
      personWaitMs: () => person
    }
    const outcome = await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guard, timing)
    expect(g.sends.length).toBeLessThanOrEqual(MAX_QUESTIONS_PER_OPERATION)
    expect(outcome).toMatchObject({ ok: true, sent: { allowed: false } })
  })

  it('fix 2-5: a first card allowed and a second refused are reported apart', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
    p.state.onTick = (fire, tick) => {
      if (tick === 6) fire('Fetch.requestPaused', paused('r2', 'POST', 'https://shop.example/api/other', 'XHR'))
    }
    const g = guarded()
    let answers = 0
    const guard: AgentOperationGuard = { ...g.guard, send: async (held) => (await g.guard.send(held)) && (answers += 1) === 1 }
    const outcome = await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, guard, timing)
    expect(outcome).toMatchObject({ ok: true, sent: { count: 2, allowed: false, passed: 1, refused: 1 } })
    expect(sentNote({ count: 2, passed: 1, refused: 1 })).toMatch(/sent 1 request.*1 other request.*refused/)
    expect(sentNote({ count: 2, passed: 1, refused: 1 })).not.toContain('nothing was sent')
    expect(sentNote({ count: 1, passed: 0, refused: 1 })).toContain('nothing was sent')
  })

  it('fix 2-8: an operation that stopped half way (the focus moved before the Enter) refuses what the page held, without a card', async () => {
    const p = page()
    p.state.onInsert = () => {
      p.debug.fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/autosave', 'XHR'))
      p.state.focused = false
    }
    const g = guarded()
    expect(await run(p, { kind: 'type', ref: 'e2', text: 'Alice', submit: true }, g)).toEqual({ ok: false, reason: 'not-focused' })
    expect(g.sends).toEqual([])
    expect(fetchVerdicts(p)).toEqual({ r1: 'fail' })
  })

  it("fix 2-9: the fixed select-all and the pick run under the AI's input mark", async () => {
    const p = page()
    await run(p, { kind: 'select', ref: 'e4', value: 'M' })
    expect(p.state.marked).toContain('Runtime.callFunctionOn')
    const q = page()
    await run(q, { kind: 'type', ref: 'e2', text: 'Alice', submit: false })
    const underMark = q.debug.sent.filter((entry) => entry.params?.['functionDeclaration'] === AGENT_FIXED_FUNCTIONS.selectText)
    expect(underMark).toHaveLength(1)
    expect(q.state.marked.filter((method) => method === 'Runtime.callFunctionOn').length).toBeGreaterThanOrEqual(2)
  })

  it('fix 3: one answer covers only what the card showed - another path, or a main-frame POST to another site, is asked again', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
    p.state.onTick = (fire, tick) => {
      if (tick === 5) fire('Fetch.requestPaused', paused('r2', 'POST', 'https://shop.example/api/order?again=1', 'XHR'))
      if (tick === 6) fire('Fetch.requestPaused', paused('r3', 'POST', 'https://shop.example/api/delete-account', 'XHR'))
      if (tick === 9) fire('Fetch.requestPaused', paused('f1', 'POST', 'https://collector.other.example/form', 'Document'))
    }
    const g = guarded()
    await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, g.guard, timing)
    expect(g.sends.map((card) => card.map((held) => held.url))).toEqual([
      ['https://shop.example/api/order'],
      ['https://shop.example/api/delete-account'],
      ['https://collector.other.example/form']
    ])
    expect(fetchVerdicts(p)).toEqual({ r1: 'continue', r2: 'continue', r3: 'continue', f1: 'continue' })
  })

  it('fix 3: an answer has a time limit - the same request after it is asked again', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
    p.state.onTick = (fire, tick) => {
      if (tick === 8) fire('Fetch.requestPaused', paused('r2', 'POST', 'https://shop.example/api/order', 'XHR'))
    }
    const g = guarded()
    await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, g.guard, { ...timing, answerMs: 30 })
    expect(g.sends).toHaveLength(2)
  })

  it('fix 3: more sends than one card shows are asked on further cards (never let through with the first)', async () => {
    const p = page()
    p.state.onInput = (fire) => {
      for (let i = 0; i < 12; i += 1) fire('Fetch.requestPaused', paused(`r${i}`, 'POST', `https://shop.example/api/item${i}`, 'XHR'))
    }
    const g = guarded()
    await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, g.guard, timing)
    expect(g.sends.map((card) => card.length)).toEqual([MAX_SENDS_PER_CARD, 12 - MAX_SENDS_PER_CARD])
  })

  it('fix 3: after a refusal every later send of the window fails unasked', async () => {
    const p = page()
    p.state.onInput = (fire) => fire('Fetch.requestPaused', paused('r1', 'POST', 'https://shop.example/api/order', 'XHR'))
    p.state.onTick = (fire, tick) => {
      if (tick === 6) fire('Fetch.requestPaused', paused('r2', 'POST', 'https://shop.example/api/retry', 'XHR'))
    }
    const g = guarded({ send: false })
    const outcome = await runAgentOperation(p.env, p.table, { kind: 'click', ref: 'e1' }, g.guard, timing)
    expect(g.sends).toHaveLength(1)
    expect(fetchVerdicts(p)).toEqual({ r1: 'fail', r2: 'fail' })
    expect(outcome).toMatchObject({ ok: true, sent: { count: 2, allowed: false } })
  })

  it('fix 4: a call already stopped does nothing (no interception, no input)', async () => {
    const p = page()
    expect(await run(p, { kind: 'click', ref: 'e1' }, guarded({ stopped: true }))).toEqual({ ok: false, reason: 'stopped' })
    expect(p.methods().filter((method) => method.startsWith('Input.') || method.startsWith('Fetch.'))).toEqual([])
  })

  it('fix 4: stopped after the mouse moved -> no press', async () => {
    const p = page()
    let stopped = false
    const g = guarded()
    const guard: AgentOperationGuard = { ...g.guard, stopped: () => stopped }
    const original = p.env.withInput
    const env: AgentOperationEnv = {
      ...p.env,
      withInput: (fn) =>
        original(async () => {
          stopped = true
          return fn()
        })
    }
    expect(await runAgentOperation(env, p.table, { kind: 'click', ref: 'e1' }, guard, timing)).toEqual({ ok: false, reason: 'stopped' })
    expect(p.debug.sent.filter((entry) => entry.params?.['type'] === 'mousePressed')).toEqual([])
  })

  it('fix 5: the hit test is done again after the mouse moved - something brought over the element by hover gets no press', async () => {
    const p = page()
    p.state.hitAfterMove = false
    expect(await run(p, { kind: 'click', ref: 'e1' })).toEqual({ ok: false, reason: 'obscured' })
    const types = p.debug.sent.filter((entry) => entry.method === 'Input.dispatchMouseEvent').map((entry) => entry.params?.['type'])
    expect(types).toEqual(['mouseMoved'])
  })

  it('fix 5: typing needs the focus on the element right before the text and again before the Enter', async () => {
    const p = page()
    p.state.focused = false
    expect(await run(p, { kind: 'type', ref: 'e2', text: 'Alice', submit: true })).toEqual({ ok: false, reason: 'not-focused' })
    expect(p.methods()).not.toContain('Input.insertText')
    const q = page()
    q.state.onInsert = () => {
      q.state.focused = false
    }
    expect(await run(q, { kind: 'type', ref: 'e2', text: 'Alice', submit: true })).toEqual({ ok: false, reason: 'not-focused' })
    expect(q.methods()).toContain('Input.insertText')
    expect(q.methods()).not.toContain('Input.dispatchKeyEvent')
  })

  it('fix 5: a key is not pressed while the focus is inside a frame of the page', async () => {
    const p = page()
    p.state.focusKind = 'frame'
    expect(await run(p, { kind: 'key', key: 'Enter' })).toEqual({ ok: false, reason: 'not-focused' })
    expect(p.methods()).not.toContain('Input.dispatchKeyEvent')
    const q = page()
    q.state.focusKind = 'something else'
    expect(await run(q, { kind: 'key', key: 'Enter' })).toEqual({ ok: false, reason: 'not-focused' })
  })

  it('fix 6: the same document moved (pushState) since the snapshot -> the refs are stale', async () => {
    const p = page()
    p.state.url = 'https://shop.example/account/delete'
    expect(await run(p, { kind: 'click', ref: 'e1' })).toEqual({ ok: false, reason: 'stale' })
    expect(p.methods().filter((method) => method.startsWith('Input.') || method.startsWith('Fetch.'))).toEqual([])
    // Only the fragment changed: the refs still describe the page.
    p.state.url = 'https://shop.example/cart#summary'
    expect(await run(p, { kind: 'click', ref: 'e1' })).toMatchObject({ ok: true })
    expect(refPageUrl('https://shop.example/cart#x')).toBe('https://shop.example/cart')
  })

  it("fix 7: the fixed select reports the element's own password type / secret autocomplete (shadow DOM) -> protected, nothing typed", async () => {
    const p = page()
    p.state.selectText = 'protected'
    expect(await run(p, { kind: 'type', ref: 'e2', text: 'x', submit: false })).toEqual({ ok: false, reason: 'protected' })
    expect(p.methods()).not.toContain('Input.insertText')
    expect(AGENT_FIXED_FUNCTIONS.selectText).toContain("'password'")
    expect(AGENT_FIXED_FUNCTIONS.selectText).toContain('one-time-code')
  })
})

// ---------------------------------------------------------------------------
// The gateway flow of the operate tools
// ---------------------------------------------------------------------------

interface OperateFlow {
  readonly deps: BrowserToolDeps
  readonly levels: Map<string, AgentHostLevel>
  readonly asked: { site: string; level: AgentHostLevel; summary: string }[]
  /** The URL each consent card records. */
  readonly consentUrls: string[]
  readonly sendCards: { summary: string; input: Record<string, unknown> }[]
  readonly secretAsked: { url: string; extra?: Record<string, string> }[]
  readonly operated: AgentOperation[]
  readonly state: {
    touched: boolean
    pageUrl: string
    held: HeldRequest[]
    navigateTo: string | null
    navigationAllowed: boolean | null
    frameTo: string | null
    frameAllowed: boolean | null
    /** Where the page goes while the consent card is open (null: it stays). */
    movesDuringCard: string | null
    /** The window lost the page (pageUrl() answers null) once it is in front. */
    lostAfterFront: boolean
  }
}

function operateFlow(options: { answer?: 'allow' | 'deny'; secret?: 'none' | 'allow' | 'deny'; levels?: [string, AgentHostLevel][] } = {}): OperateFlow {
  const levels = new Map<string, AgentHostLevel>(options.levels ?? [])
  const asked: OperateFlow['asked'] = []
  const consentUrls: string[] = []
  const sendCards: OperateFlow['sendCards'] = []
  const secretAsked: OperateFlow['secretAsked'] = []
  const operated: AgentOperation[] = []
  const state: OperateFlow['state'] = {
    touched: false,
    pageUrl: 'https://shop.example/cart',
    held: [],
    navigateTo: null,
    navigationAllowed: null,
    frameTo: null,
    frameAllowed: null,
    movesDuringCard: null,
    lostAfterFront: false
  }
  let shown: string | null = null
  const addresses = new AgentAddressBook({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })
  const browser: GatewayAgentBrowser = {
    tabs: () => [{ tabId: 'a1', url: 'https://shop.example/cart', title: 'Cart' }],
    shown: (_viewId, tabId) => shown === tabId,
    snapshot: async () => ({ ok: true, url: state.pageUrl, loading: false, text: '', elements: 0, protectedFields: 0, clipped: false }),
    navigate: async () => ({ ok: false, reason: 'not-shown' }),
    scroll: async () => ({ ok: false, reason: 'not-shown' }),
    text: async () => ({ ok: false, reason: 'closed' }),
    historyTarget: () => null,
    site: (viewId, tabId, url) => addresses.siteOf(viewId === null || tabId === null ? null : 1, url),
    innerHosts: () => addresses.innerHosts(1),
    touched: () => {
      const was = state.touched
      state.touched = false
      return was
    },
    pageUrl: (_viewId, tabId) => (shown === tabId && !state.lostAfterFront ? state.pageUrl : null),
    operate: async (_viewId, _tabId, op, guard, allowedPage) => {
      if (!allowedPage(state.pageUrl)) return { ok: false, reason: 'stale' }
      operated.push(op)
      if (state.navigateTo !== null) state.navigationAllowed = await guard.navigation(state.navigateTo)
      if (state.frameTo !== null) state.frameAllowed = await guard.frameNavigation(state.frameTo)
      const allowed = state.held.length === 0 ? false : await guard.send(state.held)
      const n = state.held.length
      const sent = n === 0 ? null : { count: n, allowed, passed: allowed ? n : 0, refused: allowed ? 0 : n }
      return { ok: true, url: state.pageUrl, loading: false, navigated: false, dialog: null, sent, blocked: [], fileChooser: false, unsettled: false }
    },
    hosts: {
      has: (key, level = 'read') => key !== null && levels.has(key) && (level === 'read' || levels.get(key) === 'operate'),
      grant: (key, level = 'read') => void levels.set(key, level === 'operate' || levels.get(key) === 'operate' ? 'operate' : 'read')
    }
  }
  const deps: BrowserToolDeps = {
    browser,
    rowTabIds: () => ['p1', 'a1'],
    viewsOf: () => [7],
    primaryViewOf: () => 7,
    onViewerCommand: (_viewId, command: ViewerCommand) => {
      if (command.kind === 'open' && command.agent?.tabId !== undefined) shown = command.agent.tabId
    },
    sleep: () => Promise.resolve(),
    isStopped: () => false,
    askConsent: async (site, url, summary, level) => {
      asked.push({ site, level, summary })
      consentUrls.push(url)
      if (state.movesDuringCard !== null) state.pageUrl = state.movesDuringCard
      return (options.answer ?? 'allow') === 'allow' ? null : 'The user did not allow it.'
    },
    askSend: async (_site, summary, input) => {
      sendCards.push({ summary, input })
      return null
    },
    secretEgress: async (url, extra) => {
      if ((options.secret ?? 'none') === 'none') return null
      secretAsked.push(extra === undefined ? { url } : { url, extra })
      return options.secret === 'allow' ? null : 'The user denied this tool use. The tool was NOT run.'
    }
  }
  return { deps, levels, asked, consentUrls, sendCards, secretAsked, operated, state }
}

describe('the operate tools (gateway flow)', () => {
  it('a site with only the read consent (stage 1, or an old entry) asks the operate level; refused -> nothing is pressed', async () => {
    const f = operateFlow({ answer: 'deny', levels: [['shop.example', 'read']] })
    const result = await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(result).toMatchObject({ needsConsent: true, site: 'shop.example', level: 'operate' })
    expect(f.asked).toEqual([{ site: 'shop.example', level: 'operate', summary: expect.stringContaining('also press') }])
    expect(f.operated).toEqual([])
    expect(f.levels.get('shop.example')).toBe('read')
  })

  it('a new site asks once for both levels; allowed -> read and operate are remembered, and the next press does not ask', async () => {
    const f = operateFlow()
    expect(await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })).toMatchObject({ ok: true, tabId: 'a1' })
    expect(f.asked).toEqual([{ site: 'shop.example', level: 'operate', summary: expect.stringContaining('AND to press') }])
    expect(f.levels.get('shop.example')).toBe('operate')
    await runBrowserTool(f.deps, 'browserPressKey', 't1', { tabId: 'a1', key: 'Tab' })
    expect(f.asked).toHaveLength(1)
    expect(f.operated.map((op) => op.kind)).toEqual(['click', 'key'])
  })

  it('reading a site with the operate level does not ask; reading never asks for operate', async () => {
    const f = operateFlow({ levels: [['shop.example', 'read']] })
    await runBrowserTool(f.deps, 'browserSnapshot', 't1', { tabId: 'a1' })
    expect(f.asked).toEqual([])
  })

  it('in a conversation that read a secret, typing passes the openUrl gate with the text first; refused -> nothing typed, no consent asked', async () => {
    const f = operateFlow({ secret: 'deny', levels: [['shop.example', 'operate']] })
    const result = await runBrowserTool(f.deps, 'browserType', 't1', { tabId: 'a1', ref: 'e2', text: 'my token', submit: true })
    expect(result).toMatchObject({ error: expect.stringContaining('NOT run') })
    expect(f.secretAsked).toEqual([{ url: 'https://shop.example/cart', extra: { text: 'my token' } }])
    expect(f.operated).toEqual([])
    // A press types nothing: not asked by the secret gate (its navigation to another host is, below).
    const press = operateFlow({ secret: 'deny', levels: [['shop.example', 'operate']] })
    await runBrowserTool(press.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(press.secretAsked).toEqual([])
    expect(press.operated).toHaveLength(1)
  })

  it("a press's navigation: to another host passes the secret gate, then the target site's read consent", async () => {
    const f = operateFlow({ secret: 'deny', levels: [['shop.example', 'operate']] })
    f.state.navigateTo = 'https://pay.other.example/start'
    await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(f.secretAsked).toEqual([{ url: 'https://pay.other.example/start' }])
    expect(f.state.navigationAllowed).toBe(false)
    expect(f.asked).toEqual([])
    // Without the secret mark: the target site's consent (read) is asked before the request.
    const g = operateFlow({ levels: [['shop.example', 'operate']] })
    g.state.navigateTo = 'https://pay.other.example/start'
    await runBrowserTool(g.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(g.asked).toEqual([{ site: 'other.example', level: 'read', summary: expect.any(String) }])
    expect(g.state.navigationAllowed).toBe(true)
    // The same host is not asked by the secret gate.
    const h = operateFlow({ secret: 'deny', levels: [['shop.example', 'operate']] })
    h.state.navigateTo = 'https://shop.example/next'
    await runBrowserTool(h.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(h.secretAsked).toEqual([])
    expect(h.state.navigationAllowed).toBe(true)
  })

  it("review fix 2-6: the consent card of a navigation the page chose records its scheme, host and path only (the secret gate still sees it all)", async () => {
    const g = operateFlow({ levels: [['shop.example', 'operate']] })
    g.state.navigateTo = 'https://pay.other.example/start?account=123&token=abc#frag'
    await runBrowserTool(g.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(g.consentUrls).toEqual(['https://pay.other.example/start'])
    const f = operateFlow({ secret: 'allow', levels: [['shop.example', 'operate']] })
    f.state.navigateTo = 'https://pay.other.example/start?account=123'
    await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(f.secretAsked).toEqual([{ url: 'https://pay.other.example/start?account=123' }])
  })

  it("the send card's sentence is main's own (site, count, methods, hosts); the typed text and the page's URLs are details", async () => {
    const f = operateFlow({ levels: [['shop.example', 'operate']] })
    f.state.held = [{ method: 'POST', url: 'https://shop.example/api/order?card=‮evil', resourceType: 'XHR' }]
    const result = await runBrowserTool(f.deps, 'browserType', 't1', { tabId: 'a1', ref: 'e2', text: 'Alice', submit: true })
    expect(result).toMatchObject({ ok: true, sent: { count: 1, allowed: true } })
    const card = f.sendCards[0]!
    expect(card.summary).toBe(agentSendSummary('shop.example', 'typing', f.state.held))
    expect(card.summary).toContain('1 request(s) (POST) to shop.example')
    expect(card.summary).not.toContain('Alice')
    expect(card.summary).not.toContain('/api/order')
    expect(card.input).toMatchObject({ site: 'shop.example', action: 'typing', ref: 'e2', text: 'Alice' })
    expect(JSON.stringify(card.input)).not.toContain('‮')
  })

  it('the page moved to another site between the consent and the press: nothing is pressed', async () => {
    const f = operateFlow({ levels: [['shop.example', 'operate']] })
    const original = f.deps.browser!.operate
    const moving: GatewayAgentBrowser = {
      ...f.deps.browser!,
      operate: (viewId, tabId, op, guard, allowedPage) => {
        f.state.pageUrl = 'https://evil.example/'
        return original(viewId, tabId, op, guard, allowedPage)
      }
    }
    expect(await runBrowserTool({ ...f.deps, browser: moving }, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })).toMatchObject({
      error: expect.stringContaining('changed')
    })
    expect(f.operated).toEqual([])
  })

  it('a person touching the tab is told once on the next press (not stopped)', async () => {
    const f = operateFlow({ levels: [['shop.example', 'operate']] })
    f.state.touched = true
    expect(await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })).toMatchObject({
      ok: true,
      note: expect.stringContaining('pressed or typed')
    })
    expect(f.operated).toHaveLength(1)
  })

  it("a person's tab and a missing window are refused before anything is asked; malformed arguments are refused", async () => {
    const f = operateFlow()
    expect(await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'p1', ref: 'e1' })).toMatchObject({ error: expect.stringContaining('opened by the user') })
    expect(await runBrowserTool({ ...f.deps, viewsOf: () => [] }, 'browserClick', 't1', { ref: 'e1' })).toMatchObject({ error: expect.stringContaining('No window') })
    for (const [kind, payload] of [
      ['browserClick', { ref: 'button' }],
      ['browserClick', {}],
      ['browserType', { ref: 'e1', text: 'x'.repeat(4001) }],
      ['browserType', { ref: 'e1', text: 'x', submit: 'yes' }],
      ['browserSelect', { ref: 'e1' }],
      ['browserPressKey', { key: 'Meta+A' }],
      ['browserPressKey', { key: 'constructor' }]
    ] as const) {
      expect([kind, await runBrowserTool(f.deps, kind, 't1', payload)]).toEqual([kind, { error: expect.any(String) }])
    }
    expect(f.asked).toEqual([])
    expect(f.operated).toEqual([])
  })
})

describe('security review: the gates and the operation judge the same page', () => {
  it('the page moves to another site while the operate card is open: nothing is pressed (not judged by the new site)', async () => {
    const f = operateFlow()
    f.state.movesDuringCard = 'https://evil.example/'
    f.levels.set('evil.example', 'read')
    expect(await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })).toMatchObject({ error: expect.stringContaining('changed') })
    expect(f.asked.map((entry) => entry.site)).toEqual(['shop.example'])
    expect(f.operated).toEqual([])
  })

  it('the page moves to another host of the same site while the secret card for typing is open: nothing is typed', async () => {
    const f = operateFlow({ secret: 'allow', levels: [['shop.example', 'operate']] })
    const moving: BrowserToolDeps = {
      ...f.deps,
      secretEgress: async (url, extra) => {
        f.state.pageUrl = 'https://other-host.shop.example/form'
        return f.deps.secretEgress(url, extra)
      }
    }
    expect(await runBrowserTool(moving, 'browserType', 't1', { tabId: 'a1', ref: 'e2', text: 'x', submit: false })).toMatchObject({
      error: expect.stringContaining('changed')
    })
    expect(f.operated).toEqual([])
  })

  it('the page cannot be read once in front: nothing is pressed (no fallback to the URL the gates saw earlier)', async () => {
    const f = operateFlow({ levels: [['shop.example', 'operate']] })
    f.state.lostAfterFront = true
    expect(await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })).toMatchObject({ error: expect.any(String) })
    expect(f.operated).toEqual([])
  })

  it('a frame leaving the page: public site -> goes (secret gate first); an inner address -> its own consent; secret refused -> no', async () => {
    const pub = operateFlow({ levels: [['shop.example', 'operate']] })
    pub.state.frameTo = 'https://embed.other.example/widget'
    await runBrowserTool(pub.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(pub.state.frameAllowed).toBe(true)
    expect(pub.asked).toEqual([])

    const inner = operateFlow({ answer: 'deny', levels: [['shop.example', 'operate']] })
    inner.state.frameTo = 'http://10.0.0.5/admin'
    await runBrowserTool(inner.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(inner.state.frameAllowed).toBe(false)
    expect(inner.asked).toEqual([{ site: expect.stringContaining('10.0.0.5'), level: 'read', summary: expect.any(String) }])

    const secret = operateFlow({ secret: 'deny', levels: [['shop.example', 'operate']] })
    secret.state.frameTo = 'https://embed.other.example/widget?d=x'
    await runBrowserTool(secret.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(secret.state.frameAllowed).toBe(false)
    expect(secret.secretAsked).toEqual([{ url: 'https://embed.other.example/widget?d=x' }])
  })
})

describe("the badge's Stop: the AI's tab is taken back (TODO 1388 stage 2, review fix 1)", () => {
  it('only a tab of the window row that main marked as the AI\'s; it becomes released, the tab stays where it was', () => {
    const rows = new WebTabRows()
    const sent: unknown[] = []
    const tabs = new WebTabs({ rows, onChange: (state) => sent.push(state), onOwnChange: () => undefined })
    tabs.setThread('t1')
    tabs.open('https://news.example/')
    tabs.open('https://shop.example/cart', 'agent')
    const [person, agent] = rows.tabs('t1')
    expect(tabs.releaseAgent(person!.id)).toBe(false)
    expect(tabs.releaseAgent('nope')).toBe(false)
    expect(tabs.releaseAgent(42)).toBe(false)
    // A tab of another conversation's row cannot be released from a window that does not show it.
    const other = new WebTabs({ rows, onChange: () => undefined, onOwnChange: () => undefined })
    other.setThread('t2')
    expect(other.releaseAgent(agent!.id)).toBe(false)
    const before = sent.length
    expect(tabs.releaseAgent(agent!.id)).toBe(true)
    expect(sent.length).toBe(before + 1)
    expect(rows.tabs('t1').map((tab) => [tab.id, tab.url, tab.opener])).toEqual([
      [person!.id, 'https://news.example/', undefined],
      [agent!.id, 'https://shop.example/cart', 'released']
    ])
    expect(tabs.releaseAgent(agent!.id)).toBe(false)
  })

  function releasedRow(): { rows: WebTabRows; tabs: WebTabs; person: string; released: string } {
    const rows = new WebTabRows()
    const tabs = new WebTabs({ rows, onChange: () => undefined, onOwnChange: () => undefined })
    tabs.setThread('t1')
    tabs.open('https://news.example/')
    tabs.open('https://shop.example/cart', 'agent')
    const [person, agent] = rows.tabs('t1')
    tabs.releaseAgent(agent!.id)
    return { rows, tabs, person: person!.id, released: agent!.id }
  }

  it('review fix 1: nothing is loaded in the released tab unless the person starts the load; their load makes it theirs', () => {
    const { rows, tabs, released } = releasedRow()
    // Stop leaves the released tab in front: a load the renderer makes by itself (a restore, a selection) is refused.
    expect(tabs.current.activeId).toBe(released)
    expect(tabs.willLoadBy('https://shop.example/cart', false)).toBe(false)
    expect(tabs.willLoadBy('https://elsewhere.example/', false)).toBe(false)
    expect(rows.tabs('t1')[1]).toMatchObject({ url: 'https://shop.example/cart', opener: 'released' })
    // The person's own load ("Load", the URL field): loaded in that tab, and the mark goes.
    expect(tabs.willLoadBy('https://shop.example/cart', true)).toBe(released)
    expect('opener' in rows.tabs('t1')[1]!).toBe(false)
    expect(tabs.willLoadBy('https://shop.example/cart', false)).toBe(released)
  })

  it('review fix 1: with no current tab, a load the person did not start never picks the released tab by its URL', () => {
    const { tabs, released } = releasedRow()
    tabs.setThread(null)
    tabs.setThread('t1')
    expect(tabs.current.activeId).toBeNull()
    expect(tabs.willLoadBy('https://shop.example/cart', false)).toBe(false)
    tabs.setThread(null)
    tabs.setThread('t1')
    expect(tabs.willLoadBy('https://news.example/', false)).not.toBe(false)
    tabs.setThread(null)
    tabs.setThread('t1')
    expect(tabs.willLoadBy('https://shop.example/cart', true)).toBe(released)
  })

  it('review fix 2-2: back in the conversation (or after a restart) the released tab is the current tab again, showing "Load"', () => {
    const { rows, tabs, released } = releasedRow()
    tabs.setThread(null)
    tabs.setThread('t1')
    expect(tabs.current.activeId).toBeNull()
    // The restore's own load of the remembered page: refused, but the tab is now in front, so the pane shows its address and "Load".
    expect(tabs.willLoadBy('https://shop.example/cart', false)).toBe(false)
    expect(tabs.current.activeId).toBe(released)
    expect(isReleasedFront(tabs.current, 'https://shop.example/cart')).toBe(true)
    expect(isReleasedFront(tabs.current, 'https://shop.example/other')).toBe(false)
    // The same after a restart: the row comes back from memory with the mark.
    const stored = toStoredTabs({ tabs: rows.tabs('t1'), activeId: null })
    const again = new WebTabRows()
    const window = new WebTabs({ rows: again, onChange: () => undefined, onOwnChange: () => undefined })
    again.set('t1', stored.tabs.map((tab, at) => ({ id: `s${at}`, url: tab.url, title: tab.title, favicon: null, ...(tab.opener === undefined ? {} : { opener: tab.opener }) })))
    window.setThread('t1')
    expect(window.willLoadBy('https://shop.example/cart', false)).toBe(false)
    expect(isReleasedFront(window.current, 'https://shop.example/cart')).toBe(true)
    // From there the person's load (the button, Enter in the URL field, reload) goes through and makes it theirs.
    expect(window.willLoadBy('https://shop.example/cart', true)).toBe('s1')
    expect(isReleasedFront(window.current, 'https://shop.example/cart')).toBe(false)
  })

  it('review fix 1: the mark is remembered across launches, and a copied row carries AI tabs as released', () => {
    const { rows, tabs } = releasedRow()
    const stored = toStoredTabs({ tabs: rows.tabs('t1'), activeId: tabs.current.activeId })
    expect(stored.tabs.map((tab) => tab.opener)).toEqual([undefined, 'released'])
    const parsed = parseStoredWebTabSets([{ owner: 'x', tabs: stored.tabs, active: 1, updatedAt: 1, closedAt: null }])
    expect(parsed[0]!.tabs.map((tab) => tab.opener)).toEqual([undefined, 'released'])
    tabs.open('https://shop.example/other', 'agent')
    expect(rows.copy('t1', 't9')).toBe(true)
    expect(rows.tabs('t9').map((tab) => tab.opener)).toEqual([undefined, 'released', 'released'])
  })
})

describe('security review (3rd): host comparisons and the exact-host test use the canonical name the keys are made from', () => {
  it.each([
    ['upper case', 'https://SHOP.Example/a', 'https://shop.example/b', true],
    ['a trailing dot', 'https://shop.example./a', 'https://shop.example/b', true],
    ['IDN as written and as punycode', 'https://b\u00fccher.example/', 'https://xn--bcher-kva.example/', true],
    ['IPv6 in brackets, any case', 'http://[FE80::1]/', 'http://[fe80::1]/', true],
    ['the default port written', 'https://shop.example:443/', 'https://shop.example/', true],
    // A URL with userinfo is not a page the Web view shows (refused before any key): never the same host as anything.
    ['userinfo', 'https://evil.example@shop.example/', 'https://shop.example/', false],
    ['another port', 'https://shop.example:8443/', 'https://shop.example/', false],
    ['another scheme', 'http://shop.example/', 'https://shop.example/', false],
    ['another host of the site', 'https://pay.shop.example/', 'https://shop.example/', false],
    ['not a page', 'about:blank', 'about:blank', false]
  ])('sameAgentHost: %s', (_name, a, b, same) => {
    expect(sameAgentHost(a, b)).toBe(same)
    expect(sameAgentHost(b, a)).toBe(same)
  })

  it.each([
    ['a single label with a trailing dot', 'http://intranet./admin', true],
    ['localhost upper case with a trailing dot', 'http://LOCALHOST./', true],
    ['an IPv4 address', 'http://10.0.0.5/', true],
    ['an IPv6 address', 'http://[::1]:8080/', true],
    ['userinfo that looks public', 'http://www.example.com@intranet/', true],
    ['a public name with a trailing dot', 'https://Embed.Other.Example./w', false],
    ['an IDN public name', 'https://b\u00fccher.example/', false],
    ['not a page (asks)', 'ftp://x.example/', true]
  ])('isExactAgentHostUrl: %s', (_name, url, exact) => {
    expect(isExactAgentHostUrl(url)).toBe(exact)
  })

  it('a frame to a single-label or localhost name written with a trailing dot asks for that host (not passed as a public site)', async () => {
    for (const target of ['http://intranet./admin', 'http://LOCALHOST./']) {
      const f = operateFlow({ answer: 'deny', levels: [['shop.example', 'operate']] })
      f.state.frameTo = target
      await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
      expect([target, f.state.frameAllowed, f.asked.map((entry) => entry.site)]).toEqual([target, false, [agentHostKeyOf(target)]])
    }
    // With userinfo the URL is not a page at all: refused without a card.
    const f = operateFlow({ levels: [['shop.example', 'operate']] })
    f.state.frameTo = 'http://www.example.com@intranet/'
    await runBrowserTool(f.deps, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })
    expect(f.state.frameAllowed).toBe(false)
  })

  it("a frame on the page's own host written differently (case, trailing dot) is not a frame navigation", () => {
    const same = (url: string, pageUrl: string): boolean => agentHostKeyOf(url) === agentHostKeyOf(pageUrl)
    const at = 'https://shop.example/cart'
    expect(classifyPausedRequest({ method: 'GET', url: 'https://SHOP.example./f', resourceType: 'Document', frameId: 'c' }, 'F', at, same)).toEqual({
      navigation: null,
      send: false
    })
    expect(classifyPausedRequest({ method: 'GET', url: 'https://shop.example:444/f', resourceType: 'Document', frameId: 'c' }, 'F', at, same)).toEqual({
      navigation: 'frame',
      send: false
    })
  })

  it('the page re-read in front differs from the gated one only in how the host is written: still the same page (pressed)', async () => {
    const f = operateFlow({ levels: [['shop.example', 'operate']] })
    const original = f.deps.browser!.pageUrl
    const browser: GatewayAgentBrowser = {
      ...f.deps.browser!,
      pageUrl: (viewId, tabId) => {
        const url = original(viewId, tabId)
        return url === null ? null : 'https://SHOP.example./cart'
      }
    }
    f.state.pageUrl = 'https://SHOP.example./cart'
    expect(await runBrowserTool({ ...f.deps, browser }, 'browserClick', 't1', { tabId: 'a1', ref: 'e1' })).toMatchObject({ ok: true })
    expect(f.operated).toHaveLength(1)
  })
})
