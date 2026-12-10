/**
 * TODO 1388 stage 2 (ARCHITECTURE 7.6.10 13.): the AI presses, types, picks an option or presses a key in its own shown tab. Pure: neither
 * electron nor a real page is touched here (tests pass a fake debugger and fake events).
 *
 * One operation, in this order (any failure before the input leaves the page untouched):
 *  1. the ref (`e12`) must be one of the last snapshot's, on the same document (`loaderId`), and the element must still have the same role
 *     and name (`Accessibility.getPartialAXTree`) - otherwise `stale` (the AI takes a new snapshot);
 *  2. typing refuses a password field (the same rules as the snapshot's `[protected]`);
 *  3. a press is aimed at the centre of the element's box after scrolling it into view, and the app's fixed hit test (in an isolated
 *     world, so the page cannot change its answer) must say a press there lands on the element - otherwise `obscured` (a transparent
 *     cover, an iframe of another site over it);
 *  4. **the operation window**: from just before the input until the page settles (no request and not loading for `quietMs`, at most
 *     `maxMs` after the input or the last answer), every request of the page is paused (`Fetch`, request stage) and:
 *     - a navigation of the main frame (a link, a form, a script, a redirect) goes only if `guard.navigation` allows its URL (the site
 *       consent, the inner-address check and, in a conversation that read a secret, the `openUrl` gate - decided by the caller);
 *     - a frame inside the page leaving the page's host (a link or a form aimed at an iframe) goes only if `guard.frameNavigation`
 *       allows it (security review: the secret gate and the inner-address check; a public site's frame needs no consent, as in stage 1);
 *     - the page's own POST (a form, in the page or in any of its frames) and a same-site request of any other kind that is not GET /
 *       HEAD / OPTIONS (XHR, Fetch, a beacon / ping, `Other`) are held and asked once per operation (`guard.send`; owner decision
 *       2026-12-10, widened to the narrow side by the security review). Everything else (GETs, other sites' XHR / beacons) goes on;
 *     - a JavaScript dialog the page opens is closed (an alert accepted, confirm / prompt / beforeunload dismissed) and reported; a file
 *       chooser is intercepted (no OS dialog, nothing chosen) and reported;
 *  5. the AI's input runs with the "AI's input" mark (`withInput`), so it never opens the gate to the OS or counts as a person's touch.
 * Nothing of the page, the typed text or the requests' URLs is logged here.
 */
import { sameAgentHost } from './agent-hosts.js'
import {
  AGENT_FETCH_PATTERNS,
  AGENT_FIXED_FUNCTIONS,
  AGENT_WORLD_NAME,
  AgentCdpError,
  type AgentCdp,
  isProtectedField,
  type AgentCdpFailure,
  type AgentRef,
  type AxNodeLike
} from './agent-snapshot.js'

/** The keys `browserPressKey` may press (nothing else: no modifiers, no shortcuts). */
export const AGENT_KEYS: Readonly<Record<string, { readonly key: string; readonly code: string; readonly keyCode: number; readonly text?: string }>> =
  Object.freeze({
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    Home: { key: 'Home', code: 'Home', keyCode: 36 },
    End: { key: 'End', code: 'End', keyCode: 35 }
  })

/** The most characters one `browserType` may type. */
export const MAX_AGENT_TYPE_CHARS = 4_000

export type AgentOperation =
  | { readonly kind: 'click'; readonly ref: string }
  | { readonly kind: 'type'; readonly ref: string; readonly text: string; readonly submit: boolean }
  | { readonly kind: 'select'; readonly ref: string; readonly value: string }
  | { readonly kind: 'key'; readonly key: string }

/** The refs of the tab's last snapshot (main only, memory only). */
export interface AgentRefTable {
  readonly loaderId: string | null
  /** Review fix 6: the page's URL at the snapshot without its fragment (`refPageUrl`): a `pushState` inside the same document stales the refs. */
  readonly url: string | null
  readonly refs: ReadonlyMap<string, AgentRef>
}

/** The URL a ref table is bound to: the page's URL without its `#` part (null when it cannot be parsed). */
export function refPageUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

/** Review fix 3: the most held sends one card shows (the rest are asked on the next card, never let through with it). */
export const MAX_SENDS_PER_CARD = 10

/**
 * Review fix 2-4: the most questions (navigation, frame and send cards) one operation asks. A page that keeps making new requests gets
 * the rest refused without a card (the person is not shown an endless row of cards, and the call returns).
 */
export const MAX_QUESTIONS_PER_OPERATION = 6

/** What one send answer covers: the method, the origin and the path (never the query: the same endpoint with other data is the same send). */
function sendKeyOf(request: HeldRequest): string {
  try {
    const parsed = new URL(request.url)
    return `${request.method.toUpperCase()} ${parsed.origin}${parsed.pathname}`
  } catch {
    return `${request.method.toUpperCase()} ?${request.url}`
  }
}

/** One request the operation window held (what main tells the person; the page's body is never read). */
export interface HeldRequest {
  readonly method: string
  readonly url: string
  /** `Document` (the page's own form) or `XHR` / `Fetch`. */
  readonly resourceType: string
}

export interface AgentOperationGuard {
  /** A navigation of the main frame the operation started, to `url`: true lets it go (asked before anything is requested from there). */
  navigation(url: string): Promise<boolean>
  /** A frame inside the page navigating to `url`, a host other than the page's: true lets it go. */
  frameNavigation(url: string): Promise<boolean>
  /** The sends held in this operation: true lets them all go. Asked at most once per operation (and page). */
  send(held: readonly HeldRequest[]): Promise<boolean>
  /** True once the conversation stopped or the app is ending: everything held is refused and the window closes. */
  stopped(): boolean
  /**
   * Review fix 2-4: the time (ms, cumulative) the guard has spent waiting for the person's answers to cards. Only this extends the
   * operation window; looking up names and cards that passed by themselves do not. Absent: nothing extends it.
   */
  personWaitMs?(): number
}

export interface AgentOperationEnv {
  readonly cdp: AgentCdp
  /** Subscribes to the page's debugger events; returns the unsubscribe. */
  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void
  getURL(): string
  isLoading(): boolean
  /** Runs `fn` with the AI's input mark set on the view (`WebViewHost.withAgentInput`). */
  withInput<T>(fn: () => Promise<T>): Promise<T>
  sleep(ms: number): Promise<void>
  now(): number
  /** Whether a request to `url` goes to the same site as the page at `pageUrl` (the site consent's key). */
  sameSite(url: string, pageUrl: string): boolean
}

/** How long the operation window waits (tests shorten it). */
export interface AgentOperationTiming {
  /** The page counts as settled after this long without a request while not loading. */
  readonly quietMs: number
  /** Held requests are asked about once nothing new was held for this long (so one answer covers a burst). */
  readonly collectMs: number
  /**
   * The window closes this long after the input even if the page keeps requesting (review fix 2: an absolute bound; only the time the
   * person's answers took is added to it).
   */
  readonly maxMs: number
  /** Review fix 3: how long one send answer covers the same requests (method, origin, path) after it was given. */
  readonly answerMs: number
  readonly tickMs: number
}

export const AGENT_OPERATION_TIMING: AgentOperationTiming = Object.freeze({ quietMs: 500, collectMs: 200, maxMs: 5_000, answerMs: 5_000, tickMs: 100 })

export type AgentOperateFailure =
  | 'unknown-ref'
  | 'stale'
  | 'obscured'
  | 'protected'
  | 'not-field'
  | 'not-select'
  | 'no-option'
  | 'disabled'
  /** Review fix 5: the keyboard focus was not (or no longer) on the element, or it was inside a frame of the page. */
  | 'not-focused'
  /** Review fix 4: the call was stopped (the turn stopped or was interrupted, or the app is ending) before the input. */
  | 'stopped'
  | AgentCdpFailure

export interface AgentDialog {
  readonly type: string
  /** The page's text, one line, clipped (it is page data: the gateway marks it so). */
  readonly message: string
}

export type AgentOperateOutcome =
  | {
      readonly ok: true
      readonly url: string
      readonly loading: boolean
      /** The main frame moved to another document during the window. */
      readonly navigated: boolean
      readonly dialog: AgentDialog | null
      /** The sends held and how the person answered (null: nothing was held). */
      /**
       * The sends the operation made the page try: `passed` went out (allowed, or covered by an answer), `refused` did not (review fix
       * 2-5: a first card allowed and a second refused are reported apart). `allowed` = nothing was refused.
       */
      readonly sent: { readonly count: number; readonly allowed: boolean; readonly passed: number; readonly refused: number } | null
      /** Main-frame navigations that were refused (their hosts). */
      readonly blocked: readonly string[]
      /** The page opened a file chooser (nothing was chosen). */
      readonly fileChooser: boolean
      /** The window closed while the page was still requesting (`maxMs`). */
      readonly unsettled: boolean
    }
  | { readonly ok: false; readonly reason: AgentOperateFailure }

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Roles whose element takes typed text. */
const TYPE_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat
}

function stringOf(value: { readonly value?: unknown } | undefined): string {
  const raw = value?.value
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return ''
}

/** The host of `url` for the outcome and the logs only (never the path or the query; never compared - see `sameAgentHost`). */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** Which gate a navigation passes: the main frame's, a frame's inside the page (leaving the page's host), or none. */
export type PausedNavigation = 'main' | 'frame' | null

/**
 * How the window treats one paused request (pure).
 *  - `Document` of the main frame: a navigation; with an unsafe method also a send (wherever it goes).
 *  - `Document` of another frame: a navigation of that frame when it leaves the page's host; with an unsafe method a send (any site -
 *    a form aimed at an iframe is the page's own POST; security review, the narrow side).
 *  - Any other request with an unsafe method to the page's site: a send (XHR, Fetch, a beacon / ping, `Other`; security review).
 *  - Everything else goes on (GETs, prefetches, another site's XHR / beacons - the owner decision's line).
 */
export function classifyPausedRequest(
  request: { readonly method: string; readonly url: string; readonly resourceType: string; readonly frameId: string | null },
  mainFrameId: string,
  pageUrl: string,
  sameSite: (url: string, pageUrl: string) => boolean
): { readonly navigation: PausedNavigation; readonly send: boolean } {
  const method = request.method.toUpperCase()
  const unsafe = !SAFE_METHODS.has(method)
  if (request.resourceType === 'Document') {
    if (request.frameId === mainFrameId) return { navigation: 'main', send: unsafe }
    // Security review (3rd): the canonical host comparison the keys use (case, trailing dot, IDN, port, scheme).
    const leaves = !sameAgentHost(request.url, pageUrl)
    return { navigation: leaves ? 'frame' : null, send: unsafe }
  }
  if (unsafe && sameSite(request.url, pageUrl)) return { navigation: null, send: true }
  return { navigation: null, send: false }
}

interface Held {
  readonly requestId: string
  readonly request: HeldRequest
  readonly navigation: PausedNavigation
  readonly send: boolean
  /** When it was held (a page that keeps requesting must not keep the first request waiting until the bound). */
  readonly at: number
}

/** Whether the element still is what the ref was handed out for (same role and name). */
async function sameElement(cdp: AgentCdp, ref: AgentRef): Promise<AxNodeLike | null> {
  const result = (await cdp.send('Accessibility.getPartialAXTree', { backendNodeId: ref.backendNodeId, fetchRelatives: false })) as {
    nodes?: unknown
  } | null
  const nodes = Array.isArray(result?.nodes) ? (result.nodes as AxNodeLike[]) : []
  const node = nodes.find((item) => item.backendDOMNodeId === ref.backendNodeId) ?? nodes[0]
  if (node === undefined) return null
  if (stringOf(node.role) !== ref.role || oneLine(stringOf(node.name)) !== ref.name) return null
  return node
}

/** The centre of the element's content box (CSS px of the viewport), or null when it has none (hidden, removed). */
async function centreOf(cdp: AgentCdp, backendNodeId: number): Promise<{ x: number; y: number } | null> {
  const box = (await cdp.send('DOM.getBoxModel', { backendNodeId })) as { model?: { content?: unknown } } | null
  const quad = box?.model?.content
  if (!Array.isArray(quad) || quad.length < 8 || !quad.every((n) => typeof n === 'number' && Number.isFinite(n))) return null
  const q = quad as number[]
  return { x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4, y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4 }
}

/** Calls one of the app's fixed functions on the element in the isolated world; the value it returned. */
async function callFixed(cdp: AgentCdp, objectId: string, fn: string, args: readonly unknown[]): Promise<unknown> {
  const result = (await cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: fn,
    arguments: args.map((value) => ({ value })),
    returnByValue: true
  })) as { result?: { value?: unknown }; exceptionDetails?: unknown } | null
  if (result?.exceptionDetails !== undefined) return null
  return result?.result?.value
}

/** Resolves the element in a fresh isolated world of the main frame. */
async function resolveIsolated(cdp: AgentCdp, frameId: string, backendNodeId: number): Promise<string | null> {
  const world = (await cdp.send('Page.createIsolatedWorld', { frameId, worldName: AGENT_WORLD_NAME })) as { executionContextId?: unknown } | null
  const contextId = world?.executionContextId
  if (typeof contextId !== 'number') return null
  const resolved = (await cdp.send('DOM.resolveNode', { backendNodeId, executionContextId: contextId })) as {
    object?: { objectId?: unknown }
  } | null
  const objectId = resolved?.object?.objectId
  return typeof objectId === 'string' ? objectId : null
}

/** Review fix 5: where the keyboard focus of the main frame's document is ('frame' = inside an iframe / frame / object / embed). */
async function documentFocus(cdp: AgentCdp, frameId: string): Promise<'ok' | 'frame' | 'none' | 'unknown'> {
  const doc = (await cdp.send('DOM.getDocument', { depth: 0 })) as { root?: { backendNodeId?: unknown } } | null
  const backendNodeId = doc?.root?.backendNodeId
  if (typeof backendNodeId !== 'number') return 'frame'
  const objectId = await resolveIsolated(cdp, frameId, backendNodeId)
  if (objectId === null) return 'frame'
  const kind = await callFixed(cdp, objectId, AGENT_FIXED_FUNCTIONS.focusKind, [])
  // Anything the function did not answer counts as a frame (closed side).
  return kind === 'ok' || kind === 'none' ? kind : 'frame'
}

async function pressKey(cdp: AgentCdp, name: string): Promise<void> {
  const key = AGENT_KEYS[name]
  if (key === undefined) return
  const common = { key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode }
  await cdp.send('Input.dispatchKeyEvent', key.text === undefined ? { type: 'rawKeyDown', ...common } : { type: 'keyDown', text: key.text, ...common })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
}

/** Runs one operation on the AI's shown tab (the caller made sure it is the AI's tab, shown, with the site's operate consent). */
export async function runAgentOperation(
  env: AgentOperationEnv,
  table: AgentRefTable | null,
  op: AgentOperation,
  guard: AgentOperationGuard,
  timing: AgentOperationTiming = AGENT_OPERATION_TIMING
): Promise<AgentOperateOutcome> {
  const { cdp } = env
  try {
    const ref = op.kind === 'key' ? null : (table?.refs.get(op.ref) ?? null)
    if (op.kind !== 'key' && ref === null) return { ok: false, reason: 'unknown-ref' }
    const frame = await cdp.mainFrame()
    if (frame === null) return { ok: false, reason: 'stale' }
    if (ref !== null && (table === null || table.loaderId === null || table.loaderId !== frame.loaderId)) return { ok: false, reason: 'stale' }
    // Review fix 6: the same document moved (`pushState`, `replaceState`): the snapshot no longer describes it.
    if (ref !== null && (table === null || table.url === null || refPageUrl(env.getURL()) !== table.url)) return { ok: false, reason: 'stale' }

    let objectId: string | null = null
    if (ref !== null) {
      let node: AxNodeLike | null
      try {
        node = await sameElement(cdp, ref)
      } catch (err) {
        if (err instanceof AgentCdpError && (err.reason === 'detached' || err.reason === 'timeout')) throw err
        node = null
      }
      if (node === null) return { ok: false, reason: 'stale' }
      if (op.kind === 'type') {
        if (!TYPE_ROLES.has(ref.role)) return { ok: false, reason: 'not-field' }
        const protectedNodes = await cdp.protectedFields()
        if (protectedNodes.has(ref.backendNodeId) || isProtectedField(node, protectedNodes)) return { ok: false, reason: 'protected' }
      }
      objectId = await resolveIsolated(cdp, frame.frameId, ref.backendNodeId)
      if (objectId === null) return { ok: false, reason: 'stale' }
    }

    // A press: aim at the centre after scrolling it into view, and make sure the press would land on the element itself.
    let point: { x: number; y: number } | null = null
    if (op.kind === 'click' && ref !== null && objectId !== null) {
      try {
        await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: ref.backendNodeId })
        point = await centreOf(cdp, ref.backendNodeId)
      } catch (err) {
        if (err instanceof AgentCdpError && (err.reason === 'detached' || err.reason === 'timeout')) throw err
        point = null
      }
      if (point === null) return { ok: false, reason: 'stale' }
      if ((await callFixed(cdp, objectId, AGENT_FIXED_FUNCTIONS.hitTest, [point.x, point.y])) !== true) return { ok: false, reason: 'obscured' }
    }

    return await operationWindow(env, frame.frameId, guard, timing, async () => {
      if (op.kind === 'click' && point !== null && objectId !== null) {
        const { x, y } = point
        const target = objectId
        return env.withInput(async (): Promise<AgentOperateFailure | null> => {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
          // Review fix 5: the page's `mousemove` / `:hover` can bring something over the element; look again right before the press.
          if (guard.stopped()) return 'stopped'
          if ((await callFixed(cdp, target, AGENT_FIXED_FUNCTIONS.hitTest, [x, y])) !== true) return 'obscured'
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
          return null
        })
      }
      if (op.kind === 'type' && objectId !== null) {
        const target = objectId
        /** Review fix 5: the focus must still be on the element right before each input (the page can move it to another frame). */
        const focused = async (): Promise<boolean> => (await callFixed(cdp, target, AGENT_FIXED_FUNCTIONS.isFocused, [])) === true
        // Review fix 2-9: the select-all (it focuses the field) runs under the AI's input mark too, so it lends no person's grant.
        return env.withInput(async (): Promise<AgentOperateFailure | null> => {
          if (guard.stopped()) return 'stopped'
          const selected = await callFixed(cdp, target, AGENT_FIXED_FUNCTIONS.selectText, [])
          if (selected !== 'ok') return selected === 'disabled' ? 'disabled' : selected === 'protected' ? 'protected' : 'not-field'
          // `insertText` makes no input event (spike 45 (a)); the Enter of `submit` does, under the mark.
          if (op.text !== '') {
            if (guard.stopped()) return 'stopped'
            if (!(await focused())) return 'not-focused'
            await cdp.send('Input.insertText', { text: op.text })
          }
          if (op.submit) {
            if (guard.stopped()) return 'stopped'
            if (!(await focused())) return 'not-focused'
            await pressKey(cdp, 'Enter')
          }
          return null
        })
      }
      if (op.kind === 'select' && objectId !== null) {
        const target = objectId
        // Review fix 2-9: the pick (it fires `input` / `change`) runs under the AI's input mark.
        return env.withInput(async (): Promise<AgentOperateFailure | null> => {
          if (guard.stopped()) return 'stopped'
          const picked = await callFixed(cdp, target, AGENT_FIXED_FUNCTIONS.selectOption, [op.value])
          if (picked === 'ok') return null
          return picked === 'no-option' || picked === 'disabled' ? picked : 'not-select'
        })
      }
      if (op.kind === 'key') {
        // Review fix 5: a key never goes into a frame of the page (maybe another site's document) - the focus is looked at first.
        if (guard.stopped()) return 'stopped'
        if ((await documentFocus(cdp, frame.frameId)) === 'frame') return 'not-focused'
        await env.withInput(() => pressKey(cdp, op.key))
        return null
      }
      return 'stale'
    })
  } catch (err) {
    return { ok: false, reason: err instanceof AgentCdpError ? err.reason : 'failed' }
  }
}

/**
 * The operation window around `input`: interception on, the input, then wait for the page to settle while deciding what was held;
 * interception off. `input` returns a failure reason to stop early (nothing was pressed or typed then).
 */
async function operationWindow(
  env: AgentOperationEnv,
  mainFrameId: string,
  guard: AgentOperationGuard,
  timing: AgentOperationTiming,
  input: () => Promise<AgentOperateFailure | null>
): Promise<AgentOperateOutcome> {
  const { cdp } = env
  // Review fix 4: a call stopped before its input never inputs (and never turns interception on).
  if (guard.stopped()) return { ok: false, reason: 'stopped' }
  const startUrl = env.getURL()
  const pending: Held[] = []
  const blocked: string[] = []
  const navigationAnswers = new Map<string, boolean>()
  /**
   * Review fix 3: what one send answer covers - exactly the requests shown on the card (method + origin + path), until `answerMs` after
   * the answer. Anything else (another path, another site's form, a request after the time) is asked again.
   */
  const approved = new Map<string, number>()
  /** Review fix 3: after one refusal, every send of this window is refused (the person said no to this operation's sending). */
  let refusedSends = false
  /** Review fix 2-5: the sends that went out and the ones refused, counted apart (a first card allowed, a second refused). */
  let passedCount = 0
  let refusedCount = 0
  let dialog: AgentDialog | null = null
  let fileChooser = false
  /** The last time something the window has to wait for happened (a held request, a dialog, an answer). Passed-through GETs do not count. */
  let lastActivity = env.now()
  /** Review fix 2-4: how many questions this operation asked (navigations, frames, send cards); past the cap the rest is refused unasked. */
  let questions = 0
  /** Review fix 2-4: the person's answering time at the start (`personWaitMs` is cumulative); only what is added after extends the window. */
  const personAtStart = guard.personWaitMs?.() ?? 0
  /** The absolute end of the window, known once the input was made (null before). */
  let deadline: (() => number) | null = null
  let closing = false

  const settle = (requestId: string, go: boolean): void => {
    const sent = go ? cdp.send('Fetch.continueRequest', { requestId }) : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
    // The request may be gone already (the page or the person moved on): nothing more to do with it.
    sent.catch(() => undefined)
  }
  /** Refuses one held request without asking (a navigation is reported as blocked, a send is counted as refused). */
  const refuse = (held: Held): void => {
    settle(held.requestId, false)
    if (held.navigation !== null) blocked.push(hostOf(held.request.url))
    if (held.send) refusedCount += 1
  }
  /** Review fix 2-4: the window may no longer ask - it was stopped, its bound passed, or it asked as many questions as one operation may. */
  const mayAsk = (): boolean => !guard.stopped() && !(deadline !== null && env.now() >= deadline()) && questions < MAX_QUESTIONS_PER_OPERATION
  /** Runs one of the guard's questions (a failure counts as a refusal). */
  const asking = async (question: () => Promise<boolean>): Promise<boolean> => {
    if (!mayAsk()) return false
    questions += 1
    try {
      return await question()
    } catch {
      return false
    }
  }

  const unsubscribe = env.onEvent((method, params) => {
    if (method === 'Fetch.requestPaused') {
      const requestId = params['requestId']
      const request = params['request'] as { url?: unknown; method?: unknown } | undefined
      if (typeof requestId !== 'string') return
      const url = typeof request?.url === 'string' ? request.url : ''
      const verb = typeof request?.method === 'string' ? request.method : 'GET'
      const resourceType = typeof params['resourceType'] === 'string' ? params['resourceType'] : ''
      const frameId = typeof params['frameId'] === 'string' ? params['frameId'] : null
      const kind = classifyPausedRequest({ method: verb, url, resourceType, frameId }, mainFrameId, env.getURL(), env.sameSite)
      if (kind.navigation === null && !kind.send) {
        // Review fix 2: a request let through at once (a poll, an image) is not activity: the page can still be quiet.
        settle(requestId, true)
        return
      }
      lastActivity = env.now()
      const held: Held = { requestId, request: { method: verb.toUpperCase(), url, resourceType }, navigation: kind.navigation, send: kind.send, at: env.now() }
      // Arriving while the window is closing: refused (never let through unasked).
      if (closing || guard.stopped()) {
        refuse(held)
        return
      }
      pending.push(held)
      return
    }
    if (method === 'Page.javascriptDialogOpening') {
      const type = typeof params['type'] === 'string' ? params['type'] : 'alert'
      const message = typeof params['message'] === 'string' ? oneLine(params['message']) : ''
      dialog ??= { type, message }
      lastActivity = env.now()
      // An alert has only OK; a confirm, a prompt or a beforeunload is dismissed (the page stays, nothing is confirmed).
      cdp.send('Page.handleJavaScriptDialog', { accept: type === 'alert' }).catch(() => undefined)
      return
    }
    if (method === 'Page.fileChooserOpened') {
      fileChooser = true
      lastActivity = env.now()
    }
  })

  /**
   * Decides everything held so far: navigations one by one (each URL once), then the sends - each card shows what it lets go. Review
   * fix 2-4: once the window may no longer ask (stopped, past its bound, out of questions), the rest is refused without asking.
   */
  const decide = async (): Promise<void> => {
    while (pending.length > 0) {
      const batch = pending.splice(0)
      const sends: Held[] = []
      for (const held of batch) {
        if (held.navigation !== null) {
          const asked = `${held.navigation} ${held.request.url}`
          let go = navigationAnswers.get(asked)
          if (go === undefined) {
            if (!mayAsk()) {
              refuse(held)
              continue
            }
            const url = held.request.url
            go = await asking(() => (held.navigation === 'main' ? guard.navigation(url) : guard.frameNavigation(url)))
            navigationAnswers.set(asked, go)
          }
          if (!go || guard.stopped()) {
            refuse(held)
            continue
          }
        }
        if (held.send) sends.push(held)
        else settle(held.requestId, true)
      }
      // The sends: refused after a refusal; covered by an earlier card (same method, origin and path, still in time); else asked.
      const toAsk: Held[] = []
      for (const held of sends) {
        if (refusedSends || guard.stopped()) {
          refusedSends = true
          refuse(held)
          continue
        }
        const until = approved.get(sendKeyOf(held.request))
        if (until !== undefined && env.now() <= until) {
          passedCount += 1
          settle(held.requestId, true)
        } else toAsk.push(held)
      }
      // At most `MAX_SENDS_PER_CARD` requests per card: what the card cannot show is asked on the next card, never let through with it.
      for (let at = 0; at < toAsk.length; at += MAX_SENDS_PER_CARD) {
        const chunk = toAsk.slice(at, at + MAX_SENDS_PER_CARD)
        const allowed = !refusedSends && mayAsk() && (await asking(() => guard.send(chunk.map((held) => held.request))))
        if (allowed && !guard.stopped()) {
          const until = env.now() + timing.answerMs
          for (const held of chunk) {
            approved.set(sendKeyOf(held.request), until)
            passedCount += 1
            settle(held.requestId, true)
          }
        } else {
          refusedSends = true
          for (const held of chunk) refuse(held)
        }
      }
      lastActivity = env.now()
    }
  }

  let armed = false
  try {
    await cdp.send('Fetch.enable', { patterns: AGENT_FETCH_PATTERNS })
    armed = true
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => undefined)
    const refused = await input()
    if (refused !== null) {
      // Review fix 2-8: the operation did nothing (or stopped half way): what the page held meanwhile is refused without a card.
      closing = true
      for (const held of pending.splice(0)) refuse(held)
      return { ok: false, reason: refused }
    }
    const inputAt = env.now()
    lastActivity = inputAt
    // Review fix 2 / 2-4: an absolute bound from the input; only the time the person spent answering cards extends it (not the name
    // look-ups or the cards that passed by themselves - `personWaitMs`).
    const bound = (): number => inputAt + timing.maxMs + Math.max(0, (guard.personWaitMs?.() ?? 0) - personAtStart)
    deadline = bound
    let unsettled = false
    for (;;) {
      if (guard.stopped()) break
      const now = env.now()
      if (now >= bound()) {
        unsettled = pending.length > 0 || env.isLoading() || now - lastActivity < timing.quietMs
        break
      }
      const oldest = pending[0]
      if (oldest !== undefined && (now - lastActivity >= timing.collectMs || now - oldest.at >= timing.collectMs)) {
        await decide()
        continue
      }
      if (pending.length === 0 && !env.isLoading() && now - lastActivity >= timing.quietMs) break
      await env.sleep(timing.tickMs)
    }
    closing = true
    // Anything held at the very end is asked only while the window still may (never let through by closing the window).
    await decide()
    const url = env.getURL()
    const sentCount = passedCount + refusedCount
    return {
      ok: true,
      url,
      loading: env.isLoading(),
      navigated: url !== startUrl,
      dialog,
      sent: sentCount > 0 ? { count: sentCount, allowed: refusedCount === 0, passed: passedCount, refused: refusedCount } : null,
      blocked: [...new Set(blocked)],
      fileChooser,
      unsettled
    }
  } finally {
    closing = true
    // Refuse whatever is still held (a stop, an error) before interception ends, so nothing goes out unasked.
    for (const held of pending.splice(0)) settle(held.requestId, false)
    if (armed) await cdp.send('Fetch.disable', {}).catch(() => undefined)
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined)
    unsubscribe()
  }
}
