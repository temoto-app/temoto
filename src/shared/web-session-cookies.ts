/**
 * The session cookies (cookies without an expiry) of the person's Web view (`persist:aios-web`) kept across a restart (TODO 1435,
 * ARCHITECTURE 5.2.1). Chromium drops them when the app ends (measured on Electron 44: a cookie set without `expirationDate` is gone after a
 * relaunch even on a `persist:` partition), so main copies them into the encrypted DB (`app_settings` key `web.sessionCookies`) and sets them
 * back at the next launch. This file is only the stored shape and its validation (no electron); the keeper is `src/main/web/session-cookies.ts`.
 *
 * The values are secrets: they live only inside the encrypted DB (constraint 11), are never logged (not even the domain), never exported,
 * and never shown to the AI (the key is not classified for the settings tool).
 */

/** The stored shape's version. A value of another version is dropped (read as nothing). */
export const SESSION_COOKIES_VERSION = 1

/** At most this many cookies are kept (Chromium itself keeps about 3,300 per profile, 180 per domain). */
export const SESSION_COOKIES_MAX_COUNT = 1000
/** At most this many bytes of names + values in total (a default decided on our own: 1 MiB keeps the write of `app_settings` small). */
export const SESSION_COOKIES_MAX_BYTES = 1024 * 1024
/** One cookie larger than this (name + value) is not kept (Chromium refuses more than 4,096 anyway). */
export const SESSION_COOKIE_MAX_BYTES = 8 * 1024
/**
 * A cookie not used for this long is not restored (it is dropped from the copy): a session the person has not used for a month is treated
 * as ended, the way a server would. Counted per cookie from `seenAt` (TODO 1435 review R2). A default decided on our own.
 */
export const SESSION_COOKIES_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** `seenAt` moves forward at most this often (so a site used every day does not rewrite the copy on every save). */
export const SESSION_COOKIE_SEEN_STEP_MS = 24 * 60 * 60 * 1000

export type StoredSameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict'

/** One session cookie, with what `session.cookies.set` needs to put it back (no expiry: it stays a session cookie). */
export interface StoredSessionCookie {
  /** The cookie's domain as Chromium reports it (`.example.com` for a domain cookie, `host` for a host-only one). */
  readonly domain: string
  readonly hostOnly: boolean
  readonly path: string
  readonly name: string
  readonly value: string
  readonly secure: boolean
  readonly httpOnly: boolean
  readonly sameSite: StoredSameSite
  /**
   * When the cookie was last in use (ms since the epoch): it appeared or changed, or its site was opened in the Web view. Moves forward at
   * most once a day (`SESSION_COOKIE_SEEN_STEP_MS`). A copy written before this field reads it as `savedAt`.
   */
  readonly seenAt: number
}

export interface StoredSessionCookies {
  readonly v: typeof SESSION_COOKIES_VERSION
  /** When the copy was taken (ms since the epoch). */
  readonly savedAt: number
  readonly cookies: readonly StoredSessionCookie[]
}

const SAME_SITE: ReadonlySet<string> = new Set(['unspecified', 'no_restriction', 'lax', 'strict'])

/** The bytes one cookie counts for the limits (name + value, UTF-16 length as an approximation). */
export function sessionCookieSize(cookie: { readonly name: string; readonly value: string }): number {
  return cookie.name.length + cookie.value.length
}

function sanitizeCookie(raw: unknown, savedAt: number): StoredSessionCookie | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const { domain, hostOnly, path, name, value, secure, httpOnly, sameSite, seenAt } = r
  if (typeof domain !== 'string' || domain.length === 0 || domain.length > 253) return null
  if (!/^\.?[a-z0-9.\-_[\]:]+$/i.test(domain)) return null
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 1024) return null
  if (typeof name !== 'string' || typeof value !== 'string') return null
  if (/[\r\n\0;]/.test(name) || /[\r\n\0]/.test(value)) return null
  if (sessionCookieSize({ name, value }) > SESSION_COOKIE_MAX_BYTES) return null
  return {
    domain,
    hostOnly: hostOnly === true,
    path,
    name,
    value,
    secure: secure === true,
    httpOnly: httpOnly === true,
    sameSite: typeof sameSite === 'string' && SAME_SITE.has(sameSite) ? (sameSite as StoredSameSite) : 'unspecified',
    // Never later than the copy itself (a time from the future would keep a cookie forever).
    seenAt: typeof seenAt === 'number' && Number.isFinite(seenAt) && seenAt >= 0 ? Math.min(seenAt, savedAt) : savedAt
  }
}

/**
 * Keeps the cookies within the limits (count, total bytes, one cookie's bytes), in the given order. Returns what is kept and how many were dropped.
 */
export function capSessionCookies(cookies: readonly StoredSessionCookie[]): {
  readonly kept: readonly StoredSessionCookie[]
  readonly dropped: number
} {
  const kept: StoredSessionCookie[] = []
  let bytes = 0
  for (const cookie of cookies) {
    const size = sessionCookieSize(cookie)
    if (size > SESSION_COOKIE_MAX_BYTES) continue
    if (kept.length >= SESSION_COOKIES_MAX_COUNT || bytes + size > SESSION_COOKIES_MAX_BYTES) continue
    kept.push(cookie)
    bytes += size
  }
  return { kept, dropped: cookies.length - kept.length }
}

/** The stored value (`app_settings`) -> a usable copy, or null (absent, broken, another version). Broken entries are dropped one by one. */
export function sanitizeStoredSessionCookies(raw: unknown): StoredSessionCookies | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { v, savedAt, cookies } = raw as Record<string, unknown>
  if (v !== SESSION_COOKIES_VERSION) return null
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt) || savedAt < 0) return null
  if (!Array.isArray(cookies)) return null
  const valid: StoredSessionCookie[] = []
  for (const entry of cookies) {
    const cookie = sanitizeCookie(entry, savedAt)
    if (cookie !== null) valid.push(cookie)
  }
  return { v: SESSION_COOKIES_VERSION, savedAt, cookies: capSessionCookies(valid).kept }
}
