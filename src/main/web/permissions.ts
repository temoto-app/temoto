/**
 * The permission handlers of the sessions that show pages (TODO 1370, ARCHITECTURE 5.2.1). Only electron's *types* are used: the
 * session is passed in, so tests drive these with a fake session.
 *
 * - `refuseAllPermissions`: the default for any session that shows pages - every request, check and device is refused
 *   (optionally letting `fullscreen` through). A new session (for example one for local HTML) calls this and nothing else.
 * - `installWebPermissions`: the Web view's session (`persist:aios-web`). `fullscreen` passes (TODO 1221), the microphone /
 *   camera (`media`) go to `WebMediaGate`, everything else (location, notifications, screen sharing `display-capture`, speaker
 *   selection, HID / USB / serial devices, ...) is refused as before.
 *
 * Only the Web view's session gets the gate. The app's own session and the plugin iframes never see these handlers.
 */
import type { PermissionCheckHandlerHandlerDetails, Session, WebContents } from 'electron'
import { webHostOf } from '@shared/web-view.js'
import { log } from '../../common/logger.js'
import type { MediaCheckInput, MediaRequestInput } from './media-permissions.js'

/** The part of electron's `Session` used here. */
export type PermissionSession = Pick<
  Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler'
>

/** The part of `WebMediaGate` the handlers call. */
export interface MediaPermissionGate {
  request(input: MediaRequestInput, callback: (granted: boolean) => void): void
  check(input: MediaCheckInput): boolean
}

/** What a page's `WebContents` says about itself, read defensively (a destroyed one throws). */
export interface PageFacts {
  readonly id: number | null
  readonly topUrl: string
  readonly frameOrigin: string | null
}

export function pageFacts(contents: WebContents | null): PageFacts {
  if (contents === null) return { id: null, topUrl: '', frameOrigin: null }
  try {
    if (contents.isDestroyed()) return { id: null, topUrl: '', frameOrigin: null }
    const frame = contents.mainFrame as { readonly origin?: unknown } | null | undefined
    const origin = frame?.origin
    return { id: contents.id, topUrl: contents.getURL(), frameOrigin: typeof origin === 'string' ? origin : null }
  } catch {
    return { id: null, topUrl: '', frameOrigin: null }
  }
}

function stringOr(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export interface RefuseAllOptions {
  /** Let a page's own fullscreen request through (the Web view, TODO 1221). Off by default. */
  readonly fullscreen?: boolean
}

/** Refuses every permission of a session (requests, checks, devices). */
export function refuseAllPermissions(ses: PermissionSession, options: RefuseAllOptions = {}): void {
  const fullscreen = options.fullscreen === true
  ses.setPermissionRequestHandler((contents, permission, callback) => {
    if (fullscreen && permission === 'fullscreen') {
      callback(true)
      return
    }
    log.warn('web.permission.denied', { permission, host: webHostOf(pageFacts(contents).topUrl) })
    callback(false)
  })
  ses.setPermissionCheckHandler((_contents, permission) => fullscreen && permission === 'fullscreen')
  ses.setDevicePermissionHandler(() => false)
}

/** The Web view's session: fullscreen, and the microphone / camera through the gate. Everything else is refused. */
export function installWebPermissions(ses: PermissionSession, gate: MediaPermissionGate): void {
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    // TODO 1221: only the fullscreen the page asks for. A request from a view that is not shown is refused by `WebViewHost`.
    if (permission === 'fullscreen') {
      callback(true)
      return
    }
    if (permission !== 'media') {
      log.warn('web.permission.denied', { permission, host: webHostOf(pageFacts(contents).topUrl) })
      callback(false)
      return
    }
    const page = pageFacts(contents)
    if (page.id === null) {
      callback(false)
      return
    }
    const media = details as { readonly mediaTypes?: unknown; readonly securityOrigin?: unknown; readonly requestingUrl?: unknown }
    try {
      gate.request(
        {
          contentsId: page.id,
          mediaTypes: media.mediaTypes,
          topUrl: page.topUrl,
          frameOrigin: page.frameOrigin,
          requestingUrl: stringOr(media.requestingUrl),
          securityOrigin: stringOr(media.securityOrigin)
        },
        callback
      )
    } catch (err) {
      log.warn('web.media.requestFailed', { message: err instanceof Error ? err.message : String(err) })
      callback(false)
    }
  })
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details: PermissionCheckHandlerHandlerDetails) => {
    // TODO 1221: answer "allowed" for fullscreen on the query too (so it does not disagree with the request).
    if (permission === 'fullscreen') return true
    if (permission !== 'media') return false
    const page = pageFacts(contents)
    try {
      return gate.check({
        contentsId: page.id,
        mediaType: details.mediaType,
        topUrl: page.topUrl,
        frameOrigin: page.frameOrigin,
        requestingUrl: stringOr(details.requestingUrl),
        requestingOrigin: stringOr(requestingOrigin),
        securityOrigin: stringOr(details.securityOrigin),
        embeddingOrigin: stringOr(details.embeddingOrigin)
      })
    } catch {
      return false
    }
  })
  ses.setDevicePermissionHandler(() => false)
}
