/**
 * TODO 1427 (8): a session preload for the pages of the Web view (the person's, the AI's, the isolated local HTML).
 *
 * `window.print()` opens a native print window that keeps `app.quit()` from working until it is closed (spike 47, wave 120), and a page
 * nobody looks at can call it. The chrome shim (`CHROME_SHIM_SOURCE`) already turns it off with CDP, but a local HTML view has no
 * debugger (`Page.enable` would change its dialogs) and a view whose shim failed has none either. This preload is registered on the sessions
 * (`registerPreloadScript`, type `frame`, so every frame, sandboxed ones included) and puts the same locked no-op into the main world.
 * It exposes nothing to the page and reads nothing from it.
 */
import { contextBridge } from 'electron'

contextBridge.executeInMainWorld({
  func: () => {
    const noop = function print() {}
    const lock = (w: unknown): void => {
      try {
        Object.defineProperty(w, 'print', { value: noop, writable: false, configurable: false })
      } catch {
        // Cross-origin, or the page already locked `print` itself: nothing to do.
      }
    }
    lock(globalThis)
    // Measured (TODO 1427 review): a preload never runs in the synchronous initial `about:blank` document of an iframe, so the frame the page just
    // created still has the native `print`. Every route from the page's own script to such a frame's window that can be wrapped is wrapped here;
    // `window[0]` / `window.frames[0]` cannot (indexed properties of a window are not overridable) and remain open for local HTML.
    const g = globalThis as unknown as Record<string, { prototype: object } | undefined>
    const wrap = (ctor: string, prop: string, pick: (v: unknown) => unknown): void => {
      try {
        const proto = g[ctor]?.prototype
        const desc = proto && Object.getOwnPropertyDescriptor(proto, prop)
        const orig = desc?.get
        if (!proto || !orig) return
        Object.defineProperty(proto, prop, {
          configurable: true,
          enumerable: desc.enumerable,
          get: function (this: unknown) {
            const v = orig.call(this)
            if (v) lock(pick(v))
            return v
          }
        })
      } catch {
        // Keep the others.
      }
    }
    const win = (v: unknown): unknown => v
    const docWin = (v: unknown): unknown => (v as { defaultView?: unknown }).defaultView
    for (const c of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement', 'HTMLEmbedElement']) {
      wrap(c, 'contentWindow', win)
      wrap(c, 'contentDocument', docWin)
    }
  }
})
