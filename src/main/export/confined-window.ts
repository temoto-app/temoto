/**
 * The one place that says how a window that only turns HTML into a PDF is confined (TODO 818 / 1523, ARCHITECTURE.md 5.1.8 / 7.6.11).
 * Shared by the conversation export (`conversation-pdf.ts`) and the gateway's `htmlToPdf` (`html-pdf-window.ts`): the HTML is not trusted in either.
 *
 * - The window is never shown, sandboxed, with no JavaScript, no preload and no node.
 * - The session keeps nothing on disk (no `persist:`), refuses every permission, and lets through only the requests the caller names. Everything
 *   else is cancelled (fail closed): the caller's `allow` lists what passes, it never lists what is refused.
 * - No navigation and no new window.
 */
import type { BrowserWindow, OnBeforeRequestListenerDetails, Session } from 'electron'

/** Confines a throwaway session. Call it once per session, before its first window. */
export function confineSession(session: Session, allow: (details: OnBeforeRequestListenerDetails) => boolean): void {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.setDevicePermissionHandler(() => false)
  session.webRequest.onBeforeRequest((details, callback) => {
    let ok = false
    try {
      ok = allow(details)
    } catch {
      ok = false
    }
    callback({ cancel: !ok })
  })
}

/** Creates the hidden window. The caller must `destroy()` it in every case. */
export function createConfinedWindow(Window: typeof BrowserWindow, session: Session): BrowserWindow {
  const window = new Window({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: {
      session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      webgl: false,
      spellcheck: false
    }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  return window
}
