import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { WebViewHost, type WebViewLike } from '../src/main/web/host.js'
import {
  DialogFlood,
  PAGE_DIALOG_FLOOD_LIMIT,
  PAGE_DIALOG_FLOOD_MS,
  asksPerson,
  autoAnswer,
  pageDialogTypeOf,
  sanitizeDialogMessage
} from '../src/main/web/page-dialog.js'
import type { WebViewEvent } from '../src/shared/web-view.js'

class FakeDebugger extends EventEmitter {
  sent: { method: string; params?: Record<string, unknown> }[] = []
  isAttached(): boolean {
    return true
  }
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.sent.push({ method, ...(params === undefined ? {} : { params }) })
    return Promise.resolve({})
  }
  open(type: string, message = 'hi'): void {
    this.emit('message', {}, 'Page.javascriptDialogOpening', { type, message })
  }
  get answers(): boolean[] {
    return this.sent.filter((c) => c.method === 'Page.handleJavaScriptDialog').map((c) => c.params?.['accept'] as boolean)
  }
}

class FakeContents extends EventEmitter {
  readonly debugger = new FakeDebugger()
  url = ''
  loaded: string[] = []
  reloads = 0
  destroyed = false
  id = 1
  loadURL(url: string): Promise<void> {
    this.loaded.push(url)
    this.url = url
    return Promise.resolve()
  }
  getURL(): string {
    return this.url
  }
  reload(): void {
    this.reloads++
  }
  stop(): void {}
  focus(): void {}
  isDestroyed(): boolean {
    return this.destroyed
  }
  close(): void {
    this.destroyed = true
  }
  stopFindInPage(): void {}
  setWindowOpenHandler(): void {}
}

class FakeView {
  readonly webContents = new FakeContents()
  setBounds(): void {}
  setVisible(): void {}
}

function setup(agentTabs: string[] = []) {
  const views: FakeView[] = []
  const events: WebViewEvent[] = []
  const host = new WebViewHost({
    createView: () => {
      const view = new FakeView()
      view.webContents.id = 100 + views.length
      views.push(view)
      return view as unknown as WebViewLike
    },
    removeView: () => undefined,
    openExternal: () => undefined,
    send: (event) => events.push(event),
    zoom: () => 1,
    contentSize: () => ({ width: 1200, height: 800 }),
    isAgentTab: (key) => agentTabs.includes(key),
    now: () => 1_000
  })
  const dialogs = (): unknown[] => events.filter((e) => e.kind === 'dialog')
  return { host, views, events, dialogs }
}

describe('page-dialog policy', () => {
  it('auto answers: alert OK, confirm / prompt never confirmed, beforeunload leaves only in the AI tab', () => {
    expect(autoAnswer('alert', 'hidden')).toBe(true)
    expect(autoAnswer('confirm', 'agent')).toBe(false)
    expect(autoAnswer('prompt', 'hidden')).toBe(false)
    expect(autoAnswer('beforeunload', 'agent')).toBe(true)
    expect(autoAnswer('beforeunload', 'hidden')).toBe(false)
    expect(autoAnswer('beforeunload', 'person')).toBe(false)
  })

  it('only the person is asked, and never about a prompt', () => {
    expect(asksPerson('alert', 'person')).toBe(true)
    expect(asksPerson('confirm', 'hidden')).toBe(false)
    expect(asksPerson('confirm', 'agent')).toBe(false)
    expect(asksPerson('prompt', 'person')).toBe(false)
    expect(pageDialogTypeOf('weird')).toBe('prompt')
  })

  it('shortens and flattens the message', () => {
    expect(sanitizeDialogMessage('a\n\n b')).toBe('a b')
    expect(sanitizeDialogMessage('x'.repeat(500))).toHaveLength(301)
    expect(sanitizeDialogMessage(5)).toBe('')
  })

  it('the flood counter lets the limit through and then stops, until the window passes', () => {
    const f = new DialogFlood()
    for (let i = 0; i < PAGE_DIALOG_FLOOD_LIMIT; i++) expect(f.record(0)).toBe(false)
    expect(f.record(1)).toBe(true)
    expect(f.record(PAGE_DIALOG_FLOOD_MS + 10)).toBe(false)
  })
})

describe('WebViewHost page dialogs (fake electron)', () => {
  it('asks the person about an alert in the tab in front, and answers over CDP only when the band does', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('alert', 'hello')
    const shown = dialogs()[0] as { dialog: { id: string; type: string; host: string; message: string } }
    expect(shown.dialog).toMatchObject({ type: 'alert', message: 'hello' })
    expect(views[0]!.webContents.debugger.answers).toEqual([])
    expect(host.answerDialog('wrong', true)).toBe(false)
    expect(host.answerDialog(shown.dialog.id, true)).toBe(true)
    expect(views[0]!.webContents.debugger.answers).toEqual([true])
    expect(dialogs().at(-1)).toEqual({ kind: 'dialog', dialog: null })
    expect(host.answerDialog(shown.dialog.id, true)).toBe(false)
  })

  it('a confirm cancelled by the band is dismissed', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('confirm')
    const id = (dialogs()[0] as { dialog: { id: string } }).dialog.id
    host.answerDialog(id, false)
    expect(views[0]!.webContents.debugger.answers).toEqual([false])
  })

  it('a tab switched away from answers the open dialog by itself and clears the band', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/a', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('confirm')
    host.load('https://example.com/b', 't2')
    expect(views[0]!.webContents.debugger.answers).toEqual([false])
    expect(dialogs().at(-1)).toEqual({ kind: 'dialog', dialog: null })
  })

  it('a hidden tab is answered at once with no band', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    host.load('https://example.com/b', 't2')
    views[0]!.webContents.debugger.open('alert')
    views[0]!.webContents.debugger.open('confirm')
    expect(views[0]!.webContents.debugger.answers).toEqual([true, false])
    expect(dialogs()).toEqual([])
  })

  it('the AI tab is answered at once even when it is the one in front', async () => {
    const { host, views, dialogs } = setup(['ai'])
    host.load('https://example.com/', 'ai')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('alert')
    expect(views[0]!.webContents.debugger.answers).toEqual([true])
    expect(dialogs()).toEqual([])
  })

  it('a flood from the tab in front is answered without asking after the limit', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    const d = views[0]!.webContents.debugger
    for (let i = 0; i < PAGE_DIALOG_FLOOD_LIMIT; i++) {
      d.open('alert')
      const id = (dialogs().at(-1) as { dialog: { id: string } }).dialog.id
      host.answerDialog(id, true)
    }
    const before = dialogs().length
    d.open('alert')
    expect(dialogs()).toHaveLength(before)
    expect(d.answers).toHaveLength(PAGE_DIALOG_FLOOD_LIMIT + 1)
  })

  it('a prompt is never shown', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('prompt')
    expect(dialogs()).toEqual([])
    expect(views[0]!.webContents.debugger.answers).toEqual([false])
  })

  it('beforeunload: Leave after load() to another address loads that address (not a reload of the current page)', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    const contents = views[0]!.webContents
    host.load('https://example.org/next', 't1')
    const stay = { prevented: false, preventDefault() { this.prevented = true } }
    contents.emit('will-prevent-unload', stay)
    expect(stay.prevented).toBe(false)
    const shown = dialogs()[0] as { dialog: { id: string; type: string } }
    expect(shown.dialog.type).toBe('beforeunload')
    contents.loaded.length = 0
    host.answerDialog(shown.dialog.id, true)
    expect(contents.loaded).toEqual(['https://example.org/next'])
    expect(contents.reloads).toBe(0)
    const again = { prevented: false, preventDefault() { this.prevented = true } }
    contents.emit('will-prevent-unload', again)
    expect(again.prevented).toBe(true)
    // spent: the next one asks again
    const next = { prevented: false, preventDefault() { this.prevented = true } }
    contents.emit('will-prevent-unload', next)
    expect(next.prevented).toBe(false)
  })

  it('beforeunload while a confirm is open: the later one is not asked (the earlier id stays valid)', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('confirm')
    const id = (dialogs()[0] as { dialog: { id: string } }).dialog.id
    const stay = { prevented: false, preventDefault() { this.prevented = true } }
    views[0]!.webContents.emit('will-prevent-unload', stay)
    expect(stay.prevented).toBe(false)
    expect(dialogs()).toHaveLength(1)
    expect(host.answerDialog(id, true)).toBe(true)
    expect(views[0]!.webContents.debugger.answers).toEqual([true])
  })

  it('Reload after window.close is forgotten once the pane is hidden or another address is loaded (TODO 1413 12)', async () => {
    const { host, views } = setup()
    host.load('https://example.com/x', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.destroyed = true
    views[0]!.webContents.emit('destroyed')
    host.hide()
    host.reload()
    expect(views).toHaveLength(1)
    host.load('https://example.com/y', 't2')
    views[1]!.webContents.destroyed = true
    views[1]!.webContents.emit('destroyed')
    host.load('https://example.com/z', 't3')
    host.reload()
    expect(views).toHaveLength(3)
    expect(views[2]!.webContents.reloads).toBe(1)
  })

  it('beforeunload: Stay keeps the page; a hidden tab stays silently; the AI tab leaves', async () => {
    const { host, views, dialogs } = setup(['ai'])
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    const stay = { prevented: false, preventDefault() { this.prevented = true } }
    views[0]!.webContents.emit('will-prevent-unload', stay)
    host.answerDialog((dialogs()[0] as { dialog: { id: string } }).dialog.id, false)
    expect(views[0]!.webContents.reloads).toBe(0)
    host.load('https://example.com/ai', 'ai')
    const leave = { prevented: false, preventDefault() { this.prevented = true } }
    views[1]!.webContents.emit('will-prevent-unload', leave)
    expect(leave.prevented).toBe(true)
    const hidden = { prevented: false, preventDefault() { this.prevented = true } }
    views[0]!.webContents.emit('will-prevent-unload', hidden)
    expect(hidden.prevented).toBe(false)
  })

  it('a dialog the page closed itself (navigation) clears the band without answering', async () => {
    const { host, views, dialogs } = setup()
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    views[0]!.webContents.debugger.open('alert')
    views[0]!.webContents.debugger.emit('message', {}, 'Page.javascriptDialogClosed', {})
    expect(dialogs().at(-1)).toEqual({ kind: 'dialog', dialog: null })
    expect(views[0]!.webContents.debugger.answers).toEqual([])
  })

  it('a page that closes its own view (window.close) tells the tab it is gone, and Reload opens the address in a new view (TODO 1413 12)', async () => {
    const { host, views, events } = setup()
    host.load('https://example.com/x', 't1')
    await host.setVisible(true, false)
    // Only a committed page runs the script that closes it; Reload reopens what committed (review 2 (b) of TODO 1413).
    views[0]!.webContents.emit('did-navigate', {}, 'https://example.com/x')
    views[0]!.webContents.destroyed = true
    views[0]!.webContents.emit('destroyed')
    expect(events).toContainEqual({ kind: 'gone' })
    host.reload()
    expect(views).toHaveLength(2)
    expect(views[1]!.webContents.loaded).toEqual(['https://example.com/x'])
  })
})
