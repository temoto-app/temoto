/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10): what the AI may send to the page over the debugger, and how the accessibility tree becomes the
 * text of `browserSnapshot`. Pure: neither electron nor a real page is touched here (tests pass a fake debugger).
 *
 * - **A fixed allowlist of methods** (`AGENT_CDP_METHODS`). `Page.navigate` (it skips `will-navigate`, spike 43 fact 4), `Runtime.*`
 *   (the AI never runs JS), `Network.*`, `Storage.*`, `Emulation.*`, `Browser.*`, `Target.*` and `Input.*` (stage 2) are not in it.
 *   Navigation goes through `WebViewHost.load` / the navigation history only.
 * - **Passwords are never returned.** Spike 45 (b): the accessibility tree masks a password field's value as bullets (one per character,
 *   so the length leaks), and once the page switches it to `type=text` ("show password") the value is in the tree in clear. So a field is
 *   `[protected]` - no value, no length - when it is `input[type=password]`, has `autocomplete=current-password / new-password`, is named
 *   like a password, or its value is only bullets; and its subtree is never walked. `DOM.getDocument` with `pierce` carries the value in
 *   the user-agent shadow tree (spike 45 (b)), so only `depth: 0` without `pierce` is ever sent.
 */

/** The only methods `AgentCdp` sends. Read-only in stage 1. */
export const AGENT_CDP_METHODS: ReadonlySet<string> = new Set([
  'Accessibility.getFullAXTree',
  'DOM.getDocument',
  'DOM.querySelectorAll',
  'DOM.describeNode'
])

/** The limit of one command (a page in `alert()` may never answer, spike 43 fact 9). */
export const AGENT_CDP_TIMEOUT_MS = 10_000

/** The part of electron's `webContents.debugger` used here. */
export interface DebuggerLike {
  isAttached(): boolean
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>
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
    if (!AGENT_CDP_METHODS.has(method)) throw new AgentCdpError('not-allowed')
    // `DOM.getDocument` with `pierce` (or a depth) carries a password field's value in the shadow tree.
    if (method === 'DOM.getDocument' && (params['pierce'] !== undefined || params['depth'] !== 0)) throw new AgentCdpError('not-allowed')
    if (method === 'DOM.describeNode' && (params['pierce'] !== undefined || (params['depth'] ?? 0) !== 0)) throw new AgentCdpError('not-allowed')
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

export interface SnapshotSummary {
  readonly text: string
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
        const line = `${indent}${entry.line}`
        const size = Buffer.byteLength(line, 'utf8') + 1
        if (bytes + size > maxBytes) {
          clipped = true
          return
        }
        lines.push(line)
        bytes += size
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
  return { text: lines.join('\n'), elements, protectedFields, clipped }
}

/** TODO 1388: the outcome of `browserSnapshot` on the AI's shown tab (main side, before paging). */
export type AgentSnapshotOutcome =
  | {
      readonly ok: true
      readonly url: string
      readonly loading: boolean
      readonly text: string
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
  try {
    const protectedNodes = await cdp.protectedFields()
    const nodes = await cdp.axTree()
    const summary = summarizeAxTree(nodes, { mode, protectedNodes })
    return { ok: true, url: contents.getURL(), loading: contents.isLoading?.() === true, ...summary }
  } catch (err) {
    return { ok: false, reason: err instanceof AgentCdpError ? err.reason : 'unreadable' }
  }
}
