// @vitest-environment jsdom
/**
 * TODO 1376 (review): only a human handler may mark a Web load as person-started, and a mark is spent by the first load of that URL.
 * The AI's `openUrl`, a restored tab and a re-render of the same selection never carry `user`. Main re-checks (test/web-view.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearUserLoad, markUserLoad, resetUserLoadsForTest, takeUserLoad } from '../src/renderer/src/user-load.js'
import { useStore } from '../src/renderer/src/store.js'
import { openAgentWebUrl, openSavedWebUrl, openWebUrl, resetClosedWebPagesForTest } from '../src/renderer/src/webStore.js'
import { openExternalLink, openLinkHref } from '../src/renderer/src/markdown-link.js'

const URL_A = 'https://a.example/page'

describe('user-load marks', () => {
  beforeEach(() => resetUserLoadsForTest())

  it('a mark is spent by the first take; re-rendering the same selection gets no second grant', () => {
    markUserLoad(URL_A, 1_000)
    expect(takeUserLoad(URL_A, 2_000)).toEqual({ user: true })
    expect(takeUserLoad(URL_A, 2_001)).toEqual({ user: false })
  })

  it('an unmarked URL and a stale mark are not person-started', () => {
    expect(takeUserLoad(URL_A, 1_000)).toEqual({ user: false })
    markUserLoad(URL_A, 1_000)
    expect(takeUserLoad(URL_A, 1_000 + 6_000)).toEqual({ user: false })
  })

  it('a mark is per URL, and clearing drops it', () => {
    markUserLoad(URL_A, 1_000)
    expect(takeUserLoad('https://b.example/', 1_100)).toEqual({ user: false })
    clearUserLoad(URL_A)
    expect(takeUserLoad(URL_A, 1_100)).toEqual({ user: false })
  })
})

describe('entries (webStore)', () => {
  const loads: [string, unknown][] = []

  beforeEach(() => {
    resetUserLoadsForTest()
    resetClosedWebPagesForTest()
    loads.length = 0
    vi.stubGlobal('aios', {
      web: {
        load: vi.fn(async (url: string, options: unknown) => {
          loads.push([url, options])
        }),
        newTab: vi.fn(async () => undefined)
      }
    })
    Object.defineProperty(window, 'aios', { value: (globalThis as { aios?: unknown }).aios, configurable: true, writable: true })
    useStore.setState({ selectedUri: URL_A, viewerDeferred: false })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a human open of the page already shown loads with user once; showing it again does not', () => {
    openWebUrl(URL_A, false, true)
    openWebUrl(URL_A, false, false)
    expect(loads).toEqual([
      [URL_A, { user: true }],
      [URL_A, { user: false }]
    ])
  })

  it('the default is false: a caller that says nothing (an undecided one, a viewer iframe message) never marks', () => {
    openWebUrl(URL_A, false)
    openSavedWebUrl(URL_A, false)
    openExternalLink(URL_A)
    openLinkHref(URL_A, 'file:///x/doc.md')
    expect(loads.map(([, options]) => options)).toEqual([{ user: false }, { user: false }, { user: false }, { user: false }])
  })

  it('table: human handlers pass true through every layer (answer link, timeline link, address bar, History / Favorite)', () => {
    openExternalLink(URL_A, {}, true)
    openLinkHref(URL_A, null, {}, undefined, undefined, true)
    openSavedWebUrl(URL_A, false, true)
    expect(loads.map(([, options]) => options)).toEqual([{ user: true }, { user: true }, { user: true }])
  })

  it('the AI openUrl right after a human mark for the same URL does not inherit it', () => {
    markUserLoad(URL_A)
    openAgentWebUrl(URL_A)
    expect(loads.every(([, options]) => (options as { user: boolean }).user === false)).toBe(true)
  })
})
