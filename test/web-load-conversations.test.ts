// @vitest-environment jsdom
/**
 * TODO 1564 (review): loads that end without a page, over conversation switches and back / forward, in any order. Main is the real
 * `WebViewHost` / `WebTabs`, the renderer the real store and viewer history; the load rule of `WebViewerPane` and `web.load` of
 * `register.ts` are copied (synchronously). Neither the model nor electron is used.
 *
 * - The position in the back / forward list returns to the step the page was on.
 * - A page that is there is loaded over only from its own tab in front, never by a restore or by a page opened with no tab in front.
 * - An address to go back to is never empty, and a conversation comes back to its tab, not to a second one that waits.
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { WebViewHost, type WebViewLike } from '../src/main/web/host.js'
import { WebTabRows, WebTabs } from '../src/main/web/tabs.js'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { navigateViewer, revertWebPage, useViewerHistory } from '../src/renderer/src/viewerHistory.js'
import type { HistoryEntry } from '../src/renderer/src/viewer-history.js'
import type { WebViewEvent } from '../src/shared/web-view.js'
import { Page, randomOf } from './web-page-fake.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const URLS = ['https://a.example/', 'https://b.example/', 'https://c.example/']
const FILE = 'file:///Users/me/notes.md'
const isWeb = (uri: string | null): uri is string => uri !== null && uri.startsWith('https:')
const pathOf = (url: string): string => url.split('#')[0]!

it('keeps the position, the pages and the tabs', async () => {
  vi.stubGlobal('aios', {
    threads: { viewerHistory: async () => null, setViewerHistory: async () => undefined },
    fs: { stat: async () => null },
    app: { onMenuCommand: () => () => undefined, onViewerNav: () => () => undefined }
  })
  const root = createRoot(document.createElement('div'))
  await act(async () =>
    root.render(
      createElement(() => {
        useViewerHistory()
        return null
      })
    )
  )
  const counts = { reverted: 0, restored: 0, twoSides: 0 }
  for (let seed = 1; seed <= 1500; seed++) {
    const pick = randomOf(seed)
    const trail: string[] = []
    const why = (): string => `seed ${seed}: ${trail.join(' ')}`
    useThreads.setState({ activeThreadId: null })
    useStore.setState({ selectedUri: null, viewerHistories: {} })
    const pages = new Map<Page, { tab: string; state: 'nothing' | 'page' | 'broken' }>()
    const made: Page[] = []
    const tabs = new WebTabs({ onChange: () => undefined, rows: new WebTabRows() })
    /** The last step each conversation was on that is the page it shows (a load may be on its way there, or be given up). */
    const rest = new Map<string, HistoryEntry>()
    const memory = new Map<string, string | null>()
    let hiddenMove = false
    let viewUrl: string | null = null
    let viewTab: string | null = null
    let person = false
    let band: string | null = null

    const thread = (): string => useThreads.getState().activeThreadId!
    const history = () => useStore.getState().viewerHistories[thread()]
    const receive = (event: WebViewEvent): void => {
      const selected = useStore.getState().selectedUri
      if (event.kind === 'dialog') band = event.dialog?.id ?? null
      else if (event.kind === 'navigated') {
        viewUrl = event.url
        if (selected !== event.url) useStore.getState().select(event.url, { replace: event.replace })
      } else if (event.kind === 'reverted') {
        expect(event.url, why()).not.toBe('')
        if (viewUrl !== event.from || selected !== event.from) return
        if ([viewTab, tabs.current.activeId].some((id) => id !== null && id !== event.tabId)) return
        viewUrl = event.url
        const step = rest.get(thread())
        revertWebPage(event.from, event.url)
        counts.reverted++
        const now = history()!
        if (step !== undefined && step.uri === event.url && now.entries.includes(step)) {
          expect(now.index, `${why()} position`).toBe(now.entries.indexOf(step))
          if (now.entries[now.index - 1]?.uri === event.from || now.entries.filter((entry) => entry.uri === event.url).length > 1) counts.twoSides++
        }
      }
    }
    const host: WebViewHost = new WebViewHost({
      createView: () => {
        const page = new Page()
        made.push(page)
        return { webContents: page, setBounds: () => undefined, setVisible: () => undefined } as unknown as WebViewLike
      },
      removeView: () => undefined,
      openExternal: () => undefined,
      send: receive,
      zoom: () => 1,
      contentSize: () => ({ width: 1000, height: 800 }),
      onNavigated: (url, full, tabId) => tabs.navigated(url, full, tabId),
      onReverted: (from, url, tabId, told) => tabs.reverted(from, url, tabId, told)
    })
    const adopt = (): void => {
      for (const page of made) if (!pages.has(page)) pages.set(page, { tab: tabs.current.activeId!, state: 'nothing' })
    }
    /** `web.load` of `register.ts`. */
    const webLoad = (url: string): void => {
      const front = tabs.current.activeId
      const before = new Map([...pages.keys()].map((page) => [page, page.asked.length]))
      const unreached = person ? null : tabs.takeUnreached(url)
      if (unreached !== null) {
        counts.restored++
        host.loadInstead(url, unreached.url, tabs.willLoad(unreached.url))
      } else {
        const tabId = tabs.willLoadBy(url, person)
        if (tabId === false) host.hide()
        else host.load(url, tabId)
      }
      adopt()
      for (const [page, asked] of before) {
        const { tab, state } = pages.get(page)!
        if (page.asked.length > asked && state === 'page' && pathOf(page.url) !== pathOf(url)) expect(tab, `${why()} loaded over`).toBe(front)
      }
    }
    /** The pane after a change of the selection or of the tab in front. */
    const pane = (): void => {
      const uri = useStore.getState().selectedUri
      if (!isWeb(uri)) {
        viewUrl = null
        viewTab = null
        host.hide()
        return
      }
      const front = tabs.current.activeId
      if (viewUrl === uri && (viewTab === null || viewTab === front)) viewTab = front
      else {
        viewUrl = uri
        viewTab = front
        webLoad(uri)
        if (viewTab === null) viewTab = tabs.current.activeId
      }
      void host.setVisible(true, false)
    }
    const choose = (uri: string | null, byPerson: boolean): void => {
      person = byPerson
      useStore.getState().select(uri)
      pane()
      person = false
    }
    const enter = (id: string): void => {
      if (useThreads.getState().activeThreadId !== null) memory.set(thread(), useStore.getState().selectedUri)
      const uri = memory.get(id) ?? null
      tabs.setThread(id)
      // Back / forward to an address no tab has any more, with no tab in front, makes one that waits: the rule of TODO 1388, not looked at here.
      const waiting = tabs.current.tabs.filter((tab) => tab.opener === 'released').length
      useThreads.setState({ activeThreadId: id })
      viewTab = null
      // The view still shows the other conversation's tab, whatever its address.
      viewUrl = null
      choose(uri, false)
      if (!hiddenMove && isWeb(uri)) expect(tabs.current.tabs.filter((tab) => tab.opener === 'released'), `${why()} waits`).toHaveLength(waiting)
    }
    const finish = (page: Page, how: number): void => {
      const known = pages.get(page)
      if (page.flight === null || page.destroyed || known === undefined) return
      if (how === 0) {
        if (known.tab !== tabs.current.activeId) hiddenMove = true
        known.state = 'page'
        page.commit()
      } else if (how === 1) {
        known.state = 'broken'
        page.fail()
      } else if (how <= 3 || known.state !== 'page') page.empty()
      else page.refuse()
    }

    enter('t1')
    choose(URLS[0]!, true)
    for (let step = 0; step < 18; step++) {
      const live = [...pages.keys()].filter((page) => !page.destroyed)
      const page = live[pick(Math.max(1, live.length))]
      const what = pick(14)
      trail.push(`${what}`)
      if (what <= 1) choose(URLS[pick(3)]!, true)
      else if (what <= 4) {
        navigateViewer(what === 4 ? 'forward' : 'back')
        pane()
      } else if (what === 5) choose(FILE, false)
      else if (what === 6) enter(thread() === 't1' ? 't2' : 't1')
      else if (what === 7 && band !== null) host.answerDialog(band, pick(3) === 0)
      else if (what === 8 && page !== undefined && pages.get(page)!.state === 'page' && page.flight === null) page.inPage(`${pathOf(page.url)}#${step}`)
      else if (what === 9 && page !== undefined && pick(3) === 0) {
        pages.get(page)!.state = 'broken'
        page.crash()
      } else if (page !== undefined) finish(page, pick(6))

      const front = [...pages].find(([shown, info]) => info.tab === tabs.current.activeId && !shown.destroyed)
      const selected = useStore.getState().selectedUri
      const now = history()
      const current = now?.entries[now.index]
      if (front !== undefined && front[1].state !== 'nothing' && front[0].url === selected && current?.uri === selected) rest.set(thread(), current)
    }
  }
  expect(counts.reverted).toBeGreaterThan(200)
  expect(counts.twoSides).toBeGreaterThan(10)
  expect(counts.restored).toBeGreaterThan(10)
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
}, 30_000)
