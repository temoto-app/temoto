/**
 * Keeps the person's Web view logged in across a restart (TODO 1435, ARCHITECTURE 5.2.1, owner decision 2026-12-17).
 *
 * - **Session cookies come back.** Chromium drops cookies without an expiry when the app ends (Redmine's `_redmine_session` is one), so a
 *   copy of them is kept in the encrypted DB (`WEB_SESSION_COOKIES`) and set back into `persist:aios-web` at launch, before the first Web
 *   page loads (the web view's views wait for `restore()`, bounded by `RESTORE_WAIT_MS`). A cookie the session already has (same domain,
 *   path and name, written by the site) is never overwritten.
 * - **The cookie store is flushed** (`session.cookies.flushStore()`) at quit and a little after cookies change: Chromium writes cookies late,
 *   and a crash or a kill right after a login lost the new cookie (measured on Electron 44 with SIGKILL).
 * - The copy is taken a little after a session cookie changes (`CHANGE_DELAY_MS`, so a crash keeps what was there shortly before) and at
 *   quit. Written only when it changed; nothing to keep removes the key.
 * - **Each cookie expires on its own after 30 days without use** (review R2): `seenAt` is set when the cookie appears or changes and moves
 *   forward when its site is opened in the Web view (`noteUsed`), at most once a day, so the copy is not rewritten on every save.
 * - "Logged-in sites" (TODO 697) clearing one site / everything also removes that part of the copy (`forget`). A restore still running
 *   skips the cleared sites and takes back what it had already set for them (review R4).
 * - Every wait on the cookie store is bounded (`RESTORE_WAIT_MS`, `SHUTDOWN_WAIT_MS`): a stuck store never holds up the Web view, the
 *   person's "clear", or the quit (review R5).
 * - Only the person's Web view. The AI's own session (`persist:aios-agent-web`) is not kept here.
 * - Logs carry counts only - never a value, a name or a domain.
 *
 * **It does not import electron**: the wiring to the real `session.cookies` is in `web/extras.ts`; tests pass fake deps (the same shape as
 * `login-sites.ts` / `certificates.ts`).
 */
import { log } from '../../common/logger.js'
import { registrableDomainOf } from '../../shared/web-login-sites.js'
import {
  SESSION_COOKIES_MAX_AGE_MS,
  SESSION_COOKIES_VERSION,
  SESSION_COOKIE_SEEN_STEP_MS,
  capSessionCookies,
  type StoredSameSite,
  type StoredSessionCookie,
  type StoredSessionCookies
} from '../../shared/web-session-cookies.js'

/** How long after a cookie change the copy is taken and the store flushed. */
export const CHANGE_DELAY_MS = 10_000
/** The web view waits at most this long for the restore before loading anyway (a stuck cookie store never blocks the Web view). */
export const RESTORE_WAIT_MS = 3_000
/** At quit the last copy and the flush get at most this long (the steps after it, up to `db.close`, are not held up). */
export const SHUTDOWN_WAIT_MS = 3_000

/** The parts of electron's `Cookie` used here. */
export interface LiveCookie {
  readonly domain?: string
  readonly hostOnly?: boolean
  readonly path?: string
  readonly name: string
  readonly value: string
  readonly secure?: boolean
  readonly httpOnly?: boolean
  readonly session?: boolean
  readonly sameSite?: string
}

/** The details passed to `session.cookies.set` (no `expirationDate`: it stays a session cookie). */
export interface CookieSetDetails {
  readonly url: string
  readonly name: string
  readonly value: string
  readonly domain?: string
  readonly path: string
  readonly secure: boolean
  readonly httpOnly: boolean
  readonly sameSite: StoredSameSite
}

export interface SessionCookieKeeperDeps {
  /** Every cookie of the session (`session.cookies.get({})`). */
  listCookies(): Promise<readonly LiveCookie[]>
  setCookie(details: CookieSetDetails): Promise<void>
  /** Removes one cookie (`session.cookies.remove(url, name)`). */
  removeCookie(url: string, name: string): Promise<void>
  /** `session.cookies.flushStore()`. */
  flush(): Promise<void>
  read(): StoredSessionCookies | null
  /** Writes the copy; null removes it. Not called after `shutdown()`. */
  write(value: StoredSessionCookies | null): void
  now(): number
  setTimer(run: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

const SAME_SITE: ReadonlySet<string> = new Set(['unspecified', 'no_restriction', 'lax', 'strict'])

function hostOf(domain: string): string {
  return domain.trim().replace(/^\.+/, '').toLowerCase()
}

function keyOf(cookie: { readonly domain?: string; readonly path?: string; readonly name: string }): string {
  return `${(cookie.domain ?? '').toLowerCase()}\n${cookie.path ?? '/'}\n${cookie.name}`
}

/** A live session cookie -> what is stored (`seenAt` as given). Null for one that cannot be put back (no domain). */
export function toStoredCookie(cookie: LiveCookie, seenAt: number): StoredSessionCookie | null {
  const domain = cookie.domain ?? ''
  if (hostOf(domain) === '') return null
  const path = cookie.path !== undefined && cookie.path.startsWith('/') ? cookie.path : '/'
  return {
    domain,
    // Chromium writes a host-only cookie's domain without the leading dot; a domain cookie has it.
    hostOnly: cookie.hostOnly ?? !domain.startsWith('.'),
    path,
    name: cookie.name,
    value: cookie.value,
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    sameSite: cookie.sameSite !== undefined && SAME_SITE.has(cookie.sameSite) ? (cookie.sameSite as StoredSameSite) : 'unspecified',
    seenAt
  }
}

/** A stored cookie -> the details for `cookies.set`. A host-only cookie is set without `domain` (so it stays host-only, as `__Host-` needs). */
export function cookieSetDetailsOf(cookie: StoredSessionCookie): CookieSetDetails {
  const host = hostOf(cookie.domain)
  return {
    url: `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path}`,
    name: cookie.name,
    value: cookie.value,
    ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite
  }
}

const TIMED_OUT = Symbol('timed-out')

export class WebSessionCookieKeeper {
  private restoring: Promise<void> | null = null
  private restored = false
  /**
   * Whether the copy may be written in this launch: false when the restore could not read the copy or the session (a copy taken then
   * would replace the kept cookies with a session that never got them).
   */
  private writable = false
  private stopped = false
  private timer: unknown = null
  /** The serialized cookies last written / read (a copy equal to it is not written again). */
  private lastSerialized: string | null = null
  /** The save running now (a later one waits for it so two never interleave). */
  private saving: Promise<void> = Promise.resolve()
  /** Value and `seenAt` of each kept cookie (by domain / path / name), carried from the copy to the next one. */
  private readonly known = new Map<string, { readonly value: string; readonly seenAt: number }>()
  /** When each registrable domain was last opened in the Web view in this launch (`noteUsed`, memory only). */
  private readonly usedAt = new Map<string, number>()
  /** Sites cleared in "Logged-in sites" in this launch (`'all'` after "clear everything"): the restore never sets their cookies. */
  private forgotten: Set<string> | 'all' = new Set()
  /** The cookies the restore set (to take them back when their site is cleared while it runs). */
  private readonly restoredCookies: StoredSessionCookie[] = []

  constructor(private readonly deps: SessionCookieKeeperDeps) {}

  /** Puts the kept session cookies back into the session, once. Never rejects. */
  restore(): Promise<void> {
    this.restoring ??= this.doRestore().then((ok) => {
      this.writable = ok
      this.restored = true
    })
    return this.restoring
  }

  /** `restore()`, but resolves after `RESTORE_WAIT_MS` at the latest (what the web view waits for before its first load). */
  async ready(): Promise<void> {
    const restoring = this.restore()
    if (this.restored) return restoring
    if ((await this.within(restoring, RESTORE_WAIT_MS)) === TIMED_OUT) {
      log.warn('web.sessionCookies.restoreSlow', { waitedMs: RESTORE_WAIT_MS })
    }
  }

  /** `promise`, or `TIMED_OUT` after `ms`. */
  private within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
    return new Promise((resolve) => {
      const handle = this.deps.setTimer(() => resolve(TIMED_OUT), ms)
      void promise.then((value) => {
        this.deps.clearTimer(handle)
        resolve(value)
      })
    })
  }

  private isForgotten(cookie: StoredSessionCookie): boolean {
    return this.forgotten === 'all' || this.forgotten.has(registrableDomainOf(cookie.domain))
  }

  /** True when the copy was handled (restored, nothing to restore, or expired); false when it could not be read or applied at all. */
  private async doRestore(): Promise<boolean> {
    let stored: StoredSessionCookies | null
    try {
      stored = this.deps.read()
    } catch (err) {
      log.warn('web.sessionCookies.readFailed', { message: err instanceof Error ? err.name : 'unknown' })
      return false
    }
    if (stored === null) return true
    const now = this.deps.now()
    const fresh = stored.cookies.filter((cookie) => now - cookie.seenAt <= SESSION_COOKIES_MAX_AGE_MS)
    const expired = stored.cookies.length - fresh.length
    if (fresh.length === 0) {
      this.writeSafely(null)
      this.lastSerialized = JSON.stringify([])
      log.info('web.sessionCookies.expired', { cookies: expired })
      return true
    }
    let existing: Set<string>
    try {
      existing = new Set((await this.deps.listCookies()).map(keyOf))
    } catch (err) {
      log.warn('web.sessionCookies.listFailed', { message: err instanceof Error ? err.name : 'unknown' })
      return false
    }
    let restored = 0
    let skipped = 0
    let failed = 0
    for (const cookie of fresh) {
      this.known.set(keyOf(cookie), { value: cookie.value, seenAt: cookie.seenAt })
      // Review R4: a site cleared while the restore runs is not set back.
      if (existing.has(keyOf(cookie)) || this.isForgotten(cookie)) {
        skipped += 1
        continue
      }
      try {
        await this.deps.setCookie(cookieSetDetailsOf(cookie))
        this.restoredCookies.push(cookie)
        restored += 1
      } catch {
        failed += 1
      }
    }
    // A set that was already on its way when its site was cleared lands after the clearing: take it back.
    await this.takeBackForgotten()
    // The expired ones are left out of the copy at the next save (`lastSerialized` is what was read).
    this.lastSerialized = JSON.stringify(stored.cookies)
    log.info('web.sessionCookies.restored', { restored, skipped, failed, expired })
    return true
  }

  /** Removes from the session the restored cookies whose site was cleared since. */
  private async takeBackForgotten(): Promise<void> {
    let removed = 0
    for (let i = this.restoredCookies.length - 1; i >= 0; i -= 1) {
      const cookie = this.restoredCookies[i]!
      if (!this.isForgotten(cookie)) continue
      this.restoredCookies.splice(i, 1)
      const details = cookieSetDetailsOf(cookie)
      try {
        await this.deps.removeCookie(details.url, details.name)
        removed += 1
      } catch {
        // The site's own clearing removes it as well; nothing more to do.
      }
    }
    if (removed > 0) log.info('web.sessionCookies.tookBack', { cookies: removed })
  }

  /**
   * A cookie of the session changed (`cookies.on('changed')`). Takes the copy and flushes the store a little later (one timer at a time).
   * Changes made by the restore itself arrive here too; they only lead to one comparison.
   */
  noteChanged(): void {
    if (this.stopped || this.timer !== null) return
    this.timer = this.deps.setTimer(() => {
      this.timer = null
      void this.save()
    }, CHANGE_DELAY_MS)
  }

  /** A page of the Web view was opened at `url` (main frame or a frame): its site's cookies are in use (review R2). */
  noteUsed(url: unknown): void {
    if (typeof url !== 'string') return
    try {
      const { protocol, hostname } = new URL(url)
      if (protocol !== 'https:' && protocol !== 'http:') return
      this.usedAt.set(registrableDomainOf(hostname), this.deps.now())
    } catch {
      // A broken URL is not counted.
    }
  }

  /** The `seenAt` to keep for a live cookie: now when new or changed, else moved to its site's last use at most once a day. */
  private seenAtOf(cookie: StoredSessionCookie, now: number): number {
    const before = this.known.get(keyOf(cookie))
    if (before === undefined || before.value !== cookie.value) return now
    const used = this.usedAt.get(registrableDomainOf(cookie.domain))
    return used !== undefined && used - before.seenAt >= SESSION_COOKIE_SEEN_STEP_MS ? used : before.seenAt
  }

  /** Takes the copy now (if it changed) and flushes the cookie store. Never rejects. */
  save(): Promise<void> {
    const next = this.saving.then(() => this.doSave())
    this.saving = next
    return next
  }

  private async doSave(): Promise<void> {
    if (this.stopped) return
    // Before the restore has finished, the session does not hold the kept cookies yet: a copy taken now would drop them.
    if (this.restored && this.writable) {
      try {
        const live = await this.deps.listCookies()
        const now = this.deps.now()
        const sessionOnly: StoredSessionCookie[] = []
        for (const cookie of live) {
          if (cookie.session !== true) continue
          const stored = toStoredCookie(cookie, 0)
          if (stored === null) continue
          const seenAt = this.seenAtOf(stored, now)
          if (now - seenAt > SESSION_COOKIES_MAX_AGE_MS) continue
          sessionOnly.push({ ...stored, seenAt })
        }
        const { kept, dropped } = capSessionCookies(sessionOnly)
        const serialized = JSON.stringify(kept)
        if (!this.stopped && serialized !== this.lastSerialized) {
          this.writeSafely(kept.length === 0 ? null : { v: SESSION_COOKIES_VERSION, savedAt: now, cookies: kept })
          this.lastSerialized = serialized
          this.known.clear()
          for (const cookie of kept) this.known.set(keyOf(cookie), { value: cookie.value, seenAt: cookie.seenAt })
          log.info('web.sessionCookies.saved', { cookies: kept.length, dropped })
        }
      } catch (err) {
        log.warn('web.sessionCookies.saveFailed', { message: err instanceof Error ? err.name : 'unknown' })
      }
    }
    try {
      await this.deps.flush()
    } catch (err) {
      log.warn('web.sessionCookies.flushFailed', { message: err instanceof Error ? err.name : 'unknown' })
    }
  }

  /**
   * "Logged-in sites" cleared one site (`domain`, a registrable domain) or everything (null): the copy loses the same cookies, so they do not
   * come back at the next launch. Review R4: the site is marked at once, so a restore still running skips it and takes back what it had set
   * for it; the waits here are bounded (`RESTORE_WAIT_MS`) so a stuck cookie store never keeps the person's "clear" from finishing.
   */
  async forget(domain: string | null): Promise<void> {
    if (this.stopped) return
    if (domain === null) this.forgotten = 'all'
    else if (this.forgotten !== 'all') this.forgotten.add(domain)
    // Restored cookies of the site that landed after the site's own clearing listed the session.
    if (this.restored) await this.takeBackForgotten()
    await this.ready()
    await this.within(this.saving, RESTORE_WAIT_MS)
    if (this.stopped) return
    if (domain === null) {
      this.writeSafely(null)
      this.lastSerialized = JSON.stringify([])
      this.known.clear()
      log.info('web.sessionCookies.forgotAll')
      return
    }
    for (const key of [...this.known.keys()]) {
      if (registrableDomainOf(key.split('\n')[0] ?? '') === domain) this.known.delete(key)
    }
    let stored: StoredSessionCookies | null
    try {
      stored = this.deps.read()
    } catch {
      stored = null
    }
    if (stored === null) return
    const kept = stored.cookies.filter((cookie) => registrableDomainOf(cookie.domain) !== domain)
    if (kept.length === stored.cookies.length) return
    this.writeSafely(kept.length === 0 ? null : { ...stored, cookies: kept })
    this.lastSerialized = JSON.stringify(kept)
    log.info('web.sessionCookies.forgot', { cookies: stored.cookies.length - kept.length })
  }

  /**
   * At quit, before the DB is closed: takes the last copy and flushes, then writes nothing more. Review R5: bounded by `SHUTDOWN_WAIT_MS`;
   * a save still running after that writes nothing (`stopped`).
   */
  async shutdown(): Promise<void> {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer)
      this.timer = null
    }
    if ((await this.within(this.save(), SHUTDOWN_WAIT_MS)) === TIMED_OUT) {
      log.warn('web.sessionCookies.shutdownSlow', { waitedMs: SHUTDOWN_WAIT_MS })
    }
    this.stopped = true
  }

  private writeSafely(value: StoredSessionCookies | null): void {
    if (this.stopped) return
    try {
      this.deps.write(value)
    } catch (err) {
      log.warn('web.sessionCookies.writeFailed', { message: err instanceof Error ? err.name : 'unknown' })
    }
  }
}
