// @vitest-environment jsdom
/**
 * TODO 1549-3: the "external references" band of `aios.html` closed for one file comes back when another file was shown in between.
 * `viewer/main.ts` is imported directly with a fake bridge (the iframe stays alive from one HTML file to the next).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = vi.hoisted(() => ({ onResource: null as ((event: Record<string, unknown>) => void) | null }))

vi.mock('@pluginshared/viewer.css', () => ({}))
vi.mock('../plugins/aios.html/viewer/html.css', () => ({}))
vi.mock('@pluginshared/i18n.js', () => ({ vt: (key: string) => key }))
vi.mock('@pluginshared/editor.js', () => ({
  createEditor: () => ({ destroy: () => undefined, setHighlight: () => undefined })
}))
vi.mock('@pluginshared/bridge.js', () => ({
  connect: () =>
    new Proxy(
      {},
      {
        get: (_target, name) =>
          name === 'onResource'
            ? (fn: (event: Record<string, unknown>) => void) => {
                handlers.onResource = fn
              }
            : () => undefined
      }
    )
}))

const EXTERNAL = '<html><head><script src="https://example.test/a.js"></script></head><body>x</body></html>'
const PLAIN = '<html><body>plain</body></html>'

function show(uri: string, text: string, theme = 'light'): void {
  handlers.onResource?.({
    uri,
    label: 'a.html',
    editable: true,
    theme,
    highlightQuery: null,
    draft: null,
    resource: { kind: 'text', text, revision: 'r1', truncated: false }
  })
}

const band = (): HTMLElement | null => document.querySelector('.ext-banner')
const close = (): void => (band()?.querySelectorAll('button')[1] as HTMLButtonElement).click()

describe('aios.html external-reference band (TODO 1074 / 1549-3)', () => {
  beforeEach(async () => {
    vi.resetModules()
    document.body.innerHTML = '<div id="root"></div>'
    await import('../plugins/aios.html/viewer/main.js')
  })

  it('closed for a file, it stays closed on a resend of that file and comes back after another file was shown', () => {
    show('file:///a.html', EXTERNAL)
    expect(band()).not.toBeNull()
    close()
    expect(band()).toBeNull()
    show('file:///a.html', EXTERNAL, 'dark')
    expect(band()).toBeNull()
    show('file:///b.html', PLAIN)
    expect(band()).toBeNull()
    show('file:///a.html', EXTERNAL)
    expect(band()).not.toBeNull()
  })
})
