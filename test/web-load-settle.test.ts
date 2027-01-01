/**
 * What a Web tab's view shows once its loads are over (TODO 1564 / 1565 / 1567, ARCHITECTURE 5.2.1): the page that stays when a load ends
 * without a page, the mark of a failed or crashed page, and the tab's address. `Page` plays the events in the order measured on the real
 * Electron 44 (`docs/notes/wave153.md`, bundle C); neither electron nor the model is used.
 */
import { describe, expect, it } from 'vitest'
import { WebViewHost, type WebViewLike } from '../src/main/web/host.js'
import { WebTabRows, WebTabs } from '../src/main/web/tabs.js'
import type { WebViewEvent } from '../src/shared/web-view.js'
import { Page, randomOf } from './web-page-fake.js'

const A = 'https://a.example/'
const B = 'https://b.example/'
const C = 'https://c.example/'
const D = 'https://d.example/'

function rig(ready?: () => Promise<void>) {
  const pages: Page[] = []
  const events: WebViewEvent[] = []
  const tabs = new WebTabs({ onChange: () => undefined })
  const host = new WebViewHost({
    createView: () => {
      const page = new Page()
      pages.push(page)
      const prepared = ready?.()
      return {
        webContents: page,
        setBounds: () => undefined,
        setVisible: () => undefined,
        ...(prepared === undefined ? {} : { ready: prepared })
      } as unknown as WebViewLike
    },
    removeView: () => undefined,
    openExternal: () => undefined,
    send: (event) => events.push(event),
    zoom: () => 1,
    contentSize: () => ({ width: 1000, height: 800 }),
    onNavigated: (url, full, tabId) => tabs.navigated(url, full, tabId),
    onTitle: (title, tabId) => tabs.titled(title, tabId),
    onFailed: (url, tabId) => tabs.failed(url, tabId),
    onReverted: (from, url, tabId, told) => tabs.reverted(from, url, tabId, told)
  })
  void host.setVisible(true, false)
  /** `web.load` as `register.ts` does it: the address goes to the current tab, then its view loads. */
  const load = (url: string): boolean => host.load(url, tabs.willLoad(url))
  /** A new tab showing `url`. */
  const open = (url: string): string => {
    tabs.open(url)
    load(url)
    return tabs.activeTab!.id
  }
  /** The renderer switches to a tab: main activates it and is asked to load its address. */
  const go = (id: string): void => {
    tabs.activate(id)
    load(tabs.activeTab!.url)
  }
  return { host, tabs, pages, events, load, open, go }
}

describe('a page that loaded after a failure (TODO 1565)', () => {
  it('stays as it is over a tab switch once a reload brought it up', () => {
    const { host, pages, open, go } = rig()
    const a = open(A)
    pages[0]!.fail()
    host.reload()
    pages[0]!.commit()
    const b = open(B)
    pages[1]!.commit()
    go(a)
    go(b)
    go(a)
    expect(pages[0]!.asked).toEqual([A, 'reload'])
  })

  it('is loaded again while it still shows the failure (wave 28)', () => {
    const { host, pages, open, go } = rig()
    const a = open(A)
    pages[0]!.fail()
    host.reload()
    pages[0]!.fail()
    open(B)
    pages[1]!.commit()
    go(a)
    expect(pages[0]!.asked).toEqual([A, 'reload', A])
  })

  it('keeps the mark over about:blank, a redirect on the way and a load that only started', () => {
    const { host, pages, open, go } = rig()
    const a = open(A)
    pages[0]!.fail()
    const b = open(B)
    pages[0]!.emit('did-navigate', {}, 'about:blank')
    go(a)
    expect(pages[0]!.asked).toEqual([A, A])
    pages[0]!.fail()
    host.reload()
    pages[0]!.emit('will-redirect', { url: C, isMainFrame: true, preventDefault: () => undefined })
    pages[0]!.fail()
    go(b)
    go(a)
    expect(pages[0]!.asked).toEqual([A, A, 'reload', A])
  })
})

describe('a page that crashed while shown (TODO 1567)', () => {
  const crashed = () => {
    const r = rig()
    const a = r.open(A)
    r.pages[0]!.commit()
    r.pages[0]!.crash()
    return { ...r, a }
  }

  it('says so, and is loaded again when its tab is shown again', () => {
    const { pages, events, open, go, a } = crashed()
    expect(events.at(-1)).toEqual({ kind: 'gone' })
    const b = open(B)
    pages[1]!.commit()
    go(a)
    expect(pages[0]!.asked).toEqual([A, A])
    pages[0]!.commit()
    go(b)
    go(a)
    expect(pages[0]!.asked).toEqual([A, A])
  })

  it('reloaded in place, it is an ordinary page again', () => {
    const { host, pages, open, go, a } = crashed()
    host.reload()
    pages[0]!.commit()
    open(B)
    go(a)
    expect(pages[0]!.asked).toEqual([A, 'reload'])
  })

  it('is loaded again after the pane was hidden, and in a new view once the old one was closed', () => {
    const { host, pages, open, go, a } = crashed()
    host.hide()
    go(a)
    expect(pages[0]!.asked).toEqual([A, A])
    pages[0]!.crash()
    for (const url of [B, C, D]) open(url)
    expect(pages[0]!.destroyed).toBe(true)
    go(a)
    expect(pages.at(-1)!.asked).toEqual([A])
    pages.at(-1)!.commit()
    go(a)
    expect(pages.at(-1)!.asked).toEqual([A])
  })
})

describe('a load that ends without a page (TODO 1564)', () => {
  const reverts = (events: WebViewEvent[]) => events.filter((event) => event.kind === 'reverted')
  const dialogId = (events: WebViewEvent[]): string => {
    const last = events.filter((event) => event.kind === 'dialog').at(-1)
    if (last?.kind !== 'dialog' || last.dialog === null) throw new Error('no band')
    return last.dialog.id
  }
  const onA = (ready?: () => Promise<void>) => {
    const r = rig(ready)
    const a = r.open(A)
    const page = r.pages[0]!
    if (ready === undefined) page.commit()
    return { ...r, a, page }
  }

  it('Stay: the address is the page again, and the other page can be asked for again', () => {
    const { host, tabs, page, events, load, a } = onA()
    page.emit('page-title-updated', {}, 'Page A')
    load(B)
    expect(tabs.tab(a)!.url).toBe(B)
    page.refuse()
    // The question is open: "Leave" would still go there.
    expect(reverts(events)).toEqual([])
    expect(tabs.tab(a)!.url).toBe(B)
    host.answerDialog(dialogId(events), false)
    expect(reverts(events)).toEqual([{ kind: 'reverted', from: B, url: A, tabId: a }])
    expect(tabs.tab(a)).toMatchObject({ url: A, title: 'Page A' })
    // The page itself is only swapped in; the other one is really loaded.
    load(A)
    expect(page.asked).toEqual([A, B])
    load(B)
    expect(page.asked).toEqual([A, B, B])
    page.commit()
    expect(tabs.tab(a)!.url).toBe(B)
  })

  it('Leave goes to the other page as before, and if that ends without a page the address comes back', () => {
    const { host, tabs, page, events, load, a } = onA()
    load(B)
    page.refuse()
    host.answerDialog(dialogId(events), true)
    expect(page.asked).toEqual([A, B, B])
    expect(page.refuse()).toBe(true)
    page.commit()
    expect(reverts(events)).toEqual([])
    expect(tabs.tab(a)!.url).toBe(B)
    load(C)
    page.refuse()
    host.answerDialog(dialogId(events), true)
    page.refuse()
    page.empty()
    expect(reverts(events)).toEqual([{ kind: 'reverted', from: C, url: B, tabId: a }])
  })

  it('Leave after Reload was held back stays on the page, not on an address given up before', () => {
    const { host, page, events, load } = onA()
    load(B)
    page.refuse()
    host.answerDialog(dialogId(events), false)
    host.reload()
    page.refuse()
    host.answerDialog(dialogId(events), true)
    expect(page.asked).toEqual([A, B, 'reload', A])
  })

  it('Stay works while a frame of the page never stops loading', () => {
    const { host, tabs, page, events, load, a } = onA()
    page.loading = true
    load(B)
    page.emit('will-prevent-unload', { preventDefault: () => undefined })
    page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', B, true)
    host.answerDialog(dialogId(events), false)
    expect(tabs.tab(a)!.url).toBe(A)
  })

  it('another address asked for while the band is up: the band is about that one', () => {
    for (const leave of [true, false]) {
      const { host, tabs, page, events, load, a } = onA()
      load(B)
      page.refuse()
      const id = dialogId(events)
      load(C)
      page.refuse()
      expect(dialogId(events)).toBe(id)
      host.answerDialog(id, leave)
      if (leave) {
        page.refuse()
        page.commit()
      }
      expect(tabs.tab(a)!.url).toBe(leave ? C : A)
      expect(page.asked).toEqual(leave ? [A, B, C, C] : [A, B, C])
    }
  })

  it('Stay while the next load is still on its way does not take that one back', () => {
    const { host, tabs, page, events, load, a } = onA()
    load(B)
    page.refuse()
    load(C)
    host.answerDialog(dialogId(events), false)
    expect(tabs.tab(a)!.url).toBe(C)
    page.commit()
    expect(tabs.tab(a)!.url).toBe(C)
    expect(reverts(events)).toEqual([])
  })

  it('Leave while the next load is still on its way goes to that one', () => {
    const { host, tabs, page, events, load, a } = onA()
    load(B)
    page.refuse()
    load(C)
    host.answerDialog(dialogId(events), true)
    expect(page.refuse()).toBe(true)
    page.empty()
    expect(page.asked).toEqual([A, B, C, C])
    expect(tabs.tab(a)!.url).toBe(A)
  })

  it('switching the tab or leaving the pane with the band up is Stay, without a word to a renderer that shows something else', () => {
    for (const away of ['tab', 'pane'] as const) {
      const { host, tabs, page, events, load, open, go, a } = onA()
      load(B)
      page.refuse()
      if (away === 'tab') open(C)
      else host.hide()
      expect(tabs.tab(a)!.url).toBe(A)
      expect(reverts(events)).toEqual([])
      go(a)
      expect(page.asked).toEqual([A, B])
    }
  })

  it('a 204, a download or a stopped load: the same, also in a hidden tab', () => {
    const { tabs, pages, page, events, load, open, go, a } = onA()
    load(B)
    page.empty()
    expect(reverts(events)).toEqual([{ kind: 'reverted', from: B, url: A, tabId: a }])
    load(B)
    open(C)
    pages[1]!.commit()
    page.empty()
    expect(reverts(events)).toHaveLength(1)
    expect(tabs.tab(a)!.url).toBe(A)
    go(a)
    expect(page.asked).toEqual([A, B, B])
  })

  it('the end of an earlier load does not take back the next one', () => {
    const { tabs, page, events, load, a } = onA()
    load(B)
    load(C)
    page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', B, true)
    page.emit('did-stop-loading')
    expect(tabs.tab(a)!.url).toBe(C)
    page.commit()
    // Late events of a load that is long over.
    page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', B, true)
    page.emit('did-stop-loading')
    expect(tabs.tab(a)!.url).toBe(C)
    expect(reverts(events)).toEqual([])
    load(C)
    expect(page.asked).toEqual([A, B, C])
  })

  it('an in-page move or a link of the page meanwhile: the address is where the page is', () => {
    const { host, tabs, page, events, load, a } = onA()
    load(B)
    page.refuse()
    page.inPage(`${A}#x`)
    host.answerDialog(dialogId(events), false)
    expect(tabs.tab(a)!.url).toBe(`${A}#x`)
    page.link(C)
    page.empty()
    expect(tabs.tab(a)!.url).toBe(`${A}#x`)
    load(`${A}#x`)
    expect(page.asked).toEqual([A, B])
  })

  it('the address of a link already on its way, asked for in the tab as well, comes back too', () => {
    const { tabs, page, events, load, a } = onA()
    page.link(B)
    load(B)
    expect(page.asked).toEqual([A])
    page.empty()
    expect(tabs.tab(a)!.url).toBe(A)
    expect(reverts(events)).toHaveLength(1)
  })

  it('a first load without a page leaves nothing to go back to: the address stays and can be asked for again', () => {
    const { pages, events, load, open } = rig()
    open(A)
    pages[0]!.empty()
    expect(reverts(events)).toEqual([])
    load(A)
    expect(pages[0]!.asked).toEqual([A, A])
  })

  it('the preparation of a new view (about:blank) is not the end of its first load', async () => {
    let prepared = (): void => undefined
    const { pages, load } = onA(() => new Promise<void>((resolve) => (prepared = resolve)))
    pages[0]!.emit('did-navigate', {}, 'about:blank')
    pages[0]!.emit('did-stop-loading')
    load(A)
    prepared()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pages[0]!.asked).toEqual([A])
  })

  it('a failed or crashed page under it keeps its address, its band and its mark', () => {
    for (const broken of ['failed', 'gone'] as const) {
      const { host, tabs, page, events, load, open, go, a } = onA()
      if (broken === 'failed') {
        host.reload()
        page.fail()
      } else page.crash()
      expect(events.filter((event) => event.kind === broken)).toHaveLength(1)
      load(B)
      page.empty()
      expect(tabs.tab(a)!.url).toBe(A)
      expect(events.slice(-2).map((event) => event.kind)).toEqual(['reverted', broken])
      // A reload that brings nothing: the renderer took the band off for it, so it is said again.
      host.reload()
      page.empty()
      expect(events.at(-1)!.kind).toBe(broken)
      open(C)
      go(a)
      expect(page.asked.at(-1)).toBe(A)
    }
  })

  it('a failed load keeps its own address (as before)', () => {
    const { tabs, page, events, load, a } = onA()
    load(B)
    page.fail()
    expect(tabs.tab(a)!.url).toBe(B)
    expect(reverts(events)).toEqual([])
    expect(events.filter((event) => event.kind === 'failed')).toHaveLength(1)
  })

  it('a crash with the band up: the crashed page has its own address', () => {
    const { host, tabs, page, events, load, a } = onA()
    load(B)
    page.refuse()
    const id = dialogId(events)
    page.crash()
    expect(host.answerDialog(id, true)).toBe(false)
    expect(tabs.tab(a)!.url).toBe(A)
    expect(events.at(-1)).toEqual({ kind: 'gone' })
  })

  /** `t1` was left while its tab was on the way from A to B, and B ended without a page. */
  const leftOnTheWay = () => {
    const rows = new WebTabRows()
    const tabs = new WebTabs({ onChange: () => undefined, rows })
    tabs.setThread('t1')
    tabs.open(A)
    const id = tabs.willLoadBy(A, true) as string
    tabs.navigated(A, true, id)
    tabs.willLoadBy(B, true)
    tabs.setThread('t2')
    tabs.reverted(B, A, id, false)
    expect(tabs.tab(id)!.url).toBe(A)
    tabs.setThread('t1')
    return { rows, tabs, id }
  }

  it('a conversation left during the load comes back to the page of its tab, not to a second tab that waits', () => {
    const { tabs, id } = leftOnTheWay()
    // The conversation remembers B (what it showed when it was left).
    expect(tabs.takeUnreached(B)).toEqual({ tabId: id, url: A })
    expect(tabs.current).toMatchObject({ activeId: id, tabs: [{ url: A }] })
    // Once only.
    tabs.setThread('t2')
    tabs.setThread('t1')
    expect(tabs.takeUnreached(B)).toBeNull()
  })

  it('the person opening that address afterwards gets a tab of its own; the page that stayed is not loaded over', () => {
    const { tabs, id } = leftOnTheWay()
    expect(tabs.willLoadBy(B, true)).not.toBe(id)
    expect(tabs.current.tabs.map((tab) => tab.url)).toEqual([A, B])
  })

  it('a tab moved on by another window, one taken back from the AI, or one the renderer knows about is not used', () => {
    const moved = leftOnTheWay()
    const other = new WebTabs({ onChange: () => undefined, rows: moved.rows })
    other.setThread('t1')
    other.activate(moved.id)
    other.willLoad(C)
    expect(moved.tabs.takeUnreached(B)).toBeNull()
    expect(moved.tabs.tab(moved.id)!.url).toBe(C)

    const taken = leftOnTheWay()
    taken.rows.set('t1', taken.rows.tabs('t1').map((tab) => ({ ...tab, opener: 'released' as const })))
    expect(taken.tabs.takeUnreached(B)).toBeNull()

    const told = new WebTabs({ onChange: () => undefined })
    told.setThread('t1')
    told.open(A)
    const id = told.willLoad(B)
    told.reverted(B, A, id, true)
    told.setThread('t2')
    told.setThread('t1')
    expect(told.takeUnreached(B)).toBeNull()
  })

  it('shows the page of the tab and tells the renderer when it asks for the address that never came', () => {
    const { host, page, events, load, a } = onA()
    load(B)
    host.hide()
    page.empty()
    expect(reverts(events)).toEqual([])
    expect(host.loadInstead(B, A, a)).toBe(true)
    expect(reverts(events)).toEqual([{ kind: 'reverted', from: B, url: A, tabId: a }])
    expect(page.asked).toEqual([A, B])
  })

  it('a view that crashed with nothing ever shown has no address to go back to', () => {
    const { tabs, pages, events, load, open, go } = rig()
    const a = open(A)
    pages[0]!.empty()
    pages[0]!.crash()
    load(B)
    pages[0]!.empty()
    expect(reverts(events)).toEqual([])
    expect(events.at(-1)).toEqual({ kind: 'gone' })
    expect(tabs.tab(a)!.url).toBe(B)
    go(a)
    expect(pages[0]!.asked).toEqual([A, B, B])
  })
})

describe('any order of events (TODO 1564 / 1565 / 1567)', () => {
  it('settles with the same address in the view, the tab and the renderer, and reloads exactly the pages that are not there', () => {
    const urls = [A, B, C, D]
    let checkedKept = 0
    let checkedAgain = 0
    for (let seed = 1; seed <= 1500; seed++) {
      const pick = randomOf(seed)
      const { host, tabs, pages, events, load, open } = rig()
      const trail: string[] = []
      /** What each page really shows. */
      const shows = new Map<Page, 'nothing' | 'page' | 'broken'>()
      const pageOf = new Map<string, Page>()
      /** `selectedUri` of the renderer and whether its pane shows the Web. */
      let selected: string | null = null
      let read = 0
      const receive = (): void => {
        for (; read < events.length; read++) {
          const event = events[read]!
          if (event.kind === 'reverted') expect(event.url, trail.join(' ')).not.toBe('')
          if (event.kind === 'navigated') selected = event.url
          else if (event.kind === 'reverted' && selected === event.from) selected = event.url
        }
      }
      const adopt = (): void => {
        const id = tabs.activeTab!.id
        const last = pages.at(-1)!
        if (!shows.has(last)) {
          shows.set(last, 'nothing')
          pageOf.set(id, last)
        }
      }
      const band = (): string | null => {
        const last = events.filter((event) => event.kind === 'dialog').at(-1)
        return last?.kind === 'dialog' && last.dialog !== null ? last.dialog.id : null
      }
      const ask = (url: string): void => {
        selected = url
        load(url)
        adopt()
      }
      const switchTo = (id: string): void => {
        tabs.activate(id)
        ask(tabs.activeTab!.url)
      }
      const finish = (page: Page, how: number): void => {
        if (page.flight === null || page.destroyed) return
        if (how === 0) {
          shows.set(page, 'page')
          page.commit()
        } else if (how === 1) {
          shows.set(page, 'broken')
          page.fail()
        } else if (how === 2 || shows.get(page) !== 'page') page.empty()
        else page.refuse()
      }
      open(A)
      selected = A
      adopt()
      for (let step = 0; step < 14; step++) {
        const live = pages.filter((page) => !page.destroyed)
        const page = live[pick(live.length)]
        // The only page crashed while hidden: nothing is live until the next load.
        if (page === undefined) {
          ask(urls[pick(4)]!)
          continue
        }
        const what = pick(14)
        trail.push(`${what}/${pages.indexOf(page)}`)
        if (what <= 1) ask(urls[pick(4)]!)
        else if (what === 2 && tabs.current.tabs.length < 5) {
          tabs.open(urls[pick(4)]!)
          ask(tabs.activeTab!.url)
        } else if (what === 3) switchTo(tabs.current.tabs[pick(tabs.current.tabs.length)]!.id)
        else if (what === 4) host.reload()
        else if (what === 5) {
          if (shows.get(page) !== 'nothing' && shows.get(page) !== undefined) {
            shows.set(page, 'broken')
            page.crash()
          }
        } else if (what === 6) {
          const id = band()
          if (id !== null) host.answerDialog(id, pick(2) === 0)
        } else if (what === 7 && shows.get(page) === 'page' && page.flight === null) page.inPage(`${page.url.split('#')[0]}#${step}`)
        // The leftovers of a load that is over.
        else if (what === 8 && page.loading) {
          page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://old.example/', true)
          page.emit('did-stop-loading')
        } else if (what === 9) host.hide()
        else if (what === 10 && shows.get(page) === 'page' && page.flight === null) page.link(urls[pick(4)]!)
        else if (what === 11 && shows.get(page) === 'page') page.heldMove(urls[pick(4)]!)
        else finish(page, pick(4))
        receive()
      }
      // Everything ends: loads, then the question.
      for (let round = 0; round < 3; round++) {
        for (const page of pages) finish(page, pick(4))
        const id = band()
        if (id !== null) host.answerDialog(id, pick(2) === 0)
        for (const page of pages) finish(page, pick(3))
      }
      receive()
      const why = `seed ${seed}: ${trail.join(' ')}`
      if (host.hasView && shows.get(pageOf.get(tabs.activeTab!.id)!) !== 'nothing') expect(selected, why).toBe(tabs.activeTab!.url)
      for (const tab of tabs.current.tabs) {
        const page = pageOf.get(tab.id)
        if (page === undefined || page.destroyed) continue
        const state = shows.get(page)!
        if (state === 'page') expect(tab.url, why).toBe(page.url)
        const before = page.asked.length
        tabs.activate(tab.id)
        load(tab.url)
        expect(page.asked.length - before, `${why} (${state})`).toBe(state === 'page' ? 0 : 1)
        if (state === 'page') checkedKept++
        else checkedAgain++
      }
    }
    expect(checkedKept).toBeGreaterThan(500)
    expect(checkedAgain).toBeGreaterThan(500)
  })
})
