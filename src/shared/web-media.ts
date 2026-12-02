/**
 * Microphone / camera permission for sites in the Web view (TODO 1370, ARCHITECTURE 5.2.1). Types and pure functions shared by
 * main and the renderer. The decisions and the memory are main's (`src/main/web/media-permissions.ts`).
 *
 * - Only the microphone and the camera can be allowed (owner decision 2026-12-02). Location, notifications, screen sharing and
 *   everything else stay refused.
 * - The unit is the **origin** of the page shown at the top of the tab (`https://meet.google.com`), and only `https:` origins.
 * - The first request asks in a band under the address bar, and the answer (allow / block) is remembered per origin. No site is
 *   allowed by default.
 */

export type WebMediaKind = 'microphone' | 'camera'

export const WEB_MEDIA_KINDS: readonly WebMediaKind[] = ['microphone', 'camera']

/** A remembered answer for one origin and one kind. Not remembered = ask. */
export type WebMediaDecision = 'allow' | 'block'

/** What the page info shows and sets for one kind (`ask` = nothing remembered). */
export type WebMediaSetting = 'ask' | WebMediaDecision

/** One remembered site (`web.mediaPermissions` in `app_settings`). */
export interface StoredWebMediaSite {
  /** `https://host[:port]` (the `URL.origin` form). */
  readonly origin: string
  readonly microphone?: WebMediaDecision
  readonly camera?: WebMediaDecision
  /** When it was last changed (ms). The oldest are dropped first when over the limit. */
  readonly updatedAt: number
}

/** Upper bound on the remembered sites. */
export const MAX_WEB_MEDIA_SITES = 200

/** The pending question of the shown tab (the band). `id` is main's; the answer is checked against it. */
export interface WebMediaPrompt {
  readonly id: string
  readonly host: string
  readonly kinds: readonly WebMediaKind[]
}

/** The microphone / camera state of the page shown in the window (sent as the `media` Web view event). */
export interface WebMediaState {
  /** A question waiting for the user's answer (null = none). */
  readonly prompt: WebMediaPrompt | null
  /** Kinds the site is allowed but macOS has not allowed the app (the band points to System Settings). */
  readonly osBlocked: readonly WebMediaKind[]
  /** Kinds allowed to this page (this document) so far. The mark in the address bar; cleared when the page changes. */
  readonly granted: readonly WebMediaKind[]
}

export const EMPTY_WEB_MEDIA_STATE: WebMediaState = { prompt: null, osBlocked: [], granted: [] }

/** The page info of the shown page (the address bar's icon). */
export interface WebSiteMediaInfo {
  /** The origin the settings apply to. Null if the page cannot use the microphone / camera at all (not `https:`). */
  readonly origin: string | null
  readonly host: string
  readonly microphone: WebMediaSetting
  readonly camera: WebMediaSetting
}

/** The renderer's answer to a question. `dismiss` refuses this once without remembering it. */
export type WebMediaAnswer = 'allow' | 'block' | 'dismiss'

export function isWebMediaKind(value: unknown): value is WebMediaKind {
  return value === 'microphone' || value === 'camera'
}

export function isWebMediaSetting(value: unknown): value is WebMediaSetting {
  return value === 'ask' || value === 'allow' || value === 'block'
}

export function isWebMediaAnswer(value: unknown): value is WebMediaAnswer {
  return value === 'allow' || value === 'block' || value === 'dismiss'
}

/**
 * The origin a permission is kept for: `https:` only, in the `URL.origin` form (lowercase host, punycode, no default port, no
 * trailing slash). Null for anything else (`http:`, `about:blank`, `file:`, an opaque origin, a broken string).
 */
export function mediaOriginOf(url: unknown): string | null {
  if (typeof url !== 'string' || url === '') return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.hostname === '') return null
    return parsed.origin
  } catch {
    return null
  }
}

/** Which wording a set of kinds takes (`…microphone` / `…camera` / `…both`). Null if empty. */
export function mediaKindsLabel(kinds: readonly WebMediaKind[]): 'microphone' | 'camera' | 'both' | null {
  const microphone = kinds.includes('microphone')
  const camera = kinds.includes('camera')
  if (microphone && camera) return 'both'
  if (microphone) return 'microphone'
  if (camera) return 'camera'
  return null
}

function isDecision(value: unknown): value is WebMediaDecision {
  return value === 'allow' || value === 'block'
}

/**
 * Validation of the stored `web.mediaPermissions`. Broken entries and entries with no decision are dropped, for the same origin the
 * later one is kept, and the oldest are dropped when over the limit.
 */
export function sanitizeWebMediaSites(raw: unknown): readonly StoredWebMediaSite[] {
  if (!Array.isArray(raw)) return []
  const byOrigin = new Map<string, StoredWebMediaSite>()
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const origin = mediaOriginOf(record['origin'])
    // Only the canonical form is kept (a stored `https://Example.com/` is not silently widened).
    if (origin === null || origin !== record['origin']) continue
    const microphone = record['microphone']
    const camera = record['camera']
    const updatedAt = record['updatedAt']
    const site: StoredWebMediaSite = {
      origin,
      ...(isDecision(microphone) ? { microphone } : {}),
      ...(isDecision(camera) ? { camera } : {}),
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0
    }
    if (site.microphone === undefined && site.camera === undefined) continue
    byOrigin.delete(origin)
    byOrigin.set(origin, site)
  }
  return [...byOrigin.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-MAX_WEB_MEDIA_SITES)
}
