/**
 * Microphone / camera for sites in the Web view (TODO 1370, ARCHITECTURE 5.2.1). **Does not import electron** - the session's
 * handlers that feed it are in `permissions.ts`, the wiring to windows and views is in `register.ts`, and tests call it plainly.
 *
 * What is decided here (refusing is the default at every step):
 *
 *   - **Whose request**: the origin of the page shown at the top of the tab. The tab's URL (`getURL()`), its main frame's committed
 *     origin, the requesting frame's URL and every origin Chromium attaches must all be the same `https:` origin; anything that
 *     disagrees (a cross-origin iframe, a request racing a navigation, `http:`, `about:blank`) is refused. A same-origin iframe
 *     counts as the page.
 *   - **Which tab**: a request is let through or asked about only for the tab the window shows now, while the pane is visible
 *     (`visible`). Background views (the LRU's hidden tabs, the AI's reading views, a window whose viewer is off the screen) are
 *     refused even when the site is allowed - nothing new is captured while the user cannot see the page. A permission *check*
 *     (`permissions.query`, device enumeration) answers true only for the tab the window shows now (`current`) and an allowed site.
 *   - **Asking**: an undecided site gets a question (the band under the address bar). One question per view; a second request from
 *     the same page joins it (the kinds are merged). The answer carries the question's id and is accepted only from the window
 *     that owns it, only while the page is still the window's current page and has not navigated. Navigating, closing the tab or
 *     the window refuses it. A question waiting on a tab the user switched away from stays and shows again on return (as in Chrome).
 *   - **Remembering**: allow / block per origin and kind (`WebMediaSites`, `web.mediaPermissions`). `dismiss` refuses once.
 *   - **macOS**: before anything is granted, the app itself must be allowed by the OS (`osAccess`, which asks the OS the first
 *     time). If it is not, the request is refused and the band points to System Settings (`osBlocked`).
 *   - **The mark**: the kinds granted to the current document (`granted`), cleared when the page navigates. This is "allowed to
 *     this page", not "capturing now" - electron does not report capture. Revoking cannot stop a stream the page already holds
 *     (there is no API to reach the page's `MediaStream`); the page info asks for a reload instead.
 *
 * Logs carry the host name and kinds only (5.1.1).
 */
import { randomUUID } from 'node:crypto'
import {
  MAX_WEB_MEDIA_SITES,
  WEB_MEDIA_KINDS,
  isWebMediaAnswer,
  isWebMediaKind,
  isWebMediaSetting,
  mediaOriginOf,
  sanitizeWebMediaSites,
  type StoredWebMediaSite,
  type WebMediaDecision,
  type WebMediaKind,
  type WebMediaSetting,
  type WebMediaState,
  type WebSiteMediaInfo
} from '@shared/web-media.js'
import { webHostOf } from '@shared/web-view.js'
import { log } from '../../common/logger.js'

/** Upper bound on questions waiting at once (over the whole app). A new request past it is refused. */
export const MAX_PENDING_MEDIA_PROMPTS = 8

/** Why a request or check was refused (logged; the same words as the tests). */
export type MediaRefusal = 'no-kinds' | 'not-https' | 'origin-mismatch' | 'cross-origin-frame' | 'hidden' | 'blocked'

export type MediaAccessDecision =
  | { readonly kind: 'deny'; readonly reason: MediaRefusal }
  | { readonly kind: 'allow'; readonly origin: string }
  /** `undecided` are the kinds nothing is remembered for (the band asks about them). */
  | { readonly kind: 'ask'; readonly origin: string; readonly undecided: readonly WebMediaKind[] }

/** Normalizes an origin or URL Chromium attached (`https://host/` with a slash, `https://host:443`) to the `URL.origin` form. */
function originOf(value: string): string | null {
  try {
    const origin = new URL(value).origin
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}

/**
 * The origin of the page shown at the top of a tab: the tab's URL and its main frame's committed origin must agree (a URL
 * alone can be the one being navigated to). Null if they disagree or the page is not `https:`.
 */
export function pageMediaOrigin(topUrl: string, frameOrigin: string | null): string | null {
  const top = mediaOriginOf(topUrl)
  if (top === null || frameOrigin === null) return null
  return originOf(frameOrigin) === top ? top : null
}

/** The kinds of a `media` permission request (`MediaAccessPermissionRequest.mediaTypes`). Unknown values are dropped. */
export function mediaKindsOfRequest(mediaTypes: unknown): readonly WebMediaKind[] {
  if (!Array.isArray(mediaTypes)) return []
  const kinds = new Set<WebMediaKind>()
  for (const type of mediaTypes) {
    if (type === 'audio') kinds.add('microphone')
    else if (type === 'video') kinds.add('camera')
  }
  return WEB_MEDIA_KINDS.filter((kind) => kinds.has(kind))
}

/** The kind of a `media` permission check (`mediaType`). `unknown` and anything else is null (refused). */
export function mediaKindOfCheck(mediaType: unknown): WebMediaKind | null {
  if (mediaType === 'audio') return 'microphone'
  if (mediaType === 'video') return 'camera'
  return null
}

export interface MediaAccessInput {
  readonly kinds: readonly WebMediaKind[]
  /** `webContents.getURL()` of the view. */
  readonly topUrl: string
  /** `webContents.mainFrame.origin` (the committed origin). Null if unavailable. */
  readonly frameOrigin: string | null
  /** The requesting frame's last URL. Required: without it the request is not attributable to a page. */
  readonly requestingUrl: string | undefined
  /** Every other origin Chromium attached (`securityOrigin`, the check's `requestingOrigin`). Each one present must agree. */
  readonly claimedOrigins: readonly (string | undefined)[]
  /** A check from a cross-origin subframe (`embeddingOrigin` is present). */
  readonly crossOriginFrame: boolean
  /** Whether the view may use the microphone / camera now (the window's current page, and for a request, visible). */
  readonly shown: boolean
  readonly stored: (origin: string, kind: WebMediaKind) => WebMediaDecision | undefined
}

/** The one decision shared by requests and checks. Pure. */
export function decideMediaAccess(input: MediaAccessInput): MediaAccessDecision {
  if (input.kinds.length === 0) return { kind: 'deny', reason: 'no-kinds' }
  if (mediaOriginOf(input.topUrl) === null) return { kind: 'deny', reason: 'not-https' }
  const origin = pageMediaOrigin(input.topUrl, input.frameOrigin)
  if (origin === null) return { kind: 'deny', reason: 'origin-mismatch' }
  if (input.crossOriginFrame) return { kind: 'deny', reason: 'cross-origin-frame' }
  const requesting = input.requestingUrl === undefined || input.requestingUrl === '' ? null : originOf(input.requestingUrl)
  if (requesting !== origin) return { kind: 'deny', reason: 'cross-origin-frame' }
  for (const claimed of input.claimedOrigins) {
    if (claimed === undefined || claimed === '') continue
    if (originOf(claimed) !== origin) return { kind: 'deny', reason: 'cross-origin-frame' }
  }
  if (!input.shown) return { kind: 'deny', reason: 'hidden' }
  const undecided: WebMediaKind[] = []
  for (const kind of input.kinds) {
    const decision = input.stored(origin, kind)
    if (decision === 'block') return { kind: 'deny', reason: 'blocked' }
    if (decision !== 'allow') undecided.push(kind)
  }
  return undecided.length === 0 ? { kind: 'allow', origin } : { kind: 'ask', origin, undecided }
}

// ---------------------------------------------------------------------------
// The memory (`web.mediaPermissions`)
// ---------------------------------------------------------------------------

export interface WebMediaSitesDeps {
  read(): readonly StoredWebMediaSite[]
  write(sites: readonly StoredWebMediaSite[]): void
  now?(): number
}

/** Allow / block per origin and kind, one for the whole app. Read once, written on every change. */
export class WebMediaSites {
  private list: readonly StoredWebMediaSite[] | null = null

  constructor(private readonly deps: WebMediaSitesDeps) {}

  all(): readonly StoredWebMediaSite[] {
    if (this.list === null) {
      try {
        this.list = sanitizeWebMediaSites(this.deps.read())
      } catch {
        this.list = []
      }
    }
    return this.list
  }

  get(origin: string, kind: WebMediaKind): WebMediaDecision | undefined {
    return this.all().find((site) => site.origin === origin)?.[kind]
  }

  setting(origin: string, kind: WebMediaKind): WebMediaSetting {
    return this.get(origin, kind) ?? 'ask'
  }

  /** Changes one kind of one origin (`ask` forgets it). False if the origin is not a canonical `https:` origin or nothing changed. */
  set(origin: unknown, kind: unknown, setting: unknown): boolean {
    if (typeof origin !== 'string' || mediaOriginOf(origin) !== origin) return false
    if (!isWebMediaKind(kind) || !isWebMediaSetting(setting)) return false
    if (this.setting(origin, kind) === setting) return false
    const current = this.all().find((site) => site.origin === origin)
    const valueFor = (which: WebMediaKind): WebMediaDecision | undefined =>
      which === kind ? (setting === 'ask' ? undefined : setting) : current?.[which]
    const microphone = valueFor('microphone')
    const camera = valueFor('camera')
    const next: StoredWebMediaSite = {
      origin,
      ...(microphone === undefined ? {} : { microphone }),
      ...(camera === undefined ? {} : { camera }),
      updatedAt: this.deps.now?.() ?? Date.now()
    }
    const others = this.all().filter((site) => site.origin !== origin)
    const kept = next.microphone === undefined && next.camera === undefined ? others : [...others, next]
    this.list = sanitizeWebMediaSites(kept.slice(-MAX_WEB_MEDIA_SITES))
    try {
      this.deps.write(this.list)
    } catch (err) {
      log.warn('web.media.saveFailed', { message: err instanceof Error ? err.message : String(err) })
    }
    log.info('web.media.site', { host: webHostOf(origin), kind, setting })
    return true
  }
}

// ---------------------------------------------------------------------------
// The gate (requests, checks, questions, answers)
// ---------------------------------------------------------------------------

/** What the session's request handler knows (`permissions.ts` builds it from electron's arguments). */
export interface MediaRequestInput {
  readonly contentsId: number
  readonly mediaTypes: unknown
  readonly topUrl: string
  readonly frameOrigin: string | null
  readonly requestingUrl: string | undefined
  readonly securityOrigin: string | undefined
}

/** What the session's check handler knows. `contentsId` is null for a check not tied to a page (a service worker). */
export interface MediaCheckInput {
  readonly contentsId: number | null
  readonly mediaType: unknown
  readonly topUrl: string
  readonly frameOrigin: string | null
  readonly requestingUrl: string | undefined
  readonly requestingOrigin: string | undefined
  readonly securityOrigin: string | undefined
  readonly embeddingOrigin: string | undefined
}

export interface WebMediaGateDeps {
  readonly sites: WebMediaSites
  /** The window that owns a view (null = not one of the Web view's views: refused). */
  windowOf(contentsId: number): number | null
  /** Whether the view is the page its window shows now (the pane is on it, the viewer is on the screen). */
  current(contentsId: number): boolean
  /** `current` and the page is visible now (not covered, not a blank tab or a temporary view over it). Requests need this. */
  visible(contentsId: number): boolean
  /** macOS' permission for the app (asks the OS the first time). True on other OSes. */
  osAccess(kind: WebMediaKind): Promise<boolean>
  /** The view's state changed: the caller tells its window if it is the page shown there. */
  publish(contentsId: number): void
  newId?(): string
}

interface Waiter {
  readonly kinds: readonly WebMediaKind[]
  readonly callback: (granted: boolean) => void
}

interface PendingPrompt {
  readonly id: string
  readonly contentsId: number
  readonly windowId: number
  readonly origin: string
  readonly generation: number
  readonly kinds: Set<WebMediaKind>
  readonly waiters: Waiter[]
}

interface ViewMedia {
  /** Bumped on every navigation: work started for an earlier document is dropped. */
  generation: number
  readonly granted: Set<WebMediaKind>
  readonly osBlocked: Set<WebMediaKind>
}

function ordered(kinds: Iterable<WebMediaKind>): readonly WebMediaKind[] {
  const set = new Set(kinds)
  return WEB_MEDIA_KINDS.filter((kind) => set.has(kind))
}

/** Calls the permission callback at most once (an exception from a destroyed page is swallowed). */
function once(callback: (granted: boolean) => void): (granted: boolean) => void {
  let called = false
  return (granted) => {
    if (called) return
    called = true
    try {
      callback(granted)
    } catch {
      // The page went away before the answer.
    }
  }
}

export class WebMediaGate {
  private readonly prompts = new Map<string, PendingPrompt>()
  private readonly promptOf = new Map<number, string>()
  private readonly views = new Map<number, ViewMedia>()
  private stopped = false

  constructor(private readonly deps: WebMediaGateDeps) {}

  /** The number of questions waiting (for tests). */
  get pendingCount(): number {
    return this.prompts.size
  }

  /** A permission check (`permissions.query`, device enumeration). True only for an allowed site on the window's current page. */
  check(input: MediaCheckInput): boolean {
    if (this.stopped || input.contentsId === null) return false
    const kind = mediaKindOfCheck(input.mediaType)
    if (kind === null || this.deps.windowOf(input.contentsId) === null) return false
    const decision = decideMediaAccess({
      kinds: [kind],
      topUrl: input.topUrl,
      frameOrigin: input.frameOrigin,
      requestingUrl: input.requestingUrl,
      claimedOrigins: [input.requestingOrigin, input.securityOrigin],
      crossOriginFrame: input.embeddingOrigin !== undefined && input.embeddingOrigin !== '',
      shown: this.deps.current(input.contentsId),
      stored: (origin, k) => this.deps.sites.get(origin, k)
    })
    return decision.kind === 'allow'
  }

  /** A permission request (`getUserMedia`). Answers through `callback` - now, after the OS, or after the user's answer. */
  request(input: MediaRequestInput, rawCallback: (granted: boolean) => void): void {
    const callback = once(rawCallback)
    const host = webHostOf(input.topUrl)
    const windowId = this.deps.windowOf(input.contentsId)
    if (this.stopped || windowId === null) {
      log.warn('web.permission.denied', { permission: 'media', reason: 'not-a-view', host })
      callback(false)
      return
    }
    const kinds = mediaKindsOfRequest(input.mediaTypes)
    const decision = decideMediaAccess({
      kinds,
      topUrl: input.topUrl,
      frameOrigin: input.frameOrigin,
      requestingUrl: input.requestingUrl,
      claimedOrigins: [input.securityOrigin],
      crossOriginFrame: false,
      shown: this.deps.visible(input.contentsId),
      stored: (origin, kind) => this.deps.sites.get(origin, kind)
    })
    if (decision.kind === 'deny') {
      log.warn('web.permission.denied', { permission: 'media', reason: decision.reason, host, kinds: kinds.join(',') })
      callback(false)
      return
    }
    const view = this.view(input.contentsId)
    if (decision.kind === 'allow') {
      void this.grant(input.contentsId, decision.origin, kinds, callback, view.generation)
      return
    }
    this.ask(input.contentsId, windowId, decision.origin, decision.undecided, { kinds, callback }, view.generation)
  }

  /**
   * The user's answer from the band (renderer -> main, re-validated here). Accepted only for a question that is waiting, from the
   * window that owns it, while its page is still that window's current page and has not navigated. False if not accepted.
   */
  answer(windowId: number, id: unknown, answer: unknown): boolean {
    if (typeof id !== 'string' || !isWebMediaAnswer(answer)) return false
    const prompt = this.prompts.get(id)
    if (prompt === undefined || prompt.windowId !== windowId) {
      log.warn('web.media.answerRejected', { known: prompt !== undefined })
      return false
    }
    this.drop(prompt)
    const view = this.views.get(prompt.contentsId)
    const live = !this.stopped && view?.generation === prompt.generation && this.deps.current(prompt.contentsId)
    const host = webHostOf(prompt.origin)
    if (!live) {
      for (const waiter of prompt.waiters) waiter.callback(false)
      log.info('web.media.answerStale', { host })
      this.deps.publish(prompt.contentsId)
      return false
    }
    log.info('web.media.answered', { host, answer, kinds: ordered(prompt.kinds).join(',') })
    if (answer !== 'dismiss') {
      for (const kind of prompt.kinds) this.deps.sites.set(prompt.origin, kind, answer)
    }
    for (const waiter of prompt.waiters) {
      const allowed = answer === 'allow' && waiter.kinds.every((kind) => this.deps.sites.get(prompt.origin, kind) === 'allow')
      if (allowed) void this.grant(prompt.contentsId, prompt.origin, waiter.kinds, waiter.callback, prompt.generation)
      else waiter.callback(false)
    }
    this.deps.publish(prompt.contentsId)
    return true
  }

  /** The view loaded a new document (`did-navigate`): its question is refused and its mark and notice are cleared. */
  navigated(contentsId: number): void {
    const view = this.view(contentsId)
    view.generation += 1
    view.granted.clear()
    view.osBlocked.clear()
    this.refuseQuestionOf(contentsId)
    this.deps.publish(contentsId)
  }

  /** The view was closed (a tab closed, the LRU, the window, the renderer reloaded). */
  destroyed(contentsId: number): void {
    this.refuseQuestionOf(contentsId)
    this.views.delete(contentsId)
  }

  /** The window closed: every question of its views is refused (their `destroyed` follows, this does not wait for it). */
  windowClosed(windowId: number): void {
    for (const prompt of [...this.prompts.values()]) {
      if (prompt.windowId === windowId) this.refuse(prompt)
    }
  }

  /** The state the window shows for a view (the band and the mark). */
  state(contentsId: number): WebMediaState {
    const id = this.promptOf.get(contentsId)
    const prompt = id === undefined ? undefined : this.prompts.get(id)
    const view = this.views.get(contentsId)
    return {
      prompt:
        prompt === undefined
          ? null
          : { id: prompt.id, host: webHostOf(prompt.origin) ?? prompt.origin, kinds: ordered(prompt.kinds) },
      osBlocked: ordered(view?.osBlocked ?? []),
      granted: ordered(view?.granted ?? [])
    }
  }

  /** The user closed the "allow Temoto in System Settings" band. */
  dismissOsNotice(contentsId: number): void {
    const view = this.views.get(contentsId)
    if (view === undefined || view.osBlocked.size === 0) return
    view.osBlocked.clear()
    this.deps.publish(contentsId)
  }

  /** The page info of a window's current page (`topUrl` / `frameOrigin` are main's own reading of the view). */
  siteInfo(topUrl: string, frameOrigin: string | null): WebSiteMediaInfo {
    const origin = pageMediaOrigin(topUrl, frameOrigin)
    const host = webHostOf(topUrl) ?? ''
    if (origin === null) return { origin: null, host, microphone: 'ask', camera: 'ask' }
    return {
      origin,
      host,
      microphone: this.deps.sites.setting(origin, 'microphone'),
      camera: this.deps.sites.setting(origin, 'camera')
    }
  }

  /**
   * A change from the page info. `claimedOrigin` is what the renderer showed; it must be the origin of the window's current page as
   * main reads it now (the renderer cannot change another site, or the site a navigation just left). Null if refused.
   */
  setSite(
    topUrl: string,
    frameOrigin: string | null,
    claimedOrigin: unknown,
    kind: unknown,
    setting: unknown
  ): WebSiteMediaInfo | null {
    if (this.stopped) return null
    const origin = pageMediaOrigin(topUrl, frameOrigin)
    if (origin === null || claimedOrigin !== origin || !isWebMediaKind(kind) || !isWebMediaSetting(setting)) {
      log.warn('web.media.setRejected', { host: webHostOf(topUrl) })
      return null
    }
    this.deps.sites.set(origin, kind, setting)
    return this.siteInfo(topUrl, frameOrigin)
  }

  /** Before the DB closes (12.9): every question is refused and nothing is written afterwards (the caller's `write` checks too). */
  shutdown(): void {
    this.stopped = true
    for (const prompt of [...this.prompts.values()]) this.refuse(prompt)
  }

  private view(contentsId: number): ViewMedia {
    let view = this.views.get(contentsId)
    if (view === undefined) {
      view = { generation: 0, granted: new Set(), osBlocked: new Set() }
      this.views.set(contentsId, view)
    }
    return view
  }

  private ask(
    contentsId: number,
    windowId: number,
    origin: string,
    undecided: readonly WebMediaKind[],
    waiter: Waiter,
    generation: number
  ): void {
    const existingId = this.promptOf.get(contentsId)
    const existing = existingId === undefined ? undefined : this.prompts.get(existingId)
    if (existing !== undefined && existing.origin === origin && existing.generation === generation) {
      for (const kind of undecided) existing.kinds.add(kind)
      existing.waiters.push(waiter)
      this.deps.publish(contentsId)
      return
    }
    if (existing !== undefined) this.refuse(existing)
    if (this.prompts.size >= MAX_PENDING_MEDIA_PROMPTS) {
      log.warn('web.permission.denied', { permission: 'media', reason: 'too-many-questions', host: webHostOf(origin) })
      waiter.callback(false)
      return
    }
    const prompt: PendingPrompt = {
      id: this.deps.newId?.() ?? randomUUID(),
      contentsId,
      windowId,
      origin,
      generation,
      kinds: new Set(undecided),
      waiters: [waiter]
    }
    this.prompts.set(prompt.id, prompt)
    this.promptOf.set(contentsId, prompt.id)
    log.info('web.media.asked', { host: webHostOf(origin), kinds: ordered(prompt.kinds).join(',') })
    this.deps.publish(contentsId)
  }

  /** Grants after macOS allows the app. Re-checks after the wait: same document, still visible, still allowed. */
  private async grant(
    contentsId: number,
    origin: string,
    kinds: readonly WebMediaKind[],
    callback: (granted: boolean) => void,
    generation: number
  ): Promise<void> {
    const osDenied: WebMediaKind[] = []
    for (const kind of kinds) {
      let ok = false
      try {
        ok = await this.deps.osAccess(kind)
      } catch {
        ok = false
      }
      if (!ok) osDenied.push(kind)
    }
    const view = this.views.get(contentsId)
    const stillAllowed = kinds.every((kind) => this.deps.sites.get(origin, kind) === 'allow')
    if (this.stopped || view === undefined || view.generation !== generation || !stillAllowed || !this.deps.current(contentsId)) {
      log.info('web.media.grantDropped', { host: webHostOf(origin) })
      callback(false)
      return
    }
    if (osDenied.length > 0) {
      for (const kind of osDenied) view.osBlocked.add(kind)
      log.warn('web.media.osBlocked', { kinds: ordered(osDenied).join(',') })
      callback(false)
      this.deps.publish(contentsId)
      return
    }
    for (const kind of kinds) view.granted.add(kind)
    log.info('web.media.allowed', { host: webHostOf(origin), kinds: kinds.join(',') })
    callback(true)
    this.deps.publish(contentsId)
  }

  private refuseQuestionOf(contentsId: number): void {
    const id = this.promptOf.get(contentsId)
    const prompt = id === undefined ? undefined : this.prompts.get(id)
    if (prompt !== undefined) this.refuse(prompt)
  }

  private refuse(prompt: PendingPrompt): void {
    this.drop(prompt)
    for (const waiter of prompt.waiters) waiter.callback(false)
  }

  private drop(prompt: PendingPrompt): void {
    this.prompts.delete(prompt.id)
    if (this.promptOf.get(prompt.contentsId) === prompt.id) this.promptOf.delete(prompt.contentsId)
  }
}
