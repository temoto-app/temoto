/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10): what the AI may send to the page over the debugger, and how the accessibility tree becomes the
 * text of `browserSnapshot`. Pure: neither electron nor a real page is touched here (tests pass a fake debugger).
 *
 * - **A fixed allowlist of methods** (`AGENT_CDP_METHODS`), each with a check of its parameters (`AGENT_CDP_PARAMS`). `Page.navigate`
 *   (it skips `will-navigate`, spike 43 fact 4), `Runtime.evaluate` and every other way to run the AI's code, `Network.*`, `Storage.*`,
 *   `Emulation.*`, `Browser.*` and `Target.*` are not in it. Navigation goes through `WebViewHost.load` / the navigation history only.
 *   Stage 2 (7.6.10 13.) adds only what a press needs, each with main's fixed parameters: `Input.*` (keys from a table, no modifiers or
 *   editing commands), `Runtime.callFunctionOn` (only `AGENT_FIXED_FUNCTIONS`, in the app's isolated world), `Fetch.*` (the one pause
 *   pattern; continue without rewriting, fail as `BlockedByClient`), dialogs (never with prompt text) and the file chooser interception.
 * - Stage 2: a snapshot numbers the interactive elements (`[e1]`); main keeps the refs per tab with the document's `loaderId`.
 * - **Passwords are never returned.** Spike 45 (b): the accessibility tree masks a password field's value as bullets (one per character,
 *   so the length leaks), and once the page switches it to `type=text` ("show password") the value is in the tree in clear. So a field is
 *   `[protected]` - no value, no length - when it is `input[type=password]`, has `autocomplete=current-password / new-password`, is named
 *   like a password, or its value is only bullets; and its subtree is never walked. `DOM.getDocument` with `pierce` carries the value in
 *   the user-agent shadow tree (spike 45 (b)), so only `depth: 0` without `pierce` is ever sent.
 */

/**
 * TODO 1388 stage 2: the app's own functions run on an element in an isolated world (`Runtime.callFunctionOn`). The AI never passes code:
 * `Runtime.callFunctionOn` is refused unless its `functionDeclaration` is exactly one of these. They run in an isolated world, so a page
 * that replaced `Node.prototype.contains` or `elementFromPoint` in its own world cannot change their answer.
 */
export const AGENT_FIXED_FUNCTIONS = Object.freeze({
  /** Whether the element (or its descendant) is what a press at viewport point (x, y) would hit (a covering element answers false). */
  hitTest: `function (x, y) {
  const root = this.getRootNode()
  const scope = root && typeof root.elementFromPoint === 'function' ? root : document
  const hit = scope.elementFromPoint(x, y)
  return hit !== null && (hit === this || this.contains(hit))
}`,
  /** Focuses a text field and selects its whole value (so the typed text replaces it). */
  selectText: `function () {
  const secret = /(^|\\s)(current-password|new-password|one-time-code)(\\s|$)/
  if ((this instanceof HTMLInputElement && String(this.type).toLowerCase() === 'password') || secret.test(String(this.getAttribute('autocomplete') || '').toLowerCase())) return 'protected'
  if ((this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) && typeof this.select === 'function') {
    if (this.disabled || this.readOnly) return 'disabled'
    this.focus()
    this.select()
    return 'ok'
  }
  if (this instanceof HTMLElement && this.isContentEditable) {
    this.focus()
    const range = document.createRange()
    range.selectNodeContents(this)
    const selection = window.getSelection()
    if (selection !== null) { selection.removeAllRanges(); selection.addRange(range) }
    return 'ok'
  }
  return 'not-field'
}`,
  /** Picks the option of a select element whose value, or else whose label, equals the argument; fires input and change. */
  selectOption: `function (wanted) {
  if (!(this instanceof HTMLSelectElement)) return 'not-select'
  if (this.disabled) return 'disabled'
  const options = Array.from(this.options)
  const option = options.find((o) => o.value === wanted) || options.find((o) => (o.label || o.text).trim() === String(wanted).trim())
  if (option === undefined || option.disabled) return 'no-option'
  this.focus()
  option.selected = true
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return 'ok'
}`,
  /** Review fix 5: whether the keyboard focus is on this very element (in its own document or shadow root) right now. */
  isFocused: `function () {
  const root = this.getRootNode()
  return Boolean(root) && root.activeElement === this
}`,
  /**
   * Review fix 5: where the keyboard focus of this document is (`this` is the document node): 'frame' when it is in an iframe, a frame,
   * an object or an embed (a key would go to that document, maybe another site's), 'none' without an active element, else 'ok'. The
   * window's own focus is not looked at (the person is usually typing in the app's prompt while the AI works).
   */
  focusKind: `function () {
  let active = this.activeElement
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement
  if (!active) return 'none'
  const tag = String(active.tagName).toUpperCase()
  return tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED' ? 'frame' : 'ok'
}`
})

/** The name of the isolated world the fixed functions run in. */
export const AGENT_WORLD_NAME = 'aios-agent'

/** TODO 1388 stage 2: the only request pattern the AI's operation window intercepts (every request, before it is sent). */
export const AGENT_FETCH_PATTERNS: readonly { readonly urlPattern: string; readonly requestStage: string }[] = Object.freeze([
  Object.freeze({ urlPattern: '*', requestStage: 'Request' })
])

const FIXED_FUNCTION_SET: ReadonlySet<string> = new Set(Object.values(AGENT_FIXED_FUNCTIONS))

function onlyKeys(params: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(params).every((key) => keys.includes(key))
}

/**
 * The only methods `AgentCdp` sends, each with the check of its parameters (main builds every parameter; the checks make sure no code
 * path can widen them). Stage 1 reads; stage 2 (TODO 1388) adds what pressing and typing need: the element's box and identity, the
 * input events, the operation window's request interception (`Fetch`, continue or fail as they are - never rewritten), the page's own
 * dialogs and file chooser, and the fixed functions in an isolated world.
 */
const AGENT_CDP_PARAMS: Readonly<Record<string, (params: Record<string, unknown>) => boolean>> = {
  'Accessibility.getFullAXTree': () => true,
  // `pierce` (or any depth) carries a password field's value in the shadow tree (spike 45 (b)).
  'DOM.getDocument': (p) => p['pierce'] === undefined && p['depth'] === 0,
  'DOM.querySelectorAll': () => true,
  'DOM.describeNode': (p) => p['pierce'] === undefined && (p['depth'] ?? 0) === 0,
  // ---- stage 2 ----
  'Page.getFrameTree': (p) => onlyKeys(p, []),
  'Accessibility.getPartialAXTree': (p) => onlyKeys(p, ['backendNodeId', 'fetchRelatives']) && p['fetchRelatives'] === false,
  'DOM.getBoxModel': (p) => onlyKeys(p, ['backendNodeId']),
  'DOM.scrollIntoViewIfNeeded': (p) => onlyKeys(p, ['backendNodeId']),
  'DOM.resolveNode': (p) => onlyKeys(p, ['backendNodeId', 'executionContextId']) && typeof p['executionContextId'] === 'number',
  'Page.createIsolatedWorld': (p) => onlyKeys(p, ['frameId', 'worldName']) && p['worldName'] === AGENT_WORLD_NAME,
  'Runtime.callFunctionOn': (p) =>
    onlyKeys(p, ['objectId', 'functionDeclaration', 'arguments', 'returnByValue']) &&
    typeof p['objectId'] === 'string' &&
    typeof p['functionDeclaration'] === 'string' &&
    FIXED_FUNCTION_SET.has(p['functionDeclaration']),
  'Runtime.releaseObject': (p) => onlyKeys(p, ['objectId']),
  'Input.dispatchMouseEvent': (p) => onlyKeys(p, ['type', 'x', 'y', 'button', 'clickCount']),
  'Input.dispatchKeyEvent': (p) => onlyKeys(p, ['type', 'key', 'code', 'text', 'windowsVirtualKeyCode', 'nativeVirtualKeyCode']),
  'Input.insertText': (p) => onlyKeys(p, ['text']),
  'Fetch.enable': (p) => onlyKeys(p, ['patterns']) && p['patterns'] === AGENT_FETCH_PATTERNS,
  'Fetch.disable': (p) => onlyKeys(p, []),
  // Continue as it is (no url / method / body / header override) or fail it.
  'Fetch.continueRequest': (p) => onlyKeys(p, ['requestId']),
  'Fetch.failRequest': (p) => onlyKeys(p, ['requestId', 'errorReason']) && p['errorReason'] === 'BlockedByClient',
  'Page.handleJavaScriptDialog': (p) => onlyKeys(p, ['accept']) && typeof p['accept'] === 'boolean',
  'Page.setInterceptFileChooserDialog': (p) => onlyKeys(p, ['enabled']) && typeof p['enabled'] === 'boolean'
}

/** The only methods `AgentCdp` sends. */
export const AGENT_CDP_METHODS: ReadonlySet<string> = new Set(Object.keys(AGENT_CDP_PARAMS))

/** The limit of one command (a page in `alert()` may never answer, spike 43 fact 9). */
export const AGENT_CDP_TIMEOUT_MS = 10_000

/** The part of electron's `webContents.debugger` used here. */
export interface DebuggerLike {
  isAttached(): boolean
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>
  /** TODO 1388 stage 2: the page's events (`message`: method, params) during an operation window. Absent in stage 1 test fakes. */
  on?(event: 'message', listener: (event: unknown, method: unknown, params: unknown) => void): unknown
  removeListener?(event: 'message', listener: (event: unknown, method: unknown, params: unknown) => void): unknown
}

export type AgentCdpFailure = 'not-allowed' | 'detached' | 'timeout' | 'failed'

export class AgentCdpError extends Error {
  constructor(readonly reason: AgentCdpFailure) {
    super(`cdp ${reason}`)
  }
}

/** Selectors of the fields whose value is never returned (`querySelectorAll` from the document root). */
export const PROTECTED_FIELD_SELECTOR =
  'input[type=password i], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i], input[autocomplete~="one-time-code" i]'

/** The only door to the page's debugger for the AI's operations: the allowlist, the fixed parameters and the time limit. */
export class AgentCdp {
  constructor(
    private readonly target: DebuggerLike,
    private readonly timeoutMs: number = AGENT_CDP_TIMEOUT_MS,
    private readonly setTimer: (fn: () => void, ms: number) => unknown = setTimeout,
    private readonly clearTimer: (handle: unknown) => void = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
  ) {}

  async send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const check = Object.prototype.hasOwnProperty.call(AGENT_CDP_PARAMS, method) ? AGENT_CDP_PARAMS[method] : undefined
    if (check === undefined || !check(params)) throw new AgentCdpError('not-allowed')
    if (!this.target.isAttached()) throw new AgentCdpError('detached')
    let handle: unknown = null
    const timeout = new Promise<never>((_resolve, reject) => {
      handle = this.setTimer(() => reject(new AgentCdpError('timeout')), this.timeoutMs)
    })
    try {
      return await Promise.race([this.target.sendCommand(method, params), timeout])
    } catch (err) {
      if (err instanceof AgentCdpError) throw err
      throw new AgentCdpError('failed')
    } finally {
      this.clearTimer(handle)
    }
  }

  /** The backend ids of the fields whose value is never returned. Empty when the query fails (the name / bullet checks still apply). */
  async protectedFields(): Promise<ReadonlySet<number>> {
    const found = new Set<number>()
    try {
      const doc = (await this.send('DOM.getDocument', { depth: 0 })) as { root?: { nodeId?: unknown } } | null
      const rootId = doc?.root?.nodeId
      if (typeof rootId !== 'number') return found
      const result = (await this.send('DOM.querySelectorAll', { nodeId: rootId, selector: PROTECTED_FIELD_SELECTOR })) as {
        nodeIds?: unknown
      } | null
      const nodeIds = Array.isArray(result?.nodeIds) ? result.nodeIds.filter((id): id is number => typeof id === 'number') : []
      for (const nodeId of nodeIds.slice(0, 200)) {
        const described = (await this.send('DOM.describeNode', { nodeId })) as { node?: { backendNodeId?: unknown } } | null
        const backend = described?.node?.backendNodeId
        if (typeof backend === 'number') found.add(backend)
      }
    } catch (err) {
      if (err instanceof AgentCdpError && (err.reason === 'detached' || err.reason === 'timeout')) throw err
    }
    return found
  }

  /**
   * TODO 1388 stage 2: the main frame's id and document generation (`loaderId`): a ref is only used on the document it was handed out
   * for. Null when the frame tree cannot be read.
   */
  async mainFrame(): Promise<{ readonly frameId: string; readonly loaderId: string } | null> {
    const tree = (await this.send('Page.getFrameTree', {})) as { frameTree?: { frame?: { id?: unknown; loaderId?: unknown } } } | null
    const frame = tree?.frameTree?.frame
    return typeof frame?.id === 'string' && typeof frame.loaderId === 'string' ? { frameId: frame.id, loaderId: frame.loaderId } : null
  }

  /** The `loaderId` of the main frame, or null (a page without a readable frame tree simply gets no usable refs). */
  async loaderId(): Promise<string | null> {
    try {
      return (await this.mainFrame())?.loaderId ?? null
    } catch (err) {
      if (err instanceof AgentCdpError && (err.reason === 'detached' || err.reason === 'timeout')) throw err
      return null
    }
  }

  async axTree(): Promise<readonly AxNodeLike[]> {
    const result = (await this.send('Accessibility.getFullAXTree', {})) as { nodes?: unknown } | null
    return Array.isArray(result?.nodes) ? (result.nodes as AxNodeLike[]) : []
  }
}

/** The part of a CDP `Accessibility.AXNode` used here. */
export interface AxNodeLike {
  readonly nodeId: string
  readonly ignored?: boolean
  readonly role?: { readonly value?: unknown }
  readonly name?: { readonly value?: unknown }
  readonly value?: { readonly value?: unknown }
  readonly properties?: readonly { readonly name: string; readonly value?: { readonly value?: unknown } }[]
  readonly childIds?: readonly string[]
  readonly parentId?: string
  readonly backendDOMNodeId?: number
}

export type SnapshotMode = 'interactive' | 'outline'

/** Elements a person can act on (listed in both modes). */
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'link',
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'treeitem'
])

/** Fields whose subtree is the value itself (never walked: the value is printed once, or protected). */
const FIELD_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

/** Structure added in the outline mode. */
const LANDMARK_ROLES: ReadonlySet<string> = new Set([
  'banner',
  'navigation',
  'main',
  'contentinfo',
  'complementary',
  'region',
  'form',
  'search',
  'article',
  'dialog',
  'alertdialog'
])

/** A field named like a password (the page may have switched the type to text). */
const PASSWORD_NAME = /pass(?:word|code|phrase)|\bpin\b|パスワード|暗証/i

/** A value made only of mask characters (how the tree shows a password field). */
const MASKED_VALUE = /^[•●*]+$/

/** The limit of the whole summary before paging (the gateway pages it in `DEFAULT_PAGE_TEXT_SLICE_BYTES`). */
export const MAX_SNAPSHOT_BYTES = 512 * 1024

const MAX_FIELD_TEXT = 200

/** TODO 1388 stage 2: what a ref (`e12`) of the last snapshot stands for (main only, memory only; never sent to the gateway). */
export interface AgentRef {
  readonly backendNodeId: number
  readonly role: string
  /** The element's name as the snapshot printed it (one line, clipped). */
  readonly name: string
}

/** The maximum number of refs one snapshot hands out (the rest of the elements are listed without a ref). */
export const MAX_AGENT_REFS = 2_000

export interface SnapshotSummary {
  readonly text: string
  /** TODO 1388 stage 2: the refs printed in `text` (`e1`, `e2`, ...). */
  readonly refs: ReadonlyMap<string, AgentRef>
  /** How many elements were listed. */
  readonly elements: number
  /** How many fields were shown as `[protected]`. */
  readonly protectedFields: number
  /** True when the summary hit `MAX_SNAPSHOT_BYTES` and the rest was dropped. */
  readonly clipped: boolean
}

function stringOf(value: { readonly value?: unknown } | undefined): string {
  const raw = value?.value
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  return ''
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_FIELD_TEXT ? `${flat.slice(0, MAX_FIELD_TEXT)}…` : flat
}

function propertyOf(node: AxNodeLike, name: string): unknown {
  return node.properties?.find((property) => property.name === name)?.value?.value
}

/** Whether this field's value must never be returned. */
export function isProtectedField(node: AxNodeLike, protectedNodes: ReadonlySet<number>): boolean {
  if (node.backendDOMNodeId !== undefined && protectedNodes.has(node.backendDOMNodeId)) return true
  const value = stringOf(node.value)
  if (value !== '' && MASKED_VALUE.test(value)) return true
  return PASSWORD_NAME.test(stringOf(node.name)) || PASSWORD_NAME.test(String(propertyOf(node, 'placeholder') ?? ''))
}

/** The line of one element (null when it is not listed in this mode). */
function lineOf(node: AxNodeLike, role: string, mode: SnapshotMode, protectedNodes: ReadonlySet<number>): { line: string; secret: boolean } | null {
  const name = oneLine(stringOf(node.name))
  if (INTERACTIVE_ROLES.has(role)) {
    const parts = [name === '' ? role : `${role} "${name}"`]
    if (FIELD_ROLES.has(role)) {
      if (isProtectedField(node, protectedNodes)) {
        parts.push('[protected]')
        return { line: parts.join(' '), secret: true }
      }
      const value = oneLine(stringOf(node.value))
      if (value !== '') parts.push(`= "${value}"`)
    }
    const checked = propertyOf(node, 'checked')
    if (checked === 'true' || checked === true) parts.push('[checked]')
    if (checked === 'mixed') parts.push('[mixed]')
    if (propertyOf(node, 'selected') === true) parts.push('[selected]')
    if (propertyOf(node, 'expanded') === true) parts.push('[expanded]')
    if (propertyOf(node, 'expanded') === false) parts.push('[collapsed]')
    if (propertyOf(node, 'disabled') === true) parts.push('[disabled]')
    return { line: parts.join(' '), secret: false }
  }
  if (mode !== 'outline') return null
  if (role === 'heading') {
    const level = propertyOf(node, 'level')
    return name === '' ? null : { line: `heading${typeof level === 'number' ? ` ${level}` : ''} "${name}"`, secret: false }
  }
  if (role === 'StaticText') return name === '' ? null : { line: `text "${name}"`, secret: false }
  if (role === 'image' || role === 'img') return name === '' ? null : { line: `image "${name}"`, secret: false }
  if (role === 'Iframe' || role === 'iframe') return { line: name === '' ? 'iframe' : `iframe "${name}"`, secret: false }
  if (LANDMARK_ROLES.has(role)) return { line: name === '' ? role : `${role} "${name}"`, secret: false }
  return null
}

/**
 * The AI's view of the page: one element per line (`role "name"`, a field's value, its state). The outline mode adds headings, text,
 * images and landmarks, indented under their landmark. A protected field is `[protected]` and its subtree is not walked.
 */
export function summarizeAxTree(
  nodes: readonly AxNodeLike[],
  options: { readonly mode: SnapshotMode; readonly protectedNodes: ReadonlySet<number>; readonly maxBytes?: number }
): SnapshotSummary {
  const byId = new Map<string, AxNodeLike>()
  for (const node of nodes) if (typeof node?.nodeId === 'string') byId.set(node.nodeId, node)
  const root = nodes.find((node) => node.parentId === undefined) ?? nodes[0]
  const maxBytes = options.maxBytes ?? MAX_SNAPSHOT_BYTES
  const lines: string[] = []
  let bytes = 0
  let elements = 0
  let protectedFields = 0
  let clipped = false
  const seen = new Set<string>()
  const refs = new Map<string, AgentRef>()
  /** The text of the parent's printed name (a link's or a button's own text is not printed again as `text`). */
  const walk = (node: AxNodeLike, depth: number, parentName: string): void => {
    if (clipped || seen.has(node.nodeId)) return
    seen.add(node.nodeId)
    const role = stringOf(node.role)
    let nextDepth = depth
    let nameForChildren = parentName
    if (node.ignored !== true) {
      const entry = lineOf(node, role, options.mode, options.protectedNodes)
      const duplicate = role === 'StaticText' && oneLine(stringOf(node.name)) === parentName
      if (entry !== null && !duplicate) {
        const indent = options.mode === 'outline' ? '  '.repeat(Math.min(depth, 12)) : ''
        // TODO 1388 stage 2: an element a person can act on gets a ref the press / type tools name it by.
        let ref = ''
        if (INTERACTIVE_ROLES.has(role) && typeof node.backendDOMNodeId === 'number' && refs.size < MAX_AGENT_REFS) {
          ref = `e${refs.size + 1}`
        }
        const line = `${indent}${entry.line}${ref === '' ? '' : ` [${ref}]`}`
        const size = Buffer.byteLength(line, 'utf8') + 1
        if (bytes + size > maxBytes) {
          clipped = true
          return
        }
        lines.push(line)
        bytes += size
        if (ref !== '' && node.backendDOMNodeId !== undefined) {
          refs.set(ref, { backendNodeId: node.backendDOMNodeId, role, name: oneLine(stringOf(node.name)) })
        }
        if (role !== 'StaticText') elements += 1
        if (entry.secret) protectedFields += 1
        if (LANDMARK_ROLES.has(role)) nextDepth = depth + 1
        if (INTERACTIVE_ROLES.has(role) || role === 'heading') nameForChildren = oneLine(stringOf(node.name))
      }
      // A field's subtree is its value (and a protected one's is the secret): never walked.
      if (FIELD_ROLES.has(role)) return
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId)
      if (child !== undefined) walk(child, nextDepth, nameForChildren)
    }
  }
  if (root !== undefined) walk(root, 0, '')
  return { text: lines.join('\n'), refs, elements, protectedFields, clipped }
}

/** TODO 1388: the outcome of `browserSnapshot` on the AI's shown tab (main side, before paging). */
export type AgentSnapshotOutcome =
  | {
      readonly ok: true
      readonly url: string
      readonly loading: boolean
      readonly text: string
      /** TODO 1388 stage 2: the refs of `text` and the document they belong to (kept by main; stripped before the gateway). */
      readonly refs?: ReadonlyMap<string, AgentRef>
      readonly loaderId?: string | null
      readonly elements: number
      readonly protectedFields: number
      readonly clipped: boolean
    }
  | { readonly ok: false; readonly reason: 'not-shown' | 'unreadable' | AgentCdpFailure }

/** TODO 1388: the outcome of `browserScroll` (a fixed script in the isolated world: no input event, so nothing a page could count as a gesture). */
export type AgentScrollOutcome =
  | { readonly ok: true; readonly url: string; readonly atTop: boolean; readonly atBottom: boolean }
  | { readonly ok: false; readonly reason: 'not-shown' | 'unreadable' }

/** The app's fixed script that scrolls the page by most of a screen (the AI passes only the direction). */
export function agentScrollScript(direction: 'up' | 'down'): string {
  const sign = direction === 'up' ? '-' : ''
  return `(() => {
  const el = document.scrollingElement || document.documentElement
  const step = Math.max(80, Math.round(window.innerHeight * 0.8))
  window.scrollBy({ top: ${sign}step, left: 0, behavior: 'instant' })
  const max = el ? Math.max(0, Math.round(el.scrollHeight - window.innerHeight)) : 0
  return { top: Math.round(window.scrollY), max }
})()`
}

/** Reads what `agentScrollScript` returned (null for anything else). */
export function parseScrollResult(raw: unknown): { readonly top: number; readonly max: number } | null {
  if (typeof raw !== 'object' || raw === null) return null
  const top = (raw as Record<string, unknown>)['top']
  const max = (raw as Record<string, unknown>)['max']
  if (typeof top !== 'number' || typeof max !== 'number' || !Number.isFinite(top) || !Number.isFinite(max)) return null
  return { top, max }
}

/**
 * TODO 1388: reads the AI's view of the page through `AgentCdp` (protected fields first, then the tree). The caller has made sure the
 * tab is the AI's and shown. Nothing is kept or logged here.
 */
export async function readAgentSnapshot(
  contents: { readonly debugger?: DebuggerLike; getURL(): string; isLoading?(): boolean },
  mode: SnapshotMode,
  cdpFor: (target: DebuggerLike) => AgentCdp = (target) => new AgentCdp(target)
): Promise<AgentSnapshotOutcome> {
  if (contents.debugger === undefined) return { ok: false, reason: 'unreadable' }
  const cdp = cdpFor(contents.debugger)
  // Review fix 6: the URL is read before the tree, so a `pushState` while reading binds the refs to the old URL (stale, closed side).
  const url = contents.getURL()
  try {
    const loaderId = await cdp.loaderId()
    const protectedNodes = await cdp.protectedFields()
    const nodes = await cdp.axTree()
    const summary = summarizeAxTree(nodes, { mode, protectedNodes })
    return { ok: true, url, loading: contents.isLoading?.() === true, ...summary, loaderId }
  } catch (err) {
    return { ok: false, reason: err instanceof AgentCdpError ? err.reason : 'unreadable' }
  }
}
