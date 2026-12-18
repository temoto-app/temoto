/**
 * TODO 1435: the person's Web view (`persist:aios-web`) keeps its session cookies across a restart and flushes the cookie store.
 *
 * - `sanitizeStoredSessionCookies` / `capSessionCookies` (`src/shared/web-session-cookies.ts`, no electron): the stored shape and its limits.
 * - `WebSessionCookieKeeper` (`src/main/web/session-cookies.ts`, no electron): restore, copy, flush, forget, shutdown, with fake deps.
 * - `WebLoginSites` (TODO 697) also drops the kept copy when a site / everything is cleared.
 *
 * The real session is not used (the real Electron behaviour is in docs/notes/wave124.md). The model is not called.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SESSION_COOKIES_MAX_AGE_MS,
  SESSION_COOKIES_MAX_COUNT,
  SESSION_COOKIES_MAX_BYTES,
  SESSION_COOKIE_MAX_BYTES,
  capSessionCookies,
  sanitizeStoredSessionCookies,
  type StoredSessionCookie,
  type StoredSessionCookies
} from '../src/shared/web-session-cookies.js'
import {
  CHANGE_DELAY_MS,
  RESTORE_WAIT_MS,
  SHUTDOWN_WAIT_MS,
  WebSessionCookieKeeper,
  cookieSetDetailsOf,
  toStoredCookie,
  type CookieSetDetails,
  type LiveCookie
} from '../src/main/web/session-cookies.js'
import { WebLoginSites } from '../src/main/web/login-sites.js'
import { WEB_SESSION_COOKIES } from '../src/common/settings-keys.js'

const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

function stored(overrides: Partial<StoredSessionCookie> = {}): StoredSessionCookie {
  return {
    domain: 'redmine.example.com',
    hostOnly: true,
    path: '/',
    name: '_redmine_session',
    value: 'secret',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    seenAt: NOW - 1000,
    ...overrides
  }
}

function live(overrides: Partial<LiveCookie> = {}): LiveCookie {
  return {
    domain: 'redmine.example.com',
    hostOnly: true,
    path: '/',
    name: '_redmine_session',
    value: 'secret',
    secure: true,
    httpOnly: true,
    session: true,
    sameSite: 'lax',
    ...overrides
  }
}

interface Fake {
  keeper: WebSessionCookieKeeper
  cookies: LiveCookie[]
  sets: CookieSetDetails[]
  flushes: number
  copy: StoredSessionCookies | null
  writes: (StoredSessionCookies | null)[]
  timers: { run: () => void; ms: number; cleared: boolean }[]
  now: number
  failList: boolean
  failRead: boolean
  hangSet: boolean
  hangList: boolean
  removed: string[]
}

function fake(initial: StoredSessionCookies | null = null, cookies: LiveCookie[] = []): Fake {
  const f: Fake = {
    keeper: null as unknown as WebSessionCookieKeeper,
    cookies,
    sets: [],
    flushes: 0,
    copy: initial,
    writes: [],
    timers: [],
    now: NOW,
    failList: false,
    failRead: false,
    hangSet: false,
    hangList: false,
    removed: []
  }
  f.keeper = new WebSessionCookieKeeper({
    listCookies: async () => {
      if (f.failList) throw new Error('list')
      if (f.hangList) return new Promise<LiveCookie[]>(() => undefined)
      return [...f.cookies]
    },
    removeCookie: async (url, name) => {
      f.removed.push(`${url} ${name}`)
      const host = new URL(url).hostname
      f.cookies = f.cookies.filter((cookie) => !(cookie.name === name && (cookie.domain ?? '').replace(/^\./, '') === host))
    },
    setCookie: (details) => {
      if (f.hangSet) return new Promise<void>(() => undefined)
      f.sets.push(details)
      f.cookies.push({
        domain: details.domain ?? new URL(details.url).hostname,
        hostOnly: details.domain === undefined,
        path: details.path,
        name: details.name,
        value: details.value,
        secure: details.secure,
        httpOnly: details.httpOnly,
        session: true,
        sameSite: details.sameSite
      })
      return Promise.resolve()
    },
    flush: async () => {
      f.flushes += 1
    },
    read: () => {
      if (f.failRead) throw new Error('read')
      return f.copy
    },
    write: (value) => {
      f.copy = value
      f.writes.push(value)
    },
    now: () => f.now,
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false }
      f.timers.push(timer)
      return timer
    },
    clearTimer: (handle) => {
      ;(handle as { cleared: boolean }).cleared = true
    }
  })
  return f
}

function copyOf(cookies: StoredSessionCookie[], savedAt = NOW - 1000): StoredSessionCookies {
  return { v: 1, savedAt, cookies }
}

describe('sanitizeStoredSessionCookies (TODO 1435)', () => {
  it('reads a valid copy as it is', () => {
    const value = copyOf([stored()])
    expect(sanitizeStoredSessionCookies(JSON.parse(JSON.stringify(value)))).toEqual(value)
  })

  it('a broken value, another version or a missing time is nothing', () => {
    expect(sanitizeStoredSessionCookies(undefined)).toBeNull()
    expect(sanitizeStoredSessionCookies([])).toBeNull()
    expect(sanitizeStoredSessionCookies({ v: 2, savedAt: NOW, cookies: [] })).toBeNull()
    expect(sanitizeStoredSessionCookies({ v: 1, cookies: [] })).toBeNull()
    expect(sanitizeStoredSessionCookies({ v: 1, savedAt: NOW, cookies: 'x' })).toBeNull()
  })

  it('drops broken entries one by one (no domain, a relative path, a header break, too large)', () => {
    const value = sanitizeStoredSessionCookies({
      v: 1,
      savedAt: NOW,
      cookies: [
        stored(),
        { ...stored(), domain: '' },
        { ...stored(), domain: 'a b' },
        { ...stored(), path: 'x' },
        { ...stored(), value: 'a\r\nSet-Cookie: x' },
        { ...stored(), value: 'x'.repeat(SESSION_COOKIE_MAX_BYTES + 1) },
        'nope'
      ]
    })
    expect(value?.cookies).toEqual([stored()])
  })

  it('an unknown sameSite reads as unspecified; non-true booleans are false', () => {
    const value = sanitizeStoredSessionCookies({
      v: 1,
      savedAt: NOW,
      cookies: [{ ...stored(), sameSite: 'weird', secure: 'yes', httpOnly: 1, hostOnly: undefined }]
    })
    expect(value?.cookies[0]).toMatchObject({ sameSite: 'unspecified', secure: false, httpOnly: false, hostOnly: false })
  })

  it('review R2: a missing seenAt reads as savedAt; one later than savedAt is clamped to it', () => {
    const noSeen: Record<string, unknown> = { ...stored() }
    delete noSeen['seenAt']
    const value = sanitizeStoredSessionCookies({
      v: 1,
      savedAt: NOW,
      cookies: [noSeen, { ...stored(), name: 'future', seenAt: NOW + 10_000 }]
    })
    expect(value?.cookies.map((cookie) => cookie.seenAt)).toEqual([NOW, NOW])
  })

  it('the settings key round-trips and reads a missing value as null', () => {
    const value = copyOf([stored()])
    expect(WEB_SESSION_COOKIES.parse(WEB_SESSION_COOKIES.serialize(value))).toEqual(value)
    expect(WEB_SESSION_COOKIES.parse(null)).toBeNull()
    expect(WEB_SESSION_COOKIES.owner).toBe('main')
  })
})

describe('capSessionCookies (TODO 1435)', () => {
  it('keeps at most the count limit', () => {
    const many = Array.from({ length: SESSION_COOKIES_MAX_COUNT + 5 }, (_, i) => stored({ name: `c${i}`, value: 'v' }))
    const { kept, dropped } = capSessionCookies(many)
    expect(kept).toHaveLength(SESSION_COOKIES_MAX_COUNT)
    expect(dropped).toBe(5)
  })

  it('keeps at most the byte limit, and skips one oversized cookie without stopping', () => {
    const big = 'x'.repeat(4000)
    const many = Array.from({ length: 400 }, (_, i) => stored({ name: `c${i}`, value: big }))
    const { kept } = capSessionCookies([stored({ name: 'huge', value: 'x'.repeat(SESSION_COOKIE_MAX_BYTES) }), ...many])
    const bytes = kept.reduce((sum, cookie) => sum + cookie.name.length + cookie.value.length, 0)
    expect(bytes).toBeLessThanOrEqual(SESSION_COOKIES_MAX_BYTES)
    expect(kept[0]?.name).toBe('c0')
  })
})

describe('toStoredCookie / cookieSetDetailsOf (TODO 1435)', () => {
  it('a host-only cookie is set back without domain (stays host-only, as __Host- needs)', () => {
    const details = cookieSetDetailsOf(toStoredCookie(live({ name: '__Host-id' }), NOW)!)
    expect(details).toEqual({
      url: 'https://redmine.example.com/',
      name: '__Host-id',
      value: 'secret',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax'
    })
    expect('domain' in details).toBe(false)
  })

  it('a domain cookie keeps its domain; an http cookie goes back over http; no expiry is ever passed', () => {
    const details = cookieSetDetailsOf(
      toStoredCookie(live({ domain: '.example.com', hostOnly: false, secure: false, path: '/app' }), NOW)!
    )
    expect(details).toMatchObject({ url: 'http://example.com/app', domain: '.example.com', path: '/app', secure: false })
    expect('expirationDate' in details).toBe(false)
  })

  it('a cookie without a domain is not kept', () => {
    expect(toStoredCookie(live({ domain: '' }), NOW)).toBeNull()
    expect(toStoredCookie(live({ domain: undefined }), NOW)).toBeNull()
  })
})

describe('WebSessionCookieKeeper (TODO 1435)', () => {
  it('restores the kept session cookies into the session', async () => {
    const f = fake(copyOf([stored(), stored({ domain: '.slack.com', hostOnly: false, name: 'x' })]))
    await f.keeper.restore()
    expect(f.sets.map((set) => set.name)).toEqual(['_redmine_session', 'x'])
    expect(f.sets[1]?.domain).toBe('.slack.com')
  })

  it('never overwrites a cookie the session already has (the site wrote a newer one)', async () => {
    const f = fake(copyOf([stored({ value: 'old' })]), [live({ value: 'new', session: false })])
    await f.keeper.restore()
    expect(f.sets).toEqual([])
  })

  it('a copy whose cookies are all unused past the limit is removed, not restored', async () => {
    const f = fake(copyOf([stored({ seenAt: NOW - SESSION_COOKIES_MAX_AGE_MS - 1 })], NOW - 1000))
    await f.keeper.restore()
    expect(f.sets).toEqual([])
    expect(f.copy).toBeNull()
  })

  it('review R2: expiry is per cookie (an old one is dropped, a recently used one comes back)', async () => {
    const f = fake(
      copyOf([stored({ name: 'old', seenAt: NOW - SESSION_COOKIES_MAX_AGE_MS - 1 }), stored({ name: 'recent', seenAt: NOW - 5 * DAY })])
    )
    await f.keeper.restore()
    expect(f.sets.map((set) => set.name)).toEqual(['recent'])
    await f.keeper.save()
    expect(f.copy?.cookies.map((cookie) => cookie.name)).toEqual(['recent'])
  })

  it('review R2: a site opened every day keeps its unchanged cookie past 30 days from the first save', async () => {
    const f = fake(copyOf([stored({ seenAt: NOW - 20 * DAY })]))
    await f.keeper.restore()
    // Opened today: seenAt moves to now at the next save (the value never changed).
    f.keeper.noteUsed('https://redmine.example.com/issues')
    await f.keeper.save()
    expect(f.copy?.cookies[0]?.seenAt).toBe(NOW)
    // 25 days later (45 days after the first seenAt) it is still restored.
    const later = fake(f.copy, [])
    later.now = NOW + 25 * DAY
    await later.keeper.restore()
    expect(later.sets).toHaveLength(1)
  })

  it('review R2: seenAt moves at most once a day, and an unrelated cookie changing does not move it', async () => {
    const f = fake(copyOf([stored({ seenAt: NOW - 1000 }), stored({ domain: 'other.test', name: 'o', seenAt: NOW - 20 * DAY })]))
    await f.keeper.restore()
    const writes = f.writes.length
    f.keeper.noteUsed('https://redmine.example.com/')
    await f.keeper.save()
    // Used less than a day after its seenAt: nothing to write.
    expect(f.writes.length).toBe(writes)
    // A new cookie of another site appears: only it gets now; the others keep their seenAt.
    f.cookies.push(live({ domain: 'new.test', name: 'n' }))
    await f.keeper.save()
    const byName = new Map(f.copy?.cookies.map((cookie) => [cookie.name, cookie.seenAt]))
    expect(byName.get('n')).toBe(NOW)
    expect(byName.get('_redmine_session')).toBe(NOW - 1000)
    expect(byName.get('o')).toBe(NOW - 20 * DAY)
  })

  it('review R2: a changed value counts as use', async () => {
    const f = fake(copyOf([stored({ seenAt: NOW - 20 * DAY })]))
    await f.keeper.restore()
    f.cookies = [live({ value: 'rotated' })]
    await f.keeper.save()
    expect(f.copy?.cookies[0]).toMatchObject({ value: 'rotated', seenAt: NOW })
  })

  it('restores once even when asked twice', async () => {
    const f = fake(copyOf([stored()]))
    await Promise.all([f.keeper.restore(), f.keeper.restore(), f.keeper.ready()])
    expect(f.sets).toHaveLength(1)
  })

  it('ready() resolves after the bound even when the cookie store hangs', async () => {
    const f = fake(copyOf([stored()]))
    f.hangSet = true
    let done = false
    const ready = f.keeper.ready().then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    const timer = f.timers.find((t) => t.ms === RESTORE_WAIT_MS)
    expect(timer).toBeDefined()
    timer!.run()
    await ready
    expect(done).toBe(true)
  })

  it('save keeps only session cookies, writes only when changed, and always flushes', async () => {
    const f = fake(null, [live(), live({ name: 'persistent', session: false })])
    await f.keeper.restore()
    await f.keeper.save()
    expect(f.copy?.cookies.map((cookie) => cookie.name)).toEqual(['_redmine_session'])
    expect(f.copy?.savedAt).toBe(NOW)
    expect(f.flushes).toBe(1)
    await f.keeper.save()
    expect(f.writes).toHaveLength(1)
    expect(f.flushes).toBe(2)
  })

  it('nothing to keep removes the copy', async () => {
    const f = fake(copyOf([stored()]))
    await f.keeper.restore()
    f.cookies.length = 0
    await f.keeper.save()
    expect(f.copy).toBeNull()
  })

  it('a save before the restore finished does not replace the copy (only flushes)', async () => {
    const f = fake(copyOf([stored()]))
    f.hangSet = true
    void f.keeper.restore()
    await f.keeper.save()
    expect(f.writes).toEqual([])
    expect(f.copy?.cookies).toHaveLength(1)
    expect(f.flushes).toBe(1)
  })

  it('when the restore could not read the session, the copy is never replaced in this launch', async () => {
    const f = fake(copyOf([stored()]))
    f.failList = true
    await f.keeper.restore()
    f.failList = false
    await f.keeper.save()
    expect(f.writes).toEqual([])
    expect(f.copy?.cookies).toHaveLength(1)
  })

  it('a change takes the copy a little later (one timer for many changes)', async () => {
    const f = fake()
    await f.keeper.restore()
    f.cookies.push(live())
    f.keeper.noteChanged()
    f.keeper.noteChanged()
    const timers = f.timers.filter((t) => t.ms === CHANGE_DELAY_MS)
    expect(timers).toHaveLength(1)
    timers[0]!.run()
    await f.keeper.save()
    expect(f.copy?.cookies).toHaveLength(1)
  })

  it('shutdown takes the last copy, flushes, then writes nothing more', async () => {
    const f = fake()
    await f.keeper.restore()
    f.cookies.push(live())
    f.keeper.noteChanged()
    await f.keeper.shutdown()
    expect(f.timers.find((t) => t.ms === CHANGE_DELAY_MS)?.cleared).toBe(true)
    expect(f.copy?.cookies).toHaveLength(1)
    expect(f.flushes).toBe(1)
    f.cookies.length = 0
    f.keeper.noteChanged()
    await f.keeper.save()
    await f.keeper.forget(null)
    expect(f.writes).toHaveLength(1)
    expect(f.flushes).toBe(1)
  })

  it('forget(domain) drops that registrable domain from the copy; forget(null) removes it', async () => {
    const f = fake(
      copyOf([
        stored({ domain: 'a.slack.com', name: 's1' }),
        stored({ domain: '.slack.com', hostOnly: false, name: 's2' }),
        stored({ name: 'r' })
      ])
    )
    await f.keeper.forget('slack.com')
    expect(f.copy?.cookies.map((cookie) => cookie.name)).toEqual(['r'])
    await f.keeper.forget(null)
    expect(f.copy).toBeNull()
  })

  it('review R4: clearing a site while a slow restore runs (past the 3 s bound) never sets it back nor writes it to the copy', async () => {
    const f = fake(copyOf([stored({ domain: 'a.slack.com', name: 's' }), stored({ name: 'r' })]))
    // The cookie store answers the restore's first set only after the forget gave up waiting.
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    let entered: () => void = () => undefined
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve
    })
    const set = f.keeper['deps'].setCookie
    f.keeper['deps'].setCookie = async (details) => {
      if (first) {
        first = false
        entered()
        await gate
      }
      await set(details)
    }
    void f.keeper.restore()
    // The restore is now setting the cleared site's cookie.
    await inFlight
    const forgetting = f.keeper.forget('slack.com')
    await Promise.resolve()
    // The forget's bounded waits time out.
    for (const timer of f.timers.filter((t) => t.ms === RESTORE_WAIT_MS)) timer.run()
    await forgetting
    for (const timer of f.timers.filter((t) => t.ms === RESTORE_WAIT_MS && !t.cleared)) timer.run()
    await forgetting
    expect(f.copy?.cookies.map((cookie) => cookie.name)).toEqual(['r'])
    // The restore goes on: the in-flight set of the cleared site lands, then is taken back.
    release()
    await f.keeper.restore()
    expect(f.cookies.map((cookie) => cookie.name)).toEqual(['r'])
    expect(f.removed).toEqual(['https://a.slack.com/ s'])
    await f.keeper.save()
    expect(f.copy?.cookies.map((cookie) => cookie.name)).toEqual(['r'])
  })

  it('review R4: a site cleared before the restore reaches it is skipped', async () => {
    const f = fake(copyOf([stored({ name: 'r' }), stored({ domain: 'a.slack.com', name: 's' })]))
    const forgetting = f.keeper.forget('slack.com')
    await forgetting
    expect(f.sets.map((set) => set.name)).toEqual(['r'])
  })

  it('forget before the restore ran: the cleared site is neither set back nor kept in the copy', async () => {
    const f = fake(copyOf([stored()]))
    await f.keeper.forget('example.com')
    expect(f.copy).toBeNull()
    expect(f.sets).toHaveLength(0)
  })

  it('review R5: a stuck cookie store does not hold the quit past SHUTDOWN_WAIT_MS, and a late save writes nothing', async () => {
    const f = fake()
    await f.keeper.restore()
    f.hangList = true
    let done = false
    const quitting = f.keeper.shutdown().then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    const timer = f.timers.find((t) => t.ms === SHUTDOWN_WAIT_MS)
    expect(timer).toBeDefined()
    timer!.run()
    await quitting
    expect(done).toBe(true)
    expect(f.writes).toEqual([])
  })

  it('a failing store is logged, never thrown', async () => {
    const f = fake()
    f.failRead = true
    await expect(f.keeper.restore()).resolves.toBeUndefined()
    await expect(f.keeper.save()).resolves.toBeUndefined()
  })
})

describe('WebLoginSites drops the kept copy (TODO 1435)', () => {
  const deps = (forgotten: (string | null)[], clearAllFails = false) => ({
    listCookies: async () => [{ domain: '.slack.com', name: 'd', path: '/', secure: true }],
    removeCookie: async () => undefined,
    clearOriginStorage: async () => undefined,
    knownUrls: () => [],
    clearAll: async () => {
      if (clearAllFails) throw new Error('clear')
    },
    reload: () => undefined,
    forgetKept: async (domain: string | null) => {
      forgotten.push(domain)
    }
  })

  it('clearing one site forgets that domain; clearing everything forgets all', async () => {
    const forgotten: (string | null)[] = []
    const sites = new WebLoginSites(deps(forgotten))
    await sites.clear('slack.com')
    await sites.clearAll()
    expect(forgotten).toEqual(['slack.com', null])
  })

  it('clearing everything forgets the copy even when the session could not be cleared', async () => {
    const forgotten: (string | null)[] = []
    const sites = new WebLoginSites(deps(forgotten, true))
    await expect(sites.clearAll()).rejects.toThrow()
    expect(forgotten).toEqual([null])
  })
})

describe('wiring (TODO 1435)', () => {
  const read = (path: string): string => readFileSync(join(__dirname, '..', path), 'utf8')

  it("only the person's session is kept and flushed; the AI's session is not", () => {
    const extras = read('src/main/web/extras.ts')
    expect(extras).toMatch(/new WebSessionCookieKeeper\(\{\s*listCookies: \(\) => webSession\.cookies\.get/)
    expect(extras).toContain('flush: () => webSession.cookies.flushStore()')
    expect(extras).toContain("webSession.cookies.on('changed'")
    expect(extras).not.toMatch(/agentSession\.cookies\.(flushStore|on\()/)
    expect(extras).toContain('(domain) => cookieKeeper.forget(domain)')
    // Review R2: the person's page moves (main frame and frames) count as use of the site's cookies.
    expect(extras.match(/cookieKeeper\.noteUsed\(url\)/g)).toHaveLength(2)
  })

  it("the page view's first load waits for the restore", () => {
    expect(read('src/main/web/register.ts')).toContain('stores.sessionCookiesReady')
    expect(read('src/main/index.ts')).toContain('sessionCookiesReady: webExtras.sessionCookiesReady')
  })
})
