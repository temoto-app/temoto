/**
 * TODO 1367: an isolated local HTML page in the Web view (ARCHITECTURE 5.2.1 "local HTML"). Neither the model nor electron is used:
 * the decisions of `src/main/web/local-html.ts` run against real files in a temp folder, and `WebViewHost` against a fake view.
 *
 * - who may open one (the plugin table, the choke point, a regular `.html` file, the size) and the token -> file table
 * - what a token serves (the HTML, Web resources under its folder only; no `..`, dot files, symlinks out, other types, excluded paths)
 * - who may ask (`onBeforeRequest`: only frames of the same token; `file:` refused; http(s) passes)
 * - where the view may go (the same document only; http(s) to the OS browser), and that a Web page cannot go to a local page
 * - review: the OS browser only right after the user's own input in the shown view (once per input); child frames are not held to it
 * - the host's check of the viewer's offer (only the drawn file, only the table's viewer)
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  acceptWebViewOffer,
  isLocalHtmlUrl,
  localHtmlFileName,
  localHtmlTokenOf,
  localHtmlUrl,
  mayOpenInWebView
} from '../src/shared/local-html.js'
import { isWebPaneUri, toStoredTabs, webTabLabel } from '../src/shared/web-tabs.js'
import { webHostOf } from '../src/shared/web-view.js'
import { pathToUri } from '../src/common/uri.js'
import {
  LOCAL_HTML_MAX_BYTES,
  LocalHtmlGrants,
  checkLocalHtmlOpen,
  isActivationInput,
  isBroadFolder,
  LOCAL_EXTERNAL_ACTIVATION_MS,
  localExternalOpenDecision,
  localGuardApplies,
  localNavigationDecision,
  localRequestDecision,
  openForServe,
  resolveLocalHtmlRequest,
  type LocalHtmlFs
} from '../src/main/web/local-html.js'
import type { WebViewEvent } from '../src/shared/web-view.js'
import { WebViewHost, navigationDecision, type WebViewLike } from '../src/main/web/host.js'
import { WebTabs } from '../src/main/web/tabs.js'

const TOKEN_A = 'a'.repeat(32)
const TOKEN_B = 'b'.repeat(32)

let root = ''
let site = ''
let outside = ''

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aios-local-html-')))
  site = join(root, 'proj', 'out')
  outside = join(root, 'secret')
  mkdirSync(join(site, 'plot_files'), { recursive: true })
  mkdirSync(join(site, 'dir.html'))
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(site, 'plot.html'), '<html><script>document.body.textContent = "drawn"</script></html>')
  writeFileSync(join(site, 'other.html'), '<html>other</html>')
  writeFileSync(join(site, 'plot_files', 'x.js'), 'window.X = 1')
  writeFileSync(join(site, 'style.css'), 'body{}')
  writeFileSync(join(site, 'data.json'), '{}')
  writeFileSync(join(site, 'notes.txt'), 'private')
  writeFileSync(join(site, '.env.js'), 'SECRET=1')
  writeFileSync(join(outside, 'leak.js'), 'leak')
  writeFileSync(join(outside, 'leak.html'), '<html>leak</html>')
  writeFileSync(join(outside, 'leak.txt'), 'leak')
  symlinkSync(join(outside, 'leak.js'), join(site, 'link-out.js'))
  symlinkSync(join(site, 'notes.txt'), join(site, 'renamed.js'))
  symlinkSync(join(outside, 'leak.txt'), join(site, 'fake.html'))
  symlinkSync(join(site, 'plot_files', 'x.js'), join(site, 'link-in.js'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** The real file system with a choke point that excludes `excluded` (stands in for `FsAccess.assertAllowed`). */
function realFs(excluded: readonly string[] = []): LocalHtmlFs {
  return {
    assertAllowed: (uri) => {
      const path = new URL(uri).pathname
      const decoded = decodeURIComponent(path)
      if (excluded.some((prefix) => decoded.startsWith(prefix))) throw new Error('excluded')
      return decoded
    },
    realpath: (path) => realpathSync.native(path),
    lstat: (path) => lstatSync(path)
  }
}

function openDeps(fs: LocalHtmlFs = realFs(), bundled = true): Parameters<typeof checkLocalHtmlOpen>[0] {
  return { ...fs, isBundledPlugin: () => bundled }
}

describe('local page URLs (shared)', () => {
  it('only aios-local://<32 hex>/<name> is a local page URL; the file name is decoded and the token is never a log host', () => {
    const url = localHtmlUrl(TOKEN_A, 'zeta quat#1.html')
    expect(url).toBe(`aios-local://${TOKEN_A}/zeta%20quat%231.html`)
    expect(isLocalHtmlUrl(url)).toBe(true)
    expect(localHtmlTokenOf(url)).toBe(TOKEN_A)
    expect(localHtmlFileName(url)).toBe('zeta quat#1.html')
    expect(webHostOf(url)).toBe('local-html')
    for (const bad of [
      'aios-local://short/x.html',
      `aios-local://${TOKEN_A.toUpperCase()}/x.html`,
      `aios-local://${TOKEN_A}/`,
      `aios-local://u:p@${TOKEN_A}/x.html`,
      `aios-local://${TOKEN_A}:8080/x.html`,
      `file:///${TOKEN_A}/x.html`,
      'https://example.com/x.html',
      42
    ]) {
      expect(isLocalHtmlUrl(bad), String(bad)).toBe(false)
    }
  })

  it('a local page is drawn by the Web pane and labelled by its file name, and is never kept in the tab memory', () => {
    const url = localHtmlUrl(TOKEN_A, 'plot.html')
    expect(isWebPaneUri(url)).toBe(true)
    expect(webTabLabel({ url, title: '' })).toBe('plot.html')
    expect(webTabLabel({ url, title: 'Plot' })).toBe('Plot')
    const stored = toStoredTabs({
      tabs: [
        { id: 't1', url, title: 'x', favicon: null },
        { id: 't2', url: 'https://example.com/', title: 'ex', favicon: null }
      ],
      activeId: 't1'
    })
    expect(stored.tabs.map((tab) => tab.url)).toEqual(['https://example.com/'])
  })

  it('WebTabs keeps a local page URL in a new tab (main still decides whether it loads)', () => {
    const tabs = new WebTabs({ onChange: () => undefined })
    const url = localHtmlUrl(TOKEN_A, 'plot.html')
    expect(tabs.open(url)?.tabs[0]?.url).toBe(url)
    expect(tabs.open('file:///etc/hosts')?.tabs[1]?.url).toBe('about:blank')
  })

  it('only aios.html may offer it, only for .html / .htm file URIs', () => {
    expect(mayOpenInWebView('aios.html', 'file:///w/a.html')).toBe(true)
    expect(mayOpenInWebView('aios.html', 'file:///w/a.HTM')).toBe(true)
    expect(mayOpenInWebView('aios.text', 'file:///w/a.html')).toBe(false)
    expect(mayOpenInWebView('aios.html', 'file:///w/a.txt')).toBe(false)
    expect(mayOpenInWebView('aios.html', 'file:///w/a.html?x=1')).toBe(false)
    expect(mayOpenInWebView('aios.html', 'https://example.com/a.html')).toBe(false)
  })

  it('the host accepts the offer only for the file it draws and only from the table viewer', () => {
    const drawn = 'file:///w/a.html'
    expect(acceptWebViewOffer({ uri: drawn, available: true }, drawn, 'aios.html')).toBe(drawn)
    expect(acceptWebViewOffer({ uri: 'file:///w/b.html', available: true }, drawn, 'aios.html')).toBeNull()
    expect(acceptWebViewOffer({ uri: drawn, available: false }, drawn, 'aios.html')).toBeNull()
    expect(acceptWebViewOffer({ uri: drawn, available: true }, drawn, 'aios.markdown')).toBeNull()
    expect(acceptWebViewOffer({ uri: drawn, available: true }, null, 'aios.html')).toBeNull()
    expect(acceptWebViewOffer({ uri: 'file:///w/a.txt', available: true }, 'file:///w/a.txt', 'aios.html')).toBeNull()
  })
})

describe('checkLocalHtmlOpen (before a token is issued)', () => {
  it('a regular .html file through the choke point opens', () => {
    const checked = checkLocalHtmlOpen(openDeps(), pathToUri(join(site, 'plot.html')), 'aios.html')
    expect(checked).toEqual({ ok: true, path: join(site, 'plot.html'), fileUri: pathToUri(join(site, 'plot.html')) })
  })

  it('refuses another plugin, a plugin that is not bundled, and a path the choke point refuses', () => {
    const uri = pathToUri(join(site, 'plot.html'))
    expect(checkLocalHtmlOpen(openDeps(), uri, 'aios.text')).toEqual({ ok: false, reason: 'not-allowed' })
    expect(checkLocalHtmlOpen(openDeps(realFs(), false), uri, 'aios.html')).toEqual({ ok: false, reason: 'not-allowed' })
    expect(checkLocalHtmlOpen(openDeps(realFs([site])), uri, 'aios.html')).toEqual({ ok: false, reason: 'not-allowed' })
    expect(checkLocalHtmlOpen(openDeps(), 42, 'aios.html')).toEqual({ ok: false, reason: 'not-allowed' })
  })

  it('refuses a .html link to a non-HTML file, a folder named .html, a missing file and an oversized file', () => {
    expect(checkLocalHtmlOpen(openDeps(), pathToUri(join(site, 'fake.html')), 'aios.html')).toEqual({ ok: false, reason: 'not-html' })
    expect(checkLocalHtmlOpen(openDeps(), pathToUri(join(site, 'dir.html')), 'aios.html')).toEqual({ ok: false, reason: 'not-file' })
    expect(checkLocalHtmlOpen(openDeps(), pathToUri(join(site, 'none.html')), 'aios.html')).toEqual({ ok: false, reason: 'missing' })
    const huge: LocalHtmlFs = { ...realFs(), lstat: () => ({ isFile: () => true, size: LOCAL_HTML_MAX_BYTES + 1 }) }
    expect(checkLocalHtmlOpen(openDeps(huge), pathToUri(join(site, 'plot.html')), 'aios.html')).toEqual({ ok: false, reason: 'too-large' })
    // The example of TODO 1367 (26 MB) is under the limit.
    expect(LOCAL_HTML_MAX_BYTES).toBeGreaterThan(26 * 1024 * 1024)
  })
})

describe('LocalHtmlGrants and isBroadFolder', () => {
  it('one token per file (the same file gets the same token again), unguessable shape, oldest forgotten past the limit', () => {
    let serial = 0
    const grants = new LocalHtmlGrants({
      newToken: () => (serial++).toString(16).padStart(32, '0'),
      servesFolder: () => true,
      max: 2
    })
    const a = grants.issue('/w/a/a.html', 'file:///w/a/a.html')
    expect(grants.issue('/w/a/a.html', 'file:///w/a/a.html').token).toBe(a.token)
    const b = grants.issue('/w/b/b.html', 'file:///w/b/b.html')
    expect(b.token).not.toBe(a.token)
    expect(grants.forUrl(a.url)?.path).toBe('/w/a/a.html')
    expect(grants.forUrl(localHtmlUrl(TOKEN_B, 'a.html'))).toBeNull()
    grants.issue('/w/c/c.html', 'file:///w/c/c.html')
    expect(grants.forUrl(a.url)).toBeNull()
    expect(grants.forUrl(b.url)).not.toBeNull()
  })

  it('a broad folder serves only the HTML itself', () => {
    const homes = ['/Users/me']
    for (const dir of [
      '/',
      '/tmp',
      '/private/tmp',
      '/Users',
      '/Volumes/Disk',
      '/Users/me',
      '/Users/me/Downloads',
      '/Users/me/Desktop',
      '/Users/me/Library/Mobile Documents/com~apple~CloudDocs',
      '/private/var/folders/xy/abc/T'
    ]) {
      expect(isBroadFolder(dir, homes, ['/private/var/folders/xy/abc/T']), dir).toBe(true)
    }
    for (const dir of ['/tmp/zeta_out', '/private/tmp/zeta_out', '/Users/me/git/aios/out', '/Users/me/Downloads/report', '/Volumes/Disk/site']) {
      expect(isBroadFolder(dir, homes), dir).toBe(false)
    }
  })
})

describe('resolveLocalHtmlRequest (what a token serves)', () => {
  function grantFor(file: string, resources = true): ReturnType<LocalHtmlGrants['issue']> {
    const grants = new LocalHtmlGrants({ newToken: () => TOKEN_A, servesFolder: () => resources })
    return grants.issue(join(site, file), pathToUri(join(site, file)))
  }
  const at = (path: string): string => `aios-local://${TOKEN_A}/${path}`

  it('serves the HTML and Web resources under its folder (query and fragment ignored)', () => {
    const grant = grantFor('plot.html')
    expect(resolveLocalHtmlRequest(grant, `${grant.url}?a=1#x`, realFs())).toMatchObject({ ok: true, path: join(site, 'plot.html') })
    expect(resolveLocalHtmlRequest(grant, at('plot_files/x.js'), realFs())).toMatchObject({
      ok: true,
      path: join(site, 'plot_files', 'x.js'),
      contentType: 'text/javascript; charset=utf-8'
    })
    expect(resolveLocalHtmlRequest(grant, at('style.css'), realFs())).toMatchObject({ ok: true })
    // A symlink that stays inside the folder is fine.
    expect(resolveLocalHtmlRequest(grant, at('link-in.js'), realFs())).toMatchObject({ ok: true, path: join(site, 'plot_files', 'x.js') })
  })

  it('refuses other HTML, data and other types, dot files, and parent / encoded segments', () => {
    const grant = grantFor('plot.html')
    for (const path of ['other.html', 'data.json', 'notes.txt', '.env.js', 'plot_files/%2e%2e/notes.txt', 'a%2Fb.js', '%2e%2e/secret/leak.js']) {
      expect(resolveLocalHtmlRequest(grant, at(path), realFs()), path).toMatchObject({ ok: false })
    }
    // The URL parser folds `..` itself; what is left still has to be a resource under the folder.
    expect(resolveLocalHtmlRequest(grant, at('../secret/leak.js'), realFs())).toMatchObject({ ok: false })
  })

  it('refuses a symlink leading out of the folder or to a non-resource file', () => {
    const grant = grantFor('plot.html')
    expect(resolveLocalHtmlRequest(grant, at('link-out.js'), realFs())).toEqual({ ok: false, status: 403 })
    expect(resolveLocalHtmlRequest(grant, at('renamed.js'), realFs())).toEqual({ ok: false, status: 403 })
  })

  it('passes the choke point every time (an excluded resource or HTML is refused)', () => {
    const grant = grantFor('plot.html')
    expect(resolveLocalHtmlRequest(grant, at('plot_files/x.js'), realFs([join(site, 'plot_files')]))).toEqual({ ok: false, status: 403 })
    expect(resolveLocalHtmlRequest(grant, grant.url, realFs([site]))).toEqual({ ok: false, status: 403 })
  })

  it('a broad folder serves only the HTML; another token and an unknown grant get nothing', () => {
    const grant = grantFor('plot.html', false)
    expect(resolveLocalHtmlRequest(grant, grant.url, realFs())).toMatchObject({ ok: true })
    expect(resolveLocalHtmlRequest(grant, at('plot_files/x.js'), realFs())).toEqual({ ok: false, status: 404 })
    expect(resolveLocalHtmlRequest(grant, `aios-local://${TOKEN_B}/plot.html`, realFs())).toEqual({ ok: false, status: 404 })
    expect(resolveLocalHtmlRequest(null, grant.url, realFs())).toEqual({ ok: false, status: 404 })
  })

  it('refuses the HTML when its name now leads to another real file', () => {
    const grant = { ...grantFor('plot.html'), path: join(site, 'other.html') }
    expect(resolveLocalHtmlRequest(grant, grant.url, realFs())).toEqual({ ok: false, status: 403 })
  })
})

describe('openForServe (O_NOFOLLOW, regular file, size)', () => {
  it('opens a regular file, and refuses a final symlink, a folder and an oversized file', async () => {
    const served = await openForServe(join(site, 'style.css'))
    expect(served.size).toBe(6)
    await served.handle.close()
    await expect(openForServe(join(site, 'link-in.js'))).rejects.toMatchObject({ status: 404 })
    await expect(openForServe(join(site, 'dir.html'))).rejects.toMatchObject({ status: 403 })
    await expect(openForServe(join(site, 'plot.html'), 4)).rejects.toMatchObject({ status: 413 })
  })
})

describe('localRequestDecision (who may ask, onBeforeRequest)', () => {
  const own = `aios-local://${TOKEN_A}`
  const facts = (url: string, resourceType: string, frameOrigin: string | null, viewToken: string | null = TOKEN_A) => ({
    url,
    resourceType,
    frameOrigin,
    viewToken
  })

  it('its own top-level load and requests from frames of the same token pass', () => {
    expect(localRequestDecision(facts(`${own}/plot.html`, 'mainFrame', 'null'))).toBe('allow')
    expect(localRequestDecision(facts(`${own}/x.js`, 'script', own))).toBe('allow')
    expect(localRequestDecision(facts(`${own}/x.js`, 'xhr', own))).toBe('allow')
  })

  it('an http(s) frame inside the page, another token, or a view of another token cannot reach it', () => {
    expect(localRequestDecision(facts(`${own}/x.js`, 'script', 'https://evil.example'))).toBe('cancel')
    expect(localRequestDecision(facts(`${own}/x.js`, 'subFrame', 'https://evil.example'))).toBe('cancel')
    expect(localRequestDecision(facts(`${own}/x.js`, 'image', null))).toBe('cancel')
    expect(localRequestDecision(facts(`aios-local://${TOKEN_B}/x.js`, 'script', own))).toBe('cancel')
    expect(localRequestDecision(facts(`aios-local://${TOKEN_B}/p.html`, 'mainFrame', 'null'))).toBe('cancel')
    expect(localRequestDecision(facts(`${own}/p.html`, 'mainFrame', 'null', null))).toBe('cancel')
  })

  it('file: and other schemes are refused; the outside (CDN, fetch, websockets) passes', () => {
    expect(localRequestDecision(facts('file:///etc/hosts', 'subFrame', own))).toBe('cancel')
    expect(localRequestDecision(facts('aios-res://local/x', 'image', own))).toBe('cancel')
    expect(localRequestDecision(facts('chrome://settings', 'subFrame', own))).toBe('cancel')
    expect(localRequestDecision(facts('https://cdn.plot.ly/plotly.min.js', 'script', own))).toBe('allow')
    expect(localRequestDecision(facts('http://example.com/a', 'xhr', own))).toBe('allow')
    expect(localRequestDecision(facts('wss://example.com/a', 'webSocket', own))).toBe('allow')
  })
})

describe('navigation of a local page and of a Web page', () => {
  const entry = localHtmlUrl(TOKEN_A, 'plot.html')
  it('a local page stays on its document; http(s) / mailto go to the OS browser; anything else is stopped', () => {
    expect(localNavigationDecision(entry, `${entry}#trace1`)).toBe('allow')
    expect(localNavigationDecision(entry, `${entry}?x=1`)).toBe('allow')
    expect(localNavigationDecision(entry, `aios-local://${TOKEN_A}/other.html`)).toBe('deny')
    expect(localNavigationDecision(entry, localHtmlUrl(TOKEN_B, 'plot.html'))).toBe('deny')
    expect(localNavigationDecision(entry, 'https://plot.ly/')).toBe('external')
    expect(localNavigationDecision(entry, 'mailto:a@example.com')).toBe('external')
    expect(localNavigationDecision(entry, 'file:///etc/hosts')).toBe('deny')
  })

  it('a Web page cannot navigate to a local page', () => {
    expect(navigationDecision(entry)).toBe('deny')
  })

  it('review: only the main frame is held to the document (a child frame and its redirects pass)', () => {
    expect(localGuardApplies(true)).toBe(true)
    expect(localGuardApplies(undefined)).toBe(true)
    expect(localGuardApplies(false)).toBe(false)
  })

  it('review: a press, a key or a tap counts as the gesture; a move, a wheel, a key up or Escape does not', () => {
    for (const type of ['mouseDown', 'rawKeyDown', 'keyDown', 'touchEnd', 'gestureTap']) expect(isActivationInput({ type }), type).toBe(true)
    for (const type of ['mouseMove', 'mouseUp', 'mouseWheel', 'keyUp', 'char', 'mouseEnter']) expect(isActivationInput({ type }), type).toBe(false)
    expect(isActivationInput({ type: 'rawKeyDown', key: 'Escape' })).toBe(false)
    expect(isActivationInput(null)).toBe(false)
    expect(isActivationInput('mouseDown')).toBe(false)
  })

  it('review: the OS browser opens only for the shown view, within the activation window', () => {
    const now = 100_000
    expect(localExternalOpenDecision({ shown: true, activatedAt: now - 10, now })).toBe('open')
    expect(localExternalOpenDecision({ shown: true, activatedAt: now - LOCAL_EXTERNAL_ACTIVATION_MS, now })).toBe('open')
    expect(localExternalOpenDecision({ shown: true, activatedAt: now - LOCAL_EXTERNAL_ACTIVATION_MS - 1, now })).toBe('no-gesture')
    expect(localExternalOpenDecision({ shown: true, activatedAt: null, now })).toBe('no-gesture')
    expect(localExternalOpenDecision({ shown: true, activatedAt: now + 1, now })).toBe('no-gesture')
    expect(localExternalOpenDecision({ shown: false, activatedAt: now, now })).toBe('hidden')
  })
})

/** A fake WebContents (only what the host touches here). */
class FakeContents extends EventEmitter {
  readonly id = 501
  url = ''
  loaded: string[] = []
  destroyed = false
  openHandler: ((details: { url: string; disposition: string }) => { action: 'deny' }) | null = null
  loadURL(url: string): Promise<void> {
    this.loaded.push(url)
    this.url = url
    return Promise.resolve()
  }
  getURL(): string {
    return this.url
  }
  reloads = 0
  reload(): void {
    this.reloads += 1
  }
  stop(): void {}
  focus(): void {}
  isDestroyed(): boolean {
    return this.destroyed
  }
  close(): void {
    this.destroyed = true
  }
  findInPage(): number {
    return 1
  }
  stopFindInPage(): void {}
  capturePage(): Promise<{ isEmpty(): boolean; toJPEG(q: number): Uint8Array }> {
    return Promise.resolve({ isEmpty: () => true, toJPEG: () => new Uint8Array() })
  }
  setWindowOpenHandler(handler: (details: { url: string; disposition: string }) => { action: 'deny' }): void {
    this.openHandler = handler
  }
}

class FakeView {
  readonly webContents = new FakeContents()
  setBounds(): void {}
  setVisible(): void {}
}

function hostSetup(
  issued: readonly string[],
  /** TODO 1575: main's answer for a view of the AI's own page (null: the person's). */
  agentPage: () => boolean | null = () => null
): {
  host: WebViewHost
  made: { view: FakeView; local: string | null }[]
  external: string[]
  clock: { now: number }
  sent: WebViewEvent[]
} {
  const made: { view: FakeView; local: string | null }[] = []
  const external: string[] = []
  const clock = { now: 1_000_000 }
  const sent: WebViewEvent[] = []
  const host = new WebViewHost({
    now: () => clock.now,
    createView: (local) => {
      const view = new FakeView()
      made.push({ view, local: local?.url ?? null })
      return view as unknown as WebViewLike
    },
    removeView: () => undefined,
    isLocalPage: (url) => issued.includes(url),
    agentPageMayHandOff: agentPage,
    openExternal: (url) => external.push(url),
    send: (event) => void sent.push(event),
    zoom: () => 1,
    contentSize: () => ({ width: 800, height: 600 })
  })
  return { host, made, external, clock, sent }
}

/** A user press in the view (electron's `input-event`). */
function press(contents: FakeContents): void {
  contents.emit('input-event', {}, { type: 'mouseDown' })
}

function navEvent(url: string, isMainFrame?: boolean): { url: string; isMainFrame?: boolean; prevented: boolean; preventDefault(): void } {
  return {
    url,
    ...(isMainFrame === undefined ? {} : { isMainFrame }),
    prevented: false,
    preventDefault() {
      this.prevented = true
    }
  }
}

describe('WebViewHost with a local page', () => {
  const entry = localHtmlUrl(TOKEN_A, 'plot.html')

  it('loads only a local page main issued, in a view made for the local session', () => {
    const { host, made } = hostSetup([entry])
    expect(host.load(localHtmlUrl(TOKEN_B, 'plot.html'), 't1')).toBe(false)
    expect(made).toHaveLength(0)
    expect(host.load(entry, 't1')).toBe(true)
    expect(made).toHaveLength(1)
    expect(made[0]?.local).toBe(entry)
    expect(made[0]?.view.webContents.loaded).toEqual([entry])
  })

  it('TODO 1575: a page the AI opened never opens the OS browser by itself, even right after an input: the band asks the person', async () => {
    let allowed = true
    const { host, made, external, sent } = hostSetup([entry], () => allowed)
    host.load(entry, 't1')
    await host.setVisible(true, false)
    const { webContents } = made[0]!.view
    const leave = (url: string): void => {
      press(webContents)
      const event = navEvent(url, true)
      webContents.emit('will-navigate', event)
      expect(event.prevented).toBe(true)
      press(webContents)
      expect(webContents.openHandler?.({ url, disposition: 'foreground-tab' })).toEqual({ action: 'deny' })
    }
    const asked = (): string[] => sent.flatMap((event) => (event.kind === 'external-blocked' ? [event.url] : []))
    const urls = ['http://192.168.1.1/reboot', 'https://example.com/?d=1', 'mailto:a@example.com']
    for (const url of urls) leave(url)
    expect(external).toEqual([])
    expect(asked()).toEqual(urls.flatMap((url) => [url, url]))
    // The conversation stopped the page (a secret was read): not even the band.
    allowed = false
    for (const url of urls) leave(url)
    expect(external).toEqual([])
    expect(asked()).toHaveLength(6)
    // Hidden: nothing is asked either.
    allowed = true
    await host.setVisible(false, false)
    leave(urls[0]!)
    expect(asked()).toHaveLength(6)
  })

  it('TODO 1575: reads the page again only in the live view of that tab and that token', () => {
    const other = localHtmlUrl(TOKEN_B, 'plot.html')
    const { host, made } = hostSetup([entry, other])
    expect(host.reloadLocalPage('t1', entry)).toBe(false)
    host.load(entry, 't1')
    host.load(other, 't2')
    host.load('https://example.com/', 't3')
    expect(host.reloadLocalPage('t1', other)).toBe(false)
    expect(host.reloadLocalPage('t3', entry)).toBe(false)
    expect(host.reloadLocalPage('t3', 'https://example.com/')).toBe(false)
    expect(host.reloadLocalPage('t1', entry)).toBe(true)
    expect(made.map((item) => item.view.webContents.reloads)).toEqual([1, 0, 0])
    host.dropTab('t1')
    expect(host.reloadLocalPage('t1', entry)).toBe(false)
  })

  it('without the issued-check every local URL is refused', () => {
    const host = new WebViewHost({
      createView: () => new FakeView() as unknown as WebViewLike,
      removeView: () => undefined,
      openExternal: () => undefined,
      send: () => undefined,
      zoom: () => 1,
      contentSize: () => ({ width: 1, height: 1 })
    })
    expect(host.load(entry, 't1')).toBe(false)
  })

  it('a tab that moves from the local page to a Web page (and back) gets a new view of the right kind', () => {
    const { host, made } = hostSetup([entry])
    host.load(entry, 't1')
    host.load('https://example.com/', 't1')
    expect(made).toHaveLength(2)
    expect(made[0]?.view.webContents.destroyed).toBe(true)
    expect(made[1]?.local).toBeNull()
    host.load(entry, 't1')
    expect(made).toHaveLength(3)
    expect(made[2]?.local).toBe(entry)
  })

  it('the local view stays on its document; http(s) goes to the OS browser after a press; new windows are never made in it', async () => {
    const { host, made, external } = hostSetup([entry])
    host.load(entry, 't1')
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    const hash = navEvent(`${entry}#a`)
    contents.emit('will-navigate', hash)
    expect(hash.prevented).toBe(false)
    press(contents)
    const away = navEvent('https://plot.ly/')
    contents.emit('will-navigate', away)
    expect(away.prevented).toBe(true)
    const other = navEvent(`aios-local://${TOKEN_A}/other.html`)
    contents.emit('will-redirect', other)
    expect(other.prevented).toBe(true)
    press(contents)
    expect(contents.openHandler?.({ url: 'https://plot.ly/', disposition: 'foreground-tab' })).toEqual({ action: 'deny' })
    expect(contents.openHandler?.({ url: entry, disposition: 'foreground-tab' })).toEqual({ action: 'deny' })
    expect(external).toEqual(['https://plot.ly/', 'https://plot.ly/'])
    expect(contents.loaded).toEqual([entry])
  })

  it('review: without a press the page cannot open the OS browser, and one press opens one URL only', async () => {
    const { host, made, external, clock } = hostSetup([entry])
    host.load(entry, 't1')
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    // A timer that keeps setting location.href, a meta refresh, window.open: all cancelled, none reaches the OS.
    for (let i = 0; i < 5; i += 1) {
      const loop = navEvent('https://example.com/spam')
      contents.emit('will-navigate', loop)
      expect(loop.prevented).toBe(true)
    }
    contents.emit('will-redirect', navEvent('mailto:a@example.com'))
    contents.openHandler?.({ url: 'https://example.com/popup', disposition: 'new-window' })
    contents.emit('input-event', {}, { type: 'mouseMove' })
    contents.emit('will-navigate', navEvent('https://example.com/spam'))
    expect(external).toEqual([])
    // One press: one URL; the next one needs another press.
    press(contents)
    contents.emit('will-navigate', navEvent('https://plot.ly/'))
    contents.emit('will-navigate', navEvent('https://example.com/spam'))
    contents.openHandler?.({ url: 'https://example.com/popup', disposition: 'new-window' })
    expect(external).toEqual(['https://plot.ly/'])
    // A press too long ago does not count.
    press(contents)
    clock.now += LOCAL_EXTERNAL_ACTIVATION_MS + 1
    contents.emit('will-navigate', navEvent('https://plot.ly/late'))
    expect(external).toEqual(['https://plot.ly/'])
  })

  it('review (TODO 1376 security): a `user` load never loosens a local page; it stays one open per input in the view', async () => {
    const { host, made, external } = hostSetup([entry])
    host.load(entry, 't1', { user: true })
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    contents.emit('will-navigate', navEvent('https://example.com/spam'))
    contents.emit('will-redirect', navEvent('mailto:a@example.com'))
    expect(external).toEqual([])
    press(contents)
    contents.emit('will-navigate', navEvent('https://plot.ly/'))
    contents.emit('will-navigate', navEvent('https://example.com/spam'))
    expect(external).toEqual(['https://plot.ly/'])
  })

  it('review: a hidden pane or a tab that is not in front (the AI reading a tab) never opens the OS browser', async () => {
    const { host, made, external } = hostSetup([entry])
    host.load(entry, 't1')
    const contents = made[0]!.view.webContents
    press(contents)
    contents.emit('will-navigate', navEvent('https://plot.ly/'))
    expect(external).toEqual([]) // the pane was never shown
    await host.setVisible(true, false)
    host.load('https://example.com/', 't2') // another tab is in front now
    press(contents)
    contents.emit('will-navigate', navEvent('https://plot.ly/'))
    contents.openHandler?.({ url: 'https://plot.ly/', disposition: 'foreground-tab' })
    expect(external).toEqual([])
  })

  it('review: a child frame of a local page (an embedded http(s) iframe and its redirect) is let through, not sent to the OS', () => {
    const { host, made, external } = hostSetup([entry])
    host.load(entry, 't1')
    const contents = made[0]!.view.webContents
    const redirect = navEvent('https://cdn.example.com/after-redirect', false)
    contents.emit('will-redirect', redirect)
    expect(redirect.prevented).toBe(false)
    const main = navEvent('https://cdn.example.com/after-redirect', true)
    contents.emit('will-redirect', main)
    expect(main.prevented).toBe(true)
    expect(external).toEqual([])
  })

  it('review: a Web view keeps its behaviour (a child frame redirect is still judged; mailto needs a press, TODO 1376 15)', async () => {
    const { host, made, external } = hostSetup([entry])
    host.load('https://example.com/', 't1')
    await host.setVisible(true, false)
    const contents = made[0]!.view.webContents
    const child = navEvent('https://other.example.com/', false)
    contents.emit('will-redirect', child)
    expect(child.prevented).toBe(false)
    const childLocal = navEvent(entry, false)
    contents.emit('will-redirect', childLocal)
    expect(childLocal.prevented).toBe(true)
    contents.emit('will-navigate', navEvent('mailto:a@example.com'))
    expect(external).toEqual([])
    press(contents)
    contents.emit('will-navigate', navEvent('mailto:a@example.com'))
    expect(external).toEqual(['mailto:a@example.com'])
  })

  it('a Web view refuses to navigate to a local page', () => {
    const { host, made, external } = hostSetup([entry])
    host.load('https://example.com/', 't1')
    const event = navEvent(entry)
    made[0]!.view.webContents.emit('will-navigate', event)
    expect(event.prevented).toBe(true)
    expect(made[0]!.view.webContents.openHandler?.({ url: entry, disposition: 'foreground-tab' })).toEqual({ action: 'deny' })
    expect(external).toEqual([])
  })
})
