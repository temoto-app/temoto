/**
 * TODO 1575 (ARCHITECTURE 5.2.1 "local HTML"): when the AI's `openFile` runs an HTML file's scripts in the isolated local page.
 *
 * - `decideAgentLocalHtml`: each condition that fails alone leaves the file in Preview (the real file system, a temporary folder).
 * - `WrittenHtmlTracker`: what counts as "this conversation's AI wrote it".
 * - The gateway (`GatewayRequests` with the real `FsAccess`): only `openFile` reaches the decision, with main's facts.
 * - The renderer's plan, the tab row with two windows, and that no IPC leads here.
 *
 * The temporary folder is under home (the tmpdir hits the exclusion rules, as in `gateway-open-file.test.ts`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { FsAccess } from '../src/main/fs/access.js'
import { GatewayRequests, LOCAL_PAGE_NOTE, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import { ViewerCommandReplies } from '../src/main/session/viewer-command-replies.js'
import { AGENT_HTML_MAX_BYTES, WrittenHtmlTracker, fingerprintOfFile, sha256Of } from '../src/main/session/written-html.js'
import {
  decideAgentLocalHtml,
  hasScript,
  type AgentLocalHtmlDeps,
  type AgentLocalHtmlRequest,
  type AgentPageBlock
} from '../src/main/web/agent-local-html.js'
import { LOCAL_HTML_MAX_BYTES, LocalHtmlGrants, isBroadFolder, readServed } from '../src/main/web/local-html.js'
import { AgentOpenTickets, WebTabRows, WebTabs, openTabWithTicket } from '../src/main/web/tabs.js'
import { planViewerCommand } from '../src/renderer/src/viewer-memory.js'
import { pathToUri } from '../src/common/uri.js'
import type { Thread, ViewerCommand } from '../src/shared/thread.js'

const PAGE = '<!doctype html><title>t</title><SCRIPT>document.title = "ran"</SCRIPT>'
const PAGE_URL = `aios-local://${'a'.repeat(32)}/page.html`

let home: string
let cwd: string
let outside: string
let fsAccess: FsAccess
let deps: AgentLocalHtmlDeps

beforeAll(() => {
  home = realpathSync.native(mkdtempSync(join(homedir(), '.aios-agent-html-test-')))
  cwd = join(home, 'work', 'proj')
  outside = join(home, 'work', 'other')
  mkdirSync(join(cwd, 'sub'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(cwd, 'page.html'), PAGE)
  writeFileSync(join(cwd, 'sub', 'deep.htm'), PAGE)
  writeFileSync(join(cwd, 'plain.html'), '<h1>no code</h1>')
  writeFileSync(join(cwd, 'page.txt'), PAGE)
  writeFileSync(join(outside, 'page.html'), PAGE)
  writeFileSync(join(cwd, 'big.html'), PAGE)
  truncateSync(join(cwd, 'big.html'), LOCAL_HTML_MAX_BYTES + 1)
  mkdirSync(join(cwd, 'folder.html'))
  symlinkSync(join(outside, 'page.html'), join(cwd, 'link-out.html'))
  symlinkSync(join(cwd, 'page.txt'), join(cwd, 'link-text.html'))
  symlinkSync(cwd, join(home, 'work', 'proj-link'))
  // A sibling whose name starts with the working folder's name.
  mkdirSync(join(home, 'work', 'proj-2'))
  writeFileSync(join(home, 'work', 'proj-2', 'page.html'), PAGE)
  fsAccess = new FsAccess(home, [home])
  deps = {
    assertAllowed: (uri) => fsAccess.assertAllowed(uri, false),
    realpath: (path) => realpathSync.native(path),
    lstat: (path) => lstatSync(path),
    isBroadFolder: (dir) => isBroadFolder(dir, [home]),
    blocked: () => null,
    written: (_threadId, path) => fingerprintOfFile(path),
    read: (path) => readServed(path, AGENT_HTML_MAX_BYTES)
  }
})

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

/** A request where everything holds, for `path`. */
function request(path: string, change: Partial<AgentLocalHtmlRequest> = {}): AgentLocalHtmlRequest {
  return {
    uri: pathToUri(path),
    threadId: 't1',
    cwd,
    positioned: false,
    ...change
  }
}

const reasonOf = async (input: AgentLocalHtmlRequest, change: Partial<AgentLocalHtmlDeps> = {}): Promise<string> => {
  const decision = await decideAgentLocalHtml({ ...deps, ...change }, input)
  return decision.ok ? 'ok' : decision.reason
}

describe('decideAgentLocalHtml: any failed condition leaves the file in Preview', () => {
  it('opens a file the AI wrote under the working folder, also in a subfolder, and returns its real path', async () => {
    expect(await decideAgentLocalHtml(deps, request(join(cwd, 'page.html')))).toEqual({
      ok: true,
      path: join(cwd, 'page.html'),
      fileUri: pathToUri(join(cwd, 'page.html'))
    })
    expect(await reasonOf(request(join(cwd, 'sub', 'deep.htm')))).toBe('ok')
  })

  it('refuses each condition of the conversation or the call alone', async () => {
    const page = join(cwd, 'page.html')
    expect(await reasonOf(request(page, { positioned: true }))).toBe('positioned')
    for (const block of ['strict', 'unattended', 'secret-read', 'os-sandbox', 'gone'] as const) {
      expect(await reasonOf(request(page), { blocked: () => block })).toBe(block)
    }
    expect(await reasonOf(request(page), { written: () => null })).toBe('not-written')
  })

  it('asks for the conversation again after the file was read (a secret read meanwhile)', async () => {
    let block: AgentPageBlock | null = null
    const read = async (path: string): Promise<Uint8Array> => {
      block = 'secret-read'
      return readServed(path)
    }
    expect(await reasonOf(request(page()), { blocked: () => block, read })).toBe('secret-read')
  })

  it('a file whose content is not what the AI wrote stays in Preview', async () => {
    const file = join(cwd, 'swapped.html')
    writeFileSync(file, PAGE)
    const recorded = fingerprintOfFile(file)
    expect(await reasonOf(request(file), { written: () => recorded })).toBe('ok')
    writeFileSync(file, `${PAGE}<script src="other.js"></script>`)
    expect(await reasonOf(request(file), { written: () => recorded })).toBe('not-written')
  })

  it('refuses a file outside the working folder, in a sibling with the same prefix, reached with "..", or through a symlink', async () => {
    expect(await reasonOf(request(join(outside, 'page.html')))).toBe('outside-folder')
    expect(await reasonOf(request(join(home, 'work', 'proj-2', 'page.html')))).toBe('outside-folder')
    expect(await reasonOf(request(page(), { uri: `file://${cwd}/sub/../../other/page.html` }))).toBe('outside-folder')
    expect(await reasonOf(request(page(), { uri: `file://${cwd}/%2e%2e/other/page.html` }))).toBe('outside-folder')
    expect(await reasonOf(request(join(cwd, 'link-out.html')))).toBe('outside-folder')
  })

  it('refuses when the working folder is the file itself, is missing, or is a broad one (the home, a folder directly in it)', async () => {
    expect(await reasonOf(request(page(), { cwd: page() }))).toBe('outside-folder')
    expect(await reasonOf(request(page(), { cwd: join(home, 'gone') }))).toBe('no-folder')
    for (const broad of ['/', '/Users', home, join(home, 'work')]) expect(await reasonOf(request(page(), { cwd: broad })), broad).toBe('broad-folder')
  })

  it('refuses what is not an HTML file by its real name, not a regular file, too large, missing, excluded or without a script', async () => {
    expect(await reasonOf(request(join(cwd, 'page.txt')))).toBe('not-allowed')
    expect(await reasonOf(request(join(cwd, 'link-text.html')))).toBe('not-html')
    expect(await reasonOf(request(join(cwd, 'folder.html')))).toBe('not-file')
    expect(await reasonOf(request(join(cwd, 'big.html')))).toBe('too-large')
    expect(await reasonOf(request(join(cwd, 'gone.html')))).toBe('missing')
    expect(await reasonOf(request('/private/var/db/x.html'))).toBe('not-allowed')
    expect(await reasonOf(request(join(cwd, 'plain.html')))).toBe('no-script')
  })

  it('a working folder given through a symlink is the same folder', async () => {
    const link = join(home, 'work', 'proj-link')
    expect(await reasonOf(request(join(cwd, 'page.html'), { cwd: link }))).toBe('ok')
    expect(await reasonOf(request(join(link, 'page.html')))).toBe('ok')
  })

  it('another spelling of the case finds the record of the same file on a case-insensitive disk', async () => {
    const other = join(cwd, 'PAGE.HTML')
    const seen: string[] = []
    const reason = await reasonOf(request(other, { cwd: cwd.replace('/proj', '/PROJ') }), {
      written: (_threadId, path) => {
        seen.push(path)
        return fingerprintOfFile(path)
      }
    })
    if (existsSync(other)) {
      expect(reason).toBe('ok')
      expect(seen).toEqual([join(cwd, 'page.html')])
    } else expect(reason).toBe('missing')
  })

  it('reads the file only after everything else holds, and a failed read is Preview', async () => {
    let reads = 0
    const read = async (path: string): Promise<Uint8Array> => {
      reads += 1
      return readServed(path)
    }
    await reasonOf(request(page()), { read, written: () => null })
    expect(reads).toBe(0)
    expect(await reasonOf(request(page()), { read: () => Promise.reject(new Error('EIO')) })).toBe('missing')
  })

  const page = (): string => join(cwd, 'page.html')
})

describe('reading the file', () => {
  it('hasScript finds the tag in any case', () => {
    expect(hasScript(Buffer.from('xx<ScRiPt src="a.js">'))).toBe(true)
    expect(hasScript(Buffer.from('<scrip t>'))).toBe(false)
    expect(hasScript(Buffer.from(PAGE, 'utf16le'))).toBe(false)
    expect(hasScript(new Uint8Array())).toBe(false)
  })

  it('the fingerprint and the served bytes agree, neither follows a final symlink nor takes a file over the limit', async () => {
    const file = join(cwd, 'page.html')
    expect(fingerprintOfFile(file)).toBe(sha256Of(Buffer.from(PAGE)))
    expect(sha256Of(await readServed(file))).toBe(fingerprintOfFile(file))
    expect(fingerprintOfFile(join(cwd, 'link-out.html'))).toBeNull()
    await expect(readServed(join(cwd, 'link-out.html'))).rejects.toMatchObject({ status: 404 })
    expect(fingerprintOfFile(file, 10)).toBeNull()
    await expect(readServed(file, 10)).rejects.toMatchObject({ status: 413 })
    expect(fingerprintOfFile(join(cwd, 'folder.html'))).toBeNull()
    expect(fingerprintOfFile(join(cwd, 'gone.html'))).toBeNull()
  })
})

describe('WrittenHtmlTracker', () => {
  /** A disk of path -> content; the fingerprint of a file is its content. */
  const setup = (): { disk: Map<string, string>; tracker: WrittenHtmlTracker; real: { of: (path: string) => string | null } } => {
    const disk = new Map<string, string>()
    const real = { of: (path: string): string | null => `/real${path}` }
    return { disk, real, tracker: new WrittenHtmlTracker({ realPathOf: (path) => real.of(path), fingerprintOf: (path) => disk.get(path) ?? null }) }
  }

  it('knows a file only after the write succeeded, only in the conversation that wrote it, and forgets with the conversation', () => {
    const { disk, tracker } = setup()
    disk.set('/real/a.html', 'A')
    disk.set('/real/b.html', 'B')
    tracker.noteWrite('t1', 'u1', '/a.html')
    expect(tracker.fingerprint('t1', '/real/a.html')).toBeNull()
    tracker.noteResult('t2', 'u1', true)
    expect(tracker.fingerprint('t1', '/real/a.html')).toBeNull()
    tracker.noteResult('t1', 'u1', true)
    expect(tracker.fingerprint('t1', '/real/a.html')).toBe('A')
    expect(tracker.fingerprint('t2', '/real/a.html')).toBeNull()
    tracker.noteWrite('t1', 'u2', '/b.html')
    tracker.noteResult('t1', 'u2', false)
    tracker.noteResult('t1', 'u2', true)
    expect(tracker.fingerprint('t1', '/real/b.html')).toBeNull()
    tracker.forget('t1')
    expect(tracker.fingerprint('t1', '/real/a.html')).toBeNull()
  })

  it('takes the real path when the result arrives; a refused, missing or unreadable file is not recorded', () => {
    const { disk, real, tracker } = setup()
    disk.set('/first.html', 'F')
    real.of = () => '/first.html'
    tracker.noteWrite('t1', 'u1', '/link.html')
    tracker.noteResult('t1', 'u1', true)
    expect(tracker.fingerprint('t1', '/first.html')).toBe('F')
    for (const next of [() => null, () => '/too-large.html']) {
      real.of = next
      tracker.noteWrite('t1', 'u2', '/link.html')
      tracker.noteResult('t1', 'u2', true)
    }
    expect(tracker.fingerprint('t1', '/too-large.html')).toBeNull()
  })

  it('an edit moves the record along only if the file was still what was recorded when it was called', () => {
    const { disk, tracker } = setup()
    const edit = (id: string, before: () => void, ok: boolean): string | null => {
      tracker.noteEdit('t1', id, '/a.html')
      before()
      tracker.noteResult('t1', id, ok)
      return tracker.fingerprint('t1', '/real/a.html')
    }
    // Never written whole: an edit records nothing.
    disk.set('/real/a.html', 'downloaded')
    expect(edit('e0', () => disk.set('/real/a.html', 'downloaded+'), true)).toBeNull()
    tracker.noteWrite('t1', 'w1', '/a.html')
    disk.set('/real/a.html', 'A')
    tracker.noteResult('t1', 'w1', true)
    expect(edit('e1', () => disk.set('/real/a.html', 'A+'), true)).toBe('A+')
    // It failed and changed nothing: kept. It failed but the file changed: dropped.
    expect(edit('e2', () => undefined, false)).toBe('A+')
    expect(edit('e3', () => disk.set('/real/a.html', '??'), false)).toBeNull()
    // A whole write records it again; a change by someone else before the edit drops it, and the edit's success does not bring it back.
    tracker.noteWrite('t1', 'w2', '/a.html')
    tracker.noteResult('t1', 'w2', true)
    disk.set('/real/a.html', 'swapped')
    expect(edit('e4', () => disk.set('/real/a.html', 'swapped+'), true)).toBeNull()
  })

  it('the same edit told twice is judged by the first look only', () => {
    const { disk, tracker } = setup()
    disk.set('/real/a.html', 'A')
    tracker.noteWrite('t1', 'w', '/a.html')
    tracker.noteResult('t1', 'w', true)
    // `approve` asked before the tool ran; the output stream is read after it changed the file.
    tracker.noteEdit('t1', 'e1', '/a.html')
    disk.set('/real/a.html', 'A+')
    tracker.noteEdit('t1', 'e1', '/a.html')
    tracker.noteResult('t1', 'e1', true)
    expect(tracker.fingerprint('t1', '/real/a.html')).toBe('A+')
  })

  it('an edit whose record was dropped meanwhile, or whose name leads elsewhere at the end, records nothing', () => {
    const { disk, real, tracker } = setup()
    const write = (): void => {
      disk.set('/real/a.html', 'A')
      tracker.noteWrite('t1', 'w', '/a.html')
      tracker.noteResult('t1', 'w', true)
    }
    write()
    tracker.noteEdit('t1', 'e1', '/a.html')
    disk.set('/real/a.html', 'swapped')
    tracker.noteEdit('t1', 'e2', '/a.html')
    tracker.noteResult('t1', 'e1', true)
    tracker.noteResult('t1', 'e2', true)
    expect(tracker.fingerprint('t1', '/real/a.html')).toBeNull()
    write()
    tracker.noteEdit('t1', 'e3', '/a.html')
    disk.set('/elsewhere.html', 'E')
    real.of = () => '/elsewhere.html'
    tracker.noteResult('t1', 'e3', true)
    expect(tracker.fingerprint('t1', '/real/a.html')).toBeNull()
    expect(tracker.fingerprint('t1', '/elsewhere.html')).toBeNull()
  })
})

describe('the gateway: only openFile, and only from what main knows', () => {
  let commands: { viewId: number; command: ViewerCommand }[]
  let asked: AgentLocalHtmlRequest[]
  let memory: (string | null)[]
  let thread: Record<string, unknown>
  let host: Partial<GatewayRequestHost>

  beforeEach(() => {
    commands = []
    asked = []
    memory = []
    thread = { id: 't1', cwdUri: pathToUri(cwd), approvalStrict: false, lastViewerUri: null }
    const replies = new ViewerCommandReplies(20)
    host = {
      isStopped: () => false,
      threadIdForSession: () => 't1',
      getThread: () => thread as unknown as Thread,
      getLive: () => undefined,
      viewsOf: () => [7, 9],
      onViewerCommand: (viewId, command) => commands.push({ viewId, command }),
      hasViewerDraft: () => true,
      expectViewerReplies: (viewIds) => replies.expect(viewIds),
      setViewerState: (_threadId, uri) => {
        memory.push(uri)
      },
      webTabs: {
        list: () => [],
        read: async () => ({ ok: false, reason: 'closed' }),
        openAgentLocalHtml: async (input) => {
          asked.push(input)
          const decision = await decideAgentLocalHtml(
            { ...deps, written: (threadId, path) => (threadId === 't1' && path === join(cwd, 'page.html') ? fingerprintOfFile(path) : null) },
            input
          )
          return decision.ok ? { ok: true, url: PAGE_URL } : decision
        },
        localPageUrl: () => PAGE_URL
      },
      fs: fsAccess
    }
  })

  const call = (kind: string, payload: Record<string, unknown>): Promise<unknown> =>
    new GatewayRequests(host as GatewayRequestHost).handle({ sessionId: 's1', kind, payload } as never)
  const uris = (): (string | null)[] => commands.flatMap(({ command }) => (command.kind === 'open' ? [command.uri] : []))

  it('sends the page main issued to the windows of the conversation, tells the AI, and remembers the file', async () => {
    const path = join(cwd, 'page.html')
    expect(await call('openFile', { path: 'page.html' })).toEqual({ opened: true, path, windows: 2, note: LOCAL_PAGE_NOTE })
    // No reply is asked of a window with a draft: a Web tab leaves the draft alone.
    expect(commands).toEqual([7, 9].map((viewId) => ({ viewId, command: { kind: 'open', threadId: 't1', uri: PAGE_URL, highlight: null } })))
    // TODO 1580: then the page, for a tab already in front (the manager keeps it only if it is open in the conversation's row).
    expect(memory).toEqual([pathToUri(path), PAGE_URL])
  })

  it('a file the AI did not write, a place in the file, and a window-less conversation stay in Preview with the result as before', async () => {
    host.hasViewerDraft = () => false
    expect(await call('openFile', { path: 'sub/deep.htm' })).toEqual({ opened: true, path: join(cwd, 'sub', 'deep.htm'), windows: 2 })
    for (const extra of [{ line: 3 }, { page: 1 }, { highlight: 'ran' }]) {
      expect(await call('openFile', { path: 'page.html', ...extra })).toEqual({ opened: true, path: join(cwd, 'page.html'), windows: 2 })
    }
    expect(uris().every((uri) => uri?.startsWith('file://'))).toBe(true)
    host.viewsOf = () => []
    asked = []
    await call('openFile', { path: 'page.html' })
    expect(asked).toEqual([])
  })

  it('hands over only the file, the conversation, its real folder and whether a place was named, never what the call asks for', async () => {
    const path = join(cwd, 'page.html')
    await call('openFile', { path, web: true, strict: false, localPage: true, url: PAGE_URL, agentPages: {} })
    expect(asked).toEqual([{ uri: pathToUri(path), threadId: 't1', cwd, positioned: false }])
    // It moved into a worktree: the original folder is no longer the one it runs in.
    thread['worktreeUri'] = pathToUri(outside)
    host.hasViewerDraft = () => false
    commands = []
    await call('openFile', { path })
    expect(asked.at(-1)?.cwd).toBe(outside)
    expect(uris()).toEqual([pathToUri(path), pathToUri(path)])
  })

  it('openUrl, openDiff and closeFile never ask for a local page, and openUrl refuses its URL and a file URL', async () => {
    for (const url of [PAGE_URL, pathToUri(join(cwd, 'page.html'))]) expect(await call('openUrl', { url })).toMatchObject({ opened: false })
    await call('openDiff', { path: 'page.html', base: 'plain.html' })
    await call('closeFile', {})
    expect(await call('openFile', { path: PAGE_URL })).toMatchObject({ opened: false })
    expect(asked).toEqual([])
    expect(uris()).toEqual([])
  })

  it('closeFile of the remembered file names its local page, so the page on screen closes too', async () => {
    thread['lastViewerUri'] = pathToUri(join(cwd, 'page.html'))
    expect(await call('closeFile', {})).toMatchObject({ closed: true })
    expect(commands[0]?.command).toEqual({ kind: 'close', threadId: 't1', uri: thread['lastViewerUri'], pageUrl: PAGE_URL })
  })

  it('no IPC handler or renderer code reaches the entry (source check)', () => {
    const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
    for (const file of ['src/preload/index.ts', 'src/shared/ipc.ts', 'src/main/ipc/handlers.ts', 'src/renderer/src/webStore.ts', 'src/renderer/src/viewerMemory.ts']) {
      expect(read(file), file).not.toContain('openAgentLocalHtml')
    }
    // `index.ts` cannot run in a test: the two sides of the authority are named there.
    const index = read('src/main/index.ts')
    expect(index).toContain("sessions === null ? 'gone' : sessions.agentPageBlock(threadId)")
    expect(index).toContain('sessions?.writtenHtmlFingerprint(threadId, realPath) ?? null')
    expect(index).toContain('webViews?.openAgentLocalHtml(request)')
    expect(index).toContain('webViews?.localPageUrl(threadId, fileUri)')
    expect(index).toContain('webViews?.localPageOf(threadId, url)')
    const register = read('src/main/web/register.ts')
    const handlers = register.split('ipcMain.handle(').slice(1).map((part) => part.slice(0, part.indexOf('\n  })')))
    expect(handlers.some((body) => body.includes('openAgentLocalHtml') || body.includes('decideAgentLocalHtml'))).toBe(false)
  })
})

describe('the renderer and the tab row', () => {
  const state = { activeThreadId: 't1', selectedUri: 'file:///a.md', dirty: true }

  it('obeys an open of a local page even with a draft, and closes the page of the file it was told to close', () => {
    expect(planViewerCommand({ kind: 'open', threadId: 't1', uri: PAGE_URL, highlight: null }, state)).toMatchObject({ kind: 'select', uri: PAGE_URL })
    expect(planViewerCommand({ kind: 'open', threadId: 't2', uri: PAGE_URL, highlight: null }, state)).toEqual({ kind: 'ignore' })
    const shown = { activeThreadId: 't1', selectedUri: PAGE_URL, dirty: false }
    const close = { kind: 'close', threadId: 't1', uri: 'file:///page.html' } as const
    expect(planViewerCommand({ ...close, pageUrl: PAGE_URL }, shown)).toMatchObject({ kind: 'select', uri: null })
    expect(planViewerCommand(close, shown)).toEqual({ kind: 'keep' })
  })

  it('two windows showing the conversation share one tab of the page; another page gets its own', () => {
    const rows = new WebTabRows()
    const windows = [7, 9].map(() => new WebTabs({ rows, onChange: () => undefined }))
    for (const tabs of windows) tabs.setThread('t1')
    const tickets = new AgentOpenTickets(() => 'k')
    windows.forEach((tabs, index) => openTabWithTicket(tabs, tickets, index, PAGE_URL, undefined))
    expect(rows.tabs('t1').map((tab) => tab.url)).toEqual([PAGE_URL])
    expect(windows[1]?.current.activeId).toBe(rows.tabs('t1')[0]?.id)
    openTabWithTicket(windows[0] as WebTabs, tickets, 7, `aios-local://${'b'.repeat(32)}/page.html`, undefined)
    expect(rows.tabs('t1')).toHaveLength(2)
    expect(rows.tabs('t1').every((tab) => tab.opener === undefined)).toBe(true)
  })

  it('the button and each conversation\'s AI get their own token of a file, and reopening one takes the name it was opened by this time', () => {
    let serial = 0
    const grants = new LocalHtmlGrants({ newToken: () => String((serial += 1)).padStart(32, '0'), servesFolder: () => true })
    const person = grants.issue('/w/page.html', 'file:///w/page.html')
    const ai = grants.issue('/w/page.html', 'file:///w/page.html', 't1')
    const other = grants.issue('/w/page.html', 'file:///w/page.html', 't2')
    expect(new Set([person.token, ai.token, other.token]).size).toBe(3)
    expect([person.agentThread, ai.agentThread, other.agentThread]).toEqual([null, 't1', 't2'])
    const again = grants.issue('/w/page.html', 'file:///link.html', 't1')
    expect(again).toEqual({ ...ai, fileUri: 'file:///link.html' })
    expect(grants.get(ai.token)?.fileUri).toBe('file:///link.html')
    // The button's path: the same token and URL, no mark, and the other side's grant is not touched.
    expect(grants.issue('/w/page.html', 'file:///link2.html')).toEqual({ ...person, fileUri: 'file:///link2.html' })
    expect(grants.get(ai.token)?.fileUri).toBe('file:///link.html')
  })
})
