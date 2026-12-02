/**
 * TODO 1370: microphone / camera per site in the Web view (ARCHITECTURE 5.2.1). Neither the model nor electron is used.
 *
 * - the decision (`decideMediaAccess`): https only, every origin must agree with the tab's top page, the shown tab only, the memory
 * - the memory (`WebMediaSites`) and its stored shape (`sanitizeWebMediaSites`, the `web.mediaPermissions` key)
 * - the gate (`WebMediaGate`): one question per view, the answer checked by id and window, refused on navigation / close, macOS first
 * - the session handlers (`permissions.ts`) with a fake session, and `WebViewHost`'s current page
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_WEB_MEDIA_SITES,
  mediaKindsLabel,
  mediaOriginOf,
  sanitizeWebMediaSites,
  type StoredWebMediaSite,
  type WebMediaDecision,
  type WebMediaKind
} from '../src/shared/web-media.js'
import {
  MAX_PENDING_MEDIA_PROMPTS,
  WebMediaGate,
  WebMediaSites,
  decideMediaAccess,
  mediaKindOfCheck,
  mediaKindsOfRequest,
  pageMediaOrigin,
  type MediaAccessInput,
  type MediaRequestInput
} from '../src/main/web/media-permissions.js'
import { installWebPermissions, refuseAllPermissions, type PermissionSession } from '../src/main/web/permissions.js'
import { WebViewHost, type WebViewLike } from '../src/main/web/host.js'
import { WEB_MEDIA_PERMISSIONS } from '../src/common/settings-keys.js'

const MEET = 'https://meet.google.com'
const MEET_URL = 'https://meet.google.com/abc-defg-hij'

describe('shared/web-media', () => {
  it('a permission is kept only for an https origin, in the URL.origin form', () => {
    expect(mediaOriginOf(MEET_URL)).toBe(MEET)
    expect(mediaOriginOf('https://Meet.Google.com:443/x')).toBe(MEET)
    expect(mediaOriginOf('https://host:8443/')).toBe('https://host:8443')
    for (const url of ['http://meet.google.com/', 'about:blank', 'file:///x', 'data:text/html,x', '', 'nope', 42, null]) {
      expect(mediaOriginOf(url), String(url)).toBeNull()
    }
  })

  it('the stored list keeps canonical origins with a decision, the later of a duplicate, and at most the limit', () => {
    const sites = sanitizeWebMediaSites([
      { origin: MEET, microphone: 'allow', updatedAt: 1 },
      { origin: 'https://Example.com/', microphone: 'allow', updatedAt: 2 },
      { origin: 'http://insecure.test', camera: 'allow', updatedAt: 3 },
      { origin: 'https://none.test', updatedAt: 4 },
      { origin: 'https://odd.test', microphone: 'yes', camera: 'block', updatedAt: 5 },
      { origin: MEET, camera: 'block', updatedAt: 6 },
      'x',
      null
    ])
    expect(sites).toEqual([
      { origin: 'https://odd.test', camera: 'block', updatedAt: 5 },
      { origin: MEET, camera: 'block', updatedAt: 6 }
    ])
    expect(sanitizeWebMediaSites('nope')).toEqual([])
    const many = Array.from({ length: MAX_WEB_MEDIA_SITES + 5 }, (_, i) => ({
      origin: `https://s${i}.test`,
      microphone: 'allow',
      updatedAt: i
    }))
    const kept = sanitizeWebMediaSites(many)
    expect(kept).toHaveLength(MAX_WEB_MEDIA_SITES)
    expect(kept[0]?.origin).toBe('https://s5.test')
  })

  it('the settings key is owned by main and parses broken values as empty', () => {
    expect(WEB_MEDIA_PERMISSIONS.key).toBe('web.mediaPermissions')
    expect(WEB_MEDIA_PERMISSIONS.owner).toBe('main')
    expect(WEB_MEDIA_PERMISSIONS.parse(null)).toEqual([])
    expect(WEB_MEDIA_PERMISSIONS.parse('{broken')).toEqual([])
  })

  it('the wording of a set of kinds', () => {
    expect(mediaKindsLabel(['microphone'])).toBe('microphone')
    expect(mediaKindsLabel(['camera'])).toBe('camera')
    expect(mediaKindsLabel(['camera', 'microphone'])).toBe('both')
    expect(mediaKindsLabel([])).toBeNull()
  })
})

describe('decideMediaAccess', () => {
  const base = (over: Partial<MediaAccessInput> = {}): MediaAccessInput => ({
    kinds: ['microphone'],
    topUrl: MEET_URL,
    frameOrigin: MEET,
    requestingUrl: MEET_URL,
    claimedOrigins: [`${MEET}/`],
    crossOriginFrame: false,
    shown: true,
    stored: () => undefined,
    ...over
  })

  it('asks about an undecided https page shown now', () => {
    expect(decideMediaAccess(base())).toEqual({ kind: 'ask', origin: MEET, undecided: ['microphone'] })
  })

  it('refuses a page that is not https (http, a blank tab)', () => {
    for (const topUrl of ['http://meet.google.com/x', 'about:blank', '']) {
      expect(decideMediaAccess(base({ topUrl, requestingUrl: topUrl })), topUrl).toEqual({ kind: 'deny', reason: 'not-https' })
    }
  })

  it("refuses when the tab's URL and its committed main frame disagree (a navigation in flight)", () => {
    expect(decideMediaAccess(base({ frameOrigin: 'https://evil.test' }))).toEqual({ kind: 'deny', reason: 'origin-mismatch' })
    expect(decideMediaAccess(base({ frameOrigin: null }))).toEqual({ kind: 'deny', reason: 'origin-mismatch' })
  })

  it('refuses a cross-origin iframe, a missing requesting URL and a disagreeing attached origin; a same-origin iframe is the page', () => {
    expect(decideMediaAccess(base({ requestingUrl: 'https://ads.test/frame' }))).toEqual({ kind: 'deny', reason: 'cross-origin-frame' })
    expect(decideMediaAccess(base({ requestingUrl: undefined }))).toEqual({ kind: 'deny', reason: 'cross-origin-frame' })
    expect(decideMediaAccess(base({ claimedOrigins: ['https://ads.test/'] }))).toEqual({ kind: 'deny', reason: 'cross-origin-frame' })
    expect(decideMediaAccess(base({ crossOriginFrame: true }))).toEqual({ kind: 'deny', reason: 'cross-origin-frame' })
    expect(decideMediaAccess(base({ claimedOrigins: ['null'] }))).toEqual({ kind: 'deny', reason: 'cross-origin-frame' })
    expect(decideMediaAccess(base({ requestingUrl: `${MEET}/embedded/frame.html` })).kind).toBe('ask')
  })

  it('refuses a page that is not shown, even an allowed site', () => {
    expect(decideMediaAccess(base({ shown: false, stored: () => 'allow' }))).toEqual({ kind: 'deny', reason: 'hidden' })
  })

  it('the memory: block refuses, allow passes, a partly decided request asks only about the rest', () => {
    const table: Record<string, WebMediaDecision> = { microphone: 'allow', camera: 'block' }
    const stored = (_origin: string, kind: WebMediaKind): WebMediaDecision | undefined => table[kind]
    expect(decideMediaAccess(base({ stored }))).toEqual({ kind: 'allow', origin: MEET })
    expect(decideMediaAccess(base({ stored, kinds: ['microphone', 'camera'] }))).toEqual({ kind: 'deny', reason: 'blocked' })
    const micOnly = (_origin: string, kind: WebMediaKind): WebMediaDecision | undefined => (kind === 'microphone' ? 'allow' : undefined)
    expect(decideMediaAccess(base({ stored: micOnly, kinds: ['microphone', 'camera'] }))).toEqual({
      kind: 'ask',
      origin: MEET,
      undecided: ['camera']
    })
    expect(decideMediaAccess(base({ kinds: [] }))).toEqual({ kind: 'deny', reason: 'no-kinds' })
  })

  it('the kinds of a request and a check', () => {
    expect(mediaKindsOfRequest(['video', 'audio', 'other'])).toEqual(['microphone', 'camera'])
    expect(mediaKindsOfRequest(undefined)).toEqual([])
    expect(mediaKindOfCheck('audio')).toBe('microphone')
    expect(mediaKindOfCheck('video')).toBe('camera')
    expect(mediaKindOfCheck('unknown')).toBeNull()
    expect(pageMediaOrigin(MEET_URL, `${MEET}/`)).toBe(MEET)
    expect(pageMediaOrigin(MEET_URL, 'https://other.test')).toBeNull()
  })
})

function memorySites(initial: readonly StoredWebMediaSite[] = []): { sites: WebMediaSites; written: StoredWebMediaSite[][] } {
  const written: StoredWebMediaSite[][] = []
  let clock = 100
  const sites = new WebMediaSites({
    read: () => initial,
    write: (list) => written.push([...list]),
    now: () => (clock += 1)
  })
  return { sites, written }
}

describe('WebMediaSites', () => {
  it('sets, reads and forgets per origin and kind, writing every change', () => {
    const { sites, written } = memorySites()
    expect(sites.setting(MEET, 'microphone')).toBe('ask')
    expect(sites.set(MEET, 'microphone', 'allow')).toBe(true)
    expect(sites.set(MEET, 'camera', 'block')).toBe(true)
    expect(sites.get(MEET, 'microphone')).toBe('allow')
    expect(sites.get(MEET, 'camera')).toBe('block')
    expect(sites.set(MEET, 'camera', 'block')).toBe(false) // unchanged: not written
    expect(sites.set(MEET, 'microphone', 'ask')).toBe(true)
    expect(sites.all()).toEqual([{ origin: MEET, camera: 'block', updatedAt: 103 }])
    expect(sites.set(MEET, 'camera', 'ask')).toBe(true)
    expect(sites.all()).toEqual([])
    expect(written).toHaveLength(4)
  })

  it('refuses a non-canonical or non-https origin and unknown kinds / settings', () => {
    const { sites, written } = memorySites()
    expect(sites.set('https://Meet.google.com/', 'microphone', 'allow')).toBe(false)
    expect(sites.set('http://meet.google.com', 'microphone', 'allow')).toBe(false)
    expect(sites.set(MEET, 'geolocation', 'allow')).toBe(false)
    expect(sites.set(MEET, 'microphone', 'always')).toBe(false)
    expect(written).toEqual([])
  })

  it('reads what was stored before', () => {
    const { sites } = memorySites([{ origin: MEET, microphone: 'allow', updatedAt: 1 }])
    expect(sites.get(MEET, 'microphone')).toBe('allow')
  })
})

interface GateFixture {
  gate: WebMediaGate
  sites: WebMediaSites
  published: number[]
  os: { microphone: boolean; camera: boolean; asked: WebMediaKind[] }
  page: { current: number | null; visible: boolean }
}

/** One window (id 1) whose views are contents 10 / 11; contents 99 belongs to no window. */
function gateFixture(): GateFixture {
  const { sites } = memorySites()
  const published: number[] = []
  const os = { microphone: true, camera: true, asked: [] as WebMediaKind[] }
  const page = { current: 10 as number | null, visible: true }
  let next = 0
  const gate = new WebMediaGate({
    sites,
    windowOf: (id) => (id === 10 || id === 11 ? 1 : null),
    current: (id) => page.current === id,
    visible: (id) => page.visible && page.current === id,
    osAccess: async (kind) => {
      os.asked.push(kind)
      return os[kind]
    },
    publish: (id) => published.push(id),
    newId: () => `q${(next += 1)}`
  })
  return { gate, sites, published, os, page }
}

const request = (over: Partial<MediaRequestInput> = {}): MediaRequestInput => ({
  contentsId: 10,
  mediaTypes: ['audio'],
  topUrl: MEET_URL,
  frameOrigin: MEET,
  requestingUrl: MEET_URL,
  securityOrigin: `${MEET}/`,
  ...over
})

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('WebMediaGate', () => {
  it('an undecided site gets a question; allowing remembers it, asks macOS, and grants', async () => {
    const { gate, sites, published, os } = gateFixture()
    const callback = vi.fn()
    gate.request(request({ mediaTypes: ['audio', 'video'] }), callback)
    expect(callback).not.toHaveBeenCalled()
    expect(gate.state(10).prompt).toEqual({ id: 'q1', host: 'meet.google.com', kinds: ['microphone', 'camera'] })
    expect(published).toContain(10)
    expect(gate.answer(1, 'q1', 'allow')).toBe(true)
    await flush()
    expect(callback).toHaveBeenCalledWith(true)
    expect(os.asked).toEqual(['microphone', 'camera'])
    expect(sites.get(MEET, 'microphone')).toBe('allow')
    expect(sites.get(MEET, 'camera')).toBe('allow')
    expect(gate.state(10)).toEqual({ prompt: null, osBlocked: [], granted: ['microphone', 'camera'] })
    expect(gate.pendingCount).toBe(0)
  })

  it('an allowed site passes without a question; a blocked one is refused at once', async () => {
    const { gate, sites } = gateFixture()
    sites.set(MEET, 'microphone', 'allow')
    const allowed = vi.fn()
    gate.request(request(), allowed)
    await flush()
    expect(allowed).toHaveBeenCalledWith(true)
    sites.set(MEET, 'camera', 'block')
    const blocked = vi.fn()
    gate.request(request({ mediaTypes: ['video'] }), blocked)
    expect(blocked).toHaveBeenCalledWith(false)
    expect(gate.pendingCount).toBe(0)
  })

  it('the answer is accepted only by id from the owning window; block is remembered, dismiss is not', () => {
    const { gate, sites } = gateFixture()
    const first = vi.fn()
    gate.request(request(), first)
    expect(gate.answer(2, 'q1', 'allow')).toBe(false) // another window
    expect(gate.answer(1, 'q9', 'allow')).toBe(false) // unknown id
    expect(gate.answer(1, 'q1', 'always')).toBe(false) // unknown answer
    expect(gate.answer(1, 42, 'allow')).toBe(false)
    expect(first).not.toHaveBeenCalled()
    expect(gate.answer(1, 'q1', 'dismiss')).toBe(true)
    expect(first).toHaveBeenCalledWith(false)
    expect(sites.setting(MEET, 'microphone')).toBe('ask')
    const second = vi.fn()
    gate.request(request(), second)
    expect(gate.state(10).prompt?.id).toBe('q2')
    expect(gate.answer(1, 'q2', 'block')).toBe(true)
    expect(second).toHaveBeenCalledWith(false)
    expect(sites.get(MEET, 'microphone')).toBe('block')
    expect(gate.answer(1, 'q2', 'allow')).toBe(false) // already answered
  })

  it('a second request from the same page joins the waiting question (the kinds merge)', async () => {
    const { gate } = gateFixture()
    const a = vi.fn()
    const b = vi.fn()
    gate.request(request(), a)
    gate.request(request({ mediaTypes: ['video'] }), b)
    expect(gate.pendingCount).toBe(1)
    expect(gate.state(10).prompt?.kinds).toEqual(['microphone', 'camera'])
    gate.answer(1, 'q1', 'allow')
    await flush()
    expect(a).toHaveBeenCalledWith(true)
    expect(b).toHaveBeenCalledWith(true)
  })

  it('navigating, closing the view or the window refuses the question; navigating clears the mark', async () => {
    const { gate, sites } = gateFixture()
    const navigated = vi.fn()
    gate.request(request(), navigated)
    gate.navigated(10)
    expect(navigated).toHaveBeenCalledWith(false)
    expect(gate.answer(1, 'q1', 'allow')).toBe(false)
    expect(sites.setting(MEET, 'microphone')).toBe('ask')

    sites.set(MEET, 'microphone', 'allow')
    gate.request(request(), vi.fn())
    await flush()
    expect(gate.state(10).granted).toEqual(['microphone'])
    gate.navigated(10)
    expect(gate.state(10).granted).toEqual([])

    sites.set(MEET, 'microphone', 'ask')
    const destroyed = vi.fn()
    gate.request(request(), destroyed)
    gate.destroyed(10)
    expect(destroyed).toHaveBeenCalledWith(false)

    const closed = vi.fn()
    gate.request(request(), closed)
    gate.windowClosed(1)
    expect(closed).toHaveBeenCalledWith(false)
    expect(gate.pendingCount).toBe(0)
  })

  it('refuses a request from a page that is not visible, or not a view of ours, even for an allowed site', () => {
    const { gate, sites, page } = gateFixture()
    sites.set(MEET, 'microphone', 'allow')
    const background = vi.fn()
    gate.request(request({ contentsId: 11 }), background)
    expect(background).toHaveBeenCalledWith(false)
    page.visible = false
    const covered = vi.fn()
    gate.request(request(), covered)
    expect(covered).toHaveBeenCalledWith(false)
    const stranger = vi.fn()
    gate.request(request({ contentsId: 99 }), stranger)
    expect(stranger).toHaveBeenCalledWith(false)
  })

  it('a question stays while the tab is switched away, but cannot be answered until the page is current again', () => {
    const { gate, page } = gateFixture()
    const callback = vi.fn()
    gate.request(request(), callback)
    page.current = 11
    expect(gate.answer(1, 'q1', 'allow')).toBe(false)
    expect(callback).toHaveBeenCalledWith(false)
  })

  it('macOS not allowing the app refuses the request and leaves a notice; closing it clears the notice', async () => {
    const { gate, sites, os } = gateFixture()
    os.camera = false
    sites.set(MEET, 'microphone', 'allow')
    sites.set(MEET, 'camera', 'allow')
    const callback = vi.fn()
    gate.request(request({ mediaTypes: ['audio', 'video'] }), callback)
    await flush()
    expect(callback).toHaveBeenCalledWith(false)
    expect(gate.state(10)).toEqual({ prompt: null, osBlocked: ['camera'], granted: [] })
    gate.dismissOsNotice(10)
    expect(gate.state(10).osBlocked).toEqual([])
  })

  it('a grant waiting on macOS is dropped if the page navigated or the site was blocked meanwhile', async () => {
    const { gate, sites } = gateFixture()
    sites.set(MEET, 'microphone', 'allow')
    const navigated = vi.fn()
    gate.request(request(), navigated)
    gate.navigated(10)
    await flush()
    expect(navigated).toHaveBeenCalledWith(false)
    const revoked = vi.fn()
    gate.request(request(), revoked)
    sites.set(MEET, 'microphone', 'block')
    await flush()
    expect(revoked).toHaveBeenCalledWith(false)
  })

  it('questions do not pile up: past the limit a new one is refused', () => {
    const { sites } = memorySites()
    const gate = new WebMediaGate({
      sites,
      windowOf: () => 1,
      current: () => true,
      visible: () => true,
      osAccess: async () => true,
      publish: () => undefined
    })
    for (let id = 0; id < MAX_PENDING_MEDIA_PROMPTS; id += 1) gate.request(request({ contentsId: id }), vi.fn())
    expect(gate.pendingCount).toBe(MAX_PENDING_MEDIA_PROMPTS)
    const over = vi.fn()
    gate.request(request({ contentsId: 500 }), over)
    expect(over).toHaveBeenCalledWith(false)
    expect(gate.pendingCount).toBe(MAX_PENDING_MEDIA_PROMPTS)
  })

  it('a check answers true only for an allowed site on the current page', () => {
    const { gate, sites, page } = gateFixture()
    const check = (over: Record<string, unknown> = {}): boolean =>
      gate.check({
        contentsId: 10,
        mediaType: 'audio',
        topUrl: MEET_URL,
        frameOrigin: MEET,
        requestingUrl: MEET_URL,
        requestingOrigin: `${MEET}/`,
        securityOrigin: `${MEET}/`,
        embeddingOrigin: undefined,
        ...over
      })
    expect(check()).toBe(false) // undecided reads as "not allowed" (electron has no "prompt")
    sites.set(MEET, 'microphone', 'allow')
    expect(check()).toBe(true)
    page.visible = false
    expect(check()).toBe(true) // a cover does not change the current page
    expect(check({ mediaType: 'video' })).toBe(false)
    expect(check({ mediaType: 'unknown' })).toBe(false)
    expect(check({ embeddingOrigin: 'https://ads.test' })).toBe(false)
    expect(check({ requestingOrigin: 'https://ads.test' })).toBe(false)
    expect(check({ contentsId: null })).toBe(false)
    expect(check({ contentsId: 11 })).toBe(false)
    page.current = null
    expect(check()).toBe(false)
  })

  it("the page info changes only the current page's own origin", () => {
    const { gate, sites } = gateFixture()
    expect(gate.siteInfo(MEET_URL, MEET)).toEqual({ origin: MEET, host: 'meet.google.com', microphone: 'ask', camera: 'ask' })
    expect(gate.siteInfo('http://intranet.test/', 'http://intranet.test')).toEqual({
      origin: null,
      host: 'intranet.test',
      microphone: 'ask',
      camera: 'ask'
    })
    expect(gate.setSite(MEET_URL, MEET, 'https://evil.test', 'microphone', 'allow')).toBeNull()
    expect(gate.setSite(MEET_URL, 'https://evil.test', MEET, 'microphone', 'allow')).toBeNull()
    expect(gate.setSite(MEET_URL, MEET, MEET, 'geolocation', 'allow')).toBeNull()
    expect(sites.all()).toEqual([])
    expect(gate.setSite(MEET_URL, MEET, MEET, 'camera', 'allow')).toMatchObject({ camera: 'allow', microphone: 'ask' })
    expect(gate.setSite(MEET_URL, MEET, MEET, 'camera', 'ask')).toMatchObject({ camera: 'ask' })
  })

  it('shutdown refuses every waiting question and changes nothing afterwards', () => {
    const { gate, sites } = gateFixture()
    const callback = vi.fn()
    gate.request(request(), callback)
    gate.shutdown()
    expect(callback).toHaveBeenCalledWith(false)
    expect(gate.setSite(MEET_URL, MEET, MEET, 'microphone', 'allow')).toBeNull()
    const late = vi.fn()
    gate.request(request(), late)
    expect(late).toHaveBeenCalledWith(false)
    expect(sites.all()).toEqual([])
  })
})

type RequestHandler = (
  contents: unknown,
  permission: string,
  callback: (granted: boolean) => void,
  details: Record<string, unknown>
) => void
type CheckHandler = (contents: unknown, permission: string, origin: string, details: Record<string, unknown>) => boolean

function fakeSession(): { ses: PermissionSession; request: () => RequestHandler; check: () => CheckHandler; device: () => unknown } {
  let request: RequestHandler | null = null
  let check: CheckHandler | null = null
  let device: (() => unknown) | null = null
  const ses = {
    setPermissionRequestHandler: (handler: RequestHandler) => {
      request = handler
    },
    setPermissionCheckHandler: (handler: CheckHandler) => {
      check = handler
    },
    setDevicePermissionHandler: (handler: () => unknown) => {
      device = handler
    }
  } as unknown as PermissionSession
  return {
    ses,
    request: () => request as RequestHandler,
    check: () => check as CheckHandler,
    device: () => (device as () => unknown)()
  }
}

const meetContents = {
  id: 10,
  isDestroyed: () => false,
  getURL: () => MEET_URL,
  mainFrame: { origin: MEET }
}

describe('permissions.ts (the session handlers)', () => {
  it('refuseAllPermissions refuses everything, fullscreen only when asked', () => {
    const plain = fakeSession()
    refuseAllPermissions(plain.ses)
    for (const permission of ['media', 'fullscreen', 'geolocation', 'notifications', 'display-capture']) {
      const callback = vi.fn()
      plain.request()(meetContents, permission, callback, {})
      expect(callback, permission).toHaveBeenCalledWith(false)
      expect(plain.check()(meetContents, permission, MEET, {}), permission).toBe(false)
    }
    expect(plain.device()).toBe(false)
    const web = fakeSession()
    refuseAllPermissions(web.ses, { fullscreen: true })
    const callback = vi.fn()
    web.request()(meetContents, 'fullscreen', callback, {})
    expect(callback).toHaveBeenCalledWith(true)
    expect(web.check()(meetContents, 'fullscreen', MEET, {})).toBe(true)
    expect(web.check()(meetContents, 'media', MEET, {})).toBe(false)
  })

  it('installWebPermissions: fullscreen passes, media goes to the gate with main-read facts, the rest is refused', () => {
    const session = fakeSession()
    const gate = { request: vi.fn(), check: vi.fn(() => true) }
    installWebPermissions(session.ses, gate)
    const fullscreen = vi.fn()
    session.request()(meetContents, 'fullscreen', fullscreen, {})
    expect(fullscreen).toHaveBeenCalledWith(true)
    for (const permission of ['geolocation', 'notifications', 'display-capture', 'speaker-selection', 'midi']) {
      const callback = vi.fn()
      session.request()(meetContents, permission, callback, { requestingUrl: MEET_URL, isMainFrame: true })
      expect(callback, permission).toHaveBeenCalledWith(false)
      expect(session.check()(meetContents, permission, MEET, { isMainFrame: true }), permission).toBe(false)
    }
    expect(gate.request).not.toHaveBeenCalled()
    const media = vi.fn()
    session.request()(meetContents, 'media', media, {
      mediaTypes: ['audio'],
      securityOrigin: `${MEET}/`,
      requestingUrl: MEET_URL,
      isMainFrame: true
    })
    expect(gate.request).toHaveBeenCalledWith(
      {
        contentsId: 10,
        mediaTypes: ['audio'],
        topUrl: MEET_URL,
        frameOrigin: MEET,
        requestingUrl: MEET_URL,
        securityOrigin: `${MEET}/`
      },
      media
    )
    expect(session.check()(meetContents, 'media', `${MEET}/`, { mediaType: 'audio', requestingUrl: MEET_URL, isMainFrame: true })).toBe(true)
    expect(gate.check).toHaveBeenCalledWith(expect.objectContaining({ contentsId: 10, mediaType: 'audio', requestingOrigin: `${MEET}/` }))
    expect(session.device()).toBe(false)
  })

  it('a destroyed page is refused without reaching the gate', () => {
    const session = fakeSession()
    const gate = { request: vi.fn(), check: vi.fn(() => true) }
    installWebPermissions(session.ses, gate)
    const callback = vi.fn()
    session.request()({ ...meetContents, isDestroyed: () => true }, 'media', callback, { mediaTypes: ['audio'] })
    expect(callback).toHaveBeenCalledWith(false)
    expect(gate.request).not.toHaveBeenCalled()
  })
})

class FakePage extends EventEmitter {
  constructor(readonly id: number) {
    super()
  }
  loadURL = async (): Promise<void> => undefined
  getURL = (): string => MEET_URL
  reload = (): void => undefined
  stop = (): void => undefined
  focus = (): void => undefined
  isDestroyed = (): boolean => false
  close = (): void => undefined
  findInPage = (): number => 0
  stopFindInPage = (): void => undefined
  capturePage = async (): Promise<{ isEmpty(): boolean; toJPEG(q: number): Uint8Array }> => ({
    isEmpty: () => true,
    toJPEG: () => new Uint8Array()
  })
  setWindowOpenHandler = (): void => undefined
}

describe("WebViewHost's current page (TODO 1370)", () => {
  it('tracks the shown tab, the hidden pane and the viewer off the screen, and reports each change once', async () => {
    let nextId = 10
    const changes: (number | null)[] = []
    let host: WebViewHost | null = null
    host = new WebViewHost({
      createView: () =>
        ({ webContents: new FakePage((nextId += 1) - 1), setBounds: () => undefined, setVisible: () => undefined }) as unknown as WebViewLike,
      removeView: () => undefined,
      openExternal: () => undefined,
      send: () => undefined,
      zoom: () => 1,
      contentSize: () => ({ width: 800, height: 600 }),
      setTimer: () => 0,
      clearTimer: () => undefined,
      onCurrentPageChanged: () => changes.push(host?.currentPageId() ?? null)
    })
    expect(host.currentPageId()).toBeNull()
    host.load(MEET_URL, 'a')
    expect(host.currentPageId()).toBe(10)
    expect(host.isPageVisible(10)).toBe(false) // the pane has not asked to show it yet
    await host.setVisible(true, false)
    expect(host.isPageVisible(10)).toBe(true)
    host.load('https://example.com/', 'b')
    expect(host.currentPageId()).toBe(11)
    expect(host.isPageVisible(10)).toBe(false)
    host.load(MEET_URL, 'a') // swapped back without reloading
    expect(host.currentPageId()).toBe(10)
    host.setViewerShown(false)
    expect(host.currentPageId()).toBeNull()
    host.setViewerShown(true)
    host.hide()
    expect(host.currentPageId()).toBeNull()
    host.load(MEET_URL, 'a')
    host.dropTab('a')
    expect(host.currentPageId()).toBeNull()
    expect(changes).toEqual([10, 11, 10, null, 10, null, 10, null])
  })
})
