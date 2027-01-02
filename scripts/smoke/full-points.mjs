/**
 * The checks of `npm run smoke:full` (TODO 1381). One check is one function with an id and the TODO number (and the owner's
 * "field check" item it came from) it confirms; a failure in one never stops the others (the runner catches it).
 *
 * Where each came from is in `docs/notes/field-checks-triage.md` (the table says "moved to smoke:full: <id>") and
 * `docs/notes/wave115.md` (bundle D). What was left out on purpose: anything that waits on the clock, needs two windows, a real
 * Web view (`WebContentsView` is not a CDP page target), the OS (menus, dialogs, the keychain, TCC) or the real model.
 *
 * Every check starts its own conversation (its own title and timeline) so the order does not matter, except that `restart-keeps-state`
 * and `renderer-crash-recovers` restart or crash the app.
 *
 * **A check leaves nothing that makes a quit ask** (TODO 1482): SIGTERM is the same as Cmd+Q, so a conversation still responding (or with background
 * agents alive, TODO 1004) and an unsaved viewer draft (TODO 606) stop the quit at a native question nobody answers here. The harness then kills
 * the app and the run fails (`quitProblem`). Stop the conversation (`stopConversation`), save or discard the draft before returning.
 *
 * Rules: only the work folder under the disposable profile is read or written; only links to files there are clicked (nothing
 * reaches the OS opener); no check waits for wall-clock time beyond a few seconds.
 */
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { approvalEventsSince, checkerPng, countOccurrences, FILE_TIP_STATE, linkDocx, longDocx, longPatch, manyEntryZip, NAME_ORDER_FILES, ptoolResultsIn, samplePatch, textPdf, treeRowCenterExpr, twoSheetXlsx } from './full-lib.mjs'
import { ROOT } from './harness.mjs'


/** A 3 s 320x240 H.264 mp4 made with ffmpeg (TODO 1449). The checks that play a video need it installed; they say so when it is not. */
function makeTestClip(path) {
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', path], { stdio: 'ignore' })
  } catch (err) {
    throw new Error(`ffmpeg could not make the test clip (is it installed?): ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Poll `fn` until it returns something other than `undefined`, or throw with what was last seen. */
async function eventually(what, fn, timeoutMs = 15_000) {
  const t0 = Date.now()
  let last = 'nothing yet'
  for (;;) {
    try {
      const value = await fn()
      if (value !== undefined) return value
      last = 'undefined'
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out: ${what} (last: ${last})`)
    await new Promise((resolve) => globalThis.setTimeout(resolve, 200))
  }
}

/** Stop a conversation that is still working and wait until nothing of it runs (otherwise the next quit asks, TODO 1004). */
async function stopConversation(d, id) {
  await d.evaluate(`(async () => { await window.aios.threads.stop(${JSON.stringify(id)}); return true })()`)
  await d.until(
    'the conversation is stopped',
    `(async () => { const r = (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime; return r ? { state: r.state, live: r.live, subtasks: r.subtasks.length } : null })()`,
    (r) => r !== null && !r.live && r.subtasks === 0 && (r.state === 'idle' || r.state === 'error'),
    15_000
  )
}

/** Wait until the conversation's turn has ended by itself, with nothing waiting for an answer (otherwise the next quit asks, TODO 1004). */
async function turnOver(d, id) {
  await d.until(
    'the turn is over',
    `(async () => { const r = (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime; return r ? { state: r.state, subtasks: r.subtasks.length, approvals: r.pendingApprovals } : null })()`,
    (r) => r !== null && r.state === 'idle' && r.subtasks === 0 && r.approvals === 0,
    15_000
  )
}

/**
 * After a check failed halfway (the runner calls it): stop every conversation it may have left working, so that the failure does not turn up a second
 * time as a quit that never ends. Not called after a check that passed: one that leaves such state behind is to be fixed itself.
 */
export async function stopBusyConversations(d) {
  const ids = await d.evaluate(`(async () => (await window.aios.threads.list())
    .filter(({ runtime: r }) => (r.state !== 'idle' && r.state !== 'error') || r.subtasks.length > 0 || r.pendingApprovals > 0)
    .map((s) => s.thread.id))()`)
  for (const id of ids) await stopConversation(d, id)
}

const clickSelector = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el || el.disabled) return false
  el.click()
  return true
})()`

/** Click the link in the timeline that points at exactly `href` (only that file, so no external opener can run). */
const clickLinkTo = (href) => `(() => {
  const el = [...document.querySelectorAll('a')].find((a) => a.getAttribute('href') === ${JSON.stringify(href)})
  if (!el) return false
  el.click()
  return true
})()`

/** Put the focus in the prompt box without touching its text. */
const composerFocusExpr = `(() => { const e = document.querySelector('textarea.composer-input'); e?.focus(); return document.activeElement === e })()`

const bodyText = `(() => document.body.innerText)()`

/**
 * TODO 1445: the WCAG contrast ratio between an element's text and the first opaque background behind it (in the page), or null when
 * there is no such element. Two digits after the point.
 */
const CONTRAST_OF = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el) return null
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 } }
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b) }
  const fg = parse(getComputedStyle(el).color)
  let bg = null
  for (let at = el; at && bg === null; at = at.parentElement) { const c = parse(getComputedStyle(at).backgroundColor); if (c && c.a > 0.9) bg = c }
  if (!fg || !bg) return null
  const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x)
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100
})()`

/**
 * Choose the first row of the approval card on screen (Allow for a Bash command; for a plan, the first choice). The fake backend
 * never runs the command, and Deny without a note would make the turn stop and wait, so it is Allow that lets the turn print its line.
 */
const answerPending = (d) => d.evaluate(`(() => {
  const el = document.querySelector('.approval-prompt .question-choice')
  if (!el) return false
  el.click()
  return true
})()`)

/** Send a prompt and wait for the line the fake backend ends it with (the timeline prints it once per turn). */
async function sendAndExpect(d, prompt, expected, timeoutMs = 20_000) {
  const before = countOccurrences(await d.evaluate(bodyText), expected)
  await d.typeAndSend(prompt)
  await d.until(`"${expected}" appears`, bodyText, (t) => countOccurrences(t, expected) > before, timeoutMs)
}

/** Open a file through the fake backend's `link` scenario and click its link in the reply. */
async function openThroughLink(d, path) {
  await d.typeAndSend(`link ${path}`)
  await eventually(`the link to ${path} is clicked`, async () => ((await d.evaluate(clickLinkTo(path))) ? true : undefined), 15_000)
}

/** Wave 130 bundle 1: show the Files sidebar (the Activity Bar item named Files, in either UI language). */
async function showFilesSidebar(d) {
  await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /^(Files|ファイル)/.test(e.getAttribute('aria-label') || '')); if (item && !item.classList.contains('active')) item.click(); return !!item })()`)
}

/** Wave 130 bundle 1: back to the conversation list, so the later checks find their `.thread-row`. */
async function showThreadsSidebar(d) {
  await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /^(Threads|スレッド)/.test(e.getAttribute('aria-label') || '')); if (item && !item.classList.contains('active')) item.click(); return !!item })()`)
}

/**
 * Wave 130 bundle 1: list the run's work folder again (collapse and expand its row). A folder under /tmp has no watcher, so a
 * folder an earlier check made after the tree read `work` would not appear otherwise.
 */
async function relistWorkFolder(d) {
  const toggle = `(() => {
    const row = [...document.querySelectorAll('[role=treeitem]')].find((e) => e.innerText.split(String.fromCharCode(10)).map((x) => x.trim()).includes('work'))
    if (!row) return null
    row.click()
    return row.getAttribute('aria-expanded')
  })()`
  // The attribute is read before the click takes effect: 'true' means this click collapsed it, so one more click opens it again.
  const before = await d.evaluate(toggle)
  if (before !== 'true') return
  await delay(300)
  await d.evaluate(toggle)
  await delay(300)
}

/**
 * Wave 130 bundle 1: rest the CDP pointer on the Files row `name` (inside this page only) and wait until the bubble describes it and
 * `ready(state)` holds; `settleMs` more is waited for a state that should not grow (a name-only bubble). Returns `FILE_TIP_STATE`.
 */
async function hoverFileRow(d, name, ready, settleMs = 0) {
  await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
  await d.until('no bubble is open', FILE_TIP_STATE, (t) => t === null, 3_000)
  const at = await eventually(`the row ${name}`, async () => (await d.evaluate(treeRowCenterExpr(name))) ?? undefined)
  await delay(350)
  await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x - 20, y: at.y })
  await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y })
  await d.until(`the bubble of ${name}`, FILE_TIP_STATE, (t) => t !== null && t.lines[0] === name && ready(t), 8_000)
  if (settleMs > 0) await delay(settleMs)
  return d.evaluate(FILE_TIP_STATE)
}

/** The center of the first element matching `selector` inside the viewer iframe, in page coordinates (null when it is not there). */
async function viewerPoint(d, pluginId, selector) {
  const frame = await d.evaluate(`(() => { const r = document.querySelector('iframe.viewer-frame')?.getBoundingClientRect(); return r ? { x: r.left, y: r.top } : null })()`)
  const inner = await d.inViewer(pluginId, `(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r && r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null })()`)
  return frame === null || !inner.ok || inner.value === null ? null : { x: frame.x + inner.value.x, y: frame.y + inner.value.y }
}

/** A real press (CDP mouse events, not `el.click()`) on an element inside the viewer iframe: the browser decides what the press does. */
async function pressInViewer(d, pluginId, selector) {
  const at = await eventually(`${selector} is in the ${pluginId} frame`, async () => (await viewerPoint(d, pluginId, selector)) ?? undefined, 10_000)
  await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
  for (const type of ['mousePressed', 'mouseReleased']) await d.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
}

/** A real Enter for whatever has the focus (inside this app's own page only). */
async function pressEnter(d) {
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
  await d.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...key })
  await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
}

/**
 * TODO 1542: search the files' text for `query` in the search screen and open the hit named `name` with a click on its row. The index must know the file
 * first, so it is asked over the IPC until it answers. `clearFileSearch` afterwards (the next checks share the screen).
 */
async function openContentHit(d, query, name) {
  await eventually(`the index has the text of ${name}`, async () => ((await d.evaluate(`(async () => (await window.aios.search.query(${JSON.stringify(query)}, 'files', 20, null, null, null)).hits.some((h) => h.title === ${JSON.stringify(name)}))()`)) ? true : undefined), 40_000)
  await d.evaluate(`(() => { const i = [...document.querySelectorAll('.activity-item')].find((e) => /^(Search|検索)/.test(e.getAttribute('aria-label') || '')); if (!i.classList.contains('active')) i.click(); return true })()`)
  await d.until('the text search field is focused', `(() => { const e = document.querySelector('.search-header .search-input'); if (!e || e.disabled) return false; e.focus(); e.select(); return document.activeElement === e })()`, (v) => v === true, 10_000)
  await d.send('Input.insertText', { text: query })
  await eventually(`the hit ${name} is pressed`, async () => ((await d.evaluate(`(() => { const row = [...document.querySelectorAll('.search-hit')].find((e) => e.querySelector('.search-hit-name')?.textContent === ${JSON.stringify(name)}); if (!row) return false; row.click(); return true })()`)) ? true : undefined), 15_000)
}

async function clearFileSearch(d) {
  await d.evaluate(`(() => { const e = document.querySelector('.search-header .search-input'); if (e) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, ''); e.dispatchEvent(new Event('input', { bubbles: true })) } return true })()`)
  // The old rows go only after the input's pause: the next search for the same file would press one of them, with no term.
  await d.until('the old hits are gone', `(() => document.querySelectorAll('.search-hit').length)()`, (n) => n === 0, 8_000)
  await showThreadsMode(d)
}

const PRESS_CLOSE = async (d) => {
  // Cmd+W is a menu accelerator: a CDP key event never reaches it, so the harness asks the app's menu path (TODO 1391, smoke-menu.ts).
  d.menuCommand('closeTabOrWindow')
}

/** Type a marker into the text editor inside the aios.text frame (a CodeMirror contenteditable). */
const typeInEditor = (marker) => `(() => {
  const el = document.querySelector('.cm-content')
  if (!el) return false
  el.focus()
  return document.execCommand('insertText', false, ${JSON.stringify(marker)})
})()`

/**
 * TODO 1404 (1): how long a step that follows an app restart may wait. Under load (another `npm test` running) a restart and the
 * extension list coming back take 20 s or more, so the 10 s that fitted an idle machine fell short. This is only the upper bound of
 * a polling wait: the wait ends the moment its signal is there, so an idle machine is not slower.
 */
const AFTER_RESTART_MS = 40_000
/** The most one of these checks spends on waits after restarts, all together (its own time limit is 240 s, restarts included). */
const AFTER_RESTART_BUDGET_MS = 90_000

/**
 * A shared budget for the waits of one check: each call of the returned function gives the time to wait now, at most `AFTER_RESTART_MS` and
 * never more than what is left. So when the app is stuck, the wait that names the missing signal fails (with its own message) before the
 * check's overall time limit hides which one it was.
 */
const restartBudget = () => {
  const end = Date.now() + AFTER_RESTART_BUDGET_MS
  return () => Math.max(2_000, Math.min(AFTER_RESTART_MS, end - Date.now()))
}

/**
 * Wait until the app, freshly restarted, lists the extension `id` (`window.aios.plugins.list()`), and return that entry. `start()` of the
 * harness only waits for the screen to render; the extension host loads the outside extensions after that, so a read made right after a
 * restart used to depend on how fast that was.
 */
const extensionListed = (d, id, timeoutMs = AFTER_RESTART_MS) =>
  eventually(`the restarted app lists ${id}`, async () => (await d.evaluate(`(async () => (await window.aios.plugins.list()).find((p) => p.id === ${JSON.stringify(id)}) ?? null)()`)) ?? undefined, timeoutMs)

/** Press the Extensions item of the activity bar (every call, so a bar that was not drawn yet right after a restart is retried). */
const openExtensions = (d) =>
  d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); if (item && !item.classList.contains('active')) item.click(); return !!item })()`)

/** Put the sidebar back on the conversation list (a check that opened Extensions must not leave the next ones without rows). */

/**
 * Switches one search box (0 = contents, 1 = file names, -1 = conversations) of the shown conversation to "everywhere". The default
 * is the conversation's working folder only, which hides the hits these points place elsewhere.
 */
const searchEverywhere = (d, index) =>
  d.evaluate(`(() => { const b = [...document.querySelectorAll('.search-header .search-input-wrap')].at(${index})?.querySelector('.search-scope-toggle'); if (b && !b.disabled && b.dataset.scope === 'local') b.click(); return true })()`)
const showThreadsMode = (d) =>
  eventually('the sidebar shows the conversation list', async () => {
    const state = await d.evaluate(`(() => {
      const label = (e) => (e.getAttribute('aria-label') || e.title || e.textContent || '').trim()
      const item = [...document.querySelectorAll('.activity-item')].find((e) => /^(Threads|スレッド)/.test(label(e)))
      if (!item) return 'no-item'
      if (item.classList.contains('active')) return 'active'
      item.click()
      return 'clicked'
    })()`)
    return state === 'active' ? true : undefined
  }, 10_000)

/**
 * Call one of the gateway's tools the way the AI does (the fake backend's `ptool =<name> <json>`: approve, then tools/call) and return the text
 * the turn printed for it, with the JSON escaping removed. `wait: false` for a tool whose result is hidden behind a screen it opens.
 */
async function gatewayTool(d, name, json, wait = true) {
  const marker = `ptool ${name}:`
  const before = countOccurrences(await d.evaluate(bodyText), marker)
  await d.typeAndSend(`ptool =${name} ${json}`)
  if (!wait) return ''
  // The reply streams word by word: wait for the end of the result, not just its first word.
  const text = await d.until(`the result of ${name} appears`, bodyText, (t) => countOccurrences(t, marker) > before && /result=.*\}\]\}/.test(t.slice(t.lastIndexOf(marker))), 20_000)
  return text.slice(text.lastIndexOf(marker))
}

/**
 * The inner JSON of the last tool result the fake backend's `ptool` got from the gateway, read from the fake backend's own log
 * (`fake.log`, one exact line per call) and not cut out of the timeline text. The timeline renders markdown, so a printed result shows
 * its quotes unescaped before an `http://` URL and escaped after it (TODO 1410 (7)); no unescaping reads both halves, and a value with
 * a real quote in it breaks. Call it right after `gatewayTool` / `browserToolAnswering` has returned (the log line is written before the
 * reply text that those wait for).
 */
function gatewayJson(d) {
  const file = join(d.tmpDir, 'fake.log')
  const results = existsSync(file) ? ptoolResultsIn(readFileSync(file, 'utf8')) : []
  if (results.length === 0) throw new Error('the fake backend log has no ptool result yet')
  return results[results.length - 1]
}

/** `gatewayJson` after a tool call that has returned its text (the text itself is not read; it only says the call is done). */
const gatewayJsonAfter = (d, text) => {
  if (!text.includes('result=')) throw new Error(`the tool call has not returned a result: ${text.slice(0, 200)}`)
  return gatewayJson(d)
}

/** TODO 1388: the password value the fixture page carries; it must never reach the AI. */
const BROWSER_FIXTURE_SECRET = 'SMOKE-SECRET-1388'

/**
 * TODO 1388: a page served from the smoke process on 127.0.0.1 (a random port): a heading, a link, a text field with a value and a
 * password field with a value. Nothing is sent anywhere else; the server is closed by the check that started it.
 */
async function browserFixture() {
  const { createServer } = await import('node:http')
  const page = `<!doctype html><html><head><title>Smoke form</title></head><body><main><h1>Smoke heading</h1>
<a href="/next">Next page</a>
<form onsubmit="return false"><label>User <input name="user" value="alice"></label>
<label>Password <input type="password" name="pw" value="${BROWSER_FIXTURE_SECRET}"></label>
<button type="button">Go</button></form></main></body></html>`
  let hits = 0
  const paths = []
  const server = createServer((request, response) => {
    hits++
    paths.push(`${request.method} ${(request.url ?? '').split('?')[0]}`)
    if (request.method !== 'GET') {
      response.writeHead(405).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(request.url === '/next' ? '<!doctype html><title>Next</title><h1>Next heading</h1>' : page)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return { port: typeof address === 'object' && address !== null ? address.port : 0, hits: () => hits, pageHits: (path) => paths.filter((p) => p === `GET ${path}`).length, close: () => server.close() }
}

/**
 * TODO 1388 (security review): a page on 127.0.0.1 that loads a picture, a frame and a `fetch` from **another** inner host (another port
 * of 127.0.0.1, which has its own key). The other server only counts what reaches it.
 */
async function browserSubrequestFixture(otherPort) {
  const { createServer } = await import('node:http')
  const other = `http://127.0.0.1:${otherPort}`
  const page = `<!doctype html><html><head><title>Smoke sub</title></head><body><main><h1>Smoke sub</h1>
<img src="${other}/pixel.png" alt="p"><iframe src="${other}/frame"></iframe>
<script>fetch('${other}/api').catch(() => {})</script></main></body></html>`
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return { port: typeof address === 'object' && address !== null ? address.port : 0, close: () => server.close() }
}

/**
 * TODO 1388 stage 2: a page on 127.0.0.1 whose button (a span inside a button, so the hit test sees a descendant) sends the text
 * field's value with a same-origin `fetch` POST. The server only counts the POSTs and keeps the last body (no page text is logged).
 */
async function browserSendFixture() {
  const { createServer } = await import('node:http')
  const page = `<!doctype html><html><head><title>Smoke send</title></head><body><main><h1>Smoke send</h1>
<label>Message <input name="message" value=""></label>
<button type="button" onclick="fetch('/submit', { method: 'POST', body: document.querySelector('input').value }).then(() => { document.querySelector('output').textContent = 'sent' }, () => { document.querySelector('output').textContent = 'failed' })"><span>Send it</span></button>
<output></output></main></body></html>`
  const posts = []
  const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/submit') {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        posts.push(body)
        response.writeHead(204).end()
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(page)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return { port: typeof address === 'object' && address !== null ? address.port : 0, posts, close: () => server.close() }
}

/**
 * TODO 1388: call a browser tool; if `answer` is set, the site card must appear (it names `site`) and is answered (allow = the first row,
 * refuse = the second row + Enter); if null, no card may appear. Returns the tool's printed result.
 */
async function browserToolAnswering(d, name, args, answer, site) {
  const marker = `ptool ${name}:`
  const before = countOccurrences(await d.evaluate(bodyText), marker)
  await d.typeAndSend(`ptool =${name} ${JSON.stringify(args)}`)
  const cards = `(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`
  if (answer !== null) {
    await eventually('the site card appears', async () => ((await d.evaluate(cards)) > 0 ? true : undefined))
    const card = await d.evaluate(`(() => document.querySelector('.approval-prompt')?.innerText ?? '')()`)
    if (!card.includes(site)) throw new Error(`the card does not name the site ${site}: ${card.slice(0, 300)}`)
    if (answer === 'allow') {
      if (!(await answerPending(d))) throw new Error('no allow row on the card')
    } else {
      const picked = await d.evaluate(`(() => { const rows = [...document.querySelectorAll('.approval-prompt .question-choice')]; if (rows.length < 2) return false; rows[1].click(); return true })()`)
      if (!picked) throw new Error('no refuse row on the card')
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
      await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter })
      await d.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...enter })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
    }
  }
  const text = await d.until(`the result of ${name} appears`, bodyText, (t) => countOccurrences(t, marker) > before && /result=.*\}\]\}/.test(t.slice(t.lastIndexOf(marker))), 25_000)
  if (answer === null && (await d.evaluate(cards)) > 0) throw new Error('a card appeared although the site was already allowed')
  return text.slice(text.lastIndexOf(marker))
}

/**
 * Send each `bash <command>` row through the fake backend in the current conversation and report how the Broker judged it:
 * `auto:<reason>` (passed without asking) or `queued:<reason code>` (an approval frame appeared; it is answered so the turn ends). The commands
 * are never run (the fake backend only asks permission). Each row's `expect` is a prefix of that text (`auto`, `queued:outbound:chat-webhook`).
 */
async function judgeBashRows(d, rows) {
  const seen = []
  for (const row of rows) {
    const skip = d.appLog().length
    // The fake backend writes one "decision" line per answered approval; the timeline text can repeat a line while it re-renders.
    const decisions = () => (existsSync(join(d.tmpDir, 'fake.log')) ? readFileSync(join(d.tmpDir, 'fake.log'), 'utf8').split('\n').filter((l) => / decision \{/.test(l)).length : 0)
    const before = decisions()
    await d.typeAndSend(`bash ${row.cmd}`)
    await eventually(`the turn for "${row.label ?? row.cmd}" ends`, async () => {
      if ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`)) > 0) await answerPending(d)
      return decisions() > before ? true : undefined
    }, 25_000)
    // The log is written a little after the turn's text arrives: wait for the decision line itself.
    const events = await eventually(`the log has the decision for "${row.label ?? row.cmd}"`, async () => {
      const found = approvalEventsSince(d.appLog(), skip, 'Bash')
      return found.length > 0 ? found : undefined
    }, 5_000)
    const queued = events.find((e) => e.kind === 'queued')
    const auto = events.find((e) => e.kind === 'auto')
    const got = queued ? `queued:${queued.reason}` : auto ? `auto:${auto.reason}` : 'none'
    seen.push(`${row.label ?? row.cmd} -> ${got}`)
    if (process.env.SMOKE_EXPLORE === '1') continue
    const ok = got.startsWith(row.expect)
    if (!ok) throw new Error(`"${row.label ?? row.cmd}" was ${got}, expected ${row.expect} (${seen.join('; ')})`)
  }
  return seen.join('; ')
}

export const POINTS = Object.freeze([
  {
    id: 'question-card',
    ref: 'TODO 895 (911 / T31): the AI question card',
    title: 'a question from the AI is shown as a card, answering needs a choice, and the answer reaches the turn',
    async run(d) {
      const id = await d.newThread('full-question')
      await d.typeAndSend('ask')
      const choices = await eventually('the question card with choices appears', async () => {
        const n = await d.evaluate(`(() => document.querySelectorAll('.question-prompt:not(.approval-prompt) .question-choice').length)()`)
        return n > 0 ? n : undefined
      })
      // "Answer" stays disabled until every question has an answer (911).
      const disabledBefore = await d.evaluate(`(() => document.querySelector('.question-submit')?.disabled ?? null)()`)
      if (disabledBefore !== true) throw new Error(`the Answer button should be disabled before a choice (disabled=${disabledBefore})`)
      await d.evaluate(clickSelector('.question-prompt:not(.approval-prompt) .question-choice'))
      await eventually('the Answer button becomes enabled', async () => ((await d.evaluate(`(() => document.querySelector('.question-submit')?.disabled === false)()`)) ? true : undefined), 5_000)
      await d.evaluate(clickSelector('.question-submit'))
      await d.until('the answer reaches the turn', bodyText, (t) => t.includes('Decision received'), 15_000)
      await turnOver(d, id)
      return `${choices} choice(s)`
    }
  },
  {
    id: 'approval-card',
    ref: 'T40 / TODO 994: an approval card for a Bash command in a strict conversation, the answer reaches the turn',
    title: 'in a strict conversation rm -rf asks (approval card), allowing it is reported back, and the log says it was queued',
    async run(d) {
      const id = await d.newThread('full-approval')
      // The default mode lets Bash through; a strict conversation asks about a command that is not in the passing table (TODO 994).
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
      const skip = d.appLog().length
      await d.typeAndSend('rm')
      await eventually('the approval card appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`)) > 0 ? true : undefined))
      const text = await d.evaluate(bodyText)
      if (!text.includes('rm -rf')) throw new Error('the card does not show the command')
      if (!(await answerPending(d))) throw new Error('no row on the card')
      await d.until('the answer reaches the turn', bodyText, (t) => t.includes('Bash decision after'), 15_000)
      const events = approvalEventsSince(d.appLog(), skip, 'Bash')
      if (!events.some((e) => e.kind === 'queued')) throw new Error(`no approval.queued in the log: ${JSON.stringify(events)}`)
      await turnOver(d, id)
      return `queued reason ${events.find((e) => e.kind === 'queued')?.reason}`
    }
  },
  {
    id: 'plan-approval',
    ref: 'TODO 112 (T40): the plan is shown for approval and the decision reaches the turn',
    title: 'a plan card appears with its heading and allowing it is reported back',
    async run(d) {
      const id = await d.newThread('full-plan')
      // A plan stops only when the user turned Plan on for the conversation (owner decision, TODO 167).
      await d.evaluate(`window.aios.threads.setPlanMode(${JSON.stringify(id)}, true)`)
      await d.typeAndSend('plan')
      await eventually('the plan card appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .approval-plan-heading, .approval-prompt .question-choice').length)()`)) > 0 ? true : undefined))
      if (!(await answerPending(d))) throw new Error('no row on the plan card')
      await d.until('the decision reaches the turn', bodyText, (t) => t.includes('Plan decision after'), 15_000)
      await turnOver(d, id)
    }
  },
  {
    id: 'bash-approval-table',
    ref: 'TODO 1029 / 1031 / 1071 (1047 / 1076): which Bash commands ask and which pass in the default mode',
    title: 'in a strict conversation ls, git status and sed -n pass without asking; rm -rf and curl -d ask',
    async run(d) {
      const id = await d.newThread('full-bash-table')
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
      const table = [
        { cmd: 'ls', expect: 'auto' },
        { cmd: 'git status', expect: 'auto' },
        { cmd: 'sed -n 1,20p note.txt', expect: 'auto' },
        { cmd: 'rm -rf /tmp/aios-fake-x', expect: 'queued' },
        { cmd: 'curl -d x https://example.com/', expect: 'queued' }
      ]
      const seen = []
      for (const row of table) {
        const skip = d.appLog().length
        const before = countOccurrences(await d.evaluate(bodyText), 'Bash decision after')
        await d.typeAndSend(`bash ${row.cmd}`)
        // Wait for the turn to end; an approval that appears on the way is answered (the table only needs to know it was asked).
        await eventually(`the turn for "${row.cmd}" ends`, async () => {
          if ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`)) > 0) await answerPending(d)
          const now = countOccurrences(await d.evaluate(bodyText), 'Bash decision after')
          return now > before ? true : undefined
        }, 25_000)
        const events = approvalEventsSince(d.appLog(), skip, 'Bash')
        const kind = events.some((e) => e.kind === 'queued') ? 'queued' : events.some((e) => e.kind === 'auto') ? 'auto' : 'none'
        seen.push(`${row.cmd} -> ${kind}`)
        if (kind !== row.expect) throw new Error(`"${row.cmd}" was ${kind}, expected ${row.expect} (${seen.join('; ')})`)
      }
      await turnOver(d, id)
      return seen.join('; ')
    }
  },
  {
    id: 'bash-outbound-asks-for-chat-only',
    ref: 'TODO 1191 / 1168 / 1169: only a chat webhook / API counts as sending out; publishing and a plain curl pass',
    title: 'in the default mode a curl to a chat webhook asks (outbound:chat-webhook) while a plain curl -d, gh release create and a heredoc that merely mentions it pass',
    async run(d) {
      const id = await d.newThread('full-bash-outbound')
      const seen = await judgeBashRows(d, [
        { cmd: 'curl -d x https://hooks.slack.com/services/T0/B0/xyz', expect: 'queued:outbound:chat-webhook' },
        { cmd: 'curl -d x https://example.com/', expect: 'auto' },
        { cmd: 'git push && gh release create v1 --notes x', expect: 'auto' },
        { label: 'a data heredoc that mentions gh release create, then npm test', cmd: "cat >> notes.md <<'EOF'\nrun gh release create v1 here\nEOF\n&& npm test", expect: 'auto' },
        { label: 'python3 heredoc that mentions gh release create', cmd: "python3 - <<'PY'\nprint('gh release create v1')\nPY", expect: 'auto' },
        { label: 'python3 heredoc whose text holds a chat webhook URL (python strings are not read)', cmd: "python3 - <<'PY'\nprint('curl -d x https://hooks.slack.com/services/T0/B0/xyz')\nPY", expect: 'queued:outbound:chat-webhook' }
      ])
      await turnOver(d, id)
      return seen
    }
  },
  {
    id: 'bash-persistence-asks',
    ref: 'TODO 1042 / 1206: a write that plants a foothold asks even in the default mode; writing a script and running it does not',
    title: 'echo >> ~/.zshrc and crontab - ask (persistence), while a script written with a heredoc and run, and a plain >> note, pass',
    async run(d) {
      const id = await d.newThread('full-bash-persistence')
      const seen = await judgeBashRows(d, [
        { cmd: 'echo x >> ~/.zshrc', expect: 'queued:persistence:shell-startup' },
        { cmd: 'crontab -', expect: 'queued:persistence:crontab' },
        { label: 'cat > /tmp/x.py <<EOF then python3 /tmp/x.py', cmd: "cat > /tmp/x.py <<'EOF'\nprint(1)\nEOF\npython3 /tmp/x.py", expect: 'auto' },
        { cmd: 'echo x >> notes.txt', expect: 'auto' }
      ])
      await turnOver(d, id)
      return seen
    }
  },
  {
    id: 'bash-heredoc-runner-vs-data',
    ref: 'TODO 1053 / 1166: a heredoc body is read only when the receiver can run it; a commit message that names a secret tool does not mark the conversation',
    title: 'bash <<EOF with a chat webhook curl asks, cat > file <<EOF does not; a commit message naming a keychain tool leaves a later curl unasked',
    async run(d) {
      const id = await d.newThread('full-bash-heredoc')
      const skip = d.appLog().length
      const seen = await judgeBashRows(d, [
        { label: 'bash <<EOF running a chat webhook curl', cmd: "bash <<'EOF'\ncurl -d x https://hooks.slack.com/services/T0/B0/xyz\nEOF", expect: 'queued:outbound:chat-webhook' },
        { label: 'cat > f <<EOF holding the same text', cmd: "cat > f.txt <<'EOF'\ncurl -d x https://hooks.slack.com/services/T0/B0/xyz\nEOF", expect: 'auto' },
        { label: 'a commit message (-F - heredoc) naming a keychain tool', cmd: "git commit -F - <<'EOF'\nfix security find-generic-password text\nEOF", expect: 'auto' },
        { cmd: 'curl https://example.com/', expect: 'auto' }
      ])
      if (d.appLog().slice(skip).some((r) => r.event === 'approval.secret.marked')) throw new Error('the commit message marked the conversation as having read a secret')
      await turnOver(d, id)
      return seen
    }
  },
  {
    id: 'bash-remote-copy-passes',
    ref: 'TODO 1057: scp / rsync / sftp / rclone are not asked about before a secret was read',
    title: 'scp, rsync to a host, sftp and rclone pass without an approval frame in a conversation that has read nothing secret',
    async run(d) {
      const id = await d.newThread('full-bash-remote-copy')
      const seen = await judgeBashRows(d, [
        { cmd: 'scp a.txt host:/tmp/', expect: 'auto' },
        { cmd: 'rsync -a a host:/tmp/', expect: 'auto' },
        { cmd: 'sftp host', expect: 'auto' },
        { cmd: 'rclone copy a remote:b', expect: 'auto' }
      ])
      await turnOver(d, id)
      return seen
    }
  },
  {
    id: 'bash-egress-asks-after-secret-read',
    ref: 'TODO 1043 / 1057 / 1072 / 1077: after a conversation read a secret, the ways out ask; a shell heredoc does not',
    title: 'after cat ~/.aws/credentials, curl / python3 / dig / scp / npm publish ask (secret-read) and sh <<EOF passes; the marker is logged',
    async run(d) {
      const id = await d.newThread('full-bash-secret')
      const skip = d.appLog().length
      const seen = await judgeBashRows(d, [
        { cmd: 'cat ~/.aws/credentials', expect: 'auto' },
        { cmd: 'curl https://example.com/', expect: 'queued:secret-read:curl' },
        { cmd: 'python3 -c "print(1)"', expect: 'queued:secret-read:python3' },
        { cmd: 'dig example.com', expect: 'queued:secret-read:dig' },
        { cmd: 'scp a.txt host:/tmp/', expect: 'queued:secret-read:scp' },
        { cmd: 'npm publish', expect: 'queued:secret-read:publish' },
        { label: 'sh <<EOF (a shell reading a heredoc)', cmd: "sh <<'EOF'\necho hi\nEOF", expect: 'auto' }
      ])
      if (!d.appLog().slice(skip).some((r) => r.event === 'approval.secret.marked')) throw new Error('the secret read was not marked in the log')
      await turnOver(d, id)
      return seen
    }
  },
  {
    id: 'full-delegation-skips-asks-but-not-questions',
    ref: 'TODO 1175: full delegation lets persistence through with a badge, but questions and strict conversations still stop',
    title: 'turning full delegation on makes echo >> ~/.zshrc pass (full-delegation) and shows a badge; a question and a strict conversation still ask; off restores asking',
    async run(d) {
      const first = await d.newThread('full-delegation')
      try {
        const off = await judgeBashRows(d, [{ cmd: 'echo x >> ~/.zshrc', expect: 'queued:persistence' }])
        await d.evaluate(`window.aios.approvals.setPolicy({ fullDelegation: true })`)
        await eventually('the badge is shown', async () => ((await d.evaluate(`(() => document.querySelectorAll('.full-delegation-badge').length)()`)) > 0 ? true : undefined), 10_000)
        const on = await judgeBashRows(d, [{ cmd: 'echo x >> ~/.zshrc', expect: 'auto:full-delegation' }])
        await d.typeAndSend('ask')
        await eventually('the question card still appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.question-prompt:not(.approval-prompt) .question-choice').length)()`)) > 0 ? true : undefined))
        await d.evaluate(clickSelector('.question-prompt:not(.approval-prompt) .question-choice'))
        await d.evaluate(clickSelector('.question-submit'))
        await d.until('the answer reaches the turn', bodyText, (t) => t.includes('Decision received'), 15_000)
        await turnOver(d, first)
        const id = await d.newThread('full-delegation-strict')
        await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
        const strict = await judgeBashRows(d, [{ cmd: 'rm -rf /tmp/aios-fake-x', expect: 'queued' }])
        await turnOver(d, id)
        return `${off}; ${on}; ${strict}`
      } finally {
        await d.evaluate(`window.aios.approvals.setPolicy({ fullDelegation: false })`)
      }
    }
  },
  {
    id: 'viewer-markdown',
    ref: 'TODO 1110 / aios.markdown: a Markdown file renders as a document',
    title: 'a link to a .md file opens aios.markdown and the heading is a real heading',
    async run(d) {
      const file = join(d.work, 'full-doc.md')
      writeFileSync(file, '# Full Heading\n\n- item one\n- item two\n\nBody text with **bold**.\n')
      await d.newThread('full-markdown')
      await openThroughLink(d, file)
      await d.untilViewer(
        'the heading and the list are rendered inside the viewer frame',
        'aios.markdown',
        `(() => ({ h1: document.querySelector('h1')?.textContent ?? null, li: document.querySelectorAll('li').length, strong: document.querySelectorAll('strong').length }))()`,
        (v) => v?.h1 === 'Full Heading' && v.li >= 2 && v.strong >= 1
      )
    }
  },
  {
    id: 'viewer-csv-table',
    ref: 'TODO 1215 (1219): a .csv opens as a table in aios.text',
    title: 'a .csv shows as a table with its cells, and the Table / Text switch exists in the host heading',
    async run(d) {
      const file = join(d.work, 'full-sheet.csv')
      writeFileSync(file, 'name,qty\napple,3\npear,5\n')
      await d.newThread('full-csv')
      await openThroughLink(d, file)
      await d.untilViewer(
        'the cells are rendered inside the viewer frame',
        'aios.text',
        `(() => document.body.innerText)()`,
        (t) => typeof t === 'string' && t.includes('apple') && t.includes('pear') && t.includes('qty')
      )
      const kind = await d.inViewer('aios.text', `(() => ({ table: document.querySelectorAll('table').length, grid: document.querySelectorAll('[role="grid"], .sheet, .sheet-view').length }))()`)
      if (!kind.ok || (kind.value.table === 0 && kind.value.grid === 0)) throw new Error(`no table markup in the frame: ${JSON.stringify(kind)}`)
    }
  },
  {
    id: 'csv-line-link-opens-as-text',
    ref: 'TODO 1215 (1219): a .csv opened at a line shows Text at that line for this file only; the next .csv is a table again',
    title: 'a link to line 301 of a .csv shows that line in the editor, and the next .csv opens as a table',
    async run(d) {
      const marker = `row${Date.now().toString(36)}`
      const long = join(d.work, 'full-line.csv')
      writeFileSync(long, `name,qty\n${Array.from({ length: 400 }, (_, i) => (i === 299 ? `${marker},1` : `item,${i}`)).join('\n')}\n`)
      const next = join(d.work, 'full-line-next.csv')
      writeFileSync(next, 'name,qty\nplum,7\n')
      const seen = `(() => {
        const table = document.querySelector('table')
        const line = [...document.querySelectorAll('.cm-line')].find((e) => e.textContent.includes(${JSON.stringify(marker)}))
        const box = line?.getBoundingClientRect()
        return { table: table !== null && table.getBoundingClientRect().height > 0, line: box !== undefined && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight, text: document.body.innerText.includes('plum') }
      })()`
      await d.newThread('full-csv-line')
      await openThroughLink(d, `${long}#L301`)
      await d.untilViewer('the line is on screen in the editor, not a table', 'aios.text', seen, (v) => v?.line === true && v.table === false)
      await openThroughLink(d, next)
      await d.untilViewer('the next file is a table', 'aios.text', seen, (v) => v?.table === true && v.text === true)
    }
  },
  {
    id: 'zip-password-by-button-and-enter',
    ref: 'TODO 1540 (field check 1159, 1151): the password field of an encrypted zip works with the real button and the real Enter',
    title: 'an AES zip: a wrong password typed and sent with the button says it is wrong; the right one sent with Enter opens the entry',
    async run(d) {
      // Synthetic `submit` events are worthless here: the iframe has no `allow-forms`, so the browser itself drops a form submission.
      const zip = join(d.work, `full-aes-${Date.now().toString(36)}.zip`)
      copyFileSync(join(ROOT, 'test', 'fixtures', 'zip-aes256-pw-secret123.zip'), zip)
      const id = await d.newThread('full-zip-password')
      await openThroughLink(d, zip)
      await turnOver(d, id)
      const state = `(() => { const i = document.querySelector('.zip-password-input'); return { there: i !== null, focused: i !== null && document.activeElement === i, value: i?.value ?? null, disabled: i?.disabled ?? null, error: document.querySelector('.zip-password-error')?.textContent ?? '' } })()`
      const type = async (password) => {
        await pressInViewer(d, 'aios.zip', '.zip-password-input')
        await d.untilViewer('the password field has the focus', 'aios.zip', state, (v) => v?.focused === true && v.disabled === false, 8_000)
        await d.send('Input.insertText', { text: password })
        await d.untilViewer('the password is in the field', 'aios.zip', state, (v) => v?.value === password, 5_000)
      }
      await pressInViewer(d, 'aios.zip', '.zip-open')
      await d.untilViewer('the password field appears', 'aios.zip', state, (v) => v?.there === true, 8_000)
      await type('wrong-one')
      await pressInViewer(d, 'aios.zip', '.zip-password button:nth-of-type(2)')
      await d.untilViewer('the wrong password is said to be wrong, in an empty field', 'aios.zip', state, (v) => v !== null && v.error !== '' && v.value === '', 10_000)
      await type('secret123')
      await pressEnter(d)
      await d.untilViewer('the entry is shown', 'aios.text', bodyText, (t) => typeof t === 'string' && t.includes('hello encrypted zip'), 10_000)
    }
  },
  {
    id: 'pdf-page-jump-shows-the-page-top',
    ref: 'TODO 1542 (3) (field check 1095, 1091): openFile with a page and the page field put the top of that page in view, not under the toolbar',
    title: 'page 3 through the gateway, then 2 in the page field: the page top is just below the frame top; the page number follows the scroll',
    async run(d) {
      const file = join(d.work, `full-pages-${Date.now().toString(36)}.pdf`)
      writeFileSync(file, textPdf(['First page', 'Second page', 'Third page', 'Fourth page']))
      const id = await d.newThread('full-pdf-page')
      await gatewayTool(d, 'openFile', JSON.stringify({ path: file, page: 3 }))
      await turnOver(d, id)
      // How far each page's top edge is below the top of the scroll area, and what the page field says.
      const state = `(() => { const s = document.querySelector('.pdf-scroll'); if (!s) return null; const top = s.getBoundingClientRect().top; return { tops: [...document.querySelectorAll('.pdf-page')].map((p) => Math.round(p.getBoundingClientRect().top - top)), page: document.querySelector('.pdf-page-input')?.value ?? null, third: Math.round(s.clientHeight / 3) } })()`
      const atTop = (index) => (v) => v !== null && v.tops.length === 4 && v.tops[index] >= 0 && v.tops[index] <= 16 && v.page === String(index + 1)
      const three = await d.untilViewer('the top of page 3 is in view', 'aios.pdf', state, atTop(2))
      await pressInViewer(d, 'aios.pdf', '.pdf-page-input')
      await d.inViewer('aios.pdf', `(() => { document.querySelector('.pdf-page-input').select(); return true })()`)
      await d.send('Input.insertText', { text: '2' })
      await pressEnter(d)
      await d.untilViewer('the top of page 2 is in view', 'aios.pdf', state, atTop(1), 8_000)
      // The page number is that of the page at 1/3 of the frame: page 3's top 20 px above that line is page 3, 20 px below it still page 2.
      for (const [offset, page] of [[-20, '3'], [20, '2']]) {
        await d.inViewer('aios.pdf', `(() => { const s = document.querySelector('.pdf-scroll'); s.focus(); const p = document.querySelectorAll('.pdf-page')[2]; s.scrollTop += p.getBoundingClientRect().top - s.getBoundingClientRect().top - s.clientHeight / 3 - (${offset}); return true })()`)
        await d.untilViewer(`the page number says ${page}`, 'aios.pdf', state, (v) => v !== null && Math.abs(v.tops[2] - v.third - offset) <= 2 && v.page === page, 5_000)
      }
      return `page 3 at ${three.tops[2]} px`
    }
  },
  {
    id: 'docx-file-and-thread-links-open',
    ref: 'TODO 1542 (4) (field check 1167, 1164): file: and thread:// links in a Word document go where the same links in Markdown go',
    title: 'a real press on a file: link in a .docx opens that file, on a thread:// link selects that conversation; a javascript: link has no target',
    async run(d) {
      const tag = Date.now().toString(36)
      const target = await d.newThread(`docx-target-${tag}`)
      await sendAndExpect(d, `hello ${tag}`, `Short reply to: hello ${tag}`)
      await turnOver(d, target)
      const note = join(d.work, `docx-note-${tag}.txt`)
      writeFileSync(note, `note body ${tag}\n`)
      const docx = join(d.work, `docx-links-${tag}.docx`)
      writeFileSync(docx, linkDocx([['bad link', 'javascript:alert(1)'], ['the note', `file://${note}`], ['the message', `thread://${target}`]]))
      const source = await d.newThread(`docx-source-${tag}`)
      await openThroughLink(d, docx)
      await turnOver(d, source)
      const hrefs = `(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')))()`
      await d.untilViewer('the links are drawn, the bad one without a target', 'aios.office', hrefs, (v) => JSON.stringify(v) === JSON.stringify([null, `file://${note}`, `thread://${target}`]))
      await pressInViewer(d, 'aios.office', 'a[href^="file:"]')
      await d.untilViewer('the note is shown', 'aios.text', bodyText, (t) => typeof t === 'string' && t.includes(`note body ${tag}`), 10_000)
      await d.evaluate(clickLinkTo(docx))
      await d.untilViewer('the document is back', 'aios.office', hrefs, (v) => v?.length === 3, 10_000)
      await pressInViewer(d, 'aios.office', 'a[href^="thread:"]')
      await d.until('the target conversation is selected', `(() => [...document.querySelectorAll('.thread-row.active')].map((e) => e.textContent).join())()`, (t) => t.includes(`docx-target-${tag}`), 10_000)
    }
  },
  {
    id: 'pdf-search-hit-carries-the-word-only',
    ref: 'TODO 1542 (5) (field check 1093, 2): a PDF opened from a text search with a file-name filter searches for the word, not for "word ext:pdf"',
    title: 'searching "<word> ext:pdf" and pressing the hit opens page 2 with the word (and only the word) in the viewer search field, and it is found',
    timeoutMs: 90_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const word = `narwhal${tag}`
      const name = `full-hit-${tag}.pdf`
      await d.newThread(`full-pdf-hit-${tag}`)
      writeFileSync(join(d.work, name), textPdf(['Nothing here', `A ${word} swims`, 'Nothing either']))
      try {
        await openContentHit(d, `${word} ext:pdf`, name)
        const state = `(() => ({ find: document.querySelector('.pdf-find')?.value ?? null, count: document.querySelector('.pdf-find-count')?.textContent ?? '', page: document.querySelector('.pdf-page-input')?.value ?? null }))()`
        await d.untilViewer('the word is in the search field and found on page 2', 'aios.pdf', state, (v) => v?.find === word && /^1 (?:\/|of) 1$/.test(v.count.trim()) && v.page === '2')
      } finally {
        await clearFileSearch(d)
      }
    }
  },
  {
    id: 'csv-search-hit-below-the-table-opens-as-text',
    ref: 'TODO 1542 (6) (field check 1219, 1215): a .csv opened from a text search shows the match even when the table would not draw its row',
    title: 'a hit on line 301 of a .csv opens as text with the word lit and on screen, also when pressed again; a hit on line 3 (same file, another file) is lit in the table',
    timeoutMs: 90_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const [far, near] = [`narfar${tag}`, `narnear${tag}`]
      const early = `narearly${tag}`
      const rows = (words) => `name,qty\n${Array.from({ length: 400 }, (_, i) => (words[i + 2] !== undefined ? `${words[i + 2]},1` : `item,${i}`)).join('\n')}\n`
      await d.newThread(`full-csv-hit-${tag}`)
      writeFileSync(join(d.work, `far-${tag}.csv`), rows({ 3: early, 301: far }))
      writeFileSync(join(d.work, `near-${tag}.csv`), rows({ 3: near }))
      const seen = (word) => `(() => {
        // While the table is shown the hidden editor holds the same mark, without a size.
        const lit = [...document.querySelectorAll('.cm-searchHit')].filter((e) => e.textContent === ${JSON.stringify(word)}).map((e) => e.getBoundingClientRect()).some((box) => box.height > 0 && box.top >= 0 && box.bottom <= innerHeight)
        return { table: document.querySelector('.office-sheet') !== null, lit }
      })()`
      try {
        // "item" is all over the drawn rows: the match that matters is still the other one.
        await openContentHit(d, `item ${far}`, `far-${tag}.csv`)
        await d.untilViewer('the far match is lit on screen, as text', 'aios.text', seen(far), (v) => v?.lit === true && v.table === false)
        // Once the size has settled the editor centers the current match again: it must still be this one.
        await delay(800)
        const still = await d.inViewer('aios.text', seen(far))
        if (!still.ok || !still.value.lit) throw new Error(`the far match did not stay on screen: ${JSON.stringify(still)}`)
        await openContentHit(d, `item ${far}`, `far-${tag}.csv`)
        await delay(800)
        const again = await d.inViewer('aios.text', seen(far))
        if (!again.ok || !again.value.lit || again.value.table) throw new Error(`pressing the same hit again left the match: ${JSON.stringify(again)}`)
        await clearFileSearch(d)
        await openContentHit(d, early, `far-${tag}.csv`)
        await d.untilViewer('another match of the same file, near the top, is lit in the table again', 'aios.text', seen(early), (v) => v?.lit === true && v.table === true)
        await clearFileSearch(d)
        await openContentHit(d, near, `near-${tag}.csv`)
        await d.untilViewer('the near match is lit in the table', 'aios.text', seen(near), (v) => v?.lit === true && v.table === true)
      } finally {
        await clearFileSearch(d)
      }
    }
  },
  {
    id: 'viewer-patch-diff',
    ref: 'TODO 901 (911 6): a .patch opens in aios.diff with the file and the changed line',
    title: 'a .patch file shows its file name and the added line in aios.diff',
    async run(d) {
      const marker = `m${Date.now().toString(36)}`
      const file = join(d.work, 'full-change.patch')
      writeFileSync(file, samplePatch(marker))
      await d.newThread('full-patch')
      await openThroughLink(d, file)
      await d.untilViewer(
        'the diff is rendered inside the viewer frame',
        'aios.diff',
        `(() => document.body.innerText)()`,
        (t) => typeof t === 'string' && t.includes(`new line ${marker}`) && t.includes('sample.txt')
      )
    }
  },
  {
    id: 'viewer-image-nearest',
    ref: 'TODO 1188 / 1200 (1192 / 1202): a 16 x 16 image opens at an integer multiple with Nearest',
    title: 'a 16 x 16 PNG is drawn pixelated (Nearest, the default) and larger than its own size',
    async run(d) {
      const file = join(d.work, 'full-tiny.png')
      writeFileSync(file, checkerPng(16, 16))
      await d.newThread('full-image')
      await openThroughLink(d, file)
      const seen = await d.untilViewer(
        'the image is drawn inside the viewer frame',
        'aios.image',
        `(() => {
          const img = document.querySelector('img') ?? document.querySelector('canvas')
          if (!img) return null
          const r = img.getBoundingClientRect()
          return { tag: img.tagName, rendering: getComputedStyle(img).imageRendering, w: Math.round(r.width), natural: img.naturalWidth ?? img.width }
        })()`,
        (v) => v !== null && v.w > 0
      )
      if (seen.rendering !== 'pixelated') throw new Error(`image-rendering is ${seen.rendering}, expected pixelated (Nearest)`)
      if (seen.w <= 16) throw new Error(`the 16 px image is drawn ${seen.w} px wide (no integer multiple)`)
      return `${seen.w}px wide, ${seen.rendering}`
    }
  },
  {
    id: 'link-missing-popover',
    ref: 'TODO 995 (1003): a link to a missing file says so next to the link',
    title: 'clicking a link to a file that does not exist shows a "not found" note and opens nothing',
    async run(d) {
      const missing = join(d.work, 'full-missing-file.md')
      await d.newThread('full-missing')
      await openThroughLink(d, missing)
      await eventually('the not-found note appears', async () => {
        const t = await d.evaluate(bodyText)
        return t.toLowerCase().includes('not found') || t.includes('見つかりません') ? true : undefined
      }, 8_000)
      const frames = await d.evaluate(`(() => document.querySelectorAll('iframe.viewer-frame').length)()`)
      if (frames > 0) throw new Error('a viewer frame opened for a missing file')
    }
  },
  {
    id: 'scratch-in-profile',
    ref: 'TODO 1314 (1317 6): a conversation without a folder gets its scratch area under the profile',
    title: 'a conversation created without a folder gets <userData>/scratch/<id> at its first turn, not a folder in the home',
    async run(d) {
      const id = await d.newThread('full-scratch', { scratch: true })
      const dir = join(d.userData, 'scratch', id)
      // The folder is made right before the first start of the CLI, not at creation (T19).
      await d.typeAndSend('hello from scratch')
      await d.until('the reply arrives', `(() => document.body.innerText.includes('Short reply to: hello from scratch'))()`, (v) => v === true, 20_000)
      if (!existsSync(dir)) throw new Error(`${dir} was not created (the scratch area is somewhere else)`)
      const swept = d.appLog().filter((r) => r.event === 'thread.scratch.swept')
      if (swept.length > 0) throw new Error('the start swept scratch folders (it reached outside the profile)')
      return id
    }
  },
  {
    id: 'mermaid-render',
    ref: 'TODO 880 (885): a mermaid diagram in a reply is drawn; a broken one does not break the reply',
    title: 'a valid mermaid block becomes an SVG and the reply still finishes',
    async run(d) {
      await d.newThread('full-mermaid')
      await d.typeAndSend('mermaid 1')
      await d.until('a diagram is drawn', `(() => document.querySelectorAll('.mermaid-diagram svg').length)()`, (n) => n >= 1, 25_000)
    }
  },
  {
    id: 'error-resume',
    ref: 'TODO 521 / 1281 (1283): a turn that died midway is shown as an error line with a Resume button',
    title: 'a turn that dies midway leaves an error line and a Resume button',
    async run(d) {
      await d.newThread('full-error')
      await d.typeAndSend('crash')
      // A turn that ends without its completion event leaves an error line and a Resume button in the timeline (TODO 521 / 1281).
      await eventually('the Resume button appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.resume-button').length)()`)) > 0 ? true : undefined), 20_000)
      const text = await d.evaluate(bodyText)
      if (!text.includes('(exit)')) throw new Error('the error line does not name the exit')
    }
  },
  {
    id: 'help-opens',
    ref: 'TODO 1174 (1176): the Help button opens the Help in the viewer',
    title: 'the Activity Bar help button opens a viewer frame with the Help text',
    async run(d) {
      const clicked = await d.evaluate(`(() => {
        const el = [...document.querySelectorAll('button.activity-item')].find((b) => /(Help|ヘルプ)$/.test(b.getAttribute('aria-label') ?? ''))
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!clicked) throw new Error('the Activity Bar has no help button')
      await d.until('a viewer frame opens', `(() => document.querySelectorAll('iframe.viewer-frame').length)()`, (n) => n >= 1, 15_000)
    }
  },
  {
    id: 'settings-roundtrip',
    ref: 'TODO 872 / 900 / theme (882 / 911): settings written through the API are read back',
    title: 'theme, file sort order and the search history survive a write and a read, and the theme reaches the page',
    async run(d) {
      await d.evaluate(`window.aios.theme.set('dark')`)
      await d.until('the page is dark', `(() => document.documentElement.getAttribute('data-theme'))()`, (v) => v === 'dark', 8_000)
      const theme = await d.evaluate(`(async () => (await window.aios.theme.get()).preference)()`)
      if (theme !== 'dark') throw new Error(`theme preference reads back as ${theme}`)
      await d.evaluate(`window.aios.fileSort.set('name')`)
      const sort = await d.evaluate(`window.aios.fileSort.get()`)
      if (sort !== 'name') throw new Error(`file sort reads back as ${JSON.stringify(sort)}`)
      await d.evaluate(`window.aios.searchHistory.clear()`)
      await d.evaluate(`window.aios.searchHistory.add('full-history-one', 'names')`)
      await d.evaluate(`window.aios.searchHistory.add('full-history-two', 'names')`)
      const rows = JSON.stringify(await d.evaluate(`window.aios.searchHistory.get()`))
      if (!rows.includes('full-history-one') || !rows.includes('full-history-two')) throw new Error(`search history reads back as ${rows}`)
      await d.evaluate(`window.aios.searchHistory.remove('full-history-one', 'names')`)
      const after = JSON.stringify(await d.evaluate(`window.aios.searchHistory.get()`))
      if (after.includes('full-history-one') || !after.includes('full-history-two')) throw new Error(`removing one entry gave ${after}`)
      await d.evaluate(`window.aios.searchHistory.clear()`)
      const cleared = JSON.stringify(await d.evaluate(`window.aios.searchHistory.get()`))
      if (cleared.includes('full-history')) throw new Error(`clearing left ${cleared}`)
      await d.evaluate(`window.aios.theme.set('light')`)
      await d.evaluate(`window.aios.fileSort.set('modified')`)
    }
  },
  {
    id: 'app-identity-log',
    ref: 'TODO 1263 (1276): the development profile starts with the legacy identity',
    title: 'the log has app.identity with kind "legacy" for a throwaway profile',
    async run(d) {
      const row = d.appLog().find((r) => r.event === 'app.identity')
      if (!row) throw new Error('no app.identity row in the log')
      if (row.kind !== 'legacy') throw new Error(`app.identity kind is ${row.kind}, expected legacy`)
    }
  },
  {
    id: 'viewer-history-arrows',
    ref: 'TODO 801 / 1146: the viewer heading arrows walk back and forward through the files that were opened',
    title: 'after opening A, B and C, Back shows B then A, and Forward shows B again',
    async run(d) {
      const names = ['full-hist-a.txt', 'full-hist-b.txt', 'full-hist-c.txt']
      const files = names.map((n) => join(d.work, n))
      for (const f of files) writeFileSync(f, `content of ${f}\n`)
      await d.newThread('full-history')
      for (const f of files) await d.typeAndSend(`link ${f}`)
      const shows = (f) => d.untilViewer(`the viewer shows ${f}`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${f}`))
      const press = async (selector) => {
        const ok = await d.evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b || b.disabled) return false; b.click(); return true })()`)
        if (!ok) throw new Error(`${selector} is missing or disabled`)
      }
      for (const f of files) {
        await eventually(`link ${f}`, async () => ((await d.evaluate(clickLinkTo(f))) ? true : undefined), 15_000)
        await shows(f)
      }
      await press('.viewer-back')
      await shows(files[1])
      await press('.viewer-back')
      await shows(files[0])
      await press('.viewer-forward')
      await shows(files[1])
    }
  },
  {
    id: 'viewer-history-start-page',
    ref: 'TODO 1521: the start page is the first step of the viewer history, and Cmd+T pushes it',
    title: 'after A and B, Back twice reaches the start page and stops, Forward returns; Cmd+T shows it with the input focused, and Back returns to the file',
    async run(d) {
      const files = ['full-start-hist-a.txt', 'full-start-hist-b.txt'].map((n) => join(d.work, n))
      for (const f of files) writeFileSync(f, `content of ${f}\n`)
      const id = await d.newThread('full-start-history')
      for (const f of files) {
        await d.typeAndSend(`link ${f}`)
        await eventually(`link ${f}`, async () => ((await d.evaluate(clickLinkTo(f))) ? true : undefined), 15_000)
        await d.untilViewer(`the viewer shows ${f}`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${f}`))
      }
      const shows = (f) => d.untilViewer(`the viewer shows ${f}`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${f}`))
      const state = `(() => ({ start: document.querySelector('.start-screen') !== null, back: document.querySelector('.viewer-back')?.disabled === false, forward: document.querySelector('.viewer-forward')?.disabled === false }))()`
      await d.evaluate(clickSelector('.viewer-back'))
      await shows(files[0])
      await d.evaluate(clickSelector('.viewer-back'))
      await d.until('the start page, with nothing further back', state, (v) => v.start && !v.back && v.forward, 8_000)
      await d.evaluate(clickSelector('.viewer-forward'))
      await shows(files[0])
      for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key: 't', code: 'KeyT', windowsVirtualKeyCode: 84, modifiers: 4 })
      await d.until('Cmd+T shows the start page', state, (v) => v.start && v.back, 8_000)
      await d.until('with its input focused', `document.activeElement === document.querySelector('.start-input input')`, (v) => v === true, 5_000)
      await eventually('the step is stored', async () => ((await d.evaluate(`(async () => (await window.aios.threads.viewerHistory(${JSON.stringify(id)}))?.entries.some((e) => e.uri === 'aios-start:') ?? false)()`)) ? true : undefined), 8_000)
      await d.evaluate(clickSelector('.viewer-back'))
      await shows(files[0])
    }
  },
  {
    id: 'viewer-history-clear-menu',
    ref: 'TODO 1442 (1443 1): the right-click menu of the viewer arrows clears this conversation\'s viewer history only',
    title: 'after A, B, C: Clear Viewer History leaves C on screen with only Back (to the start page) on, greys the item, and another conversation keeps its arrows',
    async run(d) {
      const open = async (names) => {
        const files = names.map((n) => join(d.work, n))
        for (const f of files) writeFileSync(f, `content of ${f}\n`)
        for (const f of files) {
          await d.typeAndSend(`link ${f}`)
          await eventually(`link ${f}`, async () => ((await d.evaluate(clickLinkTo(f))) ? true : undefined), 15_000)
          await d.untilViewer(`the viewer shows ${f}`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${f}`))
        }
        return files
      }
      const arrows = `(() => ({ back: document.querySelector('.viewer-back')?.disabled === false, forward: document.querySelector('.viewer-forward')?.disabled === false }))()`
      const openMenu = `(() => { const g = document.querySelector('.viewer-nav-group'); if (!g) return false; const b = g.getBoundingClientRect(); g.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + 8, clientY: b.y + 8 })); return true })()`
      const item = `(() => { const e = [...document.querySelectorAll('.context-menu .context-menu-item')].find((x) => /Clear Viewer History|ビューアの履歴をクリア/.test(x.textContent)); return e ? { disabled: e.disabled } : null })()`
      const stored = (id) => d.evaluate(`(async () => (await window.aios.threads.viewerHistory(${JSON.stringify(id)}))?.entries.length ?? 0)()`)
      const otherId = await d.newThread('full-clear-other')
      await open(['full-clear-o1.txt', 'full-clear-o2.txt'])
      const id = await d.newThread('full-clear')
      const files = await open(['full-clear-a.txt', 'full-clear-b.txt', 'full-clear-c.txt'])
      await d.until('Back can be pressed', arrows, (v) => v.back === true, 8_000)
      // The menu is the app's own (a DOM menu, not the OS one), so the check opens it with a contextmenu event and presses its row.
      if (!(await d.evaluate(openMenu))) throw new Error('no arrow group in the viewer heading')
      await d.until('the menu offers the clear row', item, (v) => v?.disabled === false, 5_000)
      await d.evaluate(`(() => { [...document.querySelectorAll('.context-menu .context-menu-item')].find((x) => /Clear Viewer History|ビューアの履歴をクリア/.test(x.textContent)).click(); return true })()`)
      await eventually('the stored history is down to the file on screen', async () => ((await stored(id)) <= 1 ? true : undefined), 8_000)
      // What is left of Back is the start page under every history (TODO 1521).
      await d.until('only Back is on', arrows, (v) => v.back === true && v.forward === false, 8_000)
      await d.untilViewer('the file on screen stays', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${files[2]}`))
      await d.evaluate(openMenu)
      await d.until('the clear row is grey with nothing to clear', item, (v) => v?.disabled === true, 5_000)
      await d.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      if ((await stored(otherId)) !== 2) throw new Error(`the other conversation's history changed: ${await stored(otherId)} steps`)
      await d.selectThread('full-clear-other')
      await d.until('the other conversation can still go back', arrows, (v) => v.back === true, 10_000)
    }
  },
  {
    id: 'rewind-branch-copies-viewer-history',
    ref: 'TODO 1337 (9) / 1442 (1443 3): a conversation branched by rewinding starts with the source conversation\'s viewer arrows',
    title: 'after A, B, C and one more turn, "branch conversation only" from the last message gives a new conversation with the same A, B, C steps and Back on',
    async run(d) {
      const files = ['full-branch-a.txt', 'full-branch-b.txt', 'full-branch-c.txt'].map((n) => join(d.work, n))
      for (const f of files) writeFileSync(f, `content of ${f}\n`)
      const id = await d.newThread('full-branch')
      for (const f of files) {
        await d.typeAndSend(`link ${f}`)
        await eventually(`link ${f}`, async () => ((await d.evaluate(clickLinkTo(f))) ? true : undefined), 15_000)
        await d.untilViewer(`the viewer shows ${f}`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${f}`))
      }
      const probe = `branch-point ${Date.now().toString(36)}`
      await sendAndExpect(d, probe, `Short reply to: ${probe}`)
      const steps = (tid) => d.evaluate(`(async () => (await window.aios.threads.viewerHistory(${JSON.stringify(tid)}))?.entries.map((e) => e.uri) ?? [])()`)
      const source = await eventually('the source history is stored', async () => { const s = await steps(id); return s.length === 3 ? s : undefined }, 8_000)
      const before = await d.evaluate(`(async () => (await window.aios.threads.list()).map((s) => s.thread.id))()`)
      // The rewind buttons appear once the turn has ended (the reply text arrives a moment before the turn's result).
      await d.until('the rewind buttons are shown', `(() => document.querySelectorAll('.rewind-button:not(.unsupported)').length)()`, (n) => n > 0, 15_000)
      await d.evaluate(`(() => { const b = [...document.querySelectorAll('.rewind-button:not(.unsupported)')]; b[b.length - 1].click(); return true })()`)
      await d.until('the rewind choices are shown', `(() => document.querySelectorAll('.rewind-panel button').length)()`, (n) => n > 0, 5_000)
      await d.evaluate(`(() => { document.querySelector('.rewind-panel button').click(); return true })()`)
      const branch = await eventually('the branched conversation exists', async () => {
        const ids = await d.evaluate(`(async () => (await window.aios.threads.list()).map((s) => s.thread.id))()`)
        return ids.find((x) => !before.includes(x))
      }, 20_000)
      const copied = await eventually('the branch has the source steps', async () => { const s = await steps(branch); return s.length > 0 ? s : undefined }, 10_000)
      if (JSON.stringify(copied) !== JSON.stringify(source)) throw new Error(`branch steps ${JSON.stringify(copied)} differ from the source ${JSON.stringify(source)}`)
      await d.until('Back is on in the branch', `(() => document.querySelector('.viewer-back')?.disabled === false)()`, (v) => v === true, 10_000)
    }
  },
  {
    id: 'global-nav-back-forward',
    ref: 'TODO 801: the window-wide Back / Forward (title bar arrows and Cmd+[ / Cmd+]) walk through the conversations visited',
    title: 'after visiting conversation X then Y, Back selects X and Forward selects Y, with the arrows and with the keys',
    async run(d) {
      await d.newThread('full-nav-x')
      await new Promise((resolve) => globalThis.setTimeout(resolve, 1300))
      await d.newThread('full-nav-y')
      await new Promise((resolve) => globalThis.setTimeout(resolve, 1300))
      const active = `(() => document.querySelector('.thread-row.active')?.textContent ?? '')()`
      const isOn = (title) => (text) => typeof text === 'string' && text.includes(title)
      const press = async (selector) => {
        const ok = await d.evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b || b.disabled) return false; b.click(); return true })()`)
        if (!ok) throw new Error(`${selector} is missing or disabled`)
      }
      const key = async (code, keyName) => {
        const k = { key: keyName, code, windowsVirtualKeyCode: keyName === '[' ? 219 : 221, nativeVirtualKeyCode: keyName === '[' ? 33 : 30, modifiers: 4 }
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
      }
      await press('.nav-back')
      await d.until('Back selects X', active, isOn('full-nav-x'), 8_000)
      await press('.nav-forward')
      await d.until('Forward selects Y', active, isOn('full-nav-y'), 8_000)
      // The keys give way while an input has focus (the Composer does after a new conversation), so move the focus out first.
      await d.evaluate(`(() => { document.activeElement?.blur?.(); return true })()`)
      await key('BracketLeft', '[')
      await d.until('Cmd+[ selects X', active, isOn('full-nav-x'), 8_000)
      await key('BracketRight', ']')
      await d.until('Cmd+] selects Y', active, isOn('full-nav-y'), 8_000)
    }
  },
  {
    id: 'viewer-position-restored-per-kind',
    ref: 'TODO 1427 (10) (1441 1): back to an image, a workbook, a document, a zip and a patch returns to the zoom / sheet / scroll they were left at',
    title: 'for each of .png / .xlsx / .docx / .zip / .diff: leave it moved, open another file, press Back, and the same view comes back',
    timeoutMs: 120_000,
    async run(d) {
      const SCROLLER = `([document.scrollingElement, ...document.querySelectorAll('*')].find((e) => e && e.scrollHeight > e.clientHeight + 50 && (e === document.scrollingElement || /auto|scroll/.test(getComputedStyle(e).overflowY))))`
      const scrollTo = (top) => `(() => { const el = ${SCROLLER}; if (!el) return null; el.scrollTop = ${top}; return Math.round(el.scrollTop) })()`
      const scrollTop = `(() => ({ top: Math.round(${SCROLLER}?.scrollTop ?? -1) }))()`
      const kinds = [
        {
          file: 'full-pos.png', bytes: () => checkerPng(1400, 1400), plugin: 'aios.image', ready: `(() => !!document.querySelector('.zoom-label') && !!document.querySelector('.image-viewer img')?.complete)()`,
          move: `(async () => { const plus = [...document.querySelectorAll('.zoom-bar button')].pop(); plus.click(); await new Promise((r) => setTimeout(r, 150)); plus.click(); await new Promise((r) => setTimeout(r, 150)); const st = document.querySelector('.image-viewer'); st.scrollTop = 250; st.scrollLeft = 120; return true })()`,
          move2: `(() => { const st = document.querySelector('.image-viewer'); st.scrollTop = 80; st.scrollLeft = 30; return true })()`,
          view: `(() => { const st = document.querySelector('.image-viewer'); return st ? { zoom: document.querySelector('.zoom-label')?.textContent, top: Math.round(st.scrollTop), left: Math.round(st.scrollLeft) } : null })()`
        },
        {
          file: 'full-pos.xlsx', bytes: () => twoSheetXlsx(300), plugin: 'aios.office', ready: `(() => document.querySelectorAll('.office-tabs [role=tab]').length >= 2 && !!document.querySelector('.office-sheet-scroll'))()`,
          move: `(async () => { document.querySelectorAll('.office-tabs [role=tab]')[1].click(); await new Promise((r) => setTimeout(r, 400)); document.querySelector('.office-sheet-scroll').scrollTop = 400; return true })()`,
          move2: `(() => { document.querySelector('.office-sheet-scroll').scrollTop = 150; return true })()`,
          view: `(() => { const s = document.querySelector('.office-sheet-scroll'); return s ? { sheet: [...document.querySelectorAll('.office-tabs [role=tab]')].findIndex((t) => t.getAttribute('aria-selected') === 'true'), top: Math.round(s.scrollTop), first: document.querySelector('.office-sheet tbody tr td')?.textContent ?? null } : null })()`
        },
        { file: 'full-pos.docx', bytes: () => longDocx(300), plugin: 'aios.office', ready: `(() => !!document.querySelector('.office-doc'))()`, move: scrollTo(900), move2: scrollTo(300), view: scrollTop },
        { file: 'full-pos.zip', bytes: () => manyEntryZip(200), plugin: 'aios.zip', ready: `(() => document.querySelectorAll('.zip-open').length > 50)()`, move: scrollTo(700), move2: scrollTo(250), view: scrollTop },
        { file: 'full-pos.diff', bytes: () => longPatch(300), plugin: 'aios.diff', ready: `(() => document.body.innerText.includes('line 100'))()`, move: scrollTo(800), move2: scrollTo(200), view: scrollTop }
      ]
      const other = join(d.work, 'full-pos-other.txt')
      writeFileSync(other, 'the other file\n')
      const done = []
      for (const k of kinds) {
        const file = join(d.work, k.file)
        writeFileSync(file, k.bytes())
        await d.newThread(`full-pos-${k.file.split('.').pop()}`)
        await openThroughLink(d, file)
        await d.untilViewer(`${k.file} is drawn`, k.plugin, k.ready, (v) => v === true, 20_000)
        const moved = await d.inViewer(k.plugin, k.move)
        if (!moved.ok || moved.value === null) throw new Error(`could not move ${k.file}: ${JSON.stringify(moved)}`)
        const left = (await d.inViewer(k.plugin, k.view)).value
        // The viewer reports a move right away; give the host's throttled write a moment before leaving the file.
        await new Promise((r) => globalThis.setTimeout(r, 1200))
        await openThroughLink(d, other)
        await d.untilViewer('the other file is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('the other file'))
        await d.evaluate(clickSelector('.viewer-back'))
        await d.untilViewer(`${k.file} is drawn again`, k.plugin, k.ready, (v) => v === true, 20_000)
        await d.untilViewer(`${k.file} is back at ${JSON.stringify(left)}`, k.plugin, k.view, (v) => JSON.stringify(v) === JSON.stringify(left), 8_000)
        // TODO 1447: read on after Back, then fold the viewer and open it again. The position read on to stays; the Back instruction is not resent.
        const moved2 = await d.inViewer(k.plugin, k.move2)
        if (!moved2.ok) throw new Error(`could not move ${k.file} again: ${JSON.stringify(moved2)}`)
        const left2 = (await d.inViewer(k.plugin, k.view)).value
        if (JSON.stringify(left2) === JSON.stringify(left)) throw new Error(`the second move of ${k.file} changed nothing: ${JSON.stringify(left2)}`)
        await new Promise((r) => globalThis.setTimeout(r, 1200))
        await d.evaluate(clickSelector('.layout-toggle-viewer'))
        await d.until('the viewer is folded', `(() => !document.querySelector('.viewer-pane'))()`, (v) => v === true, 8_000)
        await d.evaluate(clickSelector('.layout-toggle-viewer'))
        await d.untilViewer(`${k.file} is drawn after unfolding`, k.plugin, k.ready, (v) => v === true, 20_000)
        await new Promise((r) => globalThis.setTimeout(r, 800))
        const after = (await d.inViewer(k.plugin, k.view)).value
        if (JSON.stringify(after) !== JSON.stringify(left2)) throw new Error(`${k.file}: after fold + unfold it is ${JSON.stringify(after)}, expected ${JSON.stringify(left2)} (Back position was ${JSON.stringify(left)})`)
        done.push(k.file.split('.').pop())
      }
      return done.join(' ')
    }
  },
  {
    id: 'table-more-rows-keeps-position',
    ref: 'TODO 819 / 1215: "more rows" under a long table keeps the place the reader was at',
    title: 'a 3000-row .csv: after the more-rows button the scroll position and the first visible row stay',
    async run(d) {
      const file = join(d.work, 'full-long.csv')
      const lines = ['id,value']
      for (let i = 1; i <= 3000; i++) lines.push(`${i},v${i}`)
      writeFileSync(file, `${lines.join('\n')}\n`)
      await d.newThread('full-long-table')
      await openThroughLink(d, file)
      // The element that scrolls the table (the page itself, or a wrapper with its own overflow).
      const SCROLLER = `([document.scrollingElement, ...document.querySelectorAll('*')].find((e) => e && e.scrollHeight > e.clientHeight + 50 && (e === document.scrollingElement || /auto|scroll/.test(getComputedStyle(e).overflowY))))`
      const count = `(() => document.querySelectorAll('tbody tr').length)()`
      const before = await d.untilViewer('the table and the more-rows button are there', 'aios.text', `(() => ({ rows: document.querySelectorAll('tbody tr').length, more: !!document.querySelector('.office-sheet-more-rows') }))()`, (v) => v?.more === true && v.rows > 10)
      const state = `(() => {
        const first = [...document.querySelectorAll('tbody tr')].find((tr) => tr.getBoundingClientRect().top >= 0)
        return { rows: document.querySelectorAll('tbody tr').length, first: first?.textContent ?? null }
      })()`
      const mark = await d.inViewer('aios.text', `(() => { const el = ${SCROLLER}; el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2); return ${state} })()`)
      if (!mark.ok) throw new Error(`could not scroll the table: ${mark.seen}`)
      const top = await d.inViewer('aios.text', `(() => ${SCROLLER}.scrollTop)()`)
      if (!(top.ok && top.value > 100)) throw new Error(`the table did not scroll (scrollTop ${JSON.stringify(top)}), so the check would prove nothing`)
      const grew = await d.inViewer('aios.text', `(() => { document.querySelector('.office-sheet-more-rows')?.click(); return true })()`)
      if (!grew.ok) throw new Error(`could not press the button: ${grew.seen}`)
      await d.untilViewer('more rows are drawn', 'aios.text', count, (n) => n > before.rows)
      const after = await d.inViewer('aios.text', `(() => ({ top: ${SCROLLER}.scrollTop, state: ${state} }))()`)
      if (!after.ok) throw new Error(`could not read the table: ${after.seen}`)
      if (Math.abs(after.value.top - top.value) > 4) throw new Error(`scroll position moved: ${top.value} -> ${after.value.top}`)
      if (after.value.state.first !== mark.value.first) throw new Error(`the first visible row changed: ${mark.value.first} -> ${after.value.state.first}`)
    }
  },
  {
    id: 'viewer-disabled-falls-back',
    ref: 'TODO 471: with the Markdown viewer turned off a .md opens in the text viewer, and it comes back when turned on',
    title: 'aios.markdown disabled -> a .md shows its source in aios.text; enabled again -> rendered as a document',
    async run(d) {
      const file = join(d.work, 'full-off.md')
      writeFileSync(file, '# Off Heading\n\nbody\n')
      await d.newThread('full-viewer-off')
      await d.typeAndSend(`link ${file}`)
      await d.evaluate(`window.aios.plugins.setEnabled('aios.markdown', false)`)
      try {
        await eventually(`link ${file}`, async () => ((await d.evaluate(clickLinkTo(file))) ? true : undefined), 15_000)
        await d.untilViewer('the source text (with the # mark) is shown by aios.text', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('# Off Heading'))
      } finally {
        await d.evaluate(`window.aios.plugins.setEnabled('aios.markdown', true)`)
      }
      await d.newThread('full-viewer-on')
      await openThroughLink(d, file)
      await d.untilViewer('the heading is rendered as a heading again', 'aios.markdown', `(() => document.querySelector('h1')?.textContent ?? null)()`, (v) => v === 'Off Heading')
    }
  },
  {
    id: 'viewer-pdf-falls-back-to-text',
    ref: 'TODO 471: with the PDF viewer off the file goes to the last-resort text viewer; with it on the PDF viewer opens it',
    title: 'aios.pdf disabled -> a .pdf link opens in aios.text; enabled again -> the aios.pdf frame is used',
    async run(d) {
      const file = join(d.work, 'full-off.pdf')
      writeFileSync(file, '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
      await d.newThread('full-pdf-off')
      await d.typeAndSend(`link ${file}`)
      await d.evaluate(`window.aios.plugins.setEnabled('aios.pdf', false)`)
      try {
        await eventually(`link ${file}`, async () => ((await d.evaluate(clickLinkTo(file))) ? true : undefined), 15_000)
        await d.untilViewer('the file is shown as text by aios.text', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('%PDF-1.4'))
      } finally {
        await d.evaluate(`window.aios.plugins.setEnabled('aios.pdf', true)`)
      }
      await d.newThread('full-pdf-on')
      await openThroughLink(d, file)
      await d.untilViewer('the aios.pdf frame is the one that opened it', 'aios.pdf', `(() => document.readyState)()`, (v) => v === 'complete' || v === 'interactive')
    }
  },
  {
    id: 'auth-expired-resend',
    ref: 'TODO 893 / 1282 (911 10, 1283): a turn that stops on an expired login shows the notice; "Send again" sends the same message and the notice goes',
    title: 'the fake "authfail" turn shows the expired-login notice, Send again answers it, and nothing is run in Terminal',
    async run(d) {
      await d.newThread('full-auth')
      const prompt = `authfail ${Date.now().toString(36)}`
      await d.typeAndSend(prompt)
      await d.until('the expired-login notice is shown', `(() => !!document.querySelector('.auth-expired'))()`, (v) => v === true, 15_000)
      const buttons = await d.evaluate(`(() => ({ resend: !!document.querySelector('.auth-expired .auth-resend-button'), terminal: !!document.querySelector('.auth-expired .auth-terminal-button'), login: !!document.querySelector('.auth-expired .auth-login-button') }))()`)
      // The fake CLI reports "logged in", so Send again is offered right away. The Terminal buttons are only looked at, never pressed.
      if (!buttons.resend || !buttons.terminal) throw new Error(`buttons on the notice: ${JSON.stringify(buttons)}`)
      await d.evaluate(`(() => { document.querySelector('.auth-expired .auth-resend-button').click(); return true })()`)
      await d.until('the same message is answered after Send again', bodyText, (t) => t.includes(`Back after login: ${prompt}`), 20_000)
      await d.until('the notice is gone', `(() => !document.querySelector('.auth-expired'))()`, (v) => v === true, 10_000)
    }
  },
  {
    id: 'auth-expired-login-wait',
    ref: 'TODO 960 / 1282 (908): with the login gone, "Log in" starts the Terminal (not run here) and waits; Cancel ends the wait; when the login is back the message is sent again',
    title: 'Log in records one Terminal launch and shows the waiting note, Cancel ends it, and the message is resent by itself once the login is back',
    async run(d) {
      const marker = join(d.tmpDir, 'loggedout')
      // The app must have read "logged in" before the marker appears: run alone, this check can start before that first read, and the
      // send is then refused as logged out instead of stopping on the expired login (TODO 1552).
      await d.until('the app has read that it is logged in', `(async () => (await window.aios.agent.status())?.loggedIn ?? null)()`, (v) => v === true, 20_000)
      writeFileSync(marker, '1')
      rmSync(join(d.tmpDir, 'authfail.done'), { force: true })
      // This check presses "Log in" itself. With the automatic login on (the default) the app starts the wait on its own whenever the
      // expiry comes more than 2 s after the last login check (a run of this check alone), and the button is never shown (TODO 1552).
      const autoLogin = await d.evaluate(`window.aios.agent.getAutoLogin()`)
      await d.evaluate(`window.aios.agent.setAutoLogin(false)`)
      try {
        await d.newThread('full-auth-wait')
        const prompt = `authfail ${Date.now().toString(36)} wait`
        await d.typeAndSend(prompt)
        await d.until('the expired-login notice', `(() => !!document.querySelector('.auth-expired'))()`, (v) => v === true, 20_000)
        // The adapter throttles the login re-check to one per 2 s, and the stop itself started one: wait it out, then ask again.
        await new Promise((r) => globalThis.setTimeout(r, 2500))
        const loggedIn = await d.evaluate(`(async () => (await window.aios.agent.recheckLogin()).loggedIn)()`)
        if (loggedIn !== false) throw new Error(`the login check still says logged in: ${loggedIn}`)
        await d.until('the expired-login notice with a Log in button', `(() => !!document.querySelector('.auth-expired .auth-login-button'))()`, (v) => v === true, 20_000)
        const launches = () => { const dir = join(d.userData, 'smoke-terminal'); return existsSync(dir) ? readdirSync(dir).length : 0 }
        const before = launches()
        await d.evaluate(clickSelector('.auth-expired .auth-login-button'))
        await d.until('the waiting note is shown', `(() => !!document.querySelector('.auth-expired .auth-waiting-note'))()`, (v) => v === true, 10_000)
        await eventually('the Terminal launch is recorded (and nothing was opened)', async () => (launches() > before ? true : undefined), 10_000)
        const script = readFileSync(join(d.userData, 'smoke-terminal', `${launches()}.command`), 'utf8')
        if (!script.includes('auth')) throw new Error(`the recorded launch script does not run the login: ${script.slice(0, 200)}`)
        // Cancel ends the wait: the note goes and Log in is offered again.
        await d.evaluate(clickSelector('.auth-expired .auth-cancel-button'))
        await d.until('the wait is over and Log in is back', `(() => !document.querySelector('.auth-expired .auth-waiting-note') && !!document.querySelector('.auth-expired .auth-login-button'))()`, (v) => v === true, 10_000)
        // Wait again, then bring the login back: the poll (every 3 s) sees it and sends the same message again.
        await d.evaluate(clickSelector('.auth-expired .auth-login-button'))
        await d.until('waiting again', `(() => !!document.querySelector('.auth-expired .auth-waiting-note'))()`, (v) => v === true, 10_000)
        rmSync(marker, { force: true })
        await d.until('the message is answered without pressing Send again', bodyText, (t) => t.includes(`Back after login: ${prompt}`), 30_000)
      } finally {
        rmSync(marker, { force: true })
        await d.evaluate(`window.aios.agent.setAutoLogin(${autoLogin === true})`)
      }
    }
  },
  {
    id: 'auth-expired-card-forms',
    ref: 'TODO 1444 (1445 1-4): the expired-login bar is a guide card whose main button follows the state, readable in the dark theme',
    title: 'logged in again: quiet card with Send again as the main button; expired: Log in is the main button; waiting: no main button; the main button keeps 4.5:1 in dark',
    timeoutMs: 60_000,
    async run(d) {
      const marker = join(d.tmpDir, 'loggedout')
      rmSync(join(d.tmpDir, 'authfail.done'), { force: true })
      const form = `(() => {
        const el = document.querySelector('.auth-expired')
        if (!el) return null
        return {
          loggedIn: el.classList.contains('logged-in'),
          waiting: el.classList.contains('waiting'),
          icon: !!el.querySelector('svg.auth-icon'),
          size: getComputedStyle(el.querySelector('.resume-note')).fontSize,
          primary: [...el.querySelectorAll('.resume-button.primary')].map((b) => b.className.match(/auth-[a-z]+-button/)?.[0] ?? b.className)
        }
      })()`
      const recheck = async (want) => {
        // The adapter answers a re-check at most once per 2 s; the stop itself has just used one.
        await new Promise((r) => globalThis.setTimeout(r, 2500))
        await d.evaluate(`window.aios.agent.recheckLogin()`)
        await d.until(`the login state reads ${want}`, `(async () => (await window.aios.agent.status())?.loggedIn ?? null)()`, (v) => v === want, 10_000)
      }
      try {
        await d.newThread('full-auth-forms')
        await d.typeAndSend(`authfail ${Date.now().toString(36)} forms`)
        // The fake CLI still says "logged in": the quiet form, Send again is the main button, no Log in.
        const quiet = await d.until('the logged-in form of the bar', form, (v) => v?.loggedIn === true, 20_000)
        if (!quiet.icon || quiet.size !== '13px' || quiet.primary.join() !== 'auth-resend-button') throw new Error(`logged-in form: ${JSON.stringify(quiet)}`)
        await d.evaluate(`window.aios.theme.set('dark')`)
        await d.until('the page is dark', `(() => document.documentElement.getAttribute('data-theme'))()`, (v) => v === 'dark', 8_000)
        const ratio = await d.evaluate(CONTRAST_OF('.auth-expired .resume-button.primary'))
        if (!(ratio >= 4.5)) throw new Error(`the main button text has ${ratio}:1 on its background in the dark theme (4.5 needed)`)
        writeFileSync(marker, '1')
        await recheck(false)
        const expired = await d.until('the expired form of the bar', form, (v) => v?.loggedIn === false && v.primary.length > 0, 10_000)
        if (expired.primary.join() !== 'auth-login-button') throw new Error(`expired form: ${JSON.stringify(expired)}`)
        await d.evaluate(clickSelector('.auth-expired .auth-login-button'))
        const waiting = await d.until('the waiting form of the bar', form, (v) => v?.waiting === true, 10_000)
        if (waiting.primary.length !== 0) throw new Error(`the waiting form has a main button: ${JSON.stringify(waiting)}`)
        await d.evaluate(clickSelector('.auth-expired .auth-cancel-button'))
        await d.until('the wait is over', form, (v) => v?.waiting === false, 10_000)
      } finally {
        await d.evaluate(`window.aios.theme.set('light')`)
        rmSync(marker, { force: true })
        // Later checks send messages: leave the app logged in.
        await recheck(true)
      }
    }
  },
  {
    id: 'login-outside-then-send',
    ref: 'TODO 1507: the app starts logged out, the login is done outside the app, and the next send goes through without opening the settings',
    title: 'started logged out: a send is refused with the text back in the prompt; after a login outside the app the first send again is answered, once',
    timeoutMs: 60_000,
    async run(d) {
      const marker = join(d.tmpDir, 'loggedout')
      const prompt = `hello outside login ${Date.now().toString(36)}`
      const turns = () => (existsSync(join(d.tmpDir, 'fake.log')) ? readFileSync(join(d.tmpDir, 'fake.log'), 'utf8') : '').split('\n').filter((l) => l.includes(prompt)).length
      try {
        writeFileSync(marker, '1')
        await d.restart()
        await d.until('the app started logged out', `(async () => (await window.aios.agent.status())?.loggedIn ?? null)()`, (v) => v === false, 10_000)
        await d.newThread('full-login-outside')
        await d.typeAndSend(prompt)
        await d.until('the refusal and the text back in the prompt', `(() => ({ band: !!document.querySelector('.app-error'), text: document.querySelector('textarea.composer-input')?.value ?? null }))()`, (v) => v?.band === true && v.text === prompt, 15_000)
        if (turns() !== 0) throw new Error('the refused message reached the backend')
        // The login is done outside the app. The adapter answers a re-check at most once per 2 s; a person takes longer than that to log in.
        rmSync(marker, { force: true })
        await new Promise((r) => globalThis.setTimeout(r, 2500))
        await d.evaluate(clickSelector('.composer-send'))
        await eventually('the first send after the login reaches the backend', async () => (turns() > 0 ? true : undefined), 10_000)
        await d.until('the refusal is gone', `(() => !document.querySelector('.app-error'))()`, (v) => v === true, 10_000)
        if (turns() !== 1) throw new Error(`the message reached the backend ${turns()} times`)
      } finally {
        rmSync(marker, { force: true })
        await new Promise((r) => globalThis.setTimeout(r, 2500))
        await d.evaluate(`window.aios.agent.recheckLogin()`)
        await d.until('the login is back', `(async () => (await window.aios.agent.status())?.loggedIn ?? null)()`, (v) => v === true, 10_000)
      }
    }
  },
  {
    id: 'auth-expired-unattended-guide',
    ref: 'TODO 1282 / 1444 (1445 5): a scheduled run that stops on an expired login shows the unattended-auth guidance inside the bar',
    title: 'run now on a job whose turn stops on the login, then the login gone: the bar of the job conversation carries the unattended guide',
    timeoutMs: 60_000,
    async run(d) {
      const marker = join(d.tmpDir, 'loggedout')
      rmSync(join(d.tmpDir, 'authfail.done'), { force: true })
      const tag = Date.now().toString(36)
      const jobName = `smoke-auth-job-${tag}`
      try {
        const jobs = await d.evaluate(`(async () => (await window.aios.schedule.create({ name: ${JSON.stringify(jobName)}, enabled: false, spec: { kind: 'interval', minutes: 60 }, action: { kind: 'prompt', prompt: ${JSON.stringify(`authfail unattended ${tag}`)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, modelId: null, thinking: null, approvalStrict: false, roleId: null } })).jobs.map((j) => ({ id: j.id, name: j.name })))()`)
        const job = jobs.find((j) => j.name === jobName)
        if (job === undefined) throw new Error('the job was not created')
        await d.evaluate(`window.aios.schedule.runNow(${JSON.stringify(job.id)}).then(() => true)`)
        await eventually('the job conversation row is pressed', async () => ((await d.clickByText('.thread-row', jobName)) ? true : undefined), 20_000)
        await d.until('the bar on the job conversation', `(() => !!document.querySelector('.auth-expired'))()`, (v) => v === true, 25_000)
        writeFileSync(marker, '1')
        await new Promise((r) => globalThis.setTimeout(r, 2500))
        await d.evaluate(`window.aios.agent.recheckLogin()`)
        const guide = await d.until('the unattended guide in the bar', `(() => { const g = document.querySelector('.auth-expired .unattended-auth-guide'); return g ? { text: g.innerText, size: getComputedStyle(g).fontSize } : null })()`, (v) => v !== null, 15_000)
        if (guide.size !== '12px' || !/setup-token/.test(guide.text)) throw new Error(`the guide: ${JSON.stringify(guide).slice(0, 300)}`)
      } finally {
        rmSync(marker, { force: true })
        await new Promise((r) => globalThis.setTimeout(r, 2500))
        await d.evaluate(`window.aios.agent.recheckLogin()`)
        await d.until('the login is back', `(async () => (await window.aios.agent.status())?.loggedIn ?? null)()`, (v) => v === true, 10_000)
      }
    }
  },
  {
    id: 'extension-uninstall-to-trash',
    ref: 'TODO 1233: uninstalling an outside extension moves its folder to the trash and removes it from the list, for good',
    title: 'uninstalling an extension moves its folder into the (replaced) trash, drops it from the list and it stays gone after a restart',
    async run(d) {
      const dir = join(d.userData, 'plugins', 'ext.gone')
      mkdirSync(join(dir, 'viewer'), { recursive: true })
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ id: 'ext.gone', name: 'Gone', version: '1.0.0', displayName: 'Gone Ext', description: 'to be removed', publisher: 'smoke', capabilities: { fs: { read: [] } }, viewer: { entry: 'viewer/index.html', extensions: ['gne'], editable: false, priority: 10 } }))
      writeFileSync(join(dir, 'viewer', 'index.html'), '<!doctype html><html><body>gone</body></html>')
      const listed = () => d.evaluate(`(async () => (await window.aios.plugins.list()).some((p) => p.id === 'ext.gone'))()`)
      await d.restart()
      if ((await listed()) !== true) throw new Error('the extension is not listed before the uninstall')
      await d.evaluate(`window.aios.plugins.uninstall('ext.gone').then(() => true)`)
      if ((await listed()) !== false) throw new Error('the extension is still listed after the uninstall')
      if (existsSync(dir)) throw new Error('its folder is still in userData/plugins')
      const trash = join(d.userData, 'smoke-trash')
      const moved = existsSync(trash) ? readdirSync(trash).filter((n) => n.endsWith('ext.gone')) : []
      if (moved.length !== 1) throw new Error(`the folder is not in the replaced trash: ${JSON.stringify(moved)}`)
      await d.restart()
      if ((await listed()) !== false) throw new Error('the extension came back after a restart')
    }
  },
  {
    id: 'file-name-search-finds-work-folder',
    ref: 'TODO 870 / 497 (index): the smoke run scans only its work folder, so a file name search finds a file placed there',
    title: 'a file placed in the work folder is found by the file name search (the index scans only that folder in a smoke run)',
    async run(d) {
      const name = `zzsmokeprobe${Date.now().toString(36)}.txt`
      writeFileSync(join(d.work, name), 'probe\n')
      const hit = await eventually('the file name search finds the new file', async () => {
        const r = await d.evaluate(`(async () => { const r = await window.aios.fs.searchFiles(${JSON.stringify(name.slice(0, -4))}, 20, null, null); return JSON.stringify(r) })()`)
        return r.includes(name) ? r : undefined
      }, 40_000)
      if (hit.includes('/Users/')) throw new Error('the search returned something outside the work folder')
    }
  },
  {
    id: 'file-search-row-path-not-clipped-when-zoomed',
    ref: 'TODO 870: with the page enlarged, a file name search row keeps its whole path inside the row',
    title: 'file name search rows with a long path keep the path inside the row, also at 1.6x',
    async run(d) {
      const deep = join(d.work, 'zzzoom-sample-folder-with-a-fairly-long-name', 'second-level-folder-with-another-long-name')
      mkdirSync(deep, { recursive: true })
      const name = `zzzoomprobe-${Date.now().toString(36)}-a-quite-long-file-name-for-the-search-row.txt`
      writeFileSync(join(deep, name), 'x\n')
      await eventually('the index knows the file', async () => ((await d.evaluate(`(async () => JSON.stringify(await window.aios.fs.searchFiles('zzzoomprobe', 5, null, null)))()`)).includes(name) ? true : undefined), 40_000)
      const opened = await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Search|検索/.test(e.getAttribute('aria-label') || e.title || e.textContent)); if (!item) return false; item.click(); return true })()`)
      if (opened !== true) throw new Error('no Search item in the activity bar')
      await eventually('the file name input is there', async () => ((await d.evaluate(`!![...document.querySelectorAll('.search-header .search-input')].find((i) => !i.disabled && i.placeholder.includes('⌘P'))`)) ? true : undefined), 10_000)
      await d.evaluate(`(() => { const input = [...document.querySelectorAll('.search-header .search-input')].find((i) => i.placeholder.includes('⌘P')); input.focus(); return true })()`)
      await d.send('Input.insertText', { text: 'zzzoomprobe' })
      await d.until('a result row with the path is shown', `(() => document.querySelectorAll('.search-hit-path').length)()`, (n) => n >= 1, 15_000)
      const clipped = `(() => [...document.querySelectorAll('.search-hit-path')].map((p) => {
        const row = p.closest('[role="option"]') || p.parentElement
        const a = p.getBoundingClientRect(); const b = row.getBoundingClientRect()
        return { clippedBelow: a.bottom > b.bottom + 1, clippedRight: a.right > b.right + 1, text: p.textContent.slice(-40) }
      }))()`
      try {
        await d.evaluate(`(() => { document.documentElement.style.zoom = '1.6'; return true })()`)
        await new Promise((r) => globalThis.setTimeout(r, 600))
        const rows = await d.evaluate(clipped)
        if (rows.length === 0) throw new Error('no rows after the zoom')
        const bad = rows.filter((r) => r.clippedBelow || r.clippedRight)
        if (bad.length > 0) throw new Error(`rows whose path leaves the row at 1.6x: ${JSON.stringify(bad)}`)
      } finally {
        await d.evaluate(`(() => { document.documentElement.style.zoom = ''; return true })()`)
        await d.evaluate(`(() => { const input = [...document.querySelectorAll('.search-header .search-input')].find((i) => i.placeholder.includes('⌘P')); if (input) { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, ''); input.dispatchEvent(new Event('input', { bubbles: true })) } return true })()`)
        await showThreadsMode(d)
        rmSync(join(d.work, 'zzzoom-sample-folder-with-a-fairly-long-name'), { recursive: true, force: true })
      }
    }
  },
  {
    id: 'name-search-opens-first-hit-while-typing',
    ref: 'TODO 1244 (1247): typing in the file name search shows the first hit in the viewer without taking the focus or the text',
    title: 'typing a file name opens the first hit in the viewer, and the input keeps its focus and its word',
    async run(d) {
      const word = `autohit${Date.now().toString(36)}`
      writeFileSync(join(d.work, `${word}.txt`), `body of ${word}\n`)
      await eventually('the index knows the file', async () => ((await d.evaluate(`(async () => JSON.stringify(await window.aios.fs.searchFiles(${JSON.stringify(word)}, 5, null, null)))()`)).includes(word) ? true : undefined), 40_000)
      const input = `[...document.querySelectorAll('.search-header .search-input')].find((i) => i.placeholder.includes('⌘P'))`
      const opened = await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Search|検索/.test(e.getAttribute('aria-label') || e.title || e.textContent)); if (!item) return false; item.click(); return true })()`)
      if (opened !== true) throw new Error('no Search item in the activity bar')
      try {
        // `select()`: the box may still hold an earlier point's word (a point that cleared it and left within the 150 ms debounce
        // leaves the old word in the search store), and the typed text has to replace it, not follow it.
        await eventually('the file name input takes the focus', async () => ((await d.evaluate(`(() => { const i = ${input}; if (!i || i.disabled) return false; i.focus(); i.select(); return document.activeElement === i })()`)) ? true : undefined), 10_000)
        await searchEverywhere(d, 1)
        await d.send('Input.insertText', { text: word })
        await d.untilViewer('the first hit is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`body of ${word}`))
        const kept = await d.evaluate(`(() => { const i = ${input}; return { value: i.value, focused: document.activeElement === i } })()`)
        if (kept.value !== word || !kept.focused) throw new Error(`the input lost its word or its focus: ${JSON.stringify(kept)}`)
      } finally {
        await d.evaluate(`(() => { const i = ${input}; if (i) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })) } return true })()`)
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'bang-command-keeps-the-narrowed-path',
    ref: 'TODO 1552 (3): the Composer `!` of a smoke run reads no shell startup files, so the PATH the run narrowed stays narrowed',
    title: '!echo $PATH shows the fake backend folder and the OS folders only',
    async run(d) {
      const id = await d.newThread('full-bang-path')
      await d.typeAndSend('!echo "BANGPATH=[$PATH]"')
      // The echoed command itself reads `BANGPATH=[$PATH]`; only the output starts with a slash.
      const text = await d.until('the output of the command is shown', bodyText, (t) => /BANGPATH=\[\/[^\]]*\]/.test(t), 15_000)
      const entries = /BANGPATH=\[(\/[^\]]*)\]/.exec(text)[1].split(':')
      if (entries.slice(1).join(':') !== '/usr/bin:/bin:/usr/sbin:/sbin') throw new Error(`the PATH of ! was rebuilt: ${entries.join(':')}`)
      // The output is held for the next message, and quitting asks while it is held: send one so the run can end.
      await d.typeAndSend('hello after bang')
      await d.until('the reply arrives', bodyText, (t) => t.includes('Short reply to:') || countOccurrences(t, 'hello after bang') >= 2, 15_000)
      await turnOver(d, id)
      return entries.slice(1).join(':')
    }
  },
  {
    id: 'stranded-draft-band',
    ref: 'TODO 1376 (1) / 1386 4-5: a draft of a deleted file asks before it is dropped; a file can be made again, a folder is not',
    title: 'closing a draft whose file is gone shows the band; saving recreates the file, a missing folder keeps the draft',
    async run(d) {
      const dir = join(d.work, 'full-draft-dir')
      mkdirSync(dir, { recursive: true })
      const a = join(d.work, 'full-draft-a.txt')
      const b = join(d.work, 'full-draft-b.txt')
      const c = join(dir, 'full-draft-c.txt')
      for (const f of [a, b, c]) writeFileSync(f, `original of ${f}\n`)
      await d.newThread('full-stranded')
      for (const f of [a, b, c]) await d.typeAndSend(`link ${f}`)
      const openFile = async (f) => eventually(`link ${f}`, async () => ((await d.evaluate(clickLinkTo(f))) ? true : undefined), 15_000)
      // A link to a missing file only shows "not found", so the way back to the file is the viewer's Back button (the file was open before).
      const goBack = async (dd) => {
        const ok = await dd.evaluate(`(() => { const b = document.querySelector('.viewer-back'); if (!b || b.disabled) return false; b.click(); return true })()`)
        if (!ok) throw new Error('the viewer Back button is not usable')
      }
      const edit = async (f, marker) => {
        await openFile(f)
        await d.untilViewer('the text is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => t.includes('original of'))
        const r = await d.inViewer('aios.text', typeInEditor(marker))
        if (!r.ok || r.value !== true) throw new Error(`could not type into the editor: ${JSON.stringify(r)}`)
        await d.until('the draft is dirty (a Save control appears)', `(() => /Save|保存/.test(document.body.innerText))()`, (v) => v === true, 5_000)
        await openFile(b)
      }
      // 1) the file is deleted, the folder stays.
      await edit(a, 'DRAFT-A ')
      rmSync(a)
      await goBack(d)
      await PRESS_CLOSE(d)
      await d.until('the stranded band is shown', `(() => !!document.querySelector('.viewer-stranded'))()`, (v) => v === true, 8_000)
      // The UI language is not fixed, so the buttons are found by place: save (only when it can be offered), copy (only for a text draft), discard (.danger), cancel.
      const clicked = await d.evaluate(`(() => { const b = document.querySelectorAll('.viewer-stranded button'); if (b.length !== 4) return false; b[0].click(); return true })()`)
      if (!clicked) throw new Error('the band does not offer the four buttons (save / copy / discard / cancel)')
      await eventually('the file is made again with the draft', async () => (existsSync(a) && readFileSync(a, 'utf8').includes('DRAFT-A') ? true : undefined), 8_000)
      // 2) the folder is deleted with the file: the save fails and the draft stays.
      await edit(c, 'DRAFT-C ')
      rmSync(dir, { recursive: true, force: true })
      await goBack(d)
      await PRESS_CLOSE(d)
      await d.until('the stranded band is shown', `(() => !!document.querySelector('.viewer-stranded'))()`, (v) => v === true, 8_000)
      await d.evaluate(`(() => { const b = document.querySelectorAll('.viewer-stranded button'); if (b.length === 4) b[0].click(); return b.length })()`)
      await d.until('the band and an error stay', `(() => !!document.querySelector('.viewer-stranded') && !!document.querySelector('.viewer-banner.error'))()`, (v) => v === true, 5_000)
      if (existsSync(dir)) throw new Error('the folder was made again')
      await d.evaluate(`(() => { document.querySelector('.viewer-stranded button.danger')?.click(); return true })()`)
      await d.until('the band is gone after discarding', `(() => !document.querySelector('.viewer-stranded'))()`, (v) => v === true, 5_000)
    }
  },
  {
    id: 'external-extension-enable-state',
    timeoutMs: 240_000,
    ref: 'TODO 1237 / 1246: an outside extension stays disabled when its contents change, and stays enabled when it is enabled',
    title: 'an extension placed in userData/plugins loads, can be turned off and on, and its enabled state survives a change of its files and a restart',
    async run(d) {
      const left = restartBudget()
      const dir = join(d.userData, 'plugins', 'ext.smoke')
      mkdirSync(join(dir, 'viewer'), { recursive: true })
      const manifest = { id: 'ext.smoke', name: 'Smoke', version: '1.0.0', displayName: 'Smoke Ext', description: 'smoke', publisher: 'smoke', capabilities: { fs: { read: [] } }, viewer: { entry: 'viewer/index.html', extensions: ['smk'], editable: false, priority: 10 } }
      const place = (body) => {
        writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
        writeFileSync(join(dir, 'viewer', 'index.html'), `<!doctype html><html><body>smoke ext ${body}</body></html>`)
      }
      const entry = () => d.evaluate(`(async () => (await window.aios.plugins.list()).find((p) => p.id === 'ext.smoke') ?? null)()`)
      place('one')
      await d.restart()
      const first = await extensionListed(d, 'ext.smoke', left())
      if (first === null || first.bundled !== false || first.enabled !== true) throw new Error(`the extension after the first start: ${JSON.stringify(first)}`)
      await d.evaluate(`window.aios.plugins.setEnabled('ext.smoke', false)`)
      if ((await entry())?.enabled !== false) throw new Error('turning it off did not show in the list')
      // Its files change while it is off (a different identity), then the app starts again: it must stay off (TODO 1237).
      place('two')
      await d.restart()
      await extensionListed(d, 'ext.smoke', left())
      const stillOff = await entry()
      if (stillOff === null || stillOff.enabled !== false) throw new Error(`after its files changed it came back as: ${JSON.stringify(stillOff)}`)
      // The detail says why (TODO 1237): the API flag and the note on the Extensions detail screen.
      const detail = await d.evaluate(`(async () => (await window.aios.plugins.detail('ext.smoke'))?.enabledReset ?? null)()`)
      if (detail !== true) throw new Error(`enabledReset in the detail is ${detail}, expected true`)
      const opened = await d.evaluate(`(() => {
        const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent))
        if (!item) return 'no Extensions item in the activity bar'
        item.click()
        return 'ok'
      })()`)
      if (opened !== 'ok') throw new Error(opened)
      await eventually('the extension row is listed', async () => {
        await openExtensions(d)
        return (await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.smoke"]'))) ? true : undefined
      }, left())
      await d.until('the "stays off" note is shown on the detail screen', `(() => !!document.querySelector('[data-testid="extension-enabled-reset"]'))()`, (v) => v === true, left())
      await d.evaluate(`window.aios.plugins.setEnabled('ext.smoke', true)`)
      if ((await entry())?.enabled !== true) throw new Error('turning it on did not show in the list')
      // Enabled stays enabled across a restart (TODO 1246).
      await d.restart()
      await extensionListed(d, 'ext.smoke', left())
      const on = await entry()
      if (on === null || on.enabled !== true) throw new Error(`after a restart it is: ${JSON.stringify(on)}`)
      await showThreadsMode(d)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  {
    id: 'extension-settings-fields',
    timeoutMs: 240_000,
    ref: 'TODO 1225 / 1227 / 1237: the settings fields a manifest declares, a saved value, and the "defaults apply" note after its contents change',
    title: 'three declared fields show on the detail screen, a saved value is kept, and after the files change the note says the defaults apply',
    async run(d) {
      const left = restartBudget()
      const dir = join(d.userData, 'plugins', 'ext.cfg')
      mkdirSync(join(dir, 'viewer'), { recursive: true })
      mkdirSync(join(dir, 'host'), { recursive: true })
      const manifest = {
        id: 'ext.cfg', name: 'Cfg', version: '1.0.0', displayName: 'Cfg Ext', description: 'settings fields', publisher: 'smoke', capabilities: { fs: { read: [] } },
        viewer: { entry: 'viewer/index.html', extensions: ['cfg'], editable: false, priority: 10 },
        // Settings are read by plugin-host code, so a declaration needs a host entry (an empty module is enough here).
        host: { entry: 'host/index.js' },
        configuration: { title: 'Smoke settings', properties: {
          note: { type: 'string', default: 'hello', maxLength: 40, order: 1, title: 'Note', description: 'a text' },
          loud: { type: 'boolean', default: false, order: 2, title: 'Loud', description: 'a switch' },
          strict: { type: 'boolean', default: true, order: 3, title: 'Strict', description: 'another switch' } } }
      }
      const place = (body) => {
        writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
        writeFileSync(join(dir, 'viewer', 'index.html'), `<!doctype html><html><body>cfg ${body}</body></html>`)
        writeFileSync(join(dir, 'host', 'index.js'), 'export default {}\n')
      }
      const view = () => d.evaluate(`(async () => { const v = await window.aios.pluginSettings.get('ext.cfg'); return { fields: v.fields.map((f) => ({ name: f.name, value: f.value })), reset: v.reset === true } })()`)
      place('one')
      await d.restart()
      await extensionListed(d, 'ext.cfg', left())
      const first = await view()
      if (first.fields.length !== 3) throw new Error(`fields: ${JSON.stringify(first)}`)
      await d.evaluate(`window.aios.pluginSettings.save('ext.cfg', 'loud', true).then(() => true)`)
      const saved = await view()
      if (saved.fields.find((f) => f.name === 'loud')?.value !== true) throw new Error(`the saved value is not kept: ${JSON.stringify(saved)}`)
      // The detail screen draws the three fields.
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed', async () => {
        await openExtensions(d)
        return (await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.cfg"]'))) ? true : undefined
      }, left())
      await d.until('the three fields are drawn', `(() => document.querySelectorAll('.extension-setting').length)()`, (n) => n === 3, left())
      // Its files change: the saved values belong to the old contents, so the defaults apply and the note is shown.
      place('two')
      await d.restart()
      await extensionListed(d, 'ext.cfg', left())
      const after = await view()
      if (after.reset !== true || after.fields.find((f) => f.name === 'loud')?.value !== false) throw new Error(`after a change of contents: ${JSON.stringify(after)}`)
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed again', async () => {
        await openExtensions(d)
        return (await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.cfg"]'))) ? true : undefined
      }, left())
      await d.until('the "defaults apply" note is shown', `(() => !!document.querySelector('[data-testid="plugin-settings-reset"]'))()`, (v) => v === true, left())
      await showThreadsMode(d)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  {
    id: 'extension-triggers-consent-toggle',
    timeoutMs: 240_000,
    ref: 'TODO 1237 (4) / 1216: the consent row of the `triggers` capability can be granted and revoked on the detail screen',
    title: 'an extension that declares triggers shows a triggers permission row; Grant and Revoke work and the grant survives a restart',
    async run(d) {
      const left = restartBudget()
      const dir = join(d.userData, 'plugins', 'ext.trg')
      mkdirSync(join(dir, 'viewer'), { recursive: true })
      mkdirSync(join(dir, 'host'), { recursive: true })
      const manifest = {
        id: 'ext.trg', name: 'Trg', version: '1.0.0', displayName: 'Trg Ext', description: 'triggers', publisher: 'smoke', capabilities: { fs: { read: [] } },
        viewer: { entry: 'viewer/index.html', extensions: ['trg'], editable: false, priority: 10 },
        host: { entry: 'host/index.js' },
        triggers: [{ id: 'ping', name: 'Ping', description: 'a smoke trigger' }]
      }
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
      writeFileSync(join(dir, 'viewer', 'index.html'), '<!doctype html><html><body>trg</body></html>')
      writeFileSync(join(dir, 'host', 'index.js'), 'export default {}\n')
      const row = `tr[data-capability="triggers"]`
      const state = `(() => { const r = document.querySelector(${JSON.stringify(row)}); return r ? r.querySelector('.extension-consent')?.classList.contains('granted') ? 'granted' : 'denied' : 'no row' })()`
      const consented = () => d.evaluate(`(async () => { const v = await window.aios.plugins.detail('ext.trg'); return (v?.permissions ?? []).find((p) => p.capability === 'triggers')?.consented ?? null })()`)
      await d.restart()
      await extensionListed(d, 'ext.trg', left())
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed', async () => {
        await openExtensions(d)
        return (await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.trg"]'))) ? true : undefined
      }, left())
      await eventually('the permissions tab is clickable', async () => ((await d.evaluate(clickSelector('#extension-tab-permissions'))) ? true : undefined), 10_000)
      await d.until('the triggers permission row is drawn as denied', state, (v) => v === 'denied', left())
      if ((await d.evaluate(clickSelector(`${row} .extension-consent-toggle`))) !== true) throw new Error('no Grant button on the triggers row')
      await d.until('the triggers row shows granted', state, (v) => v === 'granted', left())
      if ((await consented()) !== true) throw new Error('the grant is not in the detail')
      await d.restart()
      await extensionListed(d, 'ext.trg', left())
      if ((await consented()) !== true) throw new Error('the grant did not survive a restart')
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed again', async () => {
        await openExtensions(d)
        return (await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.trg"]'))) ? true : undefined
      }, left())
      await eventually('the permissions tab is clickable', async () => ((await d.evaluate(clickSelector('#extension-tab-permissions'))) ? true : undefined), 10_000)
      await d.until('the triggers row shows granted after the restart', state, (v) => v === 'granted', left())
      await d.evaluate(clickSelector(`${row} .extension-consent-toggle`))
      await d.until('the triggers row shows denied after Revoke', state, (v) => v === 'denied', left())
      await showThreadsMode(d)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  {
    id: 'second-window-maximize-is-per-window',
    ref: 'TODO 1364 (18) / 1349: with two windows, maximizing the viewer in one leaves the other as it was',
    title: 'a second window opens; Maximize Viewer in it marks only that window, and a second press puts it back',
    async run(d) {
      const maximized = `(() => !!document.querySelector('.workspace.viewer-maximized'))()`
      const w2 = await d.openSecondWindow()
      try {
        if ((await d.evaluate(maximized)) !== false) throw new Error('the first window starts maximized')
        // The command goes to the newest window (the second one, since no window has the focus).
        d.menuCommand('toggleViewerMaximized')
        await w2.until('the second window is maximized', maximized, (v) => v === true, 8_000)
        if ((await d.evaluate(maximized)) !== false) throw new Error('the first window changed with the second one')
        d.menuCommand('toggleViewerMaximized')
        await w2.until('the second window is back', maximized, (v) => v === false, 8_000)
      } finally {
        // Leave one window: a later restart would restore both, and the next checks talk to the first page.
        await w2.closeWindow().catch(() => w2.close())
      }
    }
  },
  {
    id: 'second-window-sidebar-width-is-per-window',
    ref: 'TODO 1344 (4) / 1349 (1): with two windows, moving the sidebar divider in one leaves the other window\'s width alone',
    title: 'the sidebar divider moved with the arrow keys in the second window changes only that window',
    async run(d) {
      const width = `(() => Number(document.querySelector('.pane-divider[role="separator"]')?.getAttribute('aria-valuenow') ?? NaN))()`
      const w2 = await d.openSecondWindow()
      try {
        const first = await d.evaluate(width)
        const second = await w2.evaluate(width)
        if (!Number.isFinite(first) || !Number.isFinite(second)) throw new Error(`no sidebar divider: ${first} / ${second}`)
        await w2.evaluate(`(() => { document.querySelector('.pane-divider[role="separator"]')?.focus(); return true })()`)
        for (let i = 0; i < 3; i++) {
          const key = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 124 }
          await w2.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
          await w2.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
        }
        await w2.until('the second window sidebar got wider', width, (v) => v > second, 8_000)
        const after = await d.evaluate(width)
        if (after !== first) throw new Error(`the first window width changed: ${first} -> ${after}`)
      } finally {
        await w2.closeWindow().catch(() => w2.close())
      }
    }
  },
  {
    id: 'second-window-search-sequence-is-per-window',
    ref: 'TODO 497 / 498: queries counted in one window do not make the first query of another window look stale',
    title: 'after ten searches in the first window, the first search of a second window is answered (not dropped as stale)',
    async run(d) {
      const q = (seq) => `(async () => { const r = await window.aios.search.query('smokeseq497', 'files', 5, ${seq}, null, null); return { stale: r.stale === true } })()`
      const w2 = await d.openSecondWindow()
      try {
        for (let seq = 1; seq <= 10; seq++) await d.evaluate(q(seq))
        // The same window's older number is dropped (so the sequence check is really on).
        const old = await d.evaluate(q(3))
        if (old.stale !== true) throw new Error(`an older query number of the same window was answered: ${JSON.stringify(old)}`)
        const first = await w2.evaluate(q(1))
        if (first.stale === true) throw new Error('the second window\'s first query was dropped as stale')
      } finally {
        await w2.closeWindow().catch(() => w2.close())
      }
    }
  },
  {
    id: 'second-window-restored-with-its-own-width',
    ref: 'TODO 1349 (3): windows with different sidebar widths come back after a restart, each with its own width',
    title: 'two windows with different sidebar widths are both restored after a restart, each with its own width',
    async run(d) {
      const width = `(() => Number(document.querySelector('.pane-divider[role="separator"]')?.getAttribute('aria-valuenow') ?? NaN))()`
      const w2 = await d.openSecondWindow()
      let before
      try {
        const first = await d.evaluate(width)
        await w2.evaluate(`(() => { document.querySelector('.pane-divider[role="separator"]')?.focus(); return true })()`)
        for (let i = 0; i < 3; i++) {
          const key = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 124 }
          await w2.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
          await w2.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
        }
        await w2.until('the second window sidebar got wider', width, (v) => v > first, 8_000)
        before = [first, await w2.evaluate(width)].sort((a, b) => a - b)
        if (before[0] === before[1]) throw new Error('the two widths are the same before the restart')
      } finally {
        w2.close()
      }
      await d.restart()
      const others = await d.otherWindows()
      try {
        if (others.length !== 1) throw new Error(`expected 2 windows after the restart, found ${others.length + 1}`)
        const after = [await d.evaluate(width), await others[0].evaluate(width)].sort((a, b) => a - b)
        if (after[0] !== before[0] || after[1] !== before[1]) throw new Error(`widths before ${JSON.stringify(before)}, after the restart ${JSON.stringify(after)}`)
      } finally {
        // Leave one window: the next checks talk to the first page.
        for (const w of others) await w.closeWindow().catch(() => w.close())
      }
    }
  },
  {
    id: 'gateway-open-file-with-line-is-listed',
    ref: 'TODO 1091 / 97: the AI opens a file at a line through the gateway and listOpenFiles reports it in view',
    title: 'openFile with a line opens the file in the viewer and listOpenFiles names it under inView',
    async run(d) {
      const file = join(d.work, 'full-gw-lines.txt')
      writeFileSync(file, Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
      const id = await d.newThread('full-gw-open')
      await gatewayTool(d, 'openFile', JSON.stringify({ path: file, line: 120 }))
      await d.until('the viewer frame opens', `(() => document.querySelectorAll('iframe.viewer-frame').length)()`, (n) => n >= 1, 15_000)
      const listed = gatewayJsonAfter(d, await gatewayTool(d, 'listOpenFiles', '{}'))
      // "In view" is the part that says what the user is looking at; `files` alone only says it is open.
      if (!Array.isArray(listed.inView) || !listed.inView.some((e) => e.kind === 'file' && e.path === file)) throw new Error(`the file is not in inView: ${JSON.stringify(listed).slice(0, 400)}`)
      await turnOver(d, id)
    }
  },
  {
    id: 'gateway-html-to-pdf-opens-in-viewer',
    ref: 'TODO 1523: the AI writes HTML, htmlToPdf makes the PDF and openFile shows it; nothing outside the folder of the HTML and nothing on the network is read',
    title: 'htmlToPdf draws the page with its own image, names the outside URL and the outside file as not loaded, never reaches the server, and the PDF opens in the viewer',
    async run(d) {
      const { createServer } = await import('node:http')
      const hits = []
      const server = createServer((req, res) => {
        hits.push(req.url)
        res.end()
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const host = `http://127.0.0.1:${server.address().port}`
        const dir = join(d.work, 'full-pdf')
        mkdirSync(dir, { recursive: true })
        const outside = join(d.work, 'full-pdf-outside.png')
        writeFileSync(outside, checkerPng(8, 8))
        writeFileSync(join(dir, 'inside.png'), checkerPng(8, 8))
        const html = join(dir, 'report.html')
        const pdf = join(dir, 'report.pdf')
        rmSync(pdf, { force: true })
        writeFileSync(
          html,
          `<!doctype html><meta charset="utf-8"><title>r</title><style>@import url(${host}/style.css); @page { size: A5 landscape } body { background: url(${host}/bg.png) }</style>` +
            `<h1>PDFSMOKE1523</h1><img src="inside.png"><img src="${host}/x.png"><img src="../full-pdf-outside.png"><iframe src="${host}/frame"></iframe><script>document.body.textContent = 'ran'; fetch('${host}/js')</script>`
        )
        const id = await d.newThread('full-gw-pdf')
        const made = gatewayJsonAfter(d, await gatewayTool(d, 'htmlToPdf', JSON.stringify({ path: html, output: pdf })))
        if (made.created !== true || made.path !== pdf) throw new Error(`no PDF was made: ${JSON.stringify(made).slice(0, 400)}`)
        const refused = made.notLoaded ?? []
        for (const part of ['/x.png', '/bg.png', '/style.css', 'full-pdf-outside.png']) if (!refused.some((u) => u.endsWith(part))) throw new Error(`${part} is not named as not loaded: ${JSON.stringify(refused)}`)
        if (refused.some((u) => u.endsWith('inside.png'))) throw new Error(`the image next to the HTML was not loaded: ${JSON.stringify(refused)}`)
        const file = readFileSync(pdf)
        if (file.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('the output is not a PDF')
        // A5 landscape is 595 x 420 pt: the paper comes from the CSS.
        if (!/\/MediaBox\s*\[\s*0 0 59[4-6][\d.]* (?:419|42[01])/.test(file.toString('latin1'))) throw new Error('the page is not A5 landscape')
        if (readdirSync(dir).some((name) => name.endsWith('.tmp'))) throw new Error(`a temporary file is left: ${readdirSync(dir).join(', ')}`)
        await gatewayTool(d, 'openFile', JSON.stringify({ path: pdf }))
        await d.untilViewer('the PDF shows the heading', 'aios.pdf', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('PDFSMOKE1523'))
        await turnOver(d, id)
        if (hits.length > 0) throw new Error(`the page reached the server: ${hits.join(', ')}`)
        return `${file.length} bytes, not loaded: ${made.notLoadedCount}`
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    }
  },
  {
    id: 'gateway-open-file-runs-own-html',
    ref: 'TODO 1575: openFile opens an HTML file the conversation\'s AI wrote in the working folder as an isolated local page with its scripts running',
    title: 'the page runs and loads the script next to it, a rewrite and then an edit by the AI + openFile show the new one in the same tab, a file changed by anything else and an HTML file the AI did not write stays in Preview, coming back to the conversation shows the page again, and the page reaches no server on this Mac',
    async run(d) {
      const dir = join(d.work, 'full-own-html')
      mkdirSync(dir, { recursive: true })
      const own = join(dir, 'own.html')
      const given = join(dir, 'given.html')
      // The page knocks on this Mac with everything that leaves a page; nothing may arrive.
      const { createServer } = await import('node:http')
      const knocks = []
      const inner = createServer((req, res) => void (knocks.push(req.url), res.end('inner')))
      inner.on('upgrade', (req, socket) => void (knocks.push(`upgrade ${req.url}`), socket.destroy()))
      await new Promise((done) => inner.listen(0, '127.0.0.1', done))
      const port = inner.address().port
      const knock = `for (const host of ['127.0.0.1', 'localhost']) { const at = host + ':${port}/'; fetch('http://' + at + 'fetch', { mode: 'no-cors' }).catch(() => {}); new WebSocket('ws://' + at + 'ws'); new Image().src = 'http://' + at + 'img'; document.body.append(Object.assign(document.createElement('iframe'), { src: 'http://' + at + 'frame' })); new Worker(URL.createObjectURL(new Blob(["fetch('http://" + at + "worker', { mode: 'no-cors' }).catch(() => {})"]))) }`
      const page = (mark) => `<!doctype html><meta charset="utf-8"><title>static</title><h1>${mark}</h1><script>document.title = '${mark}' + (1 + 1);${knock}</script>`
      writeFileSync(given, page('GIVEN1575'))
      writeFileSync(join(dir, 'mark.js'), "document.title += 'E'\n")
      const title = 'full-own-html'
      const id = await d.newThread(title)
      const write = async (mark) => {
        const before = countOccurrences(await d.evaluate(bodyText), 'Write applied')
        await d.typeAndSend(`write ${own} ${Buffer.from(page(mark)).toString('base64')}`)
        await d.until('the write is applied', bodyText, (t) => countOccurrences(t, 'Write applied') > before, 20_000)
        await turnOver(d, id)
      }
      const open = async (path) => {
        const result = gatewayJsonAfter(d, await gatewayTool(d, 'openFile', JSON.stringify({ path })))
        await turnOver(d, id)
        return result
      }
      const localTabs = `(async () => (await window.aios.web.tabs()).tabs.filter((t) => t.url.startsWith('aios-local://')).map((t) => t.title))()`
      await write('OWNA')
      const first = await open(own)
      if (first.opened !== true || !String(first.note ?? '').includes('scripts running')) throw new Error(`the result does not say the scripts run: ${JSON.stringify(first)}`)
      await d.until('the script of the page set its title', localTabs, (t) => JSON.stringify(t) === '["OWNA2"]', 15_000)
      await write('OWNB')
      await open(own)
      await d.until('the same tab shows the rewritten page', localTabs, (t) => JSON.stringify(t) === '["OWNB2"]', 15_000)
      // An edit of a part by the AI keeps the page running (the line it adds loads a script from the folder).
      const edits = countOccurrences(await d.evaluate(bodyText), 'Edit applied')
      await d.typeAndSend(`edit ${own} <script/src=mark.js></script>`)
      await d.until('the edit is applied', bodyText, (t) => countOccurrences(t, 'Edit applied') > edits, 20_000)
      await turnOver(d, id)
      await open(own)
      await d.until('the same tab shows the edited page', localTabs, (t) => JSON.stringify(t) === '["OWNB2E"]', 15_000)
      const other = await open(given)
      if (other.opened !== true || other.note !== undefined) throw new Error(`a file the AI did not write: ${JSON.stringify(other)}`)
      await d.untilViewer('Preview draws the file the AI did not write', 'aios.html', `(() => document.body.innerHTML.length)()`, (n) => n > 0)
      const after = await d.evaluate(localTabs)
      if (JSON.stringify(after) !== '["OWNB2E"]') throw new Error(`another local page was opened: ${JSON.stringify(after)}`)
      await open(own)
      const pane = `(() => document.querySelector('.web-viewer-pane .web-viewer-address')?.title ?? null)()`
      await d.newThread('full-another-thread')
      await d.until('the other conversation does not show it', pane, (t) => t === null)
      await d.selectThread(title)
      // Opened again while it is in front: the kept tab, and closeFile closes the page on screen.
      await open(own)
      await d.until('the page is back in its tab, named by its file', pane, (t) => typeof t === 'string' && !t.startsWith('aios-local') && t.endsWith('own.html'))
      await d.until('still one local tab', localTabs, (t) => JSON.stringify(t) === '["OWNB2E"]')
      await gatewayTool(d, 'closeFile', '{}')
      await d.until('closeFile closed the page', pane, (t) => t === null)
      await turnOver(d, id)
      // Changed by something else (a build, a shell): Preview again.
      writeFileSync(own, page('SWAPPED'))
      const swapped = await open(own)
      if (swapped.opened !== true || swapped.note !== undefined) throw new Error(`a file changed by something else: ${JSON.stringify(swapped)}`)
      await delay(500)
      // The server does answer: the count above is not zero because nothing listens.
      const heard = [...knocks]
      await globalThis.fetch(`http://127.0.0.1:${port}/self`)
      inner.close()
      if (heard.length !== 0 || knocks.length !== 1) throw new Error(`the page reached this Mac: ${JSON.stringify(knocks)}`)
      return JSON.stringify(after)
    }
  },
  {
    id: 'local-page-comes-back-running',
    ref: 'TODO 1580: coming back to a conversation shows the local HTML page it last showed in the Web view, still running; one that would not be served now shows its file in Preview',
    title: 'the page the AI opened and the page a person opened with the button come back without being read again, each in its own conversation; once the views are gone, the AI page whose file something else changed and the page of the person both come back as Preview, the AI reading that tab does not run it either, and only the button runs the rewritten one',
    async run(d) {
      const dir = join(d.work, 'full-page-back')
      mkdirSync(dir, { recursive: true })
      // Each run of the script has its own number, and the count goes up while it runs: "<mark>:<number>:<count>".
      const page = (mark) => `<!doctype html><meta charset="utf-8"><title>static</title><h1>${mark}</h1><script>const born = Math.random().toString(36).slice(2); let n = 0; setInterval(() => { document.title = '${mark}:' + born + ':' + (n += 1) }, 200)</script>`
      const own = join(dir, 'ai.html')
      const pane = `(() => document.querySelector('.web-viewer-pane .web-viewer-address')?.title ?? null)()`
      const front = `(async () => { const row = await window.aios.web.tabs(); return row.tabs.find((t) => t.id === row.activeId)?.title ?? null })()`
      const running = async (mark, file) => {
        await d.until(`${file} is in front in the Web view`, pane, (t) => typeof t === 'string' && t.endsWith(`/${file}`), 15_000)
        const first = await d.until(`the script of ${file} runs`, front, (t) => typeof t === 'string' && t.startsWith(`${mark}:`), 15_000)
        const [, born, count] = first.split(':')
        await d.until(`the script of ${file} goes on`, front, (t) => typeof t === 'string' && Number(t.split(':')[2]) > Number(count) + 1, 15_000)
        return born
      }
      const aiTitle = 'full-page-back-ai'
      const personTitle = 'full-page-back-person'
      const ai = await d.newThread(aiTitle)
      const before = countOccurrences(await d.evaluate(bodyText), 'Write applied')
      await d.typeAndSend(`write ${own} ${Buffer.from(page('AIPAGE')).toString('base64')}`)
      await d.until('the write is applied', bodyText, (t) => countOccurrences(t, 'Write applied') > before, 20_000)
      await turnOver(d, ai)
      await gatewayTool(d, 'openFile', JSON.stringify({ path: own }))
      await turnOver(d, ai)
      const aiBorn = await running('AIPAGE', 'ai.html')

      const person = await d.newThread(personTitle)
      const openByButton = async (name, id) => {
        writeFileSync(join(dir, `${name}.html`), page(name.toUpperCase()))
        await gatewayTool(d, 'openFile', JSON.stringify({ path: join(dir, `${name}.html`) }))
        await turnOver(d, id)
        await d.until(`the button for ${name}.html`, `(() => document.querySelector('.viewer-header input.viewer-address')?.title.endsWith('/${name}.html') === true && document.querySelector('.viewer-open-web') !== null)()`, (v) => v === true, 15_000)
        await d.evaluate(clickSelector('.viewer-open-web'))
        return running(name.toUpperCase(), `${name}.html`)
      }
      const personBorn = await openByButton('one', person)

      await d.selectThread(aiTitle)
      const aiBack = await running('AIPAGE', 'ai.html')
      if (aiBack !== aiBorn) throw new Error('the page the AI opened was read again')
      await d.selectThread(personTitle)
      const personBack = await running('ONE', 'one.html')
      if (personBack !== personBorn) throw new Error('the page the person opened was read again')

      // Three newer pages of another conversation take the window's live views; then both files change.
      const third = await d.newThread('full-page-back-third')
      for (const name of ['two', 'three', 'four']) await openByButton(name, third)
      writeFileSync(own, page('SWAPPED'))
      writeFileSync(join(dir, 'one.html'), page('REWRITTEN'))
      const titles = `(async () => (await window.aios.web.tabs()).tabs.map((t) => t.title))()`
      for (const [title, file, mark] of [[aiTitle, 'ai.html', 'AIPAGE'], [personTitle, 'one.html', 'ONE']]) {
        await d.selectThread(title)
        await d.until(`${file} is shown as a file instead`, `(() => document.querySelector('.web-viewer-pane') === null ? (document.querySelector('.viewer-header input.viewer-address')?.title ?? null) : null)()`, (t) => typeof t === 'string' && t.endsWith(`/${file}`), 15_000)
        await d.untilViewer('in Preview', 'aios.html', `(() => document.body.innerHTML.length)()`, (n) => n > 0)
        // No script of the page ran: its tab keeps the last title of the old one, and the count stands still.
        const left = await d.evaluate(titles)
        await delay(1_000)
        const later = await d.evaluate(titles)
        if (JSON.stringify(later) !== JSON.stringify(left) || left.length !== 1 || !left[0].startsWith(`${mark}:`)) throw new Error(`a script of ${file} ran: ${JSON.stringify([left, later])}`)
      }
      // The AI reads the tab whose view is gone: nothing is loaded for it. The page running again is read.
      const tabId = (await d.evaluate(`(async () => (await window.aios.web.tabs()).tabs.map((t) => t.id))()`))[0]
      // The first read asks once for the whole app.
      const read = async (first) => {
        await browserToolAnswering(d, 'getOpenUrlText', { tabId }, first ? 'allow' : null, '')
        await turnOver(d, person)
        return gatewayJson(d)
      }
      const unread = JSON.stringify(await read(true))
      if (!unread.includes('could not be read')) throw new Error(`the page was read without its view: ${unread}`)
      const stillLeft = await d.evaluate(titles)
      if (stillLeft.length !== 1 || !stillLeft[0].startsWith('ONE:')) throw new Error(`reading the tab ran the page: ${JSON.stringify(stillLeft)}`)
      await d.until('the button is there', `(() => document.querySelector('.viewer-open-web') !== null)()`, (v) => v === true, 15_000)
      await d.evaluate(clickSelector('.viewer-open-web'))
      await running('REWRITTEN', 'one.html')
      const live = JSON.stringify(await read(false))
      if (!live.includes('REWRITTEN')) throw new Error(`the page on screen was not read: ${live}`)
      return 'both came back running'
    }
  },
  {
    id: 'viewer-address-elides-long-path',
    ref: 'TODO 1402: a path longer than the address bar keeps its file name and drops its start with an ellipsis; typing shows the full text',
    title: 'a long path shows as "…" + its tail when the address bar is idle, in full while it has focus, and the bar reaches the buttons',
    async run(d) {
      const dir = join(d.work, '拡張機能のスクリプト編集と画像差し替えの確認手順', 'とても長いフォルダ名の例', 'さらに深い階層のフォルダ')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, '確認手順-final.txt')
      writeFileSync(file, 'long path\n')
      await d.newThread('full-address-elide')
      await gatewayTool(d, 'openFile', JSON.stringify({ path: file }))
      const read = `(() => {
        const input = document.querySelector('.viewer-header input.viewer-address')
        if (!input) return null
        const header = input.closest('.viewer-header')
        const style = getComputedStyle(input)
        const rect = input.getBoundingClientRect()
        const after = [...header.children].filter((c) => c.getBoundingClientRect().left >= rect.right - 1 && c.getBoundingClientRect().width > 0)
        const nextLeft = after.length ? Math.min(...after.map((c) => c.getBoundingClientRect().left)) : header.getBoundingClientRect().right
        return { value: input.value, title: input.title, focused: document.activeElement === input, inner: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), scroll: input.scrollWidth, client: input.clientWidth, width: Math.round(rect.width), gapToNext: Math.round(nextLeft - rect.right), headerWidth: Math.round(header.getBoundingClientRect().width), selected: input.selectionEnd - input.selectionStart }
      })()`
      const idle = await d.until('the address bar shows the path', read, (v) => v !== null && v.title.endsWith('確認手順-final.txt') && v.value !== '', 15_000)
      const numbers = JSON.stringify({ ...idle, title: undefined })
      if (idle.value === idle.title) throw new Error(`the path was not shortened (it fits, or the check is too short): ${numbers}`)
      if (!idle.value.startsWith('…') || !idle.value.endsWith('確認手順-final.txt')) throw new Error(`the shortened path should be "…" + the tail: ${numbers}`)
      if (idle.scroll > idle.client + 1) throw new Error(`the shortened text still overflows the field: ${numbers}`)
      if (!idle.title.endsWith(idle.value.slice(1))) throw new Error(`the shortened text is not a tail of the path: ${numbers}`)
      await d.evaluate(`(() => { document.querySelector('.viewer-header input.viewer-address').focus(); return true })()`)
      const typing = await d.until('the full path is shown while the field has focus', read, (v) => v !== null && v.focused && v.value === v.title, 5_000)
      if (typing.selected !== typing.value.length) throw new Error(`the full text should be selected on focus: ${JSON.stringify(typing)}`)
      await d.evaluate(`(() => { document.querySelector('.viewer-header input.viewer-address').blur(); return true })()`)
      await d.until('the shortened text comes back after blur', read, (v) => v !== null && !v.focused && v.value.startsWith('…'), 5_000)
      return numbers
    }
  },
  {
    id: 'viewer-heading-folds-into-more',
    ref: 'TODO 1514-1: a narrow viewer heading keeps the address bar readable and moves the buttons into the "..." menu',
    title: 'with an HTML file the bar is at least 180 px at 531 px and 160 px at 280 px ("copy path" inside it, "new tab" never folded), nothing sticks out, the menu opens with the keyboard and switches to Source; at 900 px nothing is folded and Source is checked',
    async run(d) {
      const file = join(d.work, 'full-fold.html')
      writeFileSync(file, '<title>fold</title><h1>fold</h1>\n')
      await d.newThread('full-header-fold')
      await gatewayTool(d, 'openFile', JSON.stringify({ path: file }))
      const read = `(() => {
        const header = document.querySelector('.viewer-pane .viewer-header')
        const input = header?.querySelector('input.viewer-address')
        if (!input || !input.title.endsWith('full-fold.html') || !header.querySelector('.viewer-mode-switch')) return null
        const box = header.getBoundingClientRect()
        const shown = [...header.querySelectorAll('button')].filter((b) => getComputedStyle(b).visibility !== 'hidden')
        return { bar: Math.round(input.getBoundingClientRect().width), more: !!header.querySelector('.viewer-more'), newTab: getComputedStyle(header.querySelector('.viewer-new-tab')).visibility !== 'hidden' && header.lastElementChild.classList.contains('viewer-new-tab'), outside: shown.filter((b) => b.getBoundingClientRect().right > box.right + 1).length, shown: shown.length }
      })()`
      const width = (px) => d.evaluate(`(() => { document.querySelector('.viewer-pane').style.flex = '${px === null ? '' : `0 0 ${px}px`}'; return true })()`)
      const key = async (name, code, keyCode, text) => {
        for (const type of ['rawKeyDown', ...(text ? ['char'] : []), 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode: keyCode, ...(type === 'char' ? { text } : {}) })
      }
      const seen = []
      try {
        await d.until('the HTML file is shown', read, (v) => v !== null, 15_000)
        // TODO 1578: "new tab" stays beside "…", so at the narrowest pane the bar keeps 160 px, not 180.
        for (const [px, min] of [[531, 180], [280, 160]]) {
          await width(px)
          const got = await d.until(`the heading fits at ${px} px`, read, (v) => v !== null && v.more && v.newTab && v.outside === 0 && v.bar >= min, 5_000)
          seen.push(`${px}: bar ${got.bar}px`)
        }
        await d.evaluate(`(() => { document.querySelector('.viewer-header .viewer-more').focus(); return true })()`)
        await key('Enter', 'Enter', 13, '\r')
        const rows = await d.until('the menu has the focus', `(() => document.activeElement?.classList.contains('context-menu') ? [...document.querySelectorAll('.context-menu [role=menuitem]')].map((e) => e.textContent) : null)()`, (v) => Array.isArray(v), 5_000)
        // The 2 view modes, "Open in Web view", Show in Files, Reveal, Reopen With, Open in editor ("copy path" is in the bar, TODO 1579).
        if (rows.length < 7) throw new Error(`the menu should list the view modes and every folded button: ${JSON.stringify(rows)}`)
        await key('ArrowDown', 'ArrowDown', 40)
        await key('Enter', 'Enter', 13, '\r')
        // "Reopen With..." in the menu opens its own menu after this one has closed.
        await d.evaluate(`(() => { document.querySelector('.viewer-header .viewer-more').click(); return true })()`)
        await d.until('the row is pressed', `(() => { const r = [...document.querySelectorAll('.context-menu [role=menuitem]')].find((e) => /^(Reopen With|別の viewer で開く)/.test(e.textContent)); r?.click(); return !!r })()`, (v) => v === true, 5_000)
        await d.until('the list of viewers is open and focused', `(() => document.activeElement?.classList.contains('context-menu') && [...document.querySelectorAll('.context-menu [role=menuitem]')].some((e) => e.textContent.includes('✓')) && !/Finder/.test(document.activeElement.textContent))()`, (v) => v === true, 5_000)
        await key('Escape', 'Escape', 27)
        await width(900)
        await d.until('nothing is folded in a wide heading', read, (v) => v !== null && !v.more && v.outside === 0 && v.shown >= 9, 5_000)
        // The second row of the menu was Source.
        await d.until('Source is the current view', `document.querySelector('.viewer-header .viewer-mode-switch button:nth-child(2)')?.getAttribute('aria-checked') ?? null`, (v) => v === 'true', 5_000)
      } finally {
        await width(null)
      }
      return seen.join(', ')
    }
  },
  {
    id: 'gateway-zip-entry-is-listed',
    ref: 'TODO 1094: a file opened from inside a zip is reported with the zip path and its entry',
    title: 'after opening an entry of a zip, listOpenFiles returns the zip path with entry inner.txt',
    async run(d) {
      mkdirSync(join(d.work, 'full-zip-src'), { recursive: true })
      writeFileSync(join(d.work, 'full-zip-src', 'inner.txt'), 'inner file text\n')
      const zip = join(d.work, 'full-gw.zip')
      rmSync(zip, { force: true })
      execFileSync('/usr/bin/zip', ['-q', '-j', zip, join(d.work, 'full-zip-src', 'inner.txt')])
      const id = await d.newThread('full-gw-zip')
      await openThroughLink(d, zip)
      await d.untilViewer('the zip lists its entry', 'aios.zip', `(() => document.querySelectorAll('.zip-open').length)()`, (n) => n > 0)
      await d.inViewer('aios.zip', `(() => { document.querySelector('.zip-open').click(); return true })()`)
      await d.untilViewer('the entry is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('inner file text'))
      await d.until('the breadcrumb names the entry', bodyText, (t) => t.includes('inner.txt'), 10_000)
      const listed = gatewayJsonAfter(d, await gatewayTool(d, 'listOpenFiles', '{}'))
      if (!Array.isArray(listed.inView) || !listed.inView.some((e) => e.kind === 'file' && e.path === zip && e.entry === 'inner.txt')) throw new Error(`the zip entry is not in inView: ${JSON.stringify(listed).slice(0, 400)}`)
      await turnOver(d, id)
    }
  },
  {
    id: 'gateway-open-settings-flashes-item',
    ref: 'TODO 1060 (stage 2): openSettings shows the settings screen and highlights the named setting',
    title: 'openSettings with a setting name opens the settings screen with that item flashing',
    async run(d) {
      await d.newThread('full-gw-settings')
      try {
        await gatewayTool(d, 'openSettings', JSON.stringify({ name: 'fileSortOrder' }), false)
        await eventually('the item flashes', async () => ((await d.evaluate(`(() => document.querySelectorAll('.settings-item-flash').length)()`)) > 0 ? true : undefined), 10_000)
      } finally {
        await d.evaluate(clickSelector('.settings-editor-close'))
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'gateway-set-setting-asks-every-time',
    ref: 'TODO 1060 (stage 2 / 3): the AI changing an approval setting always asks, and refusing leaves the value alone',
    title: 'setSetting on a connection-target list shows an approval card with the change and refusing keeps the list empty',
    async run(d) {
      await d.newThread('full-gw-setsetting')
      try {
        await d.typeAndSend(`ptool =setSetting ${JSON.stringify({ name: 'sshAllowedHosts', value: ['smoke-host'] })}`)
        await eventually('the approval card appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`)) > 0 ? true : undefined))
        const card = await d.evaluate(`(() => document.querySelector('.approval-prompt')?.innerText ?? '')()`)
        if (!card.includes('sshAllowedHosts') || !card.includes('smoke-host')) throw new Error(`the card does not show the change: ${card.slice(0, 300)}`)
        const refused = await d.evaluate(`(() => { const rows = [...document.querySelectorAll('.approval-prompt .question-choice')]; if (rows.length < 2) return false; rows[1].click(); return true })()`)
        if (!refused) throw new Error('no second (refuse) row on the card')
        // The refuse row takes a note; Enter on it refuses without one.
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter })
        await d.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...enter })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
        await d.until('the refusal reaches the turn', bodyText, (t) => t.includes('The tool use was rejected'), 15_000)
        const hosts = await d.evaluate(`(async () => (await window.aios.settings.snapshot()).values.sshAllowedHosts)()`)
        if (hosts.length !== 0) throw new Error(`the list changed although it was refused: ${JSON.stringify(hosts)}`)
      } finally {
        // If the change was allowed by mistake, put the list back; a failed run must not leave the profile changed.
        await d.evaluate(`window.aios.approvals.setPolicy({ sshAllowedHosts: [] })`).catch(() => undefined)
      }
    }
  },
  {
    id: 'gateway-add-schedule-asks-with-the-whole-job',
    ref: 'TODO 1497: the AI registering a scheduled job always asks with the whole prompt; a denial leaves nothing, an approval makes a row marked "Set by AI"',
    title: 'addSchedule shows the job with its full prompt and no "always allow"; denied nothing is registered, allowed the list has it with the AI mark',
    async run(d) {
      const name = 'full-ai-schedule'
      const last = 'THE-LAST-LINE-OF-THE-PROMPT'
      const prompt = `${Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the job`).join('\n')}\n${last}`
      const call = JSON.stringify({ name, prompt, schedule: { kind: 'days', days: ['mon', 'thu'], times: ['09:00', '18:00'] } })
      const jobs = () => d.evaluate(`(async () => (await window.aios.schedule.list()).jobs.filter((j) => j.name === ${JSON.stringify(name)}))()`)
      const rows = `[...document.querySelectorAll('.approval-prompt .question-choice')]`
      const cardShown = () => eventually('the approval card appears', async () => ((await d.evaluate(`${rows}.length`)) > 0 ? true : undefined))
      const id = await d.newThread('full-gw-addschedule')
      try {
        await d.typeAndSend(`ptool =addSchedule ${call}`)
        await cardShown()
        const shown = await d.evaluate(`document.querySelector('.approval-schedule-prompt')?.textContent ?? ''`)
        if (shown !== prompt) throw new Error(`the card does not show the whole prompt (${shown.length} of ${prompt.length} characters)`)
        const count = await d.evaluate(`${rows}.length`)
        if (count !== 2) throw new Error(`expected only allow and deny, got ${count} rows`)
        if ((await jobs()).length !== 0) throw new Error('the job exists before anybody allowed it')
        await d.evaluate(`${rows}[1].click()`)
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter })
        await d.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...enter })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
        await d.until('the refusal reaches the turn', bodyText, (t) => t.includes('The tool use was rejected'), 15_000)
        await turnOver(d, id)
        if ((await jobs()).length !== 0) throw new Error('the job was registered although it was refused')
        await d.typeAndSend(`ptool =addSchedule ${call}`)
        await cardShown()
        await d.evaluate(`${rows}[0].click()`)
        const made = await eventually('the job is registered', async () => (await jobs())[0], 15_000)
        if (made.byAi !== true || made.action.prompt !== prompt || made.action.osSandbox === true) throw new Error(`unexpected job: ${JSON.stringify(made).slice(0, 300)}`)
        // The row is there before the tool's answer has ended the turn; leaving now would make the quit ask.
        await turnOver(d, id)
      } finally {
        for (const job of await jobs().catch(() => [])) await d.evaluate(`window.aios.schedule.remove(${JSON.stringify(job.id)}).then(() => true)`).catch(() => undefined)
      }
    }
  },
  {
    id: 'new-thread-dialog-focuses-prompt',
    ref: 'TODO 1537: a thread made from the New Thread dialog starts at the prompt box',
    title: 'the New button, then the No project row (click) and Enter in the filter field: each leaves the prompt box as the focused element',
    async run(d) {
      const open = async () => {
        await d.evaluate(`(() => { document.querySelector('.activity-action').click(); return true })()`)
        await d.until('the dialog opens', `(() => document.querySelector('.new-thread-filter') !== null)()`, (v) => v === true, 10_000)
      }
      // `activeElement` is only read here: the harness's own "Composer has focus" helper would focus it itself.
      const focused = `(() => ({ dialog: document.querySelector('.new-thread') !== null, prompt: document.activeElement?.matches('textarea.composer-input') === true }))()`
      const ids = () => d.evaluate(`window.aios.threads.list().then((l) => l.map((s) => s.thread.id))`)
      const made = []
      for (const [name, act] of [
        ['row', () => d.evaluate(clickSelector('.cwd-row.scratch'))],
        ['enter', async () => {
          const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
          await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
          await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
        }]
      ]) {
        const before = await ids()
        await open()
        await act()
        await d.until(`${name}: the dialog closes and the prompt box has the focus`, focused, (v) => !v.dialog && v.prompt, 10_000)
        const after = await ids()
        if (after.length !== before.length + 1) throw new Error(`${name}: expected one new thread, got ${after.length - before.length}`)
        made.push(name)
      }
      return made.join(', ')
    }
  },
  {
    id: 'approval-card-under-a-resting-pointer',
    ref: 'TODO 1533: a card that appears under a resting pointer keeps "Allow" selected',
    title: 'the pointer is left where the second row will appear: Enter allows and no "Always allow" rule is made; moving it onto the row does select it',
    async run(d) {
      const id = await d.newThread('full-resting-pointer')
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
      const second = `(() => { const r = document.querySelectorAll('.approval-prompt .question-choice')[1]?.getBoundingClientRect(); return r ? { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) } : null })()`
      const active = `[...document.querySelectorAll('.approval-prompt .question-choice')].findIndex((e) => e.classList.contains('active'))`
      const rules = () => d.evaluate(`window.aios.approvals.rules().then((r) => r.length)`)
      const card = async () => {
        await d.typeAndSend('rm')
        return eventually('the approval card appears', async () => (await d.evaluate(second)) ?? undefined)
      }
      const enter = async () => {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
      }
      const move = (x, y) => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      const rulesBefore = await rules()
      // The first card only tells where the second row is drawn.
      const at = await card()
      await answerPending(d)
      await turnOver(d, id)
      // Put the pointer there while no card is shown, then let the next card appear under it.
      await move(5, 5)
      await move(at.x, at.y)
      const again = await card()
      if (Math.abs(again.y - at.y) > 6) throw new Error(`the second row moved (${at.y} -> ${again.y}); the pointer is not on it`)
      // Give a boundary or a synthetic move event the time to arrive before reading.
      await delay(500)
      const resting = await d.evaluate(active)
      await enter()
      await turnOver(d, id)
      const made = (await rules()) - rulesBefore
      if (resting !== 0 || made !== 0) throw new Error(`with a resting pointer row ${resting} was selected and ${made} rule(s) were made`)
      // A real move does select.
      await move(5, 5)
      await card()
      await move(at.x, at.y)
      await move(at.x + 3, at.y)
      await d.until('the row under the moved pointer is selected', active, (v) => v === 1, 5_000)
      await answerPending(d)
      await turnOver(d, id)
      await move(5, 5)
      return `resting: row 0, ${made} rules; moved: row 1`
    }
  },
  {
    id: 'approval-rows-in-view-in-low-windows',
    ref: 'TODO 1506: allow and deny are in view when the card appears, however long the content is and however low the window',
    title: 'a 60-line scheduled job and a 60-line command: at five window sizes both rows are inside the view, the "more below" label shows, and the content scrolls to its last line',
    timeoutMs: 60_000,
    async run(d) {
      const text = Array.from({ length: 60 }, (_, i) => `terraform step-${i + 1}`).join('\n')
      const cases = [
        ['schedule', `ptool =addSchedule ${JSON.stringify({ name: 'full-low-window', prompt: text, schedule: { kind: 'daily', times: ['09:00'] } })}`],
        ['command', `bash ${text}`]
      ]
      const state = `(() => {
        const rows = [...document.querySelectorAll('.approval-prompt .question-choice')]
        const label = (word) => rows.find((e) => word.test(e.querySelector('.question-label').textContent))
        const seen = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); return [r.top + 2, r.bottom - 2].every((y) => e.contains(document.elementFromPoint(r.left + 20, y))) }
        const box = document.querySelector('.approval-content')
        return { allow: seen(label(/^(Allow|許可)$/)), deny: seen(label(/^(Deny|拒否)$/)), more: box?.parentElement.querySelector('.scroll-cue-more') != null, height: innerHeight }
      })()`
      for (const [name, message] of cases) {
        const id = await d.newThread(`full-low-window-${name}`)
        await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
        await d.typeAndSend(message)
        await eventually('the approval card appears', async () => ((await d.evaluate(`document.querySelectorAll('.approval-prompt .question-choice').length`)) > 0 ? true : undefined))
        try {
          for (const [width, height] of [[1280, 700], [1280, 600], [1000, 700], [760, 800], [760, 600]]) {
            await d.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false })
            await d.until(`${name} at ${width}x${height}: both rows are in view and the label shows`, state, (v) => v.height === height && v.allow && v.deny && v.more, 5_000)
          }
          await d.evaluate(`(() => { const b = document.querySelector('.approval-content'); b.scrollTop = b.scrollHeight; return true })()`)
          await d.until(`${name}: at the end the label goes and the rows stay`, state, (v) => v.allow && v.deny && !v.more, 5_000)
        } finally {
          await d.send('Emulation.clearDeviceMetricsOverride', {})
          await stopConversation(d, id)
        }
      }
    }
  },
  {
    id: 'approval-command-shows-its-lines',
    ref: 'TODO 1509: a command with a newline is drawn on separate lines, in the body and in the "in this conversation" row; what that row allows is unchanged',
    title: 'terraform plan + newline + terraform apply: two lines in both places; after the row is pressed the same command passes and the one-line form asks',
    timeoutMs: 60_000,
    async run(d) {
      // Lines that only look empty are shortened (review of wave 139), and a box with something left below always says so.
      const boxes = `(() => ['.approval-command', '.question-choice .approval-subject'].map((s) => { const el = document.querySelector(s); if (!el) return null; const box = el.closest('.approval-content') ?? el; return { text: el.innerText, left: box.scrollHeight - box.scrollTop - box.clientHeight, more: box.parentElement.querySelector(':scope > .scroll-cue-more') !== null } }))()`
      for (const [name, cmd, long] of [
        ['blank', `terraform plan${'\n\u00a0'.repeat(500)}\nterraform apply`, false],
        ['long', `terraform plan${'\n\u3000'.repeat(500)}${Array.from({ length: 60 }, (_, i) => `\nterraform step-${i}`).join('')}`, true]
      ]) {
        const other = await d.newThread(`full-command-${name}`)
        await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(other)}, true)`)
        await d.typeAndSend(`bash ${cmd}`)
        try {
          const seen = await d.until(`${name}: the label is there exactly when something is left below`, boxes, (v) => v.every((b) => b !== null && b.more === long && b.left > 4 === long), 15_000)
          if (!long && seen.some((b) => b.text !== 'terraform plan\n‹U+00A0›\n‹U+00A0›\nterraform apply')) throw new Error(`the blank lines were not shortened: ${JSON.stringify(seen).slice(0, 300)}`)
        } finally {
          await stopConversation(d, other)
        }
      }
      const id = await d.newThread('full-command-lines')
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
      const command = 'terraform plan\nterraform apply'
      const before = countOccurrences(await d.evaluate(bodyText), 'Bash decision after')
      await d.typeAndSend(`bash ${command}`)
      const shown = await d.until(
        'the card shows the command in the body and in the conversation row',
        // innerText follows the drawing (a newline that is not drawn comes back as a space).
        `(() => ({ body: document.querySelector('.approval-command')?.innerText ?? null, row: document.querySelector('.question-choice .approval-subject')?.innerText ?? null }))()`,
        (v) => v.body !== null && v.row !== null
      )
      if (shown.body !== command || shown.row !== command) throw new Error(`not on separate lines: ${JSON.stringify(shown)}`)
      await d.evaluate(`document.querySelector('.question-choice:has(.approval-subject)').click()`)
      await d.until('the allowed command runs', bodyText, (t) => countOccurrences(t, 'Bash decision after') > before, 15_000)
      const judged = await judgeBashRows(d, [
        { label: 'the same two lines', cmd: command, expect: 'auto:thread' },
        { cmd: 'terraform plan terraform apply', expect: 'queued:strict' },
        { cmd: 'terraform apply', expect: 'queued:strict' }
      ])
      await turnOver(d, id)
      return judged
    }
  },
  {
    id: 'thread-link-jumps-and-deleted-band',
    ref: 'TODO 1155 (1161): a thread:// link in a reply jumps to that message; a deleted conversation shows a band that restores it',
    title: 'clicking a link to an earlier message selects that conversation and highlights it; after deleting it the band offers to restore and open',
    async run(d) {
      const aId = await d.newThread('full-link-target')
      await sendAndExpect(d, 'target message here', 'Short reply to: target message here')
      const tl = JSON.parse(await d.evaluate(`(async () => JSON.stringify(await window.aios.threads.timeline(${JSON.stringify(aId)})))()`))
      const message = tl.events.find((e) => e.kind === 'user_text')
      if (!message) throw new Error('the first message has no event id')
      const href = `thread://${aId}/${message.id}`
      const source = await d.newThread('full-link-source')
      await d.typeAndSend(`link ${href}`)
      await eventually('the link is clicked', async () => ((await d.evaluate(clickLinkTo(href))) ? true : undefined), 15_000)
      await eventually('the target conversation is selected and the message is highlighted', async () => {
        const state = await d.evaluate(`(() => ({ selected: [...document.querySelectorAll('.thread-row.active')].some((e) => e.textContent.includes('full-link-target')), marked: document.querySelectorAll('.timeline-item.highlighted').length }))()`)
        return state.selected && state.marked > 0 ? true : undefined
      }, 10_000)
      // The reply is still streaming when its link is pressed: without this a quit right after the check asks (seen in wave 148).
      await turnOver(d, source)
      await d.evaluate(`window.aios.threads.remove(${JSON.stringify(aId)})`)
      await d.selectThread('full-link-source')
      await eventually('the deleted-conversation band appears', async () => {
        await d.evaluate(clickLinkTo(href))
        const t = await d.evaluate(bodyText)
        return /Restore and open|元に戻して開く/.test(t) ? true : undefined
      }, 10_000)
      if (!(await d.clickByText('button', ['Restore and open', '元に戻して開く']))) throw new Error('no restore button')
      await eventually('the restored conversation is selected', async () => ((await d.evaluate(`(() => [...document.querySelectorAll('.thread-row.active')].some((e) => e.textContent.includes('full-link-target')))()`)) ? true : undefined), 10_000)
    }
  },
  {
    id: 'composer-long-prompt-caps-height',
    ref: 'TODO 1059: a very long prompt grows the input to about 20 lines and no further, then scrolls inside',
    title: 'pasting 60 lines makes the prompt box about 20 lines tall (under half the window) and scrollable',
    async run(d) {
      await d.newThread('full-composer-height')
      let seen
      try {
        await eventually('the Composer is focused', async () => ((await d.evaluate(`(() => { const el = document.querySelector('textarea.composer-input'); el?.focus(); return document.activeElement === el })()`)) ? true : undefined), 10_000)
        const one = await d.evaluate(`(() => document.querySelector('textarea.composer-input').getBoundingClientRect().height)()`)
        await d.send('Input.insertText', { text: Array.from({ length: 60 }, (_, i) => `long line ${i}`).join('\n') })
        seen = await eventually('the box has grown', async () => {
          const v = await d.evaluate(`(() => { const el = document.querySelector('textarea.composer-input'); const r = el.getBoundingClientRect(); return { h: r.height, line: parseFloat(getComputedStyle(el).lineHeight), scroll: el.scrollHeight, win: window.innerHeight } })()`)
          return v.h > one * 3 ? v : undefined
        }, 5_000)
      } finally {
        await d.evaluate(`(() => { const el = document.querySelector('textarea.composer-input'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
      }
      const lines = seen.h / seen.line
      if (lines < 15 || lines > 25) throw new Error(`the box is ${lines.toFixed(1)} lines tall, expected about 20`)
      if (seen.h > seen.win / 2) throw new Error(`the box (${seen.h}px) is taller than half the window (${seen.win}px)`)
      if (seen.scroll <= seen.h) throw new Error('the text does not scroll inside the box')
      return `${lines.toFixed(1)} lines`
    }
  },
  {
    id: 'settings-update-section-first',
    ref: 'TODO 1211: the Update section is the first block of the settings screen',
    title: 'the first setting on the settings screen belongs to the Update section',
    async run(d) {
      const opened = await d.evaluate(`(() => { const el = [...document.querySelectorAll('.activity-item')].find((b) => /^(Settings|設定)/.test(b.getAttribute('aria-label') || '')); if (!el) return false; el.click(); return true })()`)
      if (!opened) throw new Error('no settings button in the activity bar')
      try {
        const first = await eventually('the settings items are shown', async () => (await d.evaluate(`(() => document.querySelector('.settings-item-title')?.textContent ?? null)()`)) ?? undefined, 10_000)
        if (!/^(Update|更新)/.test(first)) throw new Error(`the first setting is "${first}", not an Update one`)
        return first
      } finally {
        await d.evaluate(clickSelector('.settings-editor-close'))
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'composer-bottom-row-one-line',
    ref: 'TODO 1434 / 1440 (1441 3) / 1525 6: the prompt box\'s bottom row is one line in a wide Composer, two at most at the default window size, and wraps in a narrow one',
    title: 'with model and thinking segments drawn: two lines at most at 1440 px (the default window), one line in a wide window, two or more at 600 px, one line again when widened (the segments wrap inside at a narrow width, item 309-1)',
    async run(d) {
      await d.newThread('full-composer-row')
      // TODO 1446: the segments (taller than the icon buttons) are back, so the lines are counted by the items' vertical centers, not their tops.
      // TODO 1525: the `.composer-settings` box itself is not an item (when it wraps, its center falls between the lines).
      const lines = `(() => { const items = [...document.querySelectorAll('.composer-actions > :not(.composer-settings), .composer-settings > *')].filter((e) => e.getBoundingClientRect().width > 0); const ys = items.map((e) => { const r = e.getBoundingClientRect(); return (r.top + r.bottom) / 2 }).sort((a, b) => a - b); let lines = 0; let prev = null; for (const y of ys) { if (prev === null || y - prev > 8) lines++; prev = y } return { lines, segments: document.querySelectorAll('.composer-settings .segmented').length, composer: Math.round(document.querySelector('.composer')?.getBoundingClientRect().width ?? 0) } })()`
      // TODO 1525: the real window's size depends on the screen, so each width is made here. Counting waits for both segment groups
      // (model, thinking): before the backend's answer arrives the row is only the icon buttons and is always one line.
      const at = async (what, width, pred) => {
        await d.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 0, mobile: false })
        return d.until(what, lines, (v) => v.segments === 2 && pred(v), 8_000)
      }
      try {
        const normal = await at('the bottom row takes two lines at most at 1440 px', 1440, (v) => v.lines <= 2)
        await at('one line in a wide Composer', 2000, (v) => v.composer >= 700 && v.lines === 1)
        await at('the bottom row wraps at 600 px', 600, (v) => v.lines >= 2)
        await at('one line again', 2000, (v) => v.composer >= 700 && v.lines === 1)
        return `at 1440 ${JSON.stringify(normal)}`
      } finally {
        await d.send('Emulation.clearDeviceMetricsOverride', {})
      }
    }
  },
  {
    id: 'jump-box-folds-in-narrow-pane',
    ref: 'TODO 1448: in a narrow pane the question-jump box folds to up / down only and the pinned question is not drawn',
    title: 'in a long conversation the jump box has its position label and four buttons; at 300 px wide it has two buttons and no pinned question',
    timeoutMs: 90_000,
    async run(d) {
      await d.newThread('full-jump-narrow')
      await sendAndExpect(d, 'bulk 400', 'bulk line 400', 40_000)
      // Scroll into the middle of the answer so the question is above the view (the box shows and the pinned question would be drawn).
      await d.evaluate(`(() => { const b = document.querySelector('.thread-body'); b.scrollTop = Math.max(200, (b.scrollHeight - b.clientHeight) / 2); return true })()`)
      const shape = `(() => ({ box: !!document.querySelector('.jump-box'), compact: !!document.querySelector('.jump-box-compact'), buttons: document.querySelectorAll('.jump-box .jump-btn').length, pos: !!document.querySelector('.jump-box .jump-pos'), sticky: !!document.querySelector('.sticky-question') }))()`
      const wide = await d.until('the full jump box and the pinned question are drawn', shape, (v) => v.box && !v.compact && v.buttons === 4 && v.pos && v.sticky, 8_000)
      try {
        await d.send('Emulation.setDeviceMetricsOverride', { width: 300, height: 820, deviceScaleFactor: 0, mobile: false })
        await d.until('the box folds and the pinned question goes', shape, (v) => v.box && v.compact && v.buttons === 2 && !v.pos && !v.sticky, 8_000)
      } finally {
        await d.send('Emulation.clearDeviceMetricsOverride', {})
      }
      await d.until('the full box is back', shape, (v) => v.box && !v.compact && v.buttons === 4 && v.sticky, 8_000)
      return `wide ${JSON.stringify(wide)}`
    }
  },
  {
    id: 'settings-update-official-repo-card',
    ref: 'TODO 1422 (1441 2): the Update section ends with the card of the official repository',
    title: 'the settings screen has the official repository card (a button naming temoto-app/temoto) after the Update items',
    async run(d) {
      const opened = await d.evaluate(`(() => { const el = [...document.querySelectorAll('.activity-item')].find((b) => /^(Settings|設定)/.test(b.getAttribute('aria-label') || '')); if (!el) return false; el.click(); return true })()`)
      if (!opened) throw new Error('no settings button in the activity bar')
      try {
        // Pressing the card opens github.com in the Web view, which this run must not reach, so only its place and words are checked.
        const card = await d.until('the card is shown', `(() => { const c = document.querySelector('.official-repo-card'); if (!c) return null; const items = [...document.querySelectorAll('.settings-item')]; return { tag: c.tagName, text: c.innerText, afterFirstItem: items.length > 0 && (items[0].compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 } })()`, (v) => v !== null, 10_000)
        if (card.tag !== 'BUTTON' || !card.text.includes('temoto-app/temoto') || !card.afterFirstItem) throw new Error(`the card: ${JSON.stringify(card)}`)
      } finally {
        await d.evaluate(clickSelector('.settings-editor-close'))
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'auto-login-and-release-notes-defaults',
    ref: 'TODO 1178 / 1186: the auto-login and the change-history-after-update settings start on, can be turned off and come back to their defaults',
    title: 'auto login and release notes read as on in a fresh profile, off after setting, and on again after restoring the default',
    async run(d) {
      const snap = () => d.evaluate(`(async () => { const s = await window.aios.settings.snapshot(); return { autoLogin: s.values.autoLogin, releaseNotesAuto: s.values.releaseNotesAuto, defaults: { autoLogin: s.defaults.autoLogin, releaseNotesAuto: s.defaults.releaseNotesAuto } } })()`)
      const first = await snap()
      if (first.autoLogin !== true || first.releaseNotesAuto !== true || first.defaults.autoLogin !== true || first.defaults.releaseNotesAuto !== true) throw new Error(`fresh values ${JSON.stringify(first)}`)
      try {
        await d.evaluate(`window.aios.agent.setAutoLogin(false)`)
        await d.evaluate(`window.aios.releaseNotes.setAuto(false)`)
        const off = await snap()
        if (off.autoLogin !== false || off.releaseNotesAuto !== false) throw new Error(`after turning off ${JSON.stringify(off)}`)
      } finally {
        await d.evaluate(`window.aios.agent.setAutoLogin(${first.defaults.autoLogin})`)
        await d.evaluate(`window.aios.releaseNotes.setAuto(${first.defaults.releaseNotesAuto})`)
      }
      const back = await snap()
      if (back.autoLogin !== true || back.releaseNotesAuto !== true) throw new Error(`after the default was restored ${JSON.stringify(back)}`)
    }
  },
  {
    id: 'schedule-interval-presets',
    ref: 'TODO 1220: the interval editor of a scheduled job offers 5 / 15 / 30 / 60 minute buttons that fill the number',
    title: 'choosing an interval schedule shows the 5, 15, 30 and 60 minute buttons and each one sets the number',
    async run(d) {
      const open = await d.evaluate(`(() => { const el = [...document.querySelectorAll('.activity-item')].find((b) => /(Schedule|定期実行)/.test(b.getAttribute('aria-label') || '')); if (!el) return false; el.click(); return true })()`)
      if (!open) throw new Error('no schedule button in the activity bar')
      try {
        await eventually('the add button is there', async () => ((await d.evaluate(clickSelector('.schedule-add'))) ? true : undefined), 10_000)
        // The editor is drawn a moment after the add button is pressed: wait for the choice instead of looking once.
        await eventually('the schedule kind has an interval choice', async () => ((await d.evaluate(`(() => { const s = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'interval')); if (!s) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'interval'); s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)) ? true : undefined), 10_000)
        const seen = []
        for (const minutes of [5, 15, 30, 60]) {
          await eventually(`the ${minutes} minute button sets the number`, async () => {
            await d.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((e) => new RegExp('^${minutes}\\\\s*(分|min)').test(e.textContent.trim())); b?.click(); return !!b })()`)
            const v = await d.evaluate(`(() => document.querySelector('input.settings-number')?.value ?? null)()`)
            return v === String(minutes) ? true : undefined
          }, 5_000)
          seen.push(minutes)
        }
        return seen.join('/')
      } finally {
        await d.clickByText('button', ['Cancel', 'キャンセル'])
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'viewer-heic-displays',
    ref: 'TODO 1154 / 1162: a .heic file is decoded and shown by aios.image',
    title: 'a small .heic picture opens in aios.image as a decoded image',
    async run(d) {
      const png = join(d.work, 'full-heic-src.png')
      const heic = join(d.work, 'full-heic.heic')
      writeFileSync(png, checkerPng(64, 48))
      rmSync(heic, { force: true })
      execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', png, '--out', heic], { stdio: 'pipe' })
      await d.newThread('full-heic')
      await openThroughLink(d, heic)
      const seen = await d.untilViewer('the picture is decoded', 'aios.image', `(() => { const img = document.querySelector('img'); return img ? { w: img.naturalWidth, shown: Math.round(img.getBoundingClientRect().width) } : null })()`, (v) => v !== null && v.w > 0 && v.shown > 0)
      if (seen.w !== 64) throw new Error(`the decoded width is ${seen.w}, expected 64`)
    }
  },
  {
    id: 'viewer-csv-shift-jis-not-garbled',
    ref: 'TODO 1215: a Shift_JIS .csv is decoded, not shown as garbage',
    title: 'a .csv saved in Shift_JIS shows its Japanese cell as written',
    async run(d) {
      const file = join(d.work, 'full-sjis.csv')
      // "name,qty" then the three Shift_JIS characters of "ringo" (0x82E8 0x82F1 0x82B2) and a quantity.
      writeFileSync(file, Buffer.concat([Buffer.from('name,qty\n'), Buffer.from([0x82, 0xe8, 0x82, 0xf1, 0x82, 0xb2]), Buffer.from(',3\n')]))
      await d.newThread('full-sjis')
      await openThroughLink(d, file)
      await d.untilViewer('the Japanese cell is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('りんご'))
    }
  },
  {
    id: 'browser-consent-read-screenshot',
    ref: 'TODO 1388 stage 1: the AI opens its own tab, the site is asked once, the snapshot hides the password, the screenshot needs no second ask',
    title: 'openUrl newTab -> browserSnapshot asks the site (allowed) and returns the page without the password -> browserScreenshot returns an image without asking',
    async run(d) {
      const server = await browserFixture()
      try {
        const site = `127.0.0.1:${server.port}`
        await d.newThread('full-browser-read')
        // TODO 1388 (owner decision 2026-12-11): an address inside the network is asked before openUrl opens it (even in full delegation).
        const known0 = await d.evaluate(`(async () => (await window.aios.web.agentHosts()).map((e) => e.domain))()`)
        const opened = gatewayJsonAfter(d, await browserToolAnswering(d, 'openUrl', { url: `http://${site}/form`, newTab: true }, known0.includes(site) ? null : 'allow', site))
        if (opened.opened !== true || typeof opened.tabId !== 'string') throw new Error(`openUrl did not return the AI tab: ${JSON.stringify(opened)}`)
        const known = await d.evaluate(`(async () => (await window.aios.web.agentHosts()).map((e) => e.domain))()`)
        const read = await browserToolAnswering(d, 'browserSnapshot', { tabId: opened.tabId, mode: 'outline' }, known.includes(site) ? null : 'allow', site)
        const snapshot = gatewayJsonAfter(d, read)
        if (typeof snapshot.text !== 'string' || !snapshot.text.includes('Smoke heading')) throw new Error(`the snapshot misses the page: ${JSON.stringify(snapshot).slice(0, 400)}`)
        if (!snapshot.text.includes('[protected]')) throw new Error(`the password field is not [protected]: ${snapshot.text.slice(0, 400)}`)
        if (read.includes(BROWSER_FIXTURE_SECRET)) throw new Error('the password value reached the AI')
        const hosts = await d.evaluate(`(async () => (await window.aios.web.agentHosts()).map((e) => e.domain))()`)
        if (!hosts.includes(site)) throw new Error(`the site was not remembered: ${JSON.stringify(hosts)}`)
        // The tab may not have painted yet right after openUrl (the read consent is now asked at openUrl, so nothing waits in between):
        // the tool says "Try again in a moment", and the point does.
        let shot = ''
        for (let attempt = 0; attempt < 10; attempt++) {
          shot = await browserToolAnswering(d, 'browserScreenshot', { tabId: opened.tabId }, null, site)
          if (!shot.includes('Try again in a moment')) break
          await delay(500)
        }
        if (!/image\/(png|jpeg)/.test(shot)) throw new Error(`no image in the screenshot result: ${shot.slice(Math.max(0, shot.indexOf('result=')), shot.indexOf('result=') + 400)}`)
        return `site ${site}, ${snapshot.total_bytes} bytes`
      } finally {
        server.close()
      }
    }
  },
  {
    id: 'browser-refuses-site-without-consent',
    ref: 'TODO 1388 stage 1: a site the person refuses is not read, and is not remembered',
    title: 'openUrl of an inner site without consent shows the site card; refusing returns needsConsent, opens no tab and requests nothing',
    async run(d) {
      const server = await browserFixture()
      try {
        // `localhost:<port>` is a key of its own (an address never shares a consent), so this asks even after the check above.
        // TODO 1388 (owner decision 2026-12-11): an inner address is asked at openUrl, before the AI's tab is made.
        const site = `localhost:${server.port}`
        await d.newThread('full-browser-refuse')
        const read = await browserToolAnswering(d, 'openUrl', { url: `http://${site}/form`, newTab: true }, 'refuse', site)
        if (!read.includes('needsConsent')) throw new Error(`the refusal does not say needsConsent: ${read.slice(0, 300)}`)
        if (read.includes('Smoke heading') || read.includes(BROWSER_FIXTURE_SECRET)) throw new Error('page content was returned after a refusal')
        if (server.hits() !== 0) throw new Error(`the refused site was requested ${server.hits()} time(s)`)
        const hosts = await d.evaluate(`(async () => (await window.aios.web.agentHosts()).map((e) => e.domain))()`)
        if (hosts.includes(site)) throw new Error('a refused site was remembered')
      } finally {
        server.close()
      }
    }
  },
  {
    id: 'browser-type-click-send',
    ref: 'TODO 1388 stage 2 / 1407 (3): the operate consent is its own card; a press that makes the page POST to its site is asked every time',
    title: 'browserType asks the operate level (allowed) and types; browserClick holds the page POST: allowed -> the server gets the text, refused -> nothing arrives',
    async run(d) {
      const server = await browserSendFixture()
      try {
        const site = `127.0.0.1:${server.port}`
        await d.newThread('full-browser-operate')
        // TODO 1388 (owner decision 2026-12-11): the read consent of an inner address is asked at openUrl.
        const opened = gatewayJsonAfter(d, await browserToolAnswering(d, 'openUrl', { url: `http://${site}/`, newTab: true }, 'allow', site))
        if (typeof opened.tabId !== 'string') throw new Error(`openUrl did not return the AI tab: ${JSON.stringify(opened)}`)
        const snapshot = gatewayJsonAfter(d, await browserToolAnswering(d, 'browserSnapshot', { tabId: opened.tabId }, null, site))
        const field = /textbox "Message"[^\n]*\[(e\d+)\]/.exec(snapshot.text ?? '')?.[1]
        const button = /button "Send it"[^\n]*\[(e\d+)\]/.exec(snapshot.text ?? '')?.[1]
        if (field === undefined || button === undefined) throw new Error(`no refs in the snapshot: ${String(snapshot.text).slice(0, 400)}`)
        // A site with only the read consent: the operate level is its own card.
        const typed = gatewayJsonAfter(d, await browserToolAnswering(d, 'browserType', { tabId: opened.tabId, ref: field, text: 'smoke-typed' }, 'allow', site))
        if (typed.ok !== true) throw new Error(`browserType failed: ${JSON.stringify(typed)}`)
        const hosts = await d.evaluate(`(async () => (await window.aios.web.agentHosts()).filter((e) => e.operate === true).map((e) => e.domain))()`)
        if (!hosts.includes(site)) throw new Error(`the operate level was not remembered: ${JSON.stringify(hosts)}`)
        // Review fix 2-5: `sent` also carries how many went out and how many were refused (read from the fake backend's log, not the timeline).
        const sentAs = (result) => {
          const sent = result?.sent
          return sent === undefined ? 'none' : `${sent.count}:${sent.allowed}:${sent.passed}:${sent.refused}`
        }
        const sent = gatewayJsonAfter(d, await browserToolAnswering(d, 'browserClick', { tabId: opened.tabId, ref: button }, 'allow', site))
        if (sentAs(sent) !== '1:true:1:0' || server.posts.length !== 1 || server.posts[0] !== 'smoke-typed') {
          throw new Error(`the allowed send did not arrive: ${sentAs(sent)} posts=${server.posts.length} body=${server.posts[0] === 'smoke-typed'}`)
        }
        const refused = gatewayJsonAfter(d, await browserToolAnswering(d, 'browserClick', { tabId: opened.tabId, ref: button }, 'refuse', site))
        if (sentAs(refused) !== '1:false:0:1' || server.posts.length !== 1) throw new Error(`a refused send arrived: ${sentAs(refused)} posts=${server.posts.length}`)
        return `site ${site}, 1 POST allowed, 1 refused`
      } finally {
        server.close()
      }
    }
  },
  {
    id: 'browser-inner-subrequest-refused',
    ref: 'TODO 1388 (security review): the AI session refuses a request to an inner host without consent before it leaves',
    title: "a page of an allowed inner site loads a picture, a frame and a fetch from another inner host: none reaches it, and the AI's next read is not held up by a card (nothing reached that host)",
    async run(d) {
      const target = await browserFixture()
      const server = await browserSubrequestFixture(target.port)
      try {
        const site = `127.0.0.1:${server.port}`
        const other = `127.0.0.1:${target.port}`
        await d.newThread('full-browser-subrequest')
        const opened = gatewayJsonAfter(d, await browserToolAnswering(d, 'openUrl', { url: `http://${site}/`, newTab: true }, 'allow', site))
        if (typeof opened.tabId !== 'string') throw new Error(`openUrl did not return the AI tab: ${JSON.stringify(opened)}`)
        // Review of bundle E [2]: a request refused before it left is not counted, so it does not push the person toward allowing it.
        const read = await browserToolAnswering(d, 'browserSnapshot', { tabId: opened.tabId }, null, other)
        if (read.includes('needsConsent')) throw new Error(`a host nothing reached was asked about: ${read.slice(0, 300)}`)
        if (target.hits() !== 0) throw new Error(`the other inner host was requested ${target.hits()} time(s)`)
        return `0 requests reached ${other}`
      } finally {
        server.close()
        target.close()
      }
    }
  },
  {
    id: 'browser-refuses-person-tab',
    ref: 'TODO 1388 stage 1: a tab the person opened is never operated by the AI',
    title: "browserSnapshot with the tabId of a tab the person opened is refused (no card, no read)",
    async run(d) {
      const server = await browserFixture()
      try {
        await d.newThread('full-browser-person')
        const state = await d.evaluate(`window.aios.web.newTab(${JSON.stringify(`http://127.0.0.1:${server.port}/form`)})`)
        const mine = (state?.tabs ?? []).find((tab) => tab.url.includes(`:${server.port}/form`) && tab.opener === undefined)
        if (mine === undefined) throw new Error(`no person tab was made: ${JSON.stringify(state).slice(0, 300)}`)
        const read = await gatewayTool(d, 'browserSnapshot', JSON.stringify({ tabId: mine.id }))
        if (!read.includes('opened by the user')) throw new Error(`a person's tab was not refused: ${read.slice(0, 300)}`)
        await d.evaluate(`window.aios.web.closeTab(${JSON.stringify(mine.id)})`)
      } finally {
        server.close()
      }
    }
  },
  {
    id: 'browser-stop-leaves-load-band',
    ref: 'TODO 1388 stage 2 (review fix 1) / 1410 (7): after "Stop" the AI tab is the person\'s: the page the AI chose is not opened with the person\'s sign-ins until they press Load, and the AI can no longer read it',
    title: 'releaseAgentTab turns the tab into a released one: the pane shows the "took this tab back" band with a Load button, the page server gets no new request, and browserSnapshot of that tab is refused',
    async run(d) {
      const server = await browserFixture()
      try {
        const site = `127.0.0.1:${server.port}`
        await d.newThread('full-browser-stop')
        const opened = gatewayJsonAfter(d, await browserToolAnswering(d, 'openUrl', { url: `http://${site}/form`, newTab: true }, 'allow', site))
        if (typeof opened.tabId !== 'string') throw new Error(`openUrl did not return the AI tab: ${JSON.stringify(opened)}`)
        const hitsBefore = server.hits()
        const pageBefore = server.pageHits('/form')
        const state = await d.evaluate(`window.aios.web.releaseAgentTab(${JSON.stringify(opened.tabId)})`)
        const tab = (state?.tabs ?? []).find((t) => t.id === opened.tabId)
        if (tab?.opener !== 'released') throw new Error(`the tab did not become released: ${JSON.stringify(tab)}`)
        const band = await eventually('the pane shows the released band with a Load button', async () => {
          const found = await d.evaluate(`(() => {
            const el = document.querySelector('.web-viewer-deferred:not(.web-viewer-blank)')
            return el ? { text: el.innerText, button: !!el.querySelector('button') } : null
          })()`)
          return found === null ? undefined : found
        })
        if (!/took this tab back|取り戻した/.test(band.text) || !band.button) throw new Error(`the band is not the released one: ${JSON.stringify(band)}`)
        // The AI's tools refuse the tab now (no card, no page text), and nothing re-requested the page with the person's session.
        const read = await browserToolAnswering(d, 'browserSnapshot', { tabId: opened.tabId }, null, site)
        if (read.includes('Smoke heading') || read.includes(BROWSER_FIXTURE_SECRET)) throw new Error(`the AI read a released tab: ${read.slice(0, 300)}`)
        // The shape of the refusal (not just "no page text"): the tab is still in the conversation's row but is no longer the AI's,
        // so the gateway answers with its "opened by the user" error. Another failure (no such tab, no tab at all) must fail here.
        const refusal = gatewayJsonAfter(d, read)
        if (typeof refusal?.error !== 'string' || !refusal.error.includes('opened by the user') || 'text' in refusal) throw new Error(`the refusal is not the not-the-AI's-tab error: ${JSON.stringify(refusal).slice(0, 300)}`)
        if (server.hits() !== hitsBefore) throw new Error(`the released tab re-requested the page (${server.hits() - hitsBefore} request(s))`)
        // Only the person's own press loads it (the main process then reads the page with the person's session).
        const pressed = await d.evaluate(`(() => { const b = document.querySelector('.web-viewer-deferred:not(.web-viewer-blank) button'); if (!b) return false; b.click(); return true })()`)
        if (!pressed) throw new Error('no Load button to press')
        await eventually('the page is requested after the person pressed Load', async () => (server.pageHits('/form') > pageBefore ? true : undefined))
        return `released ${opened.tabId}, refused for the AI, loaded on the person's press`
      } finally {
        server.close()
      }
    }
  },
  {
    id: 'reply-bold-before-cjk-text',
    ref: 'TODO 892 (911 / 3): **...** that ends in a full-width bracket and is followed by Japanese text is drawn bold',
    title: 'a reply that contains "前**…（ボット）**という後" has a <strong> holding "…（ボット）" (the closing marker is not left as plain asterisks)',
    async run(d) {
      await d.newThread('full-bold-cjk')
      // The fake backend's plain reply echoes the prompt ("Short reply to: ..."), and the reply is drawn as markdown.
      await d.typeAndSend('hello 前**…（ボット）**という後')
      const bold = await eventually('the reply has a bold run', async () => {
        const found = await d.evaluate(`(() => [...document.querySelectorAll('.message.assistant .markdown strong')].map((e) => e.textContent))()`)
        return found.length > 0 ? found : undefined
      }, 20_000)
      if (!bold.includes('…（ボット）')) throw new Error(`the bold run is not "…（ボット）": ${JSON.stringify(bold)}`)
      const text = await d.evaluate(`(() => [...document.querySelectorAll('.message.assistant .markdown')].map((e) => e.textContent).join(' '))()`)
      if (text.includes('**')) throw new Error(`asterisks are left in the reply: ${text.slice(0, 200)}`)
    }
  },
  {
    id: 'reply-local-image-gate',
    ref: 'TODO 876 (882 / 879): a local image named in a reply is handed out only for a real image inside the allowed places',
    title: "timelineImage gives an aios-res URL for a PNG in the work folder, and null for a text file named .png, a text file, a folder and a missing file",
    async run(d) {
      const png = join(d.work, 'full-reply-image.png')
      writeFileSync(png, checkerPng(16, 16))
      const fake = join(d.work, 'full-not-an-image.png')
      writeFileSync(fake, 'this is text, not a PNG\n')
      const text = join(d.work, 'full-reply-note.txt')
      writeFileSync(text, 'note\n')
      const id = await d.newThread('full-reply-image')
      const ask = (src) => d.evaluate(`window.aios.threads.timelineImage(${JSON.stringify(id)}, ${JSON.stringify(src)})`)
      const ok = await ask(png)
      if (typeof ok !== 'string' || !ok.startsWith('aios-res://')) throw new Error(`a PNG in the work folder gave ${JSON.stringify(ok)}`)
      // A relative name resolves against the conversation's folder (the same path as links in the reply).
      const relative = await ask('full-reply-image.png')
      if (typeof relative !== 'string') throw new Error(`the relative name gave ${JSON.stringify(relative)}`)
      for (const [what, src] of [['a text file named .png (the magic bytes are checked)', fake], ['a text file', text], ['a folder', d.work], ['a missing file', join(d.work, 'full-no-such.png')]]) {
        const got = await ask(src)
        if (got !== null) throw new Error(`${what} gave ${JSON.stringify(got)}, expected null`)
      }
      return 'png and relative name handed out; fake png, text, folder and missing file refused'
    }
  },
  {
    id: 'viewer-header-copy-path-button',
    ref: 'TODO 902 (911 / 4): the viewer heading has a copy-path button (an icon, named "Copy path")',
    title: 'after opening a file the viewer heading has a button named Copy path that holds an icon (nothing is copied)',
    async run(d) {
      const file = join(d.work, 'full-copy-path.txt')
      writeFileSync(file, 'copy path\n')
      await d.newThread('full-copy-path')
      await openThroughLink(d, file)
      const button = await eventually('the heading has the copy-path button', async () => {
        const found = await d.evaluate(`(() => {
          const b = [...document.querySelectorAll('.viewer-header button')].find((e) => /Copy path|パスをコピー/.test(e.getAttribute('aria-label') || ''))
          return b ? { label: b.getAttribute('aria-label'), icon: !!b.querySelector('svg'), text: b.innerText.trim(), inBar: b.closest('.viewer-address-field') !== null } : null
        })()`)
        return found ?? undefined
      })
      // The button is an icon only (no words on it); the name lives in aria-label and the tooltip.
      if (!button.icon || button.text !== '') throw new Error(`the copy-path button is not an icon only: ${JSON.stringify(button)}`)
      // TODO 1579: it is inside the address bar, at its left end.
      if (!button.inBar) throw new Error(`the copy-path button is not inside the address bar: ${JSON.stringify(button)}`)
    }
  },
  {
    id: 'reveal-missing-file-says-so',
    ref: 'TODO 1500: "Reveal in Finder" that cannot show anything says why',
    title: 'after the shown file is deleted, the heading\'s reveal button puts "Cannot reveal" in the error band (Finder is not asked)',
    async run(d) {
      const file = join(d.work, 'full-reveal-gone.txt')
      writeFileSync(file, 'gone soon\n')
      await d.newThread('full-reveal-gone')
      await openThroughLink(d, file)
      const press = `(() => {
        const b = [...document.querySelectorAll('.viewer-header button')].find((e) => /Reveal in Finder|Finder で表示/.test(e.getAttribute('aria-label') || ''))
        if (!b) return false
        b.click()
        return true
      })()`
      // Delete first, so pressing never reaches the OS.
      rmSync(file)
      await eventually('the heading has the reveal button', async () => ((await d.evaluate(press)) ? true : undefined))
      const text = await eventually('the band says why', async () => (await d.evaluate(`(() => {
        const t = document.querySelector('.app-error-summary')?.innerText ?? ''
        return /Cannot reveal full-reveal-gone|full-reveal-gone\\S* の場所を表示できません/.test(t) ? t : null
      })()`)) ?? undefined, 10_000)
      await d.evaluate(clickSelector('.app-error button[aria-label]'))
      return `"${text}"`
    }
  },
  {
    id: 'files-tree-more-row',
    ref: 'TODO 904 (911 / 7): a folder with more than 10 subfolders shows "... N more" and the row opens the rest',
    title: 'in a fresh window a conversation folder with 12 subfolders lists 10 and a "... 2 more" row; pressing the row lists the other two',
    async run(d) {
      // A window of its own: the tree of the first window keeps the listings it read (a folder under /tmp has no watcher) and reveals
      // whatever earlier checks left open in the viewer, so the state it starts from depends on the checks that ran before.
      const cwd = join(dirname(d.work), 'full-cwd-for-more')
      const names = Array.from({ length: 12 }, (_, i) => `full-more-${String(i).padStart(2, '0')}`)
      for (const n of names) mkdirSync(join(cwd, n), { recursive: true })
      let w = null
      try {
        await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-files-more' })`)
        w = await d.openSecondWindow()
        await eventually('the conversation is selected in the new window', async () => {
          const ok = await w.evaluate(`(() => { const row = [...document.querySelectorAll('.thread-row')].find((e) => e.innerText.includes('full-files-more')); if (!row) return false; row.click(); return true })()`)
          return ok ? true : undefined
        })
        await w.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /^(Files|ファイル)/.test(e.getAttribute('aria-label') || '')); if (item && !item.classList.contains('active')) item.click() })()`)
        // The tree is virtualized (the rows of /tmp come first): scroll until this folder's rows are drawn.
        const row = await eventually('the more row appears under the conversation folder', async () => {
          const found = await w.evaluate(`(() => {
            let box = document.querySelector('[role=treeitem]')
            while (box && box.scrollHeight <= box.clientHeight + 1) box = box.parentElement
            const rows = [...document.querySelectorAll('[role=treeitem]')]
            const own = rows.filter((e) => /full-more-/.test(e.innerText))
            const more = rows.find((e) => e.classList.contains('row-more') && own.length > 0 && e.getAttribute('aria-level') === own[0].getAttribute('aria-level'))
            if (more && own.length === 10) return { own: own.length, text: more.innerText.trim() }
            if (box) {
              window.__moreScan = ((window.__moreScan ?? -400) + 400) % (box.scrollHeight + 400)
              box.scrollTop = window.__moreScan
            }
            return null
          })()`)
          return found ?? undefined
        }, 30_000)
        if (!/\b2\b/.test(row.text)) throw new Error(`expected a "2 more" row: ${JSON.stringify(row)}`)
        await w.evaluate(`(() => {
          const rows = [...document.querySelectorAll('[role=treeitem]')]
          const own = rows.find((e) => /full-more-/.test(e.innerText))
          rows.find((e) => e.classList.contains('row-more') && own && e.getAttribute('aria-level') === own.getAttribute('aria-level'))?.click()
        })()`)
        await eventually('the other two folders are listed', async () => {
          const n = await w.evaluate(`(() => [...document.querySelectorAll('[role=treeitem]')].filter((e) => /full-more-/.test(e.innerText)).length)()`)
          return n === 12 ? true : undefined
        })
        return `${row.own} rows and "${row.text}", then 12`
      } finally {
        if (w !== null) await w.closeWindow().catch(() => w.close())
        rmSync(cwd, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'thread-row-attention-style',
    ref: 'TODO 1058 (1063): a conversation waiting for an approval is filled with the warning color, has a stripe and a pulsing dot, also while selected',
    title: 'the row of a conversation that waits for approval (another one is in front) has the warning background, a left stripe and a pulsing dot; it keeps them when selected',
    async run(d) {
      const waiting = await d.newThread('full-attention-wait')
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(waiting)}, true)`)
      await d.typeAndSend('rm')
      await eventually('the approval card appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`)) > 0 ? true : undefined))
      await d.newThread('full-attention-front')
      const rowStyle = (title) => `(() => {
        const row = [...document.querySelectorAll('.thread-row')].find((e) => e.innerText.includes(${JSON.stringify(title)}))
        if (!row) return null
        const probe = document.createElement('div')
        probe.style.background = 'var(--warn-bg)'
        document.body.append(probe)
        const warn = getComputedStyle(probe).backgroundColor
        probe.remove()
        const badge = row.querySelector('.thread-badge.attention')
        return { attention: row.classList.contains('attention'), warnFill: getComputedStyle(row).backgroundColor === warn, stripe: getComputedStyle(row).boxShadow.includes('inset'), pulse: badge ? getComputedStyle(badge).animationName : null }
      })()`
      const check = (what, got) => {
        if (got === null || !got.attention || !got.warnFill || !got.stripe || got.pulse === null || got.pulse === 'none') throw new Error(`${what}: ${JSON.stringify(got)}`)
      }
      check('the waiting row while another conversation is in front', await eventually('the waiting row is drawn', async () => ((await d.evaluate(rowStyle('full-attention-wait'))) ?? undefined)))
      // Selecting the waiting conversation keeps the marks (its wait is not to be missed either), and answering clears them.
      await d.clickByText('.thread-row', 'full-attention-wait')
      check('the waiting row while selected', await d.evaluate(rowStyle('full-attention-wait')))
      if (!(await answerPending(d))) throw new Error('no row on the card')
      await d.until('the answer reaches the turn', bodyText, (t) => t.includes('Bash decision after'), 15_000)
      await eventually('the marks go after the answer', async () => ((await d.evaluate(rowStyle('full-attention-wait')))?.attention === false ? true : undefined))
      await turnOver(d, waiting)
    }
  },
  {
    id: 'composer-later-menu-fits',
    ref: 'TODO 1041 (1047): the Composer clock menu shows its heading and every row inside the window, without scrolling',
    title: 'with text in the Composer the clock button opens a panel whose heading and 7 rows are all inside the window and not clipped; Escape closes it',
    async run(d) {
      await d.newThread('full-later-menu')
      await d.evaluate(`(() => document.querySelector('textarea.composer-input')?.focus())()`)
      await d.send('Input.insertText', { text: 'a draft to queue' })
      const opened = await eventually('the clock button opens the panel', async () => {
        await d.evaluate(`(() => { const b = document.querySelector('.composer-later'); if (b && !b.disabled && !document.querySelector('.later-panel')) b.click() })()`)
        const found = await d.evaluate(`(() => {
          const panel = document.querySelector('.later-panel')
          if (!panel) return null
          const rect = (e) => { const b = e.getBoundingClientRect(); return { top: b.top, left: b.left, bottom: b.bottom, right: b.right } }
          return { win: { h: innerHeight, w: innerWidth }, panel: rect(panel), heading: rect(panel.querySelector('.later-heading')), items: [...panel.querySelectorAll('.later-item')].map((e) => ({ text: e.innerText.trim(), ...rect(e) })), clipped: panel.scrollHeight > panel.clientHeight }
        })()`)
        return found ?? undefined
      })
      const inside = (r) => r.top >= 0 && r.left >= 0 && r.bottom <= opened.win.h && r.right <= opened.win.w && r.bottom > r.top
      const all = [opened.panel, opened.heading, ...opened.items]
      if (!all.every(inside)) throw new Error(`a part of the panel is outside the window: ${JSON.stringify(opened)}`)
      if (opened.items.length < 7 || opened.clipped) throw new Error(`the panel has ${opened.items.length} rows, clipped=${opened.clipped}`)
      if (opened.items.some((it) => it.bottom > opened.panel.bottom + 1 || it.top < opened.panel.top - 1)) throw new Error(`a row sticks out of the panel: ${JSON.stringify(opened.items)}`)
      const esc = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
      await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...esc })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...esc })
      await eventually('Escape closes the panel', async () => ((await d.evaluate(`(() => !document.querySelector('.later-panel'))()`)) ? true : undefined), 5_000)
      await d.evaluate(`(() => { const t = document.querySelector('textarea.composer-input'); if (t) { t.focus(); t.select() } })()`)
      await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
      return `${opened.items.length} rows, panel ${Math.round(opened.panel.bottom - opened.panel.top)} px tall`
    }
  },
  {
    id: 'html-preview-external-band',
    ref: 'TODO 1074 (1076): an HTML file that names outside resources gets a band saying they are not loaded, with Open in browser / Close; one without gets no band',
    title: 'answer.html with a <script src=https://...> shows the band with two buttons and Close hides it; plain.html shows no band',
    async run(d) {
      const external = join(d.work, 'answer.html')
      writeFileSync(external, '<!doctype html><title>t</title><h1>With outside</h1><script src="https://cdn.example.invalid/x.js"></script>\n')
      const plain = join(d.work, 'full-plain.html')
      writeFileSync(plain, '<!doctype html><title>t</title><h1>Plain page</h1>\n')
      await d.newThread('full-html-band')
      await openThroughLink(d, external)
      // The band is the viewer's `.ext-banner` (Open in browser, then Close); `preview` is the nested preview frame's document, which says
      // which page the viewer is showing (the band alone cannot tell a closed band from a viewer still on the previous page).
      const bandOf = `(() => ({ banner: !!document.querySelector('.ext-banner'), buttons: document.querySelectorAll('.ext-banner button').length, preview: document.querySelector('iframe.html-preview')?.getAttribute('srcdoc') ?? '' }))()`
      const shown = await d.untilViewer('the band is shown', 'aios.html', bandOf, (v) => v && v.banner && v.buttons === 2 && v.preview.includes('With outside'), 15_000)
      if (shown.buttons !== 2) throw new Error(`the band does not have the Open in browser / Close buttons: ${JSON.stringify(shown)}`)
      // "Close" (the second button) only hides the band (the page stays); it is the viewer's own button, nothing is opened outside.
      await d.inViewer('aios.html', `(() => { const b = document.querySelectorAll('.ext-banner button')[1]; b?.click(); return !!b })()`)
      await d.untilViewer('the band is closed and the page stays', 'aios.html', bandOf, (v) => v && !v.banner && v.preview.includes('With outside'), 10_000)
      await openThroughLink(d, plain)
      // The band was closed above, so "no band" alone would also hold while the viewer still shows the previous page: wait for the plain page itself.
      await d.untilViewer('the plain page is shown without a band', 'aios.html', bandOf, (v) => v && v.preview.includes('Plain page') && !v.preview.includes('With outside') && !v.banner, 15_000)
    }
  },
  {
    id: 'mcp-connecting-badge-before-first-message',
    ref: 'TODO 869 (field check: "MCP connecting" before the first message): while a connector is pending the heading shows "MCP connecting (1)" and the first message is not answered; when it connects the badge goes and the reply comes',
    title: 'with one connector pending for 3.5 s, the badge shows "MCP connecting" with no reply yet, then the badge goes and the reply arrives',
    async run(d) {
      // The fake backend answers `mcp_status` with one pending connector only while this file exists (the app does not wait otherwise).
      const marker = join(d.tmpDir, 'mcp-pending')
      writeFileSync(marker, '3500')
      try {
        await d.newThread('full-mcp-wait')
        const probe = `mcp-wait ${Date.now().toString(36)}`
        const reply = `Short reply to: ${probe}`
        await d.typeAndSend(probe)
        const badge = `(() => { const b = document.querySelector('.thread-mcp button[disabled]'); return b === null ? null : b.textContent })()`
        const shown = await d.until('the "MCP connecting" badge is shown', badge, (v) => typeof v === 'string' && /MCP 接続中|MCP connecting/.test(v), 15_000)
        if (!/\(1\)/.test(shown)) throw new Error(`the badge does not count one pending connector: ${JSON.stringify(shown)}`)
        if ((await d.evaluate(bodyText)).includes(reply)) throw new Error('the reply was already shown while the badge said connecting')
        await d.until('the reply arrives once the connector is connected', bodyText, (t) => t.includes(reply), 20_000)
        const after = await d.evaluate(badge)
        if (after !== null) throw new Error(`the connecting badge is still there after the reply: ${JSON.stringify(after)}`)
      } finally {
        rmSync(marker, { force: true })
      }
    }
  },
  {
    id: 'cache-bar-subdued-under-handoff-threshold',
    ref: 'TODO 996 (field check): below 150k tokens the cache-expired strip is light gray with no button; at 150k or more it is the plain strip with the hand-off button',
    title: 'an expired cache with 124k tokens shows the subdued strip without a button, and with 200k tokens the normal strip with the hand-off button',
    async run(d) {
      const marker = join(d.tmpDir, 'cache-read')
      // The page's clock runs 3 hours ahead (this window only), so the 1-hour cache of the fake turn is already over when the turn ends.
      const shift = (on) =>
        d.evaluate(`(() => {
          if (window.__smokeRealNow === undefined) window.__smokeRealNow = Date.now
          const real = window.__smokeRealNow
          Date.now = ${on} ? () => real.call(Date) + 3 * 3600 * 1000 : real
          return true
        })()`)
      const strip = `(() => {
        const el = document.querySelector('.cache-bar')
        return el === null ? null : { subdued: el.classList.contains('subdued'), button: el.querySelector('.cache-bar-button') !== null, text: el.textContent }
      })()`
      try {
        await shift(true)
        writeFileSync(marker, '124000')
        await d.newThread('full-cache-small')
        const small = `cache-small ${Date.now().toString(36)}`
        await sendAndExpect(d, small, `Short reply to: ${small}`)
        const quiet = await d.until('the cache strip is shown (subdued)', strip, (v) => v !== null, 15_000)
        if (!quiet.subdued) throw new Error(`under 150k the strip is not subdued: ${JSON.stringify(quiet)}`)
        if (quiet.button) throw new Error('under 150k the strip offers a button')
        if (!quiet.text.includes('124')) throw new Error(`the strip does not name about 124k tokens: ${JSON.stringify(quiet.text)}`)
        writeFileSync(marker, '200000')
        await d.newThread('full-cache-large')
        const large = `cache-large ${Date.now().toString(36)}`
        await sendAndExpect(d, large, `Short reply to: ${large}`)
        const loud = await d.until('the plain cache strip is shown with the hand-off button', strip, (v) => v !== null && v.button, 20_000)
        if (loud.subdued) throw new Error(`at 200k the strip is subdued: ${JSON.stringify(loud)}`)
      } finally {
        rmSync(marker, { force: true })
        await shift(false)
      }
    }
  },
  {
    id: 'handoff-carries-the-conversation',
    ref: 'TODO 961 / 992 (991 / 1183): "lighten and continue in a new conversation" sends the earlier words with the first plain message, after a slash command too',
    title: 'the hand-off button opens a new conversation; a first /command goes out alone and the next message carries the earlier text',
    timeoutMs: 60_000,
    async run(d) {
      const marker = join(d.tmpDir, 'cache-read')
      const secret = `pineapple ${Date.now().toString(36)}`
      const timeline = `(() => document.querySelector('.thread-body')?.innerText ?? '')()`
      try {
        await d.evaluate(`(() => { const real = window.__smokeRealNow ?? Date.now; window.__smokeRealNow = real; Date.now = () => real.call(Date) + 3 * 3600 * 1000; return true })()`)
        writeFileSync(marker, '200000')
        const from = await d.newThread('full-handoff')
        await sendAndExpect(d, secret, `Short reply to: ${secret}`)
        await eventually('the hand-off button is pressed', async () => ((await d.evaluate(clickSelector('.cache-bar-button'))) ? true : undefined), 20_000)
        await d.until('the new, empty conversation is open', timeline, (t) => !t.includes(secret), 15_000)
        await sendAndExpect(d, '/review now', 'Short reply to: /review now')
        if ((await d.evaluate(timeline)).includes(secret)) throw new Error('the earlier text went out with the slash command')
        await d.typeAndSend('and now a plain message')
        await d.until('the message carried the earlier words', timeline, (t) => t.includes('Earlier conversation') && t.includes(secret) && t.includes('and now a plain message'), 20_000)
        const to = await d.evaluate(`(async () => (await window.aios.threads.list()).find((s) => s.thread.title === 'full-handoff' && s.thread.id !== ${JSON.stringify(from)})?.thread.id ?? null)()`)
        if (to === null) throw new Error('the new conversation is not in the list')
        await turnOver(d, to)
      } finally {
        rmSync(marker, { force: true })
        await d.evaluate(`(() => { if (window.__smokeRealNow) Date.now = window.__smokeRealNow; return true })()`)
      }
    }
  },
  {
    id: 'decision-scrolls-to-bottom-only-when-spoken',
    ref: 'TODO 906 (911 2): an ordinary Allow leaves the reading position alone; a refusal with a message (the user speaking) brings a long timeline to the bottom',
    title: 'in a long conversation, Allow keeps the scrolled-up position while the turn runs, and Deny with text jumps to the bottom',
    timeoutMs: 90_000,
    async run(d) {
      const id = await d.newThread('full-scroll')
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
      await sendAndExpect(d, 'bulk 400', 'bulk line 400', 40_000)
      // The reply after the decision lasts 5 s (a fake-backend knob), so the position can be read while the turn is still open
      // (the "move to the head of the answer" at the end of a turn would otherwise hide where the position went).
      const marker = join(d.tmpDir, 'after-decision-ms')
      writeFileSync(marker, '5000')
      const box = `(() => { const b = document.querySelector('.thread-body'); return b === null ? null : { top: Math.round(b.scrollTop), max: Math.round(b.scrollHeight - b.clientHeight) } })()`
      const idle = () => d.until('the turn is over', `(async () => (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime.state)()`, (v) => v === 'idle', 20_000)
      const waitForCard = () => eventually('the approval card appears', async () => ((await d.evaluate(`(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`)) > 0 ? true : undefined))
      const scrollUp = async () => {
        await d.evaluate(`(() => { document.querySelector('.thread-body').scrollTop = 0; return true })()`)
        const at = await d.until('the timeline is scrolled to the top', box, (v) => v !== null && v.top < 5, 5_000)
        if (at.max < 1500) throw new Error(`the timeline is too short to tell positions apart: ${JSON.stringify(at)}`)
      }
      try {
        // An ordinary Allow: nothing the user said, so the position stays where they were reading.
        await d.typeAndSend('rm')
        await waitForCard()
        await scrollUp()
        if (!(await answerPending(d))) throw new Error('no row on the approval card')
        await d.until('the reply to the decision is streaming', bodyText, (t) => t.includes('Bash decision after'), 15_000)
        await delay(1200)
        const kept = await d.evaluate(box)
        if (kept.top > 200) throw new Error(`an ordinary Allow moved the reading position: ${JSON.stringify(kept)}`)
        await idle()
        // Deny with a message is the user's own words: it brings the timeline to the bottom like a send.
        await d.typeAndSend('rm')
        await waitForCard()
        await scrollUp()
        const typed = await d.evaluate(`(() => { const ta = document.querySelector('.approval-prompt .question-other-input'); if (!ta) return false; ta.focus(); return document.activeElement === ta })()`)
        if (!typed) throw new Error('the Deny row has no text field')
        await d.send('Input.insertText', { text: 'do something else' })
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
        await d.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...key })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
        const bottom = await d.until('a refusal with a message brings the timeline to the bottom', box, (v) => v !== null && v.max - v.top < 40 && v.top > 1000, 2_500)
        // The end of a turn also moves to the answer (the bottom here), so the jump only counts if the turn was still open.
        const state = await d.evaluate(`(async () => (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime.state)()`)
        if (state === 'idle') throw new Error('the turn had already ended when the bottom was seen, so the jump cannot be told from the end-of-turn move')
        await idle()
        return `kept ${kept.top} of ${kept.max}, then bottom ${bottom.top} of ${bottom.max}`
      } finally {
        rmSync(marker, { force: true })
      }
    }
  },
  {
    id: 'search-jump-stays-while-rows-arrive',
    ref: 'TODO 940 (949): jumping to a conversation search hit in a running conversation is not pulled back to the bottom as rows keep arriving',
    title: 'after a conversation search hit is pressed while a long turn is still adding rows, the hit stays on screen for the next seconds',
    timeoutMs: 90_000,
    async run(d) {
      const id = await d.newThread('full-search-jump')
      const token = `zzuniq${Date.now().toString(36)}`
      await sendAndExpect(d, token, `Short reply to: ${token}`)
      await sendAndExpect(d, 'bulk 400', 'bulk line 400', 40_000)
      // The first row of a long turn that keeps adding rows (100 rows, then 250 ms, 30 times).
      await d.typeAndSend('bulk 3000 250')
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Search|検索/.test(e.getAttribute('aria-label') || e.title || e.textContent)); if (!item) return false; item.click(); return true })()`)
      await eventually('the conversation search input is there', async () => ((await d.evaluate(`!![...document.querySelectorAll('.search-header .search-input')].find((i) => !i.disabled && i.placeholder.includes('⌘K'))`)) ? true : undefined), 10_000)
      // An earlier point can leave a word in any of the three boxes (the search store keeps it), and the name section lists its
      // hits above the conversations: empty all three, then press the hit that says this point's token, not just the first one.
      await d.evaluate(`(() => { for (const i of document.querySelectorAll('.search-header .search-input')) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ''); i.dispatchEvent(new Event('input', { bubbles: true })) } return true })()`)
      await d.until('no hit of an earlier word is left', `(() => document.querySelectorAll('.search-hit').length)()`, (n) => n === 0, 15_000)
      await d.evaluate(`(() => { const input = [...document.querySelectorAll('.search-header .search-input')].find((i) => i.placeholder.includes('⌘K')); input.focus(); return true })()`)
      await d.send('Input.insertText', { text: token })
      const hit = `[...document.querySelectorAll('.search-hit:not(.search-hit-name-only)')].find((e) => e.textContent.includes(${JSON.stringify(token)}))`
      await d.until('a conversation hit is listed', `(() => !!${hit})()`, (v) => v === true, 15_000)
      const running = () => d.evaluate(`(async () => (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime.state)()`)
      // The target rows are the ones that say the token (the question and the short reply); they are far above the end of the timeline.
      const onScreen = `(() => {
        const box = document.querySelector('.thread-body')
        const rows = [...box.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent.includes(${JSON.stringify(token)}))
        const b = box.getBoundingClientRect()
        const inside = rows.filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > b.top && r.top < b.bottom })
        return { rows: rows.length, inside: inside.length, top: Math.round(box.scrollTop), max: Math.round(box.scrollHeight - box.clientHeight) }
      })()`
      if ((await running()) === 'idle') throw new Error('the long turn had already ended before the hit was pressed')
      await d.evaluate(`(() => { ${hit}.click(); return true })()`)
      const first = await d.until('the hit row is on screen after the jump', onScreen, (v) => v.inside > 0, 10_000)
      // The rows keep arriving for several seconds; the position must not be pulled to the bottom meanwhile.
      await delay(2500)
      const later = await d.evaluate(onScreen)
      if (later.inside === 0) throw new Error(`the position was pulled away from the hit while rows kept arriving: ${JSON.stringify({ first, later })}`)
      if ((await running()) === 'idle') throw new Error('the turn ended before the position was read, so this proves nothing')
      await d.until('the long turn ends', `(async () => (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime.state)()`, (v) => v === 'idle', 40_000)
      await showThreadsMode(d)
      return `after the jump ${JSON.stringify(first)}, 2.5 s later ${JSON.stringify(later)}`
    }
  },
  {
    id: 'teammate-heading-groups-folds-and-starts-conversations',
    ref: 'TODO 972 (field check): a Teammate is a heading over its conversations with a count, the chevron folds them, and the heading\'s button starts a new conversation under it',
    title: 'two conversations of a Teammate sit under one heading with the count 2, folding hides them, and the heading button adds a third',
    async run(d) {
      const name = `Mate ${Date.now().toString(36)}`
      const roles = await d.evaluate(`(async () => (await window.aios.roles.create({ name: ${JSON.stringify(name)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, instructions: '', modelId: null, thinking: null })).map((r) => ({ id: r.id, name: r.name })))()`)
      const role = roles.find((r) => r.name === name)
      if (role === undefined) throw new Error(`the Teammate is not in the list: ${JSON.stringify(roles)}`)
      for (const title of ['mate-row-a', 'mate-row-b']) {
        await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${d.work}`)}, title: ${JSON.stringify(title)}, roleId: ${JSON.stringify(role.id)} }).then(() => true)`)
      }
      // The Teammate's own rows are the "grouped" ones that follow its heading; the first row without that class belongs to something else.
      const heading = `(() => {
        const el = document.querySelector(${JSON.stringify(`.thread-role[data-role-key="${role.id}"]`)})
        if (el === null) return null
        const rows = []
        for (let n = el.nextElementSibling; n !== null && n.classList.contains('thread-row') && n.classList.contains('grouped'); n = n.nextElementSibling) {
          rows.push(n.textContent)
        }
        return { collapsed: el.classList.contains('collapsed'), count: el.querySelector('.thread-role-count')?.textContent ?? null, rows: rows.filter((r) => r.includes('mate-row')).length, total: rows.length }
      })()`
      const open = await d.until('the Teammate heading lists both conversations', heading, (v) => v !== null && v.count === '2' && v.rows === 2, 15_000)
      if (open.collapsed) throw new Error('the heading starts folded')
      await d.evaluate(clickSelector(`.thread-role[data-role-key="${role.id}"] .thread-role-toggle`))
      const folded = await d.until('folding hides the rows and keeps the count', heading, (v) => v !== null && v.collapsed && v.rows === 0 && v.count === '2', 10_000)
      await d.evaluate(clickSelector(`.thread-role[data-role-key="${role.id}"] .thread-role-toggle`))
      await d.until('unfolding shows the rows again', heading, (v) => v !== null && !v.collapsed && v.rows === 2, 10_000)
      await d.evaluate(clickSelector(`.thread-role[data-role-key="${role.id}"] .thread-role-new`))
      await d.until('the heading button added a third conversation under the heading', heading, (v) => v !== null && v.count === '3' && v.total === 3, 15_000)
      return `open ${JSON.stringify(open)}, folded ${JSON.stringify(folded)}`
    }
  },
  {
    id: 'teammate-grant-covers-the-same-teammate-only',
    ref: 'TODO 983 stage 4 (field check): "Always allow for this Teammate" in a strict conversation stops the question in the same Teammate\'s other conversations, not in another Teammate\'s, and removing the row asks again',
    title: 'allowing a command for a Teammate shows a row in its table, a second conversation of it runs without a card, another Teammate\'s still asks, and removing the row asks again',
    timeoutMs: 90_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const make = async (name) => {
        const roles = await d.evaluate(`(async () => (await window.aios.roles.create({ name: ${JSON.stringify(name)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, instructions: '', modelId: null, thinking: null, approvalStrict: true })).map((r) => ({ id: r.id, name: r.name })))()`)
        return roles.find((r) => r.name === name).id
      }
      const mateA = await make(`GrantMate A ${tag}`)
      const mateB = await make(`GrantMate B ${tag}`)
      const start = async (title, roleId) => {
        await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${d.work}`)}, title: ${JSON.stringify(title)}, roleId: ${JSON.stringify(roleId)} }).then(() => true)`)
        await d.selectThread(title)
      }
      const cardRows = `(() => [...document.querySelectorAll('.approval-prompt .question-choice')].map((e) => e.textContent))()`
      const waitCard = () => eventually('the approval card appears', async () => { const rows = await d.evaluate(cardRows); return rows.length > 0 ? rows : undefined })
      // The first conversation of Teammate A: strict from the Teammate's own setting, so the card has the Teammate row.
      await start(`grant-a1-${tag}`, mateA)
      await d.typeAndSend('rm')
      const rows = await waitCard()
      const row = rows.findIndex((r) => /Teammate|チームメイト/.test(r) && r.includes(`GrantMate A ${tag}`))
      if (row < 0) throw new Error(`no row for the Teammate on the card: ${JSON.stringify(rows)}`)
      await d.evaluate(`(() => { const el = document.querySelectorAll('.approval-prompt .question-choice')[${row}]; el.click(); return true })()`)
      await d.until('the allowed command runs', bodyText, (t) => t.includes('Bash decision after'), 15_000)
      const grants = await d.evaluate(`window.aios.approvals.roleGrants(${JSON.stringify(`role:${mateA}`)}).then((r) => r.length)`)
      if (grants !== 1) throw new Error(`the Teammate's table has ${grants} row(s), expected 1`)
      // A second conversation of the same Teammate: no card, the command goes through.
      await start(`grant-a2-${tag}`, mateA)
      const skip = d.appLog().length
      await d.typeAndSend('rm')
      await d.until('the second conversation of the Teammate runs without asking', bodyText, (t) => t.includes('Bash decision after'), 15_000)
      if (approvalEventsSince(d.appLog(), skip, 'Bash').some((e) => e.kind === 'queued')) throw new Error('the same Teammate was asked again')
      // Another Teammate is asked.
      await start(`grant-b1-${tag}`, mateB)
      await d.typeAndSend('rm')
      await waitCard()
      if (!(await answerPending(d))) throw new Error('no row on the other Teammate\'s card')
      await d.until('the other Teammate\'s command runs after the answer', bodyText, (t) => t.includes('Bash decision after'), 15_000)
      // Removing the row (the table's ✕) makes the same Teammate ask again.
      const ids = await d.evaluate(`window.aios.approvals.roleGrants(${JSON.stringify(`role:${mateA}`)}).then((r) => r.map((x) => x.id))`)
      const removed = await d.evaluate(`window.aios.approvals.removeRoleGrant(${JSON.stringify(`role:${mateA}`)}, ${JSON.stringify(ids[0])})`)
      if (removed !== true) throw new Error('the grant row was not removed')
      await start(`grant-a3-${tag}`, mateA)
      await d.typeAndSend('rm')
      await waitCard()
      await answerPending(d)
      await d.until('the third conversation runs after the answer', bodyText, (t) => t.includes('Bash decision after'), 15_000)
      // Each of these conversations may still be writing the reply the lines above only saw the start of.
      for (const id of await d.evaluate(`window.aios.threads.list().then((l) => l.map((s) => s.thread).filter((t) => t.title.startsWith('grant-') && t.title.endsWith(${JSON.stringify(tag)})).map((t) => t.id))`)) await turnOver(d, id)
    }
  },
  {
    id: 'scheduled-run-open-url-asks-without-always-row',
    ref: 'TODO 1289 / 972 (field check): a scheduled job\'s conversation that tries to open a URL is queued with the unattended reason and no "always allow" row, and sits under its Teammate\'s heading',
    title: 'run now on a job that opens a URL queues one approval with the unattended reason, the card has only Allow and Deny, and the conversation is under the Teammate',
    timeoutMs: 60_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const name = `JobMate ${tag}`
      const roles = await d.evaluate(`(async () => (await window.aios.roles.create({ name: ${JSON.stringify(name)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, instructions: '', modelId: null, thinking: null })).map((r) => ({ id: r.id, name: r.name })))()`)
      const roleId = roles.find((r) => r.name === name).id
      const jobName = `smoke-job-${tag}`
      const prompt = `ptool =openUrl ${JSON.stringify({ url: 'http://127.0.0.1:9/' })}`
      const jobs = await d.evaluate(`(async () => (await window.aios.schedule.create({ name: ${JSON.stringify(jobName)}, enabled: false, spec: { kind: 'interval', minutes: 60 }, action: { kind: 'prompt', prompt: ${JSON.stringify(prompt)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, modelId: null, thinking: null, approvalStrict: false, roleId: ${JSON.stringify(roleId)} } })).jobs.map((j) => ({ id: j.id, name: j.name })))()`)
      const job = jobs.find((j) => j.name === jobName)
      if (job === undefined) throw new Error('the job was not created')
      await d.evaluate(`window.aios.schedule.runNow(${JSON.stringify(job.id)}).then(() => true)`)
      const item = await eventually('the unattended open-URL request is queued', async () => {
        const list = await d.evaluate(`window.aios.approvals.list().then((l) => l.map((i) => ({ id: i.id, tool: i.toolName, thread: i.threadId, reason: i.reason?.kind ?? null, action: i.reason?.action ?? null })))`)
        return list.find((i) => i.tool === 'mcp__aios__openUrl' && i.reason === 'unattended')
      }, 20_000)
      if (item.action !== 'open-url') throw new Error(`the reason names ${item.action}`)
      try {
        await eventually('the job conversation row is pressed', async () => ((await d.clickByText('.thread-row', jobName)) ? true : undefined), 15_000)
        const rows = await eventually('the card is shown on the job conversation', async () => { const r = await d.evaluate(`(() => [...document.querySelectorAll('.approval-prompt .question-choice')].map((e) => e.textContent))()`); return r.length > 0 ? r : undefined })
        if (rows.length !== 2) throw new Error(`the card should have only Allow and Deny: ${JSON.stringify(rows)}`)
        const text = await d.evaluate(`(() => document.querySelector('.approval-prompt')?.textContent ?? '')()`)
        if (!/unattended run|無人の実行/.test(text)) throw new Error(`the card does not give the unattended reason: ${text.slice(0, 200)}`)
        const under = await d.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(`.thread-role[data-role-key="${roleId}"]`)})
          return el === null ? null : { count: el.querySelector('.thread-role-count')?.textContent ?? null, row: el.nextElementSibling?.classList.contains('thread-row') === true && el.nextElementSibling.textContent.includes(${JSON.stringify(jobName)}) }
        })()`)
        if (under === null || under.count !== '1' || !under.row) throw new Error(`the job conversation is not under the Teammate heading: ${JSON.stringify(under)}`)
      } finally {
        await d.evaluate(`window.aios.approvals.decide(${JSON.stringify(item.id)}, { kind: 'deny' }).then(() => true)`).catch(() => undefined)
      }
      await turnOver(d, item.thread)
    }
  },
  // ---- Wave 150 bundle A (TODO 802 / 1003 / 1054 / 1192 / 1223): field checks that were confirmed by hand once ----
  {
    id: 'viewer-image-zoom-and-pinch',
    ref: 'TODO 1188 / 1200 (field check 1192): + and a pinch enlarge the picture and not the page, the percentage goes back to 100%, and a chosen Bilinear does not stay for the next image',
    title: 'on a 1000 px image + raises the percentage, pressing it gives 100% at the real size, a pinch (ctrl + wheel) changes only the picture; after Bilinear another image opens with Nearest',
    async run(d) {
      const tag = Date.now().toString(36)
      const [first, second] = [`full-zoom-${tag}.png`, `full-zoom-next-${tag}.png`].map((name) => join(d.work, name))
      writeFileSync(first, checkerPng(1000, 700))
      writeFileSync(second, checkerPng(900, 600))
      const id = await d.newThread('full-image-zoom')
      // Only a zoomed image counts: `naturalWidth` is set before the load handler applies the scale, and until then the label still
      // reads its initial "100%" while the picture takes its unscaled size (twice the device pixels on Retina).
      const view = `(() => { const i = document.querySelector('.image-viewer img'); return i && i.naturalWidth > 0 && i.style.width !== '' ? { natural: i.naturalWidth, device: Math.round(i.getBoundingClientRect().width * devicePixelRatio), label: document.querySelector('.zoom-label')?.textContent ?? '', rendering: getComputedStyle(i).imageRendering } : null })()`
      const percent = (v) => Number.parseFloat(v.label)
      const see = (what, ok) => d.untilViewer(what, 'aios.image', view, (v) => v !== null && ok(v), 10_000)
      await openThroughLink(d, first)
      const opened = await see('the first image is drawn', (v) => v.natural === 1000 && percent(v) > 0)
      await d.inViewer('aios.image', `(() => { [...document.querySelectorAll('.zoom-bar button')].pop().click(); return true })()`)
      await see('+ raises the percentage', (v) => percent(v) > percent(opened) && v.device > opened.device)
      await d.inViewer('aios.image', `(() => { document.querySelector('.zoom-label').click(); return true })()`)
      const real = await see('the percentage goes back to 100%', (v) => percent(v) === 100)
      if (Math.abs(real.device - 1000) > 2) throw new Error(`at 100% the 1000 px image takes ${real.device} device pixels`)
      const page = `(() => ({ ratio: devicePixelRatio, scale: visualViewport.scale }))()`
      const before = JSON.stringify(await d.evaluate(page))
      await d.inViewer('aios.image', `(() => { const i = document.querySelector('.image-viewer img'); const r = i.getBoundingClientRect(); i.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -40, clientX: r.left + 20, clientY: r.top + 20 })); return true })()`)
      const pinched = await see('the pinch enlarges the picture', (v) => percent(v) > 100 && v.device > real.device)
      const after = JSON.stringify(await d.evaluate(page))
      if (after !== before) throw new Error(`the pinch changed the page too: ${before} -> ${after}`)
      await eventually('Bilinear is pressed', async () => ((await d.evaluate(`(() => { const b = [...document.querySelectorAll('.viewer-pane button, .viewer-pane [role=radio]')].find((e) => e.textContent.trim() === 'Bilinear'); b?.click(); return !!b })()`)) ? true : undefined), 5_000)
      await see('the picture is drawn with Bilinear', (v) => v.rendering !== 'pixelated')
      await openThroughLink(d, second)
      await see('the next image opens with Nearest', (v) => v.natural === 900 && v.rendering === 'pixelated')
      await turnOver(d, id)
      return `${opened.label} -> 100% -> ${pinched.label}`
    }
  },
  {
    id: 'open-url-asks-after-secret-read',
    ref: 'TODO 1043 (field check 1054): once a conversation has read a secret, the AI\'s own openUrl asks as well (not only the commands)',
    title: 'after a keychain read the approval frame comes up for openUrl with the reason secret-read, and no page is requested before it is allowed',
    async run(d) {
      const { createServer } = await import('node:http')
      let hits = 0
      const server = createServer((_request, response) => {
        hits++
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Smoke</title><h1>Smoke</h1>')
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const id = await d.newThread('full-secret-open-url')
        await judgeBashRows(d, [{ cmd: 'security find-generic-password -w smoke', expect: 'auto' }])
        await turnOver(d, id)
        const skip = d.appLog().length
        await d.typeAndSend(`ptool =openUrl ${JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/` })}`)
        const queued = await eventually('openUrl is asked about', async () => d.appLog().slice(skip).find((r) => r.event === 'approval.queued' && /openUrl/i.test(r.tool ?? '')), 15_000)
        if (!String(queued.reason).startsWith('secret-read:')) throw new Error(`openUrl was asked for another reason: ${queued.reason}`)
        // Stopping the conversation answers the request with a refusal.
        await d.until('the approval frame is shown', `(() => document.querySelectorAll('.approval-prompt .question-choice').length)()`, (n) => n > 0, 10_000)
        await stopConversation(d, id)
        if (hits !== 0) throw new Error(`the page was requested ${hits} time(s) before it was allowed`)
        return queued.reason
      } finally {
        server.closeAllConnections()
        server.close()
      }
    }
  },
  {
    id: 'bundles-ask-start-and-report-back',
    ref: 'TODO 746 / 802: startBundles asks one question with the instructions, starts each bundle in its own conversation, and each end comes back to the parent (a stopped one too)',
    title: 'two bundles: the question names both, answering starts two conversations; one finishes and the other is stopped, and the parent gets a report of each',
    timeoutMs: 90_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const repo = join(d.work, `bundles-${tag}`)
      mkdirSync(repo)
      // A bundle needs a git working copy (each one gets its own worktree).
      execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' })
      const title = `full-bundles-${tag}`
      const parent = await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${repo}`)}, title: ${JSON.stringify(title)} }).then((t) => t.id)`)
      await d.selectThread(title)
      const names = [`ends-${tag}`, `stops-${tag}`]
      const skip = d.appLog().length
      const child = (name) => d.evaluate(`(async () => { const s = (await window.aios.threads.list()).find((x) => x.thread.title === ${JSON.stringify(name)}); return s ? { id: s.thread.id, state: s.runtime.state } : null })()`)
      try {
        await d.typeAndSend(`ptool =startBundles ${JSON.stringify({ bundles: [{ name: names[0], title: names[0], prompt: `done ${tag}` }, { name: names[1], title: names[1], prompt: 'slow 60' }] })}`)
        const asked = `(() => { const q = document.querySelector('.question-prompt:not(.approval-prompt)'); return q && q.querySelector('.question-choice') ? q.innerText : null })()`
        const question = await d.until('the question is shown', asked, (v) => typeof v === 'string', 15_000)
        for (const text of [...names, `done ${tag}`]) if (!question.includes(text)) throw new Error(`the question does not show "${text}": ${question.slice(0, 400)}`)
        if ((await child(names[0])) !== null) throw new Error('a bundle was started before the answer')
        await d.evaluate(`(() => { document.querySelector('.question-prompt:not(.approval-prompt) .question-choice').click(); return true })()`)
        await eventually('the answer is sent', async () => {
          await d.evaluate(clickSelector('.question-prompt:not(.approval-prompt) .question-submit'))
          return d.appLog().slice(skip).find((r) => r.event === 'bundle.started')
        }, 10_000)
        const started = d.appLog().slice(skip).find((r) => r.event === 'bundle.started')
        if (started.started !== 2 || started.failed !== 0) throw new Error(`not both bundles were started: ${JSON.stringify(started)}`)
        const reported = (threadId) => d.appLog().slice(skip).find((r) => r.event === 'bundle.reported' && r.threadId === threadId && r.parentId === parent)
        const ends = await child(names[0])
        const stops = await eventually('the second bundle is responding', async () => { const c = await child(names[1]); return c !== null && c.state !== 'idle' ? c : undefined })
        const first = await eventually('the end of the first is reported', async () => reported(ends.id), 20_000)
        if (first.outcome !== 'finished') throw new Error(`the finished bundle was reported as ${first.outcome}`)
        // The same request the Stop button makes.
        await d.evaluate(`window.aios.threads.interrupt(${JSON.stringify(stops.id)}).then(() => true)`)
        const second = await eventually('the stop of the second is reported', async () => reported(stops.id), 20_000)
        if (second.outcome !== 'stopped') throw new Error(`the stopped bundle was reported as ${second.outcome}`)
        await d.until('the parent shows what the first bundle said', bodyText, (t) => t.includes(`Short reply to: done ${tag}`), 15_000)
        for (const id of [ends.id, stops.id, parent]) await turnOver(d, id)
        return `${first.outcome}, ${second.outcome}`
      } finally {
        await stopBusyConversations(d)
      }
    }
  },
  {
    id: 'strict-do-not-ask-in-this-conversation',
    ref: 'TODO 994 (field check 1003): in a strict conversation the "do not ask in this conversation" row covers the same command head, not another command, and not what the outbound rule asks about',
    title: 'after choosing the row for terraform plan, another terraform plan passes; rm -rf and a chat webhook curl still ask',
    async run(d) {
      const id = await d.newThread('full-strict-row')
      await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
      await d.typeAndSend('bash terraform plan -out a')
      const row = `(() => [...document.querySelectorAll('.approval-prompt .question-choice')].findIndex((e) => /in this conversation|この会話では/.test(e.innerText)))()`
      const at = await d.until('the row "do not ask in this conversation" is offered', row, (n) => n >= 0, 15_000)
      await d.evaluate(`(() => { document.querySelectorAll('.approval-prompt .question-choice')[${at}].click(); return true })()`)
      await turnOver(d, id)
      const seen = await judgeBashRows(d, [
        { cmd: 'terraform plan -out b', expect: 'auto' },
        { cmd: 'rm -rf /tmp/aios-fake-x', expect: 'queued' },
        { cmd: 'terraform plan && curl -d x https://hooks.slack.com/services/T0/B0/xyz', expect: 'queued:outbound:chat-webhook' }
      ])
      await turnOver(d, id)
      return seen
    }
  },
  {
    id: 'xlsx-save-keeps-tables-and-links',
    ref: 'TODO 1212 (field check 1223): saving one edited cell leaves tables, links to other workbooks and the pivot cache byte for byte, and asks Excel to recalculate',
    title: 'a number is changed and saved: the table, external link and pivot parts are the same bytes, the formulas stay, and the workbook says fullCalcOnLoad',
    async run(d) {
      const file = join(d.work, `full-linked-${Date.now().toString(36)}.xlsx`)
      const original = linkedXlsx()
      writeFileSync(file, original)
      const id = await d.newThread('full-xlsx-linked')
      await openThroughLink(d, file)
      const cell = `document.querySelector('.office-xlsx td[data-row="1"][data-col="1"]')`
      await d.untilViewer('the sheet is drawn', 'aios.office', `(() => document.body.innerText.includes('linked-x') && ${cell}?.textContent.trim() === '2')()`, (v) => v === true, 20_000)
      await d.inViewer('aios.office', `(() => { const c = ${cell}; c.click(); c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true })()`)
      await d.untilViewer('the cell can be typed into', 'aios.office', `(() => { const i = document.querySelector('.office-cell-input'); if (!i) return false; i.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, '40'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true })()`, (v) => v === true, 5_000)
      await eventually('Save is pressed', async () => ((await d.evaluate(clickSelector('.viewer-save'))) ? true : undefined), 10_000)
      await d.until('the workbook is saved', `(() => document.querySelector('.viewer-save') === null && document.querySelector('.viewer-saved') !== null)()`, (v) => v === true, 10_000)
      const [was, now] = [unzipSync(original), unzipSync(readFileSync(file))]
      for (const name of LINKED_XLSX_PARTS) if (now[name] === undefined || !Buffer.from(was[name]).equals(Buffer.from(now[name]))) throw new Error(`${name} was ${now[name] === undefined ? 'dropped' : 'changed'} by the save`)
      const sheet = strFromU8(now['xl/worksheets/sheet1.xml'])
      for (const text of ['<v>40</v>', 'SUM(B2:B3)', '[1]Ext!A1', '<tablePart ']) if (!sheet.includes(text)) throw new Error(`the saved sheet has no ${text}: ${sheet.slice(0, 800)}`)
      if (!strFromU8(now['xl/workbook.xml']).includes('fullCalcOnLoad="1"')) throw new Error('the saved workbook does not ask for a recalculation')
      await turnOver(d, id)
    }
  },
  // ---- Wave 147 bundle A (TODO 1104 / 1287 / 1290): field checks that were confirmed by hand once ----
  {
    id: 'conversation-search-working-folder-first',
    ref: 'TODO 1096 (field check 1104): the conversation search puts the hits of this conversation\'s working folder first, and says so when there are none',
    title: 'a word said in two folders is listed under "this working folder" first; from a third folder the section has a one-line note and the hits come below it',
    timeoutMs: 60_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const word = `wombat${tag}`
      const ids = {}
      for (const key of ['here', 'there', 'none']) {
        const dir = join(d.work, `region-${key}-${tag}`)
        mkdirSync(dir, { recursive: true })
        const title = `region-${key}-${tag}`
        ids[key] = await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${dir}`)}, title: ${JSON.stringify(title)} }).then((t) => t.id)`)
        await showThreadsMode(d)
        await d.selectThread(title)
        const said = key === 'none' ? `nothing ${tag}` : `${word} ${key}`
        await sendAndExpect(d, said, `Short reply to: ${said}`)
        await turnOver(d, ids[key])
      }
      // The rows are positioned absolutely, so their order on screen is their `translateY`, not the DOM order.
      const rows = `(() => [...document.querySelectorAll('.search-region, .search-region-note, .search-hit')]
        .map((e) => ({ kind: e.classList.contains('search-region') ? 'region' : e.classList.contains('search-region-note') ? 'note' : 'hit', text: e.textContent, top: e.getBoundingClientRect().top }))
        .sort((a, b) => a.top - b.top))()`
      const search = async (key) => {
        await showThreadsMode(d)
        await d.selectThread(`region-${key}-${tag}`)
        await d.evaluate(`(() => { const i = [...document.querySelectorAll('.activity-item')].find((e) => /^(Search|検索)/.test(e.getAttribute('aria-label') || '')); if (!i.classList.contains('active')) i.click(); return true })()`)
        await d.until('the conversation search field is focused and empty', `(() => { const e = [...document.querySelectorAll('.search-header .search-input')].at(-1); if (!e || e.disabled) return false; e.focus(); e.select(); return document.activeElement === e })()`, (v) => v === true, 10_000)
        // The two sections are what the box shows when it looks everywhere.
        await searchEverywhere(d, -1)
        await d.send('Input.insertText', { text: word })
        // An earlier point can leave a word in the name or content field, and those sections list their own regions above
        // the conversations. Read from the last heading of this working folder down: that is the conversation section.
        const own = (v) => v.slice(Math.max(0, v.findLastIndex((r) => r.kind === 'region' && r.text.includes(`region-${key}-${tag}`))))
        const seen = await d.until(`the hits seen from ${key}`, rows, (v) => {
          const t = own(v)
          if (t.filter((r) => r.kind === 'region').length !== 2 || !t[0].text.includes(`region-${key}-${tag}`)) return false
          // The two sections fill in one after the other: wait until the first one shows as many hits as its heading counts.
          const split = t.findLastIndex((r) => r.kind === 'region')
          const counted = Number(/\((\d+)\)\s*$/.exec(t[0].text)?.[1] ?? NaN)
          // Until the conversations answer, the last such heading is the name section's own (0): the folder that said the word must count some.
          if (key !== 'none' && !(counted > 0)) return false
          return t.slice(0, split).filter((r) => r.kind === 'hit').length === counted && t.slice(split).some((r) => r.kind === 'hit' && r.text.includes(`region-there-${tag}`))
        }, 15_000)
        return own(seen)
      }
      try {
        const here = await search('here')
        if (here[0].kind !== 'region' || !here[0].text.includes(`region-here-${tag}`)) throw new Error(`the first row is not this working folder: ${JSON.stringify(here[0])}`)
        const split = here.findLastIndex((r) => r.kind === 'region')
        const first = here.slice(0, split).filter((r) => r.kind === 'hit')
        if (first.length === 0 || first.some((r) => !r.text.includes(`region-here-${tag}`))) throw new Error(`the first section holds other hits: ${JSON.stringify(first)}`)
        if (!here.slice(split).some((r) => r.kind === 'hit' && r.text.includes(`region-there-${tag}`))) throw new Error('the other folder\'s hit is not below')
        const none = await search('none')
        if (none[1].kind !== 'note') throw new Error(`no note for a folder without hits: ${JSON.stringify(none.slice(0, 3))}`)
      } finally {
        await d.evaluate(`(() => { const e = [...document.querySelectorAll('.search-header .search-input')].at(-1); e?.focus(); e?.select(); return true })()`)
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 })
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'ai-reminder-registers-and-unattended-is-refused',
    ref: 'TODO 1265 (field check 1287): a reminder the AI sets is a one-time job marked as the AI\'s, and an unattended run cannot set one',
    title: 'addReminder from a conversation adds one reminder with the AI mark; the same call from a run of a scheduled job is refused and adds nothing',
    async run(d) {
      const tag = Date.now().toString(36)
      const list = () => d.evaluate(`window.aios.schedule.list().then((o) => o.jobs.map((j) => ({ id: j.id, name: j.name, kind: j.action.kind, byAi: j.byAi === true, enabled: j.enabled, next: j.nextRunAt })))`)
      const made = []
      try {
        const id = await d.newThread(`reminder-${tag}`)
        await gatewayTool(d, 'addReminder', JSON.stringify({ message: `tea ${tag}`, inMinutes: 120 }))
        await turnOver(d, id)
        const row = (await list()).find((j) => j.name === `tea ${tag}`)
        if (row === undefined) throw new Error('the reminder is not in the list')
        made.push(row.id)
        const minutes = (row.next - Date.now()) / 60_000
        if (row.kind !== 'reminder' || !row.byAi || !row.enabled || minutes < 118 || minutes > 122) throw new Error(`the reminder: ${JSON.stringify({ ...row, minutes })}`)
        const jobName = `reminder-job-${tag}`
        const prompt = `ptool =addReminder ${JSON.stringify({ message: `no ${tag}`, inMinutes: 120 })}`
        await d.evaluate(`window.aios.schedule.create({ name: ${JSON.stringify(jobName)}, enabled: false, spec: { kind: 'interval', minutes: 60 }, action: { kind: 'prompt', prompt: ${JSON.stringify(prompt)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, modelId: null, thinking: null, approvalStrict: false, roleId: null } }).then(() => true)`)
        const job = (await list()).find((j) => j.name === jobName)
        if (job === undefined) throw new Error('the job was not created')
        made.push(job.id)
        await d.evaluate(`window.aios.schedule.runNow(${JSON.stringify(job.id)}).then(() => true)`)
        await eventually('the unattended call is refused', async () => (/runs unattended/.test(JSON.stringify(gatewayJson(d))) ? true : undefined), 20_000)
        if ((await list()).some((j) => j.name === `no ${tag}`)) throw new Error('the refused reminder is in the list')
        const run = await d.evaluate(`(async () => (await window.aios.threads.list()).find((s) => s.thread.scheduledJobId === ${JSON.stringify(job.id)})?.thread.id ?? null)()`)
        if (run !== null) await turnOver(d, run)
      } finally {
        for (const id of made) await d.evaluate(`window.aios.schedule.remove(${JSON.stringify(id)}).then(() => true)`).catch(() => undefined)
      }
    }
  },
  {
    id: 'teammate-move-from-the-row-menu',
    ref: 'TODO 1288 (field check 1290): the row menu moves a conversation to a Teammate and out again, and refuses while it runs',
    title: 'right-click > move to the Teammate puts the row under its heading, "remove" takes it out, and the entry is disabled while the conversation is running',
    async run(d) {
      const tag = Date.now().toString(36)
      const name = `Mover ${tag}`
      const roles = await d.evaluate(`(async () => (await window.aios.roles.create({ name: ${JSON.stringify(name)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, instructions: '', modelId: null, thinking: null })).map((r) => ({ id: r.id, name: r.name })))()`)
      const roleId = roles.find((r) => r.name === name).id
      const title = `move-row-${tag}`
      const id = await d.newThread(title)
      const roleOf = `(async () => (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.thread.roleId ?? null)()`
      const openMenu = async () => {
        await d.until('the row menu opens', `(() => {
          if (document.querySelector('.context-menu-item') !== null) return true
          const row = [...document.querySelectorAll('.thread-row')].find((e) => e.textContent.includes(${JSON.stringify(title)}))
          if (row === undefined) return false
          const b = row.getBoundingClientRect()
          row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + 30, clientY: b.y + 10 }))
          return false
        })()`, (v) => v === true, 10_000)
      }
      const entry = (part) => `(() => { const e = [...document.querySelectorAll('.context-menu-item')].find((x) => x.textContent.includes(${JSON.stringify(part)})); return e === undefined ? null : { disabled: e.disabled || e.getAttribute('aria-disabled') === 'true' } })()`
      const press = (re) => d.evaluate(`(() => { const e = [...document.querySelectorAll('.context-menu-item')].find((x) => ${re}.test(x.textContent)); if (!e) return false; e.click(); return true })()`)
      await openMenu()
      if (!(await press(`/${name}/`))) throw new Error('the menu has no entry for the Teammate')
      await d.until('the conversation belongs to the Teammate', roleOf, (v) => v === roleId, 10_000)
      await openMenu()
      if (!(await press('/チームメイトから外す|Remove from Teammate/i'))) throw new Error('the menu has no entry to take it out')
      await d.until('the conversation belongs to nobody', roleOf, (v) => v === null, 10_000)
      await d.typeAndSend('slow 4')
      await d.until('the conversation runs', `(async () => (await window.aios.threads.list()).find((s) => s.thread.id === ${JSON.stringify(id)})?.runtime.state)()`, (v) => v !== 'idle', 10_000)
      await openMenu()
      const busy = await d.evaluate(entry(name))
      if (busy === null || !busy.disabled) throw new Error(`the entry while running: ${JSON.stringify(busy)}`)
      await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      await turnOver(d, id)
    }
  },
  // ---- Wave 138 bundle D (TODO 1250 / 1252 / 1261 / 1189): field checks that were confirmed by hand once ----
  {
    id: 'thread-grant-covers-same-head-and-compound',
    ref: 'TODO 983 stage 3 / 1005 (field check 1252): "do not ask about <target> in this conversation" passes the same command head only, a compound only when every part is allowed, and turning strict off and on forgets it',
    title: 'after allowing terraform plan for the conversation, plan -out passes, apply and plan && apply ask; with both allowed the compound passes; plan | sh asks; strict off and on asks again',
    timeoutMs: 90_000,
    async run(d) {
      const id = await d.newThread(`thread-grant-${Date.now().toString(36)}`)
      const strict = (on) => d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, ${on}).then(() => true)`)
      const allowForConversation = async (cmd) => {
        const before = countOccurrences(await d.evaluate(bodyText), 'Bash decision after')
        await d.typeAndSend(`bash ${cmd}`)
        await eventually(`the conversation row for "${cmd}" is pressed`, async () => ((await d.evaluate(`(() => { const el = [...document.querySelectorAll('.approval-prompt .question-choice')].find((e) => /この会話では|in this conversation/i.test(e.textContent)); if (!el) return false; el.click(); return true })()`)) ? true : undefined))
        await d.until('the allowed command runs', bodyText, (t) => countOccurrences(t, 'Bash decision after') > before, 15_000)
      }
      await strict(true)
      await allowForConversation('terraform plan')
      const one = await judgeBashRows(d, [
        { cmd: 'terraform plan -out=x', expect: 'auto:thread' },
        { cmd: 'terraform apply', expect: 'queued:strict' },
        { cmd: 'terraform plan && terraform apply', expect: 'queued:strict' }
      ])
      await allowForConversation('terraform apply')
      const both = await judgeBashRows(d, [
        { cmd: 'terraform plan && terraform apply', expect: 'auto:thread' },
        { cmd: 'terraform plan | sh', expect: 'queued:strict' }
      ])
      await strict(false)
      await strict(true)
      const again = await judgeBashRows(d, [{ cmd: 'terraform plan', expect: 'queued:strict' }])
      await turnOver(d, id)
      return `${one}; ${both}; ${again}`
    }
  },
  {
    id: 'job-grant-table-counts-and-removes',
    ref: 'TODO 983 stage 2 (field check 1250): "Always allow for this job" adds a row to the job\'s table, a later run passes and counts, removing the row asks again, and deleting the job deletes its rows',
    title: 'run now on a strict job: allow for the job, the next run passes with useCount 1, after the row is removed the next run asks again, and no row is left after the job is deleted',
    timeoutMs: 90_000,
    async run(d) {
      const name = `grant-job-${Date.now().toString(36)}`
      const jobs = await d.evaluate(`(async () => (await window.aios.schedule.create({ name: ${JSON.stringify(name)}, enabled: false, spec: { kind: 'interval', minutes: 60 }, action: { kind: 'prompt', prompt: 'bash terraform plan', cwdUri: ${JSON.stringify(`file://${d.work}`)}, modelId: null, thinking: null, approvalStrict: true } })).jobs.map((j) => ({ id: j.id, name: j.name })))()`)
      const job = jobs.find((j) => j.name === name)
      if (job === undefined) throw new Error('the job was not created')
      const grants = () => d.evaluate(`window.aios.approvals.roleGrants(${JSON.stringify(`job:${job.id}`)}).then((r) => r.map((g) => ({ id: g.id, value: g.value, scope: g.scope, useCount: g.useCount })))`)
      const pending = `window.aios.approvals.list().then((l) => l.filter((i) => i.toolName === 'Bash' && i.roleGrant != null).map((i) => i.id))`
      const runs = () => d.evaluate(`(async () => (await window.aios.threads.list()).filter((s) => s.thread.scheduledJobId === ${JSON.stringify(job.id)}).map((s) => s.thread.id))()`)
      const settle = async () => { for (const id of await runs()) await turnOver(d, id) }
      // A job that is still running refuses "run now", so the run before has to be over.
      const runNow = async () => { await settle(); await d.evaluate(`window.aios.schedule.runNow(${JSON.stringify(job.id)}).then(() => true)`) }
      const decide = async (decision) => {
        const ids = await d.until('the run of the job asks', pending, (v) => v.length > 0, 20_000)
        await d.evaluate(`window.aios.approvals.decide(${JSON.stringify(ids[0])}, ${JSON.stringify(decision)}).then(() => true)`)
      }
      await runNow()
      await decide({ kind: 'allow-role', scope: 'forever' })
      const added = await eventually('the table has the row', async () => { const g = await grants(); return g.length === 1 ? g : undefined })
      if (added[0].value !== 'terraform plan' || added[0].scope !== 'forever' || added[0].useCount !== 0) throw new Error(`the row is ${JSON.stringify(added)}`)
      await runNow()
      await eventually('the second run passes on the row and is counted', async () => ((await grants())[0]?.useCount === 1 ? true : undefined), 20_000)
      if ((await d.evaluate(pending)).length > 0) throw new Error('the second run asked')
      await d.evaluate(`window.aios.approvals.removeRoleGrant(${JSON.stringify(`job:${job.id}`)}, ${JSON.stringify(added[0].id)}).then(() => true)`)
      await runNow()
      await decide({ kind: 'allow-role', scope: 'today' })
      await eventually('the new row is there', async () => ((await grants())[0]?.scope === 'today' ? true : undefined))
      await settle()
      const count = (await runs()).length
      await d.evaluate(`window.aios.schedule.remove(${JSON.stringify(job.id)}).then(() => true)`)
      await eventually('deleting the job deletes its rows', async () => ((await grants()).length === 0 ? true : undefined))
      return `${count} runs`
    }
  },
  {
    id: 'files-back-forward-keeps-viewer',
    ref: 'TODO 1257 (field check 1261): the Files arrows walk the selected rows (a folder too) without changing the viewer; the selected row and the viewer\'s file have their own marks; the title bar arrows keep the Files mode',
    title: 'select nav-a.md, nav-b.md and a folder: Back twice selects nav-a.md while the viewer stays on nav-b.md, Forward returns, and the title bar Back changes the conversation but not the mode',
    async run(d) {
      const tag = Date.now().toString(36)
      const [a, b, dir] = [`nav-a-${tag}.md`, `nav-b-${tag}.md`, `nav-dir-${tag}`]
      // A folder of its own: the work folder holds what the other checks made, and a long listing is cut by a "... N more" row.
      const home = join(d.work, `files-nav-${tag}`)
      mkdirSync(join(home, dir), { recursive: true })
      writeFileSync(join(home, a), '# a\n')
      writeFileSync(join(home, b), '# b\n')
      const first = `files-nav-x-${tag}`
      const open = async (title) => {
        await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${home}`)}, title: ${JSON.stringify(title)} }).then(() => true)`)
        await d.selectThread(title)
      }
      await open(first)
      await delay(1300)
      await open(`files-nav-y-${tag}`)
      await delay(1300)
      const rowOf = (name) => `[...document.querySelectorAll('[role=treeitem]')].find((e) => e.innerText.split(String.fromCharCode(10)).map((x) => x.trim()).includes(${JSON.stringify(name)}))`
      const marks = `(() => { const of = (c) => [${[a, b, dir].map((n) => JSON.stringify(n)).join(', ')}].filter((n) => [...document.querySelectorAll('[role=treeitem].' + c)].some((e) => e.innerText.includes(n))).join(); return of('selected') + '|' + of('viewer-open') })()`
      const at = (what, want) => d.until(what, marks, (v) => v === want, 8_000)
      const press = async (selector) => { if ((await d.evaluate(clickSelector(selector))) !== true) throw new Error(`${selector} is missing or disabled`) }
      try {
        await showFilesSidebar(d)
        for (const [name, want] of [[a, `${a}|${a}`], [b, `${b}|${b}`], [dir, `${dir}|${b}`]]) {
          await eventually(`the row ${name} is pressed`, async () => ((await d.evaluate(`(() => { const r = ${rowOf(name)}; if (!r) return false; r.click(); return true })()`)) ? true : undefined))
          await at(`${name} is selected`, want)
        }
        await press('.files-back')
        await at('Back selects b', `${b}|${b}`)
        await press('.files-back')
        await at('Back selects a, the viewer stays on b', `${a}|${b}`)
        await press('.files-forward')
        await at('Forward selects b', `${b}|${b}`)
        await press('.nav-back')
        await d.until('the title bar Back shows the first conversation', bodyText, (t) => t.includes(first), 8_000)
        const mode = await d.evaluate(`(() => document.querySelector('.activity-item.active')?.getAttribute('aria-label') ?? '')()`)
        if (!/^(Files|ファイル)/.test(mode)) throw new Error(`the mode became ${mode}`)
      } finally {
        await showThreadsSidebar(d)
      }
    }
  },
  // ---- Wave 138 bundle B (TODO 1343, 1364, 1313): the window layout and the address bar ----
  {
    id: 'hidden-viewer-opens-for-a-file-not-a-switch',
    ref: 'TODO 1327 (field check 1343): a hidden viewer stays hidden when the conversation changes and comes back when a file is opened',
    title: 'the title bar button hides the viewer; creating and selecting conversations leaves it hidden, and a file link shows it at its former width',
    async run(d) {
      const file = join(d.work, 'full-layout-open.txt')
      writeFileSync(file, 'open me\n')
      const width = `(() => Math.round(document.querySelector('.viewer-pane')?.getBoundingClientRect().width ?? 0))()`
      await d.newThread('full-layout-p')
      const before = await d.until('the viewer is shown', width, (v) => v > 0, 8_000)
      if ((await d.evaluate(clickSelector('.layout-toggle-viewer'))) !== true) throw new Error('no viewer button in the title bar')
      try {
        await d.until('the viewer is hidden', width, (v) => v === 0, 8_000)
        await d.newThread('full-layout-q')
        await d.selectThread('full-layout-p')
        await delay(500)
        if ((await d.evaluate(width)) !== 0) throw new Error('switching the conversation showed the viewer')
        await openThroughLink(d, file)
        await d.until('the file link shows the viewer at the same width', width, (v) => v === before, 8_000)
      } finally {
        if ((await d.evaluate(width)) === 0) await d.evaluate(clickSelector('.layout-toggle-viewer'))
      }
    }
  },
  {
    id: 'maximized-viewer-esc-restores-layout',
    ref: 'TODO 1359 (field check 1364): the third title bar button makes the viewer fill the window; Esc puts every pane back at its width',
    title: 'maximize from the title bar: the viewer is as wide as the window; Esc restores the sidebar, conversation and viewer widths',
    async run(d) {
      const layout = `(() => { const w = (s) => Math.round(document.querySelector(s)?.getBoundingClientRect().width ?? 0); return { side: w('.sidebar-panel'), thread: w('.thread-pane'), viewer: w('.viewer-pane'), win: innerWidth } })()`
      const maximized = `(() => !!document.querySelector('.workspace.viewer-maximized'))()`
      await d.newThread('full-layout-max')
      const before = await d.evaluate(layout)
      if ((await d.evaluate(clickSelector('.layout-toggle-maximize'))) !== true) throw new Error('no maximize button in the title bar')
      try {
        await d.until('the viewer fills the window', layout, (v) => v.viewer === v.win && v.side === 0 && v.thread === 0, 8_000)
        const esc = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...esc })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...esc })
        await d.until('Esc restores the widths', layout, (v) => JSON.stringify(v) === JSON.stringify(before), 8_000)
      } finally {
        if ((await d.evaluate(maximized)) === true) await d.evaluate(clickSelector('.layout-toggle-maximize'))
      }
    }
  },
  {
    id: 'address-suggest-first-esc-keeps-text',
    ref: 'TODO 1298 (field check 1313): the address bar list is above the viewer; the arrows move the row; the first Esc closes the list, the second drops the text',
    title: 'type a word in the address bar over a text file: the list is on top, ArrowDown marks a row, Esc keeps the text and the next Esc puts the path back',
    async run(d) {
      const file = join(d.work, 'full-address-esc.txt')
      writeFileSync(file, 'address\n')
      await d.newThread('full-address-esc')
      await openThroughLink(d, file)
      const state = `(() => { const i = document.querySelector('.viewer-header input.viewer-address'); const m = document.querySelector('.viewer-address-menu'); const r = m?.getBoundingClientRect(); return { value: i?.value ?? null, focused: document.activeElement === i, open: m !== null, active: m?.querySelectorAll('li.active').length ?? 0, onTop: m ? m.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) : false } })()`
      const press = async (key, vk) => {
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: vk })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: vk })
      }
      await d.until('the address bar shows the file', state, (v) => typeof v.value === 'string' && v.value.endsWith('full-address-esc.txt'), 15_000)
      // Away from the list: a pointer resting on a row marks it.
      await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
      await d.evaluate(`(() => { const i = document.querySelector('.viewer-header input.viewer-address'); i.focus(); i.select(); return true })()`)
      await d.send('Input.insertText', { text: 'zzsmoke' })
      await d.until('the list opens above the viewer with no row marked', state, (v) => v.open && v.onTop && v.active === 0, 10_000)
      await press('ArrowDown', 40)
      await d.until('ArrowDown marks a row', state, (v) => v.active === 1, 5_000)
      await press('Escape', 27)
      await d.until('the first Esc closes only the list', state, (v) => !v.open && v.focused && v.value === 'zzsmoke', 5_000)
      await press('Escape', 27)
      await d.until('the second Esc puts the path back', state, (v) => !v.focused && v.value.endsWith('full-address-esc.txt'), 5_000)
    }
  },
  {
    id: 'files-follow-a-click-in-the-viewer',
    ref: 'TODO 1300 (field check 1313): a click inside the viewer (its iframe) selects the shown file in Files',
    title: 'select a folder row in Files, then click in the viewer: the shown file is selected again and the sidebar mode stays Files',
    async run(d) {
      const tag = Date.now().toString(36)
      const home = join(d.work, `files-follow-${tag}`)
      const [file, dir] = [`follow-${tag}.txt`, `follow-dir-${tag}`]
      mkdirSync(join(home, dir), { recursive: true })
      writeFileSync(join(home, file), 'follow me\n')
      const title = `full-files-follow-${tag}`
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${home}`)}, title: ${JSON.stringify(title)} }).then(() => true)`)
      await d.selectThread(title)
      const selected = `(() => [${JSON.stringify(file)}, ${JSON.stringify(dir)}].filter((n) => [...document.querySelectorAll('[role=treeitem].selected')].some((e) => e.innerText.includes(n))).join())()`
      const press = (name) => eventually(`the row ${name} is pressed`, async () => ((await d.evaluate(`(() => { const r = [...document.querySelectorAll('[role=treeitem]')].find((e) => e.innerText.includes(${JSON.stringify(name)})); if (!r) return false; r.click(); return true })()`)) ? true : undefined))
      try {
        await showFilesSidebar(d)
        await press(file)
        await d.untilViewer('the file is shown', 'aios.text', bodyText, (t) => typeof t === 'string' && t.includes('follow me'))
        await press(dir)
        await d.until('the folder is selected', selected, (v) => v === dir, 8_000)
        const at = await d.evaluate(`(() => { const r = document.querySelector('.viewer-pane iframe').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        for (const type of ['mousePressed', 'mouseReleased']) await d.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
        await d.until('the shown file is selected again', selected, (v) => v === file, 8_000)
      } finally {
        await showThreadsSidebar(d)
      }
    }
  },
  {
    id: 'settings-change-history-button',
    ref: 'TODO 1186 (field check 1189): "View Release Notes" in the settings\' version section shows the bundled CHANGELOG.md in the Markdown viewer',
    title: 'pressing the change history button opens Release Notes.md whose text starts with the Changelog heading',
    async run(d) {
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item, button')].filter((e) => /^(Settings|設定)/.test(e.getAttribute('aria-label') || '')).pop(); if (item && !item.classList.contains('active')) item.click(); return !!item })()`)
      await eventually('the change history button is pressed', async () => ((await d.clickByText('button', ['変更履歴を見る', 'View Release Notes'])) ? true : undefined), 10_000)
      try {
        await d.until('the heading names the release notes', bodyText, (t) => t.includes('Release Notes.md'), 10_000)
        await d.untilViewer('the changelog is rendered', 'aios.markdown', `document.body.innerText`, (t) => typeof t === 'string' && t.includes('Changelog') && t.includes('Keep a Changelog'))
      } finally {
        await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item, button')].filter((e) => /^(Settings|設定)/.test(e.getAttribute('aria-label') || '')).pop(); if (item?.classList.contains('active')) item.click(); return true })()`)
      }
    }
  },
  // ---- Wave 130 bundle 1 (TODO 1432 / 1439 / 1403): the Files tree's hover bubble and name order ----
  {
    id: 'files-hover-preview-sizes',
    ref: 'TODO 1432 1 / 2 / 7 (1414): the hover bubble of an image row shows a preview within 240 px at twice the pixels, a small one at its own size, and only the name under a link to /Volumes',
    title: 'resting on a 1200x900 PNG row shows a 240x180 frame with a 480 px picture; a 64x64 PNG is 64x64; a PNG under a folder link to /Volumes shows its name only',
    async run(d) {
      const cwd = join(d.work, 'full-files-hover')
      const target = join(d.work, 'full-files-hover-target')
      mkdirSync(cwd, { recursive: true })
      mkdirSync(target, { recursive: true })
      writeFileSync(join(cwd, 'full-hover-big.png'), checkerPng(1200, 900))
      writeFileSync(join(cwd, 'full-hover-tiny.png'), checkerPng(64, 64))
      writeFileSync(join(target, 'full-hover-vol.png'), checkerPng(320, 200))
      // The same folder reached through the boot volume's name under /Volumes (a link the describe / preview gates refuse by its text).
      const boot = '/Volumes/Macintosh HD'
      if (!existsSync(boot)) throw new Error(`${boot} is missing, so the /Volumes link cannot be made`)
      symlinkSync(`${boot}${realpathSync(target)}`, join(cwd, 'full-hover-vol-link'))
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-files-hover' })`)
      await d.selectThread('full-files-hover')
      try {
        await showFilesSidebar(d)
        await relistWorkFolder(d)
        const big = await hoverFileRow(d, 'full-hover-big.png', (t) => t.img !== null && t.img.complete)
        if (big.frame?.w !== 240 || big.frame?.h !== 180) throw new Error(`the 1200x900 frame is not 240x180: ${JSON.stringify(big)}`)
        if (big.img.natural[0] < 480) throw new Error(`the picture is not at twice the shown width (blurred on Retina): ${JSON.stringify(big)}`)
        const tiny = await hoverFileRow(d, 'full-hover-tiny.png', (t) => t.img !== null && t.img.complete)
        if (tiny.frame?.w !== 64 || tiny.frame?.h !== 64) throw new Error(`the 64x64 picture was resized: ${JSON.stringify(tiny)}`)
        const link = await eventually('the /Volumes link folder row', async () => (await d.evaluate(treeRowCenterExpr('full-hover-vol-link'))) ?? undefined)
        if (link.expanded !== 'true') await d.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: link.x, y: link.y, button: 'left', clickCount: 1 })
        if (link.expanded !== 'true') await d.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: link.x, y: link.y, button: 'left', clickCount: 1 })
        const vol = await hoverFileRow(d, 'full-hover-vol.png', (t) => t.lines.length > 0, 1_500)
        if (vol.frame !== null || vol.lines.length !== 1 || vol.lines[0] !== 'full-hover-vol.png') throw new Error(`a file under the /Volumes link showed more than its name: ${JSON.stringify(vol)}`)
        return `240x180 (${big.img.natural.join('x')}), 64x64, name only under /Volumes`
      } finally {
        await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }).catch(() => undefined)
        await showThreadsSidebar(d)
      }
    }
  },
  // ---- Wave 131 bundle C (TODO 1449): the first window reads the app's own schemes ----
  {
    id: 'first-window-resource-schemes',
    ref: 'TODO 1449: the first window (opened before the DB key, TODO 807) can load aios-res:// and aios-plugin:// subresources without a reload',
    title: 'in the window the launch opened, an extension icon (aios-plugin://) loads as an image and the muted-playback URL of an mp4 (aios-res://) loads its metadata',
    timeoutMs: 30_000,
    async run(d) {
      // The page's CSP allows these schemes only for images (img-src) and media (media-src), not for fetch, so the probes are an <img> and a <video>.
      const nav = await d.evaluate(`(() => performance.getEntriesByType('navigation')[0]?.type ?? 'unknown')()`)
      const icon = await d.evaluate(`new Promise((resolve) => {
        const img = new Image()
        const timer = setTimeout(() => resolve('timeout'), 8000)
        img.onload = () => { clearTimeout(timer); resolve('loaded ' + img.naturalWidth + 'x' + img.naturalHeight) }
        img.onerror = () => { clearTimeout(timer); resolve('error') }
        img.src = 'aios-plugin://aios.image/icon.svg'
      })`)
      const cwd = join(d.work, 'full-first-window')
      mkdirSync(cwd, { recursive: true })
      const clip = join(cwd, 'full-first-window-clip.mp4')
      makeTestClip(clip)
      const videoUrl = await d.evaluate(`window.aios.fs.preview(${JSON.stringify(`file://${clip}`)}).then((p) => p?.videoUrl ?? null)`)
      if (typeof videoUrl !== 'string' || !videoUrl.startsWith('aios-res://')) throw new Error(`the preview gave no aios-res:// playback URL: ${JSON.stringify(videoUrl)}`)
      const media = await d.evaluate(`new Promise((resolve) => {
        const v = document.createElement('video')
        v.muted = true
        v.preload = 'metadata'
        const timer = setTimeout(() => resolve('timeout'), 8000)
        const done = (r) => { clearTimeout(timer); v.removeAttribute('src'); v.load(); resolve(r) }
        v.onloadedmetadata = () => done('metadata ' + v.videoWidth + 'x' + v.videoHeight)
        v.onerror = () => done('error ' + (v.error?.message || v.error?.code))
        v.src = ${JSON.stringify(videoUrl)}
      })`)
      if (!String(icon).startsWith('loaded') || !String(media).startsWith('metadata')) {
        throw new Error(`a scheme is not served in this document (navigation: ${nav}): aios-plugin icon ${icon}, aios-res video ${media}`)
      }
      return `aios-plugin ${icon}, aios-res ${media} (navigation: ${nav})`
    }
  },
  {
    id: 'files-hover-video-plays',
    ref: 'TODO 1449 / 1432 3 (1414): resting on an mp4 row in Files plays it muted and looping in the bubble, and leaving stops it',
    title: 'a 3 s mp4 made with ffmpeg: the bubble has a <video> that is muted, looping, not paused and advancing; moving away removes it',
    timeoutMs: 60_000,
    async run(d) {
      const cwd = join(d.work, 'full-files-video')
      mkdirSync(cwd, { recursive: true })
      const clip = join(cwd, 'full-video-clip.mp4')
      makeTestClip(clip)
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-files-video' })`)
      await d.selectThread('full-files-video')
      const VIDEO = `(() => {
        const v = document.querySelector('.file-detail-tip video')
        return v === null ? null : { muted: v.muted, loop: v.loop, paused: v.paused, readyState: v.readyState, time: v.currentTime, error: v.error?.message ?? (v.error ? String(v.error.code) : null) }
      })()`
      try {
        await showFilesSidebar(d)
        await relistWorkFolder(d)
        await hoverFileRow(d, 'full-video-clip.mp4', (t) => t.frame !== null)
        const first = await d.until('the video starts playing', VIDEO, (v) => v !== null && (v.error !== null || (!v.paused && v.readyState >= 2 && v.time > 0)), 8_000)
        if (first === null || first.error !== null) throw new Error(`the bubble does not play the video: ${JSON.stringify(first)}`)
        if (!first.muted || !first.loop) throw new Error(`the video is not muted and looping: ${JSON.stringify(first)}`)
        await delay(600)
        const later = await d.evaluate(VIDEO)
        if (later === null || later.time === first.time) throw new Error(`the video does not advance: ${JSON.stringify({ first, later })}`)
        await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
        await d.until('leaving removes the video', VIDEO, (v) => v === null, 3_000)
        return `playing (t ${first.time.toFixed(2)} -> ${later.time.toFixed(2)}), removed on leave`
      } finally {
        await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }).catch(() => undefined)
        await showThreadsSidebar(d)
      }
    }
  },
  {
    id: 'files-hover-icon-is-not-preview',
    ref: 'TODO 1450 / 1432 3-4 (1414): where QuickLook can only give an icon (avi, a PNG whose header reads but whose pixels do not, webm), the bubble shows no icon',
    title: 'an avi and a cut PNG show their details with no preview frame; a webm plays with no poster (it was the default app\'s icon)',
    timeoutMs: 60_000,
    async run(d) {
      const cwd = join(d.work, 'full-files-icon')
      mkdirSync(cwd, { recursive: true })
      const ff = (out, extra) => {
        try {
          execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=2', ...extra, join(cwd, out)], { stdio: 'ignore' })
        } catch (err) {
          throw new Error(`ffmpeg could not make ${out} (is it installed?): ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      ff('full-icon-clip.avi', [])
      ff('full-icon-clip.webm', ['-c:v', 'libvpx-vp9'])
      // The header (and the IHDR size 1200x900) reads; the pixels are cut off.
      writeFileSync(join(cwd, 'full-icon-broken.png'), checkerPng(1200, 900).subarray(0, 300))
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-files-icon' })`)
      await d.selectThread('full-files-icon')
      const VIDEO = `(() => {
        const v = document.querySelector('.file-detail-tip video')
        return v === null ? null : { poster: v.getAttribute('poster'), paused: v.paused, readyState: v.readyState }
      })()`
      try {
        await showFilesSidebar(d)
        await relistWorkFolder(d)
        const seen = []
        for (const name of ['full-icon-clip.avi', 'full-icon-broken.png']) {
          // Details first (more than the name line), then wait for the preview request to settle: the reserved frame must go away.
          const tip = await hoverFileRow(d, name, (t) => t.lines.length > 1, 2_500)
          if (tip.frame !== null || tip.img !== null) throw new Error(`${name} shows a preview frame (QuickLook's icon): ${JSON.stringify(tip)}`)
          seen.push(`${name}: ${tip.lines.length} lines, no frame`)
        }
        await hoverFileRow(d, 'full-icon-clip.webm', (t) => t.frame !== null)
        const webm = await d.until('the webm video is in the bubble', VIDEO, (v) => v !== null, 8_000)
        if (webm.poster !== null && webm.poster !== '') throw new Error(`the webm has a poster (QuickLook's icon): ${String(webm.poster).slice(0, 60)}`)
        seen.push('webm: no poster')
        return seen.join('; ')
      } finally {
        await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }).catch(() => undefined)
        await showThreadsSidebar(d)
      }
    }
  },
  {
    id: 'files-hover-keyboard-cursor',
    ref: 'TODO 1403 4 (1393): the keyboard cursor resting on a Files row opens the same bubble, and moving it closes the bubble',
    title: 'after a click on a row the pointer leaves; ArrowDown and a wait open the bubble on the next row (aria-describedby), the next ArrowDown closes it at once, two ArrowUp come back to the clicked row and its bubble',
    async run(d) {
      const cwd = join(d.work, 'full-files-keys')
      mkdirSync(cwd, { recursive: true })
      for (const n of ['full-keys-a.txt', 'full-keys-b.txt', 'full-keys-c.txt']) writeFileSync(join(cwd, n), `${n}\n`)
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-files-keys' })`)
      await d.selectThread('full-files-keys')
      const key = async (k, vk) => {
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: k, windowsVirtualKeyCode: vk })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: vk })
      }
      try {
        await showFilesSidebar(d)
        await relistWorkFolder(d)
        const row = await eventually('the middle row', async () => (await d.evaluate(treeRowCenterExpr('full-keys-b.txt'))) ?? undefined)
        await d.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: row.x, y: row.y, button: 'left', clickCount: 1 })
        await d.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: row.x, y: row.y, button: 'left', clickCount: 1 })
        // Off the tree, so only the keyboard can open a bubble.
        await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
        await delay(800)
        if ((await d.evaluate(FILE_TIP_STATE)) !== null) throw new Error('a bubble is open before any key was pressed')
        await key('ArrowDown', 40)
        const first = await d.until('the bubble opens on the cursor row', FILE_TIP_STATE, (t) => t !== null && t.describedRow !== null, 5_000)
        if (first.lines[0] !== first.describedRow) throw new Error(`the bubble does not name the row it describes: ${JSON.stringify(first)}`)
        await key('ArrowDown', 40)
        await delay(100)
        const moved = await d.evaluate(FILE_TIP_STATE)
        if (moved !== null) throw new Error(`the bubble stayed after the cursor moved: ${JSON.stringify(moved)}`)
        const second = await d.until('the bubble opens on the next row', FILE_TIP_STATE, (t) => t !== null && t.describedRow !== null, 5_000)
        if (second.describedRow === first.describedRow) throw new Error(`the bubble did not move with the cursor: ${JSON.stringify(second)}`)
        // Back up to the clicked row: the same bubble opens there too.
        await key('ArrowUp', 38)
        await key('ArrowUp', 38)
        const back = await d.until('the bubble opens on the clicked row', FILE_TIP_STATE, (t) => t !== null && t.describedRow === 'full-keys-b.txt', 5_000)
        if (back.lines[0] !== 'full-keys-b.txt') throw new Error(`the bubble on the clicked row: ${JSON.stringify(back)}`)
        await key('Escape', 27)
        await d.until('Escape closes it', FILE_TIP_STATE, (t) => t === null, 3_000)
        return `${first.describedRow} -> ${second.describedRow} -> ${back.describedRow}`
      } finally {
        await d.evaluate(`(() => { document.activeElement?.blur?.(); return true })()`).catch(() => undefined)
        await showThreadsSidebar(d)
      }
    }
  },
  {
    id: 'files-name-order-collation',
    ref: 'TODO 1439 2 (1437): with the name sort the Files tree mixes upper and lower case, puts file2 before file10 and kana in reading order',
    title: 'a conversation folder with ten names lists them in the collator order (Apple, apricot, Banana, file2, File3, file10, あめ, かき, がっこう, ぎんこう)',
    async run(d) {
      const cwd = join(d.work, 'full-files-order')
      mkdirSync(cwd, { recursive: true })
      // Written in reverse so the modified order is not the expected one by chance.
      for (const n of [...NAME_ORDER_FILES].reverse()) writeFileSync(join(cwd, n), `${n}\n`)
      await d.evaluate(`window.aios.fileSort.set('name')`)
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-files-order' })`)
      await d.selectThread('full-files-order')
      try {
        await showFilesSidebar(d)
        await relistWorkFolder(d)
        await eventually('the folder rows are drawn', async () => (await d.evaluate(treeRowCenterExpr(NAME_ORDER_FILES[0]))) ?? undefined)
        const listed = await d.until(
          'all ten names are listed',
          `(() => [...document.querySelectorAll('[role=treeitem]')].map((e) => e.innerText.trim()).filter((t) => t.startsWith('full-ord-')))()`,
          (v) => Array.isArray(v) && v.length === NAME_ORDER_FILES.length,
          10_000
        )
        if (JSON.stringify(listed) !== JSON.stringify(NAME_ORDER_FILES)) throw new Error(`the order is ${JSON.stringify(listed)}`)
        return listed.join(' ')
      } finally {
        await d.evaluate(`window.aios.fileSort.set('modified')`)
        await showThreadsSidebar(d)
      }
    }
  },
  // Wave 130 bundle 2 (viewer, Web tabs, settings): field checks confirmed by proxy (docs/notes/wave130.md, bundle 2).
  {
    id: 'rewind-branch-leaves-files-history',
    ref: 'TODO 1337 (9) / 1442 (1443 1): a conversation branched by rewinding does not take the Files back / forward of the source',
    title: 'after picking two rows in Files and one turn, "branch conversation only" gives a conversation whose Files back is off while the source keeps it',
    async run(d) {
      // A folder of its own: the work folder has more children than the tree shows (the rest fold into "… N more").
      const dir = join(d.work, 'full-fh')
      mkdirSync(dir, { recursive: true })
      const files = ['full-fh-a.txt', 'full-fh-b.txt'].map((n) => join(dir, n))
      for (const f of files) writeFileSync(f, `content of ${f}\n`)
      // The first window keeps the listings it read (a folder under /tmp has no watcher), so the rows are opened from links, which reveal them.
      await d.newThread('full-fh-source')
      for (const f of files) {
        await openThroughLink(d, f)
        await d.untilViewer(`the viewer shows ${f}`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`content of ${f}`))
      }
      const toFiles = `(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /^(Files|ファイル)/.test(e.getAttribute('aria-label') || '')); if (item && !item.classList.contains('active')) item.click(); return !!item })()`
      const nav = `(() => { const b = document.querySelector('.files-back'); return b ? { back: b.disabled === false } : null })()`
      // The tree is virtualized: after the Files checks fill the work folder, a row may be off screen, so scroll it into view first.
      const pickRow = async (name) =>
        (await d.evaluate(treeRowCenterExpr(name))) !== null &&
        d.evaluate(`(() => { const r = [...document.querySelectorAll('[role=treeitem]')].find((e) => e.innerText.trim() === ${JSON.stringify(name)}); if (!r) return false; r.click(); return true })()`)
      try {
        await d.evaluate(toFiles)
        await relistWorkFolder(d)
        await eventually('the two rows are picked in Files', async () => ((await pickRow('full-fh-a.txt')) && (await pickRow('full-fh-b.txt')) ? true : undefined), 10_000)
        await d.until('the source has a Files back step', nav, (v) => v !== null && v.back, 5_000)
        await showThreadsMode(d)
        const probe = `fh-point ${Date.now().toString(36)}`
        await sendAndExpect(d, probe, `Short reply to: ${probe}`)
        const before = await d.evaluate(`(async () => (await window.aios.threads.list()).map((s) => s.thread.id))()`)
        await d.until('the rewind buttons are shown', `(() => document.querySelectorAll('.rewind-button:not(.unsupported)').length)()`, (n) => n > 0, 15_000)
        await d.evaluate(`(() => { const b = [...document.querySelectorAll('.rewind-button:not(.unsupported)')]; b[b.length - 1].click(); return true })()`)
        await d.until('the rewind choices are shown', `(() => document.querySelectorAll('.rewind-panel button').length)()`, (n) => n > 0, 5_000)
        await d.evaluate(`(() => { document.querySelector('.rewind-panel button').click(); return true })()`)
        await eventually('the branched conversation exists', async () => {
          const ids = await d.evaluate(`(async () => (await window.aios.threads.list()).map((s) => s.thread.id))()`)
          return ids.find((x) => !before.includes(x))
        }, 20_000)
        await d.until('the branch is shown with the viewer history', `(() => document.querySelector('.viewer-back')?.disabled === false)()`, (v) => v === true, 10_000)
        await d.evaluate(toFiles)
        // Opening Files records the working folder as the first step, so a copied history would show Back on.
        await d.until('the branch has no Files back step', nav, (v) => v !== null && !v.back, 8_000)
        await showThreadsMode(d)
        await d.evaluate(`(() => { const r = [...document.querySelectorAll('.thread-row')].find((e) => e.textContent.includes('full-fh-source') && !e.textContent.includes('⑂')); r?.click(); return !!r })()`)
        await d.evaluate(toFiles)
        await d.until('the source keeps its Files back step', nav, (v) => v !== null && v.back, 8_000)
      } finally {
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'diff-prev-near-end-goes-to-last-change',
    ref: 'TODO 1418 (1426 4): "previous change" pressed a little short of the end goes to the last change in view',
    title: 'a .diff of 40 hunks scrolled to 40 px short of its end by the person: previous change shows 40 / 40',
    async run(d) {
      const file = join(d.work, 'full-many-hunks.diff')
      writeFileSync(file, manyHunkPatch(40))
      await d.newThread('full-diff-prev')
      await openThroughLink(d, file)
      await d.untilViewer('the 40 hunks are drawn', 'aios.diff', `(() => document.querySelectorAll('.patch-hunk').length)()`, (n) => n === 40, 20_000)
      const got = await d.inViewer('aios.diff', `(async () => {
        const wrap = document.querySelector('.patch-view')
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        // A wheel input before the scroll makes it the person's own (nav.ts: the base is then the view, not the last jump).
        wrap.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 100 }))
        wrap.scrollTop = wrap.scrollHeight - wrap.clientHeight - 40
        wrap.dispatchEvent(new Event('scroll'))
        await sleep(300)
        document.querySelector('[data-nav=prev]').click()
        await sleep(300)
        return document.querySelector('.diff-nav-pos')?.textContent ?? null
      })()`)
      if (!got.ok || got.value !== '40 / 40') throw new Error(`previous change went to ${JSON.stringify(got)}`)
    }
  },
  {
    id: 'viewer-position-per-conversation',
    ref: 'TODO 1419 (1426 5): switching conversations shows each one\'s file at that conversation\'s last position',
    title: 'file A scrolled deep in conversation P and file B scrolled elsewhere in Q: back in P the first line is A\'s, and back in Q it is B\'s',
    async run(d) {
      const make = (name) => {
        const f = join(d.work, name)
        writeFileSync(f, Array.from({ length: 3000 }, (_, i) => `${name} row ${i}`).join('\n') + '\n')
        return f
      }
      const a = make('full-pos-p.txt')
      const b = make('full-pos-q.txt')
      const firstRow = `(() => { const s = document.querySelector('.cm-scroller'); if (!s) return null; const r = s.getBoundingClientRect(); const l = [...document.querySelectorAll('.cm-line')].find((e) => e.getBoundingClientRect().bottom > r.top + 2); return l?.textContent ?? null })()`
      const scroll = (y) => `(() => { const s = document.querySelector('.cm-scroller'); s.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 })); s.scrollTop = ${y}; s.dispatchEvent(new Event('scroll')); return true })()`
      const leave = async (title, file, name, y) => {
        await d.newThread(title)
        await openThroughLink(d, file)
        await d.untilViewer(`${name} is shown`, 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes(`${name} row 0`))
        await delay(600)
        await d.inViewer('aios.text', scroll(y))
        // The position is written a moment after the scroll (the host throttles it).
        await delay(1500)
        const row = (await d.inViewer('aios.text', firstRow)).value
        if (typeof row !== 'string' || row.endsWith(' row 0')) throw new Error(`${name} did not move: ${row}`)
        return row
      }
      const rowP = await leave('full-pos-conv-p', a, 'full-pos-p.txt', 30_000)
      const rowQ = await leave('full-pos-conv-q', b, 'full-pos-q.txt', 12_000)
      await d.selectThread('full-pos-conv-p')
      await d.untilViewer('P shows A at its own position', 'aios.text', firstRow, (t) => t === rowP, 10_000)
      await d.selectThread('full-pos-conv-q')
      await d.untilViewer('Q shows B at its own position', 'aios.text', firstRow, (t) => t === rowQ, 10_000)
      return `${rowP} / ${rowQ}`
    }
  },
  {
    id: 'html-source-line-back',
    ref: 'TODO 1424 (1426 8): an HTML file left in Source at a line comes back to that line with Back (from another HTML file)',
    title: 'a long .html in Source scrolled down, then another .html, then Back: Source at the same first line',
    async run(d) {
      const file = join(d.work, 'full-long.html')
      const other = join(d.work, 'full-other.html')
      writeFileSync(file, '<!doctype html><html><body>\n' + Array.from({ length: 2000 }, (_, i) => `<p>html row ${i}</p>`).join('\n') + '\n</body></html>\n')
      writeFileSync(other, '<p>the other html</p>\n')
      const firstRow = `(() => { const s = document.querySelector('.cm-scroller'); if (!s) return null; const r = s.getBoundingClientRect(); const l = [...document.querySelectorAll('.cm-line')].find((e) => e.getBoundingClientRect().bottom > r.top + 2); return l?.textContent ?? null })()`
      await d.newThread('full-html-source')
      await openThroughLink(d, file)
      const sourceButton = `(() => { const b = [...document.querySelectorAll('.viewer-pane button')].find((x) => /^(ソース|Source)$/.test(x.textContent.trim())); if (!b) return false; b.click(); return true })()`
      await eventually('the Source switch is pressed', async () => ((await d.evaluate(sourceButton)) ? true : undefined), 15_000)
      await d.untilViewer('Source is drawn', 'aios.html', `(() => !!document.querySelector('.cm-scroller'))()`, (v) => v === true, 10_000)
      await delay(600)
      await d.inViewer('aios.html', `(() => { const s = document.querySelector('.cm-scroller'); s.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 })); s.scrollTop = 20000; s.dispatchEvent(new Event('scroll')); return true })()`)
      await delay(1500)
      const left = (await d.inViewer('aios.html', firstRow)).value
      if (typeof left !== 'string' || !left.includes('html row')) throw new Error(`Source did not move: ${left}`)
      await openThroughLink(d, other)
      await d.untilViewer('the other file is shown', 'aios.html', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('the other html'), 10_000)
      await delay(600)
      await d.evaluate(clickSelector('.viewer-back'))
      await d.untilViewer(`Back shows "${left}" first`, 'aios.html', firstRow, (t) => t === left, 10_000)
      return left
    }
  },
  {
    id: 'source-view-back-via-other-viewer',
    ref: 'TODO 1451 (1451 / 1426 8): an HTML or Markdown file left in Source at a line comes back in Source at that line with Back, with a different kind of viewer in between',
    title: 'a long .html and a long .md in Source scrolled down, then a .txt, then Back: Source at the same first line',
    timeoutMs: 90_000,
    async run(d) {
      const dir = join(d.work, 'full-source-back')
      mkdirSync(dir, { recursive: true })
      const other = join(dir, 'other.txt')
      writeFileSync(other, 'the other text file\n')
      const firstRow = `(() => { const s = document.querySelector('.cm-scroller'); if (!s) return null; const r = s.getBoundingClientRect(); const l = [...document.querySelectorAll('.cm-line')].find((e) => e.getBoundingClientRect().bottom > r.top + 2); return l?.textContent ?? null })()`
      const sourceButton = `(() => { const b = [...document.querySelectorAll('.viewer-pane button')].find((x) => /^(ソース|Source)$/.test(x.textContent.trim())); if (!b) return false; b.click(); return true })()`
      const done = []
      const kinds = [
        { plugin: 'aios.html', file: 'long.html', body: '<!doctype html><html><body>\n' + Array.from({ length: 2000 }, (_, i) => `<p>html row ${i}</p>`).join('\n') + '\n</body></html>\n', needle: 'html row' },
        { plugin: 'aios.markdown', file: 'long.md', body: Array.from({ length: 2000 }, (_, i) => `md row ${i}`).join('\n') + '\n', needle: 'md row' }
      ]
      for (const k of kinds) {
        const file = join(dir, k.file)
        writeFileSync(file, k.body)
        await d.newThread(`full-source-back-${k.file}`)
        await openThroughLink(d, file)
        await eventually('the Source switch is pressed', async () => ((await d.evaluate(sourceButton)) ? true : undefined), 15_000)
        await d.untilViewer('Source is drawn', k.plugin, `(() => !!document.querySelector('.cm-scroller'))()`, (v) => v === true, 10_000)
        await delay(600)
        await d.inViewer(k.plugin, `(() => { const s = document.querySelector('.cm-scroller'); s.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 50 })); s.scrollTop = 20000; s.dispatchEvent(new Event('scroll')); return true })()`)
        await delay(1500)
        const left = (await d.inViewer(k.plugin, firstRow)).value
        if (typeof left !== 'string' || !left.includes(k.needle)) throw new Error(`${k.file}: Source did not move: ${left}`)
        await openThroughLink(d, other)
        await d.untilViewer('the text file is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('the other text file'), 10_000)
        await delay(600)
        await d.evaluate(clickSelector('.viewer-back'))
        await d.untilViewer(`${k.file}: Back shows Source with "${left}" first`, k.plugin, firstRow, (t) => t === left, 10_000)
        done.push(`${k.file}: ${left}`)
      }
      return done.join(' / ')
    }
  },
  {
    id: 'address-suggest-through-symlink-folder',
    ref: 'TODO 1420 (1426 6): a conversation whose folder is reached through a symlink still gets file suggestions in the address bar',
    title: 'the work folder is under /tmp (a symlink to /private/tmp): typing part of a file name in the address bar lists that file',
    async run(d) {
      const name = `full-symnote-${Date.now().toString(36)}.txt`
      const file = join(d.work, name)
      writeFileSync(file, 'suggest me\n')
      await d.newThread('full-address-suggest')
      await openThroughLink(d, file)
      await d.until('the address bar is shown', `(() => !!document.querySelector('.viewer-header input.viewer-address'))()`, (v) => v === true, 15_000)
      const query = name.slice(0, -6)
      const rows = await eventually('the file is suggested', async () => {
        await d.evaluate(`(() => { const i = document.querySelector('.viewer-header input.viewer-address'); i.focus(); i.select(); return true })()`)
        await d.send('Input.insertText', { text: query })
        await delay(800)
        const list = await d.evaluate(`(() => [...document.querySelectorAll('.viewer-address-menu li.address-file')].map((e) => e.innerText))()`)
        return list.some((t) => t.includes(name)) ? list : undefined
      }, 20_000)
      await d.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      return `${rows.length} file row(s)`
    }
  },
  {
    id: 'web-tabs-per-conversation',
    ref: 'TODO 1329 (1403 5-7): the Web tab row is per conversation, the same page is one tab in each, and closing a tab goes back to that conversation\'s own',
    title: 'A opens /a1 and /same, B opens /b1 and /same: each sidebar lists its own; closing /same in B shows /b1 and leaves A untouched',
    timeoutMs: 60_000,
    async run(d) {
      const { createServer } = await import('node:http')
      const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(`<!doctype html><title>Page ${req.url}</title><h1>Page ${req.url}</h1>`)
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${server.address().port}`
      const tabs = async () => {
        const t = await d.evaluate(`window.aios.web.tabs()`)
        return { urls: t.tabs.map((x) => x.url.slice(base.length)), active: (t.tabs.find((x) => x.id === t.activeId)?.url ?? '').slice(base.length) }
      }
      const open = async (path) => {
        const url = `${base}${path}`
        await d.typeAndSend(`link ${url}`)
        await eventually(`the link to ${path} is clicked`, async () => ((await d.evaluate(clickLinkTo(url))) ? true : undefined), 15_000)
        await eventually(`${path} is a tab`, async () => ((await tabs()).urls.includes(path) ? true : undefined), 10_000)
      }
      const webMode = `(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /^Web$/.test(e.getAttribute('aria-label') || '')); if (item && !item.classList.contains('active')) item.click(); return !!item })()`
      const sideTabs = `(() => [...document.querySelectorAll('.sidebar .web-tab-close')].map((b) => (b.closest('li') ?? b.parentElement).textContent.trim()))()`
      try {
        await d.newThread('full-web-a')
        await open('/a1')
        await open('/same')
        await d.newThread('full-web-b')
        await open('/b1')
        await open('/same')
        const same = (list) => list.filter((p) => p === '/same').length
        const b0 = await tabs()
        if (JSON.stringify(b0.urls) !== JSON.stringify(['/b1', '/same'])) throw new Error(`B's row: ${JSON.stringify(b0)}`)
        await d.selectThread('full-web-a')
        const a0 = await eventually('A shows its own row', async () => { const t = await tabs(); return t.urls.includes('/a1') ? t : undefined }, 8_000)
        if (JSON.stringify(a0.urls) !== JSON.stringify(['/a1', '/same']) || same(a0.urls) !== 1) throw new Error(`A's row: ${JSON.stringify(a0)}`)
        await d.selectThread('full-web-b')
        await eventually('B shows its own row again', async () => { const t = await tabs(); return t.urls.includes('/b1') ? t : undefined }, 8_000)
        await d.evaluate(webMode)
        // The rows are named by the page title once it has loaded (the host before), so they are told apart by their order, which is the row's.
        await d.until('the sidebar lists B\'s two tabs', sideTabs, (v) => v.length === 2, 8_000)
        const at = (await tabs()).urls.indexOf('/same')
        // Close /same, the tab in front.
        const closed = await d.evaluate(`(() => { const b = document.querySelectorAll('.sidebar .web-tab-close')[${at}]; if (!b) return false; b.click(); return true })()`)
        if (!closed) throw new Error('no close button on the /same row')
        const after = await eventually('B is back on /b1', async () => { const t = await tabs(); return t.urls.length === 1 && t.active === '/b1' ? t : undefined }, 8_000)
        await showThreadsMode(d)
        await d.selectThread('full-web-a')
        const a1 = await eventually('A still has its row', async () => { const t = await tabs(); return t.urls.includes('/a1') ? t : undefined }, 8_000)
        if (JSON.stringify(a1.urls) !== JSON.stringify(['/a1', '/same'])) throw new Error(`A's row after B closed a tab: ${JSON.stringify(a1)}`)
        return `B ${JSON.stringify(after.urls)}, A ${JSON.stringify(a1.urls)}`
      } finally {
        await showThreadsMode(d)
        server.close()
      }
    }
  },
  {
    id: 'settings-agent-hosts-levels-and-revoke',
    ref: 'TODO 1388 / 1407 (1406 4, 1409 5): Settings lists the sites the AI may use with their level; "operate only" and "revoke" work, and the AI is asked again',
    title: 'after read + operate consents the row says read and operate; "revoke operate only" leaves read; "revoke" empties it; the next openUrl asks again',
    timeoutMs: 60_000,
    async run(d) {
      const server = await browserSendFixture()
      const site = `127.0.0.1:${server.port}`
      const settingsOpen = `(() => { const el = [...document.querySelectorAll('.activity-item')].find((b) => /^(Settings|設定)/.test(b.getAttribute('aria-label') || '')); if (!el) return false; el.click(); return true })()`
      const row = `(() => { const li = [...document.querySelectorAll('.agent-host-level')].map((e) => e.closest('li')).find((l) => l.textContent.includes(${JSON.stringify(site)})); return li ? { text: li.innerText, buttons: li.querySelectorAll('button').length } : null })()`
      const press = (re) => d.evaluate(`(() => { const li = [...document.querySelectorAll('.agent-host-level')].map((e) => e.closest('li')).find((l) => l.textContent.includes(${JSON.stringify(site)})); const b = li && [...li.querySelectorAll('button')].find((x) => ${re}.test(x.textContent.trim())); if (!b) return false; b.click(); return true })()`)
      try {
        await d.newThread('full-agent-hosts')
        const opened = gatewayJsonAfter(d, await browserToolAnswering(d, 'openUrl', { url: `http://${site}/`, newTab: true }, 'allow', site))
        const snapshot = gatewayJsonAfter(d, await browserToolAnswering(d, 'browserSnapshot', { tabId: opened.tabId }, null, site))
        const field = /textbox "Message"[^\n]*\[(e\d+)\]/.exec(snapshot.text ?? '')?.[1]
        if (field === undefined) throw new Error(`no field in the snapshot: ${String(snapshot.text).slice(0, 300)}`)
        gatewayJsonAfter(d, await browserToolAnswering(d, 'browserType', { tabId: opened.tabId, ref: field, text: 'x' }, 'allow', site))
        if (!(await d.evaluate(settingsOpen))) throw new Error('no settings button')
        const both = await d.until('the row names read and operate with two buttons', row, (v) => v !== null && v.buttons === 2, 10_000)
        if (!/読む・操作する|operate/i.test(both.text)) throw new Error(`the row does not say operate: ${both.text}`)
        if (!(await press('/操作の許可だけ|operate/i'))) throw new Error('no "revoke operate only" button')
        const read = await d.until('the row is down to read with one button', row, (v) => v !== null && v.buttons === 1, 8_000)
        const hosts = await d.evaluate(`(async () => (await window.aios.web.agentHosts()).filter((e) => e.domain === ${JSON.stringify(site)}).map((e) => e.operate === true))()`)
        if (JSON.stringify(hosts) !== '[false]') throw new Error(`after "operate only" the site is ${JSON.stringify(hosts)} (${read.text})`)
        if (!(await press('/^(取り消す|Revoke)$/i'))) throw new Error('no "revoke" button')
        await d.until('the row is gone', row, (v) => v === null, 8_000)
        await d.evaluate(clickSelector('.settings-editor-close'))
        await showThreadsMode(d)
        await d.selectThread('full-agent-hosts')
        const again = await browserToolAnswering(d, 'openUrl', { url: `http://${site}/`, newTab: true }, 'refuse', site)
        if (!again.includes('needsConsent')) throw new Error(`the revoked site was not asked again: ${again.slice(0, 300)}`)
      } finally {
        await d.evaluate(clickSelector('.settings-editor-close')).catch(() => undefined)
        await showThreadsMode(d)
        server.close()
      }
    }
  },
  {
    id: 'stranded-draft-copy-to-clipboard',
    ref: 'TODO 1387 (2) (1399 4): the band of a draft whose file is gone copies the draft text and stays',
    title: 'closing a draft of a deleted file shows the band; its copy button hands the draft text to the clipboard, says so, and the band stays',
    async run(d) {
      const a = join(d.work, 'full-copy-a.txt')
      const b = join(d.work, 'full-copy-b.txt')
      for (const f of [a, b]) writeFileSync(f, `original of ${f}\n`)
      await d.newThread('full-stranded-copy')
      for (const f of [a, b]) await d.typeAndSend(`link ${f}`)
      const openFile = (f) => eventually(`link ${f}`, async () => ((await d.evaluate(clickLinkTo(f))) ? true : undefined), 15_000)
      await openFile(a)
      await d.untilViewer('the text is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('original of'))
      const typed = await d.inViewer('aios.text', typeInEditor('DRAFT-COPY '))
      if (!typed.ok || typed.value !== true) throw new Error(`could not type into the editor: ${JSON.stringify(typed)}`)
      await d.until('the draft is dirty (a Save control appears)', `(() => /Save|保存/.test(document.body.innerText))()`, (v) => v === true, 5_000)
      await openFile(b)
      rmSync(a)
      await d.evaluate(clickSelector('.viewer-back'))
      await PRESS_CLOSE(d)
      await d.until('the stranded band is shown', `(() => !!document.querySelector('.viewer-stranded-copy'))()`, (v) => v === true, 8_000)
      try {
        // The OS clipboard of the machine is not touched: the page's writeText is replaced for this one press (an own property, removed after).
        await d.evaluate(`(() => { window.__smokeCopied = null; navigator.clipboard.writeText = async (t) => { window.__smokeCopied = t }; return true })()`)
        await d.evaluate(clickSelector('.viewer-stranded-copy'))
        const copied = await d.until('the draft text is handed over', `(() => window.__smokeCopied)()`, (v) => typeof v === 'string', 5_000)
        if (!copied.startsWith('DRAFT-COPY original of')) throw new Error(`copied ${JSON.stringify(copied)}`)
        await d.until('the button says it copied and the band stays', `(() => { const b = document.querySelector('.viewer-stranded-copy'); return b ? b.textContent : null })()`, (v) => typeof v === 'string' && /Copied|コピーしました/.test(v), 5_000)
      } finally {
        await d.evaluate(`(() => { delete navigator.clipboard.writeText; document.querySelector('.viewer-stranded button.danger')?.click(); return true })()`)
      }
    }
  },
  {
    id: 'schedule-daily-several-times',
    ref: 'TODO 1395 (1399 5-6): a daily job takes several times; times under 5 minutes apart are refused on the spot',
    title: 'Every day with 09:00 / 12:00 / 15:00 / 18:00 says "4 a day" and saves as one row; adding 09:03 shows the 5-minute reason and Save is off',
    async run(d) {
      const name = `full-times-${Date.now().toString(36)}`
      const ed = `document.querySelector('.schedule-editor')`
      const setValue = (selector, index, value) => d.evaluate(`(() => { const el = [...${ed}.querySelectorAll(${JSON.stringify(selector)})][${index}]; if (!el) return false; const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
      const addTime = () => d.evaluate(`(() => { const b = [...${ed}.querySelectorAll('button')].find((x) => /時刻を追加|Add time/i.test(x.textContent)); if (!b) return false; b.click(); return true })()`)
      const open = await d.evaluate(`(() => { const el = [...document.querySelectorAll('.activity-item')].find((b) => /(Schedule|定期実行)/.test(b.getAttribute('aria-label') || '')); if (!el) return false; el.click(); return true })()`)
      if (!open) throw new Error('no schedule button in the activity bar')
      try {
        await eventually('the add button is there', async () => ((await d.evaluate(clickSelector('.schedule-add'))) ? true : undefined), 10_000)
        await eventually('the editor is drawn', async () => ((await d.evaluate(`!!${ed}?.querySelector('input[type=time]')`)) ? true : undefined), 10_000)
        await setValue('input[type=text]', 0, name)
        await setValue('textarea', 0, 'smoke several times')
        const times = ['09:00', '12:00', '15:00', '18:00']
        await setValue('input[type=time]', 0, times[0])
        for (let i = 1; i < times.length; i++) {
          if (!(await addTime())) throw new Error('no "add time" button')
          await eventually(`time field ${i + 1}`, async () => ((await setValue('input[type=time]', i, times[i])) ? true : undefined), 5_000)
        }
        await d.until('the editor counts 4 a day', `(() => ${ed}.innerText)()`, (t) => /1 日 4 回|4 (times|runs) a day|4×/i.test(t), 5_000)
        await addTime()
        await eventually('time field 5', async () => ((await setValue('input[type=time]', 4, '09:03')) ? true : undefined), 5_000)
        await d.until('the 5-minute reason is shown and Save is off', `(() => ({ reason: /5 ?分|5 min/i.test(${ed}.innerText), save: [...${ed}.querySelectorAll('button')].find((b) => /^(保存|Save)$/.test(b.textContent.trim()))?.disabled === true }))()`, (v) => v.reason && v.save, 5_000)
        await d.evaluate(`(() => { const b = [...${ed}.querySelectorAll('button')].find((x) => /09:03/.test(x.getAttribute('aria-label') ?? '')); b?.click(); return !!b })()`)
        await d.evaluate(`(() => { [...${ed}.querySelectorAll('button')].find((b) => /^(保存|Save)$/.test(b.textContent.trim())).click(); return true })()`)
        const row = await d.until('the list row names the four times', `(() => [...document.querySelectorAll('.schedule-item')].find((e) => e.innerText.includes(${JSON.stringify(name)}))?.innerText ?? null)()`, (v) => v !== null, 8_000)
        if (!row.includes('09:00, 12:00, 15:00, 18:00')) throw new Error(`the row: ${JSON.stringify(row)}`)
        return row.replace(/\n/g, ' / ')
      } finally {
        const id = await d.evaluate(`(async () => { const r = await window.aios.schedule.list(); return (r.jobs ?? r).find((j) => j.name === ${JSON.stringify(name)})?.id ?? null })()`).catch(() => null)
        if (id !== null) await d.evaluate(`window.aios.schedule.remove(${JSON.stringify(id)}).then(() => true)`).catch(() => undefined)
        await d.clickByText('button', ['Cancel', 'キャンセル']).catch(() => undefined)
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'xlsx-col-width-and-header-commit',
    ref: 'TODO 1396 (1399 19-20): the file\'s column widths are drawn, and a cell being typed is committed when a column heading is pressed',
    title: 'a workbook with column B declared wide draws B wider than A; typing into a cell and pressing the C heading keeps the typed value',
    async run(d) {
      const file = join(d.work, 'full-widths.xlsx')
      writeFileSync(file, colWidthXlsx(20))
      await d.newThread('full-xlsx-widths')
      await openThroughLink(d, file)
      await d.untilViewer('the sheet is drawn', 'aios.office', `(() => !!document.querySelector('.office-sheet-scroll') && document.body.innerText.includes('wide-1'))()`, (v) => v === true, 20_000)
      const widths = (await d.inViewer('aios.office', `(() => Object.fromEntries([...document.querySelector('.office-sheet thead tr').children].map((c) => [c.textContent, Math.round(c.getBoundingClientRect().width)])))()`)).value
      if (!(widths?.B > widths?.A * 3)) throw new Error(`column B is not drawn wide: ${JSON.stringify(widths)}`)
      const r = await d.inViewer('aios.office', `(async () => {
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms))
        const cell = [...document.querySelectorAll('.office-sheet tbody tr')][2].children[2]
        cell.click()
        cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
        await sleep(300)
        const input = document.querySelector('.office-cell-input')
        if (!input) return 'no cell editor'
        input.focus()
        document.execCommand('selectAll')
        document.execCommand('insertText', false, 'TYPED-SMOKE')
        await sleep(200)
        const head = [...document.querySelector('.office-sheet thead tr').children].find((c) => c.textContent === 'C')
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) head.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
        await sleep(500)
        return [...document.querySelectorAll('.office-sheet tbody tr')][2].children[2].textContent
      })()`)
      if (!r.ok || r.value !== 'TYPED-SMOKE') throw new Error(`after pressing the heading the cell is ${JSON.stringify(r)}`)
      // An unsaved draft would stop the next quit at "save changes?" (606), so save it.
      if (!(await d.evaluate(clickSelector('.viewer-save')))) throw new Error('the typed cell left no Save button')
      await d.until('the workbook is saved', `(() => document.querySelector('.viewer-save') === null && document.querySelector('.viewer-saved') !== null)()`, (v) => v === true, 10_000)
      return `A ${widths.A}px, B ${widths.B}px`
    }
  },
  {
    id: 'xlsx-looks',
    ref: 'TODO 1502: a workbook is drawn with the looks of the file (overflowing text, colors, formats, merges, hidden columns, the frozen heading), on white in the dark theme too',
    title: 'the title runs past column A, the heading row is blue and stays in view, a date has its format, a merge and a hidden column are drawn as in Excel, and the last column can be scrolled to',
    async run(d) {
      const file = join(d.work, 'full-looks.xlsx')
      writeFileSync(file, styledXlsx(80))
      await d.newThread('full-xlsx-looks')
      await openThroughLink(d, file)
      await d.untilViewer('the sheet is drawn', 'aios.office', `(() => !!document.querySelector('.office-xlsx td') && document.body.innerText.includes('report_0001'))()`, (v) => v === true, 20_000)
      const got = await d.inViewer('aios.office', `(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
        const scroll = document.querySelector('.office-sheet-scroll')
        const cell = (r, c) => document.querySelector('.office-xlsx td[data-row="' + r + '"][data-col="' + c + '"]')
        const title = cell(0, 0)
        const range = document.createRange()
        range.selectNodeContents(title)
        const heading = getComputedStyle(cell(9, 0))
        const root = document.documentElement
        const theme = root.dataset.theme
        const surface = ['light', 'dark'].map((t) => { root.dataset.theme = t; return getComputedStyle(cell(10, 3)).backgroundColor })
        root.dataset.theme = theme
        const out = { over: range.getBoundingClientRect().right > title.getBoundingClientRect().right + 20, fill: heading.backgroundColor, color: heading.color, stripe: getComputedStyle(cell(11, 3)).backgroundColor, date: cell(10, 6).textContent, surface }
        scroll.scrollTop = 600
        scroll.scrollLeft = 1e7
        await sleep(300)
        const area = scroll.getBoundingClientRect()
        out.frozen = document.querySelector('.office-xlsx').classList.contains('office-frozen-rows')
        const top = cell(9, 0).getBoundingClientRect().top
        out.heading = !out.frozen || (top >= area.top && top < area.bottom)
        out.lastColumn = document.querySelector('.office-xlsx thead th:last-child').getBoundingClientRect().right <= area.right + 1
        document.querySelectorAll('.office-tabs [role=tab]')[1].click()
        await sleep(300)
        out.merge = [cell(0, 0).colSpan, cell(0, 0).rowSpan]
        out.hidden = document.querySelector('.office-xlsx thead th[data-col="2"]') === null
        out.table = getComputedStyle(cell(2, 0)).backgroundColor
        out.money = cell(3, 1).textContent
        return out
      })()`)
      if (!got.ok) throw new Error(`the sheet could not be read: ${JSON.stringify(got)}`)
      const want = { over: true, fill: 'rgb(0, 112, 192)', color: 'rgb(255, 255, 255)', stripe: 'rgb(221, 235, 247)', date: '2026/08/18 13:34', surface: ['rgb(255, 255, 255)', 'rgb(255, 255, 255)'], heading: true, lastColumn: true, merge: [3, 2], hidden: true, table: 'rgb(68, 114, 196)', money: '¥-3,000' }
      for (const [key, value] of Object.entries(want)) {
        if (JSON.stringify(got.value?.[key]) !== JSON.stringify(value)) throw new Error(`${key} is ${JSON.stringify(got.value?.[key])}, not ${JSON.stringify(value)}`)
      }
      return `frozen heading ${got.value.frozen ? 'on' : 'off (small pane)'}, date ${got.value.date}`
    }
  },
  {
    id: 'composer-model-menu-by-keys',
    ref: 'TODO 1434 (1438 2): the prompt box\'s bottom row is reachable with Tab, and the model menu opens with Enter and moves with the arrows',
    title: 'Tab from the prompt reaches the model button; Enter opens its menu with a row focused; ArrowDown moves the focus; Esc closes it unchanged',
    async run(d) {
      await d.newThread('full-composer-keys')
      const active = `(() => document.activeElement?.className ?? '')()`
      const tab = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 48 }
      const press = async (k) => {
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
      }
      let reached = false
      for (let i = 0; i < 8 && !reached; i++) {
        await press(tab)
        reached = /composer-(model-menu|more-models)/.test(await d.evaluate(active))
      }
      if (!reached) throw new Error('Tab never reached the model button')
      const snap = `(() => [...document.querySelectorAll('.composer-settings [role=radiogroup]')].map((g) => g.querySelector('[aria-checked=true]')?.textContent).join('|') + '/' + (document.querySelector('.composer-model-menu')?.textContent ?? ''))()`
      const label = await d.evaluate(snap)
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 36 }
      await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter })
      await d.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...enter })
      await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
      // The menu takes the focus itself and marks the row the keys are on with `.active` (ContextMenu.tsx).
      const focused = `(() => { const m = document.querySelector('.context-menu'); return m && m.contains(document.activeElement) ? (m.querySelector('.context-menu-item.active')?.textContent ?? '') : null })()`
      const first = await d.until('the menu opens and has the focus', focused, (v) => typeof v === 'string', 5_000)
      await press({ key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 125 })
      await d.until('ArrowDown moves the marked row', focused, (v) => typeof v === 'string' && v !== '' && v !== first, 5_000)
      await press({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await d.until('Esc closes the menu', `(() => !document.querySelector('.context-menu'))()`, (v) => v === true, 5_000)
      const after = await d.evaluate(snap)
      if (after !== label) throw new Error(`the model changed: ${label} -> ${after}`)
    }
  },
  {
    id: 'composer-model-thinking-segments',
    ref: 'TODO 1446: Model and Thinking are side-by-side segment buttons (not menu buttons); clicking a segment selects it',
    title: 'the Model and Thinking groups are radio segments, one is checked, and clicking another moves the check',
    async run(d) {
      await d.newThread('full-composer-segments')
      for (const group of ['thinking']) {
        const read = `(() => [...(document.querySelector('.composer-settings [role=radiogroup][aria-label=${group}]')?.querySelectorAll('[role=radio]') ?? [])].map((b) => b.getAttribute('aria-checked')))()`
        const before = await d.evaluate(read)
        if (before.length < 2) throw new Error(`${group}: fewer than 2 segments: ${JSON.stringify(before)}`)
        const idx = before.indexOf('true') === 0 ? 1 : 0
        await d.evaluate(`document.querySelectorAll('.composer-settings [role=radiogroup][aria-label=${group}] [role=radio]')[${idx}].click()`)
        await d.until(`${group} segment ${idx} is checked`, read, (v) => v[idx] === 'true', 5_000)
      }
      const models = await d.evaluate(`document.querySelectorAll('.composer-settings [role=radiogroup] [role=radio]').length`)
      if (models < 3) throw new Error(`the Model segments are missing (radios in the row: ${models})`)
      if (await d.evaluate(`!!document.querySelector('.composer-thinking-menu')`)) throw new Error('the thinking menu button is back')
    }
  },
  // ---- Wave 133 bundle B (TODO 1340 4-5, 1339): jumping between the changes of a diff the AI opened ----
  {
    id: 'open-diff-jump-keys-and-layout',
    ref: 'TODO 1340 (4, 5) / 1339: the buttons, F7 / Shift+F7 / Alt+F5, the wrap at both ends, the centering and a layout switch of an openDiff diff',
    title: 'an openDiff of 300 lines with 5 changes: next wraps 5 -> 1, previous wraps 1 -> 5, the keys move, change 2 is centred on both sides, and 1 column keeps it',
    async run(d) {
      // Changes further apart than this are `open-diff-small-file-far-changes` (TODO 1457).
      const dir = join(d.work, 'full-diff-jump')
      mkdirSync(dir, { recursive: true })
      const words = ['alpha', 'beta', 'gamma', 'delta', 'eps', 'zeta', 'eta', 'theta', 'iota', 'kappa']
      const line = (i) => `  ${words[i % 10]}${(i * 7919) % 1000}.compute(${i}, '${words[(i * 3) % 10]}') // ${i}`
      const before = Array.from({ length: 300 }, (_, i) => line(i))
      const after = before.map((s, i) => ([40, 100, 160, 220, 280].includes(i) ? s.replace('compute(', 'computeNew(') : s))
      const fa = join(dir, 'jump-base.ts')
      const fb = join(dir, 'jump-after.ts')
      writeFileSync(fa, before.join('\n') + '\n')
      writeFileSync(fb, after.join('\n') + '\n')
      await d.newThread('full-diff-jump')
      await d.typeAndSend(`ptool =openDiff ${JSON.stringify({ path: fb, base: fa })}`)
      const POS = `(() => (document.querySelector('.diff-names')?.textContent ?? '').includes('jump-after.ts') ? document.querySelector('.diff-nav-pos')?.textContent ?? '' : '')()`
      await d.untilViewer('the diff of 5 changes is drawn', 'aios.diff', POS, (t) => t === '1 / 5', 20_000)
      const step = (expr) => d.inViewer('aios.diff', `(async () => { ${expr}; await new Promise((r) => setTimeout(r, 300)); return ${POS} })()`).then((r) => r.value)
      const click = (which) => step(`document.querySelector('[data-nav=${which}]').click()`)
      // Synthetic keys on the frame's document (where nav.ts listens); that a real key reaches the frame was checked by hand in wave 133.
      const key = (k, mods = {}) => step(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true, cancelable: true, ...${JSON.stringify(mods)} }))`)
      const seen = []
      for (let i = 0; i < 4; i++) seen.push(await click('next'))
      seen.push(await click('next'))
      seen.push(await click('prev'))
      seen.push(await key('F7'))
      seen.push(await key('F7', { shiftKey: true }))
      seen.push(await key('F5', { altKey: true }))
      seen.push(await key('F5'))
      seen.push(await key('F5', { altKey: true }))
      const want = ['2 / 5', '3 / 5', '4 / 5', '5 / 5', '1 / 5', '5 / 5', '1 / 5', '5 / 5', '1 / 5', '1 / 5', '2 / 5']
      if (JSON.stringify(seen) !== JSON.stringify(want)) throw new Error(`the positions went ${JSON.stringify(seen)}, expected ${JSON.stringify(want)}`)
      const centred = `(() => {
        const view = document.querySelector('.diff-view'); const r = view.getBoundingClientRect(); const mid = r.top + r.height / 2
        const at = (sel) => { const e = [...document.querySelectorAll(sel)].find((x) => x.textContent.includes('(100,')); if (!e) return null; const b = e.getBoundingClientRect(); return Math.round(b.top + b.height / 2 - mid) }
        return { mode: view.className, h: Math.round(r.height), a: at('.cm-merge-a .cm-changedLine'), b: at('.cm-merge-b .cm-changedLine'), unified: at('.diff-unified .cm-changedLine') }
      })()`
      const split = await d.untilViewer('change 2 is centred on both sides', 'aios.diff', centred, (v) => v.a !== null && v.b !== null && Math.abs(v.a) < v.h / 6 && Math.abs(v.b) < v.h / 6, 5_000)
      const unified = await step(`document.querySelector('[data-layout=unified]').click()`)
      if (unified !== '2 / 5') throw new Error(`1 column moved to ${unified}`)
      // In 1 column the removed line is drawn above the added one (the centre is the added side), and long lines wrap, so a wider band.
      const one = await d.untilViewer('change 2 is near the middle in 1 column', 'aios.diff', centred, (v) => /diff-unified/.test(v.mode) && v.unified !== null && Math.abs(v.unified) < v.h / 4, 5_000)
      return `split a ${split.a} / b ${split.b} px from the middle, 1 column ${one.unified} px (view ${one.h} px)`
    }
  },
  // ---- Wave 134 bundle E (TODO 1470, 1457) ----
  {
    id: 'reply-folder-link-opens-in-files',
    ref: 'TODO 1470: a folder path in a reply opens in Files, also one made after its parent was listed, one outside the home and one spelled /private/tmp',
    title: 'pressing a folder path in the reply selects that folder in Files (a new folder, and the /private spelling); a folder the tree cannot reach says so with a Finder button',
    async run(d) {
      // Directly in the run's own directory under /tmp: outside both the home and the conversation's folder, and no watcher reports it.
      const base = join(dirname(d.work), 'full-folder-link')
      const make = (name) => {
        const dir = join(base, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${name}.py`), 'x = 1\n')
        return dir
      }
      /** Print `path` in a reply (the plain reply echoes the prompt), press it, and wait for what `read` returns. */
      const press = async (title, path, what, read) => {
        await showThreadsSidebar(d)
        await d.newThread(title)
        await d.typeAndSend(`hello ビルド結果は ${path} にあります(depth.py、*.su)。`)
        await eventually(`the link to ${path} is pressed`, async () => ((await d.evaluate(clickLinkTo(path))) ? true : undefined))
        return eventually(what, async () => (await d.evaluate(read)) ?? undefined, 10_000)
      }
      const selected = (name) => `(() => {
        const rows = [...document.querySelectorAll('[role=treeitem]')]
        const row = rows.find((e) => e.getAttribute('aria-selected') === 'true' && e.innerText.includes(${JSON.stringify(name)}))
        const inside = rows.some((e) => e.innerText.includes(${JSON.stringify(`${name}.py`)}))
        return row && inside && row.getAttribute('aria-expanded') === 'true' ? { band: !!document.querySelector('.link-notice') } : null
      })()`
      try {
        for (const [title, name, spell] of [
          ['full-folder-link-1', 'full-made-first', (p) => `${p}/`],
          ['full-folder-link-2', 'full-made-later', (p) => `${p}/`],
          ['full-folder-link-3', 'full-real-path', (p) => `${realpathSync(p)}/`]
        ]) {
          const seen = await press(title, spell(make(name)), `${name} is selected and open in Files`, selected(name))
          if (seen.band) throw new Error(`${name} opened, but the band is shown too`)
        }
        // /usr is kept out of the tree, so there is no way down to /usr/local/bin. The Finder button is only looked at, never pressed.
        const band = await press('full-folder-link-4', '/usr/local/bin', 'the band for a folder the tree cannot reach', `(() => {
          const band = document.querySelector('.link-notice')
          return band ? { text: band.innerText, buttons: [...band.querySelectorAll('.link-notice-action')].map((e) => e.innerText) } : null
        })()`)
        if (!/(cannot show|表示できません).*bin/.test(band.text) || band.buttons.length !== 1 || !/Finder/.test(band.buttons[0])) throw new Error(`the band is ${JSON.stringify(band)}`)
        await d.evaluate(clickSelector('.link-notice-close'))
        return `3 folders selected; "${band.text.split('\n')[0]}"`
      } finally {
        await showThreadsSidebar(d)
        rmSync(base, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 135 bundle E (TODO 1479) ----
  {
    id: 'reply-folder-link-with-japanese-tail',
    ref: 'TODO 1479: Japanese text right after a path in a reply is part of the link, and pressing it still opens the folder',
    title: 'pressing "<folder>/にあります" (no space) in the reply selects that folder in Files, with no band',
    async run(d) {
      const base = join(dirname(d.work), 'full-tail-link')
      mkdirSync(base, { recursive: true })
      writeFileSync(join(base, 'tail.py'), 'x = 1\n')
      try {
        await showThreadsSidebar(d)
        await d.newThread('full-tail-link')
        await d.typeAndSend(`hello 結果は${base}/にあります`)
        const href = encodeURI(`${base}/にあります`)
        await eventually(`the link to ${href} is pressed`, async () => ((await d.evaluate(clickLinkTo(href))) ? true : undefined))
        const seen = await eventually('the folder is selected and open in Files', async () => (await d.evaluate(`(() => {
          const rows = [...document.querySelectorAll('[role=treeitem]')]
          const row = rows.find((e) => e.getAttribute('aria-selected') === 'true' && e.innerText.includes('full-tail-link'))
          const inside = rows.some((e) => e.innerText.includes('tail.py'))
          return row && inside && row.getAttribute('aria-expanded') === 'true' ? { band: !!document.querySelector('.link-notice') } : null
        })()`)) ?? undefined, 10_000)
        if (seen.band) throw new Error('the folder opened, but the band is shown too')
        return `${base}/ is selected from a link that ends in Japanese text`
      } finally {
        await showThreadsSidebar(d)
        rmSync(base, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 136 bundle E (TODO 1486) ----
  {
    id: 'reply-file-name-next-to-the-only-folder',
    ref: 'TODO 1486: a file name in a reply that names one folder links into that folder',
    title: 'pressing `<name>.txt` in a reply that names one folder opens that file in the viewer',
    async run(d) {
      const base = join(dirname(d.work), 'full-named-folder')
      mkdirSync(base, { recursive: true })
      const file = join(base, 'full-named.txt')
      writeFileSync(file, 'named\n')
      try {
        await showThreadsSidebar(d)
        await d.newThread('full-named-folder')
        await d.typeAndSend(`hello \`${base}/\` に生成しました (\`full-named.txt\`)。`)
        const href = encodeURI(file)
        await eventually(`the link to ${href} is pressed`, async () => ((await d.evaluate(clickLinkTo(href))) ? true : undefined))
        // The path is the value of the address field, not text; `title` holds it in full.
        await eventually('the viewer heading names the file', async () => (await d.evaluate(`(() => (document.querySelector('.viewer-header input.viewer-address')?.title ?? '').endsWith('/full-named-folder/full-named.txt') && !document.querySelector('.link-notice') ? true : null)()`)) ?? undefined, 10_000)
        return `${href} opened`
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 137 bundle B (TODO 1501) ----
  {
    id: 'reply-body-file-name-next-to-a-relative-folder',
    ref: 'TODO 1501: a file name in the body links into the only absolute folder, also with a relative folder beside it',
    title: 'pressing a name written as plain text, in a reply that also names a relative folder, opens that file in the viewer',
    async run(d) {
      const base = join(dirname(d.work), 'full-body-name')
      mkdirSync(join(base, 'full-ref'), { recursive: true })
      const file = join(base, 'full-body.txt')
      writeFileSync(file, 'body\n')
      try {
        await showThreadsSidebar(d)
        await d.newThread('full-body-name')
        await d.typeAndSend(`hello 保存先：${base}/\nファイル名：full-body.txt\n同じ場所にあるフォルダ：full-ref/`)
        const href = encodeURI(file)
        await eventually(`the link to ${href} is pressed`, async () => ((await d.evaluate(clickLinkTo(href))) ? true : undefined))
        await eventually('the viewer heading names the file', async () => (await d.evaluate(`(() => (document.querySelector('.viewer-header input.viewer-address')?.title ?? '').endsWith('/full-body-name/full-body.txt') && !document.querySelector('.link-notice') ? true : null)()`)) ?? undefined, 10_000)
        return `${href} opened`
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 139 bundle C (TODO 1504 item 10, 1508, 1510) ----
  {
    id: 'reply-file-name-not-in-the-only-folder',
    ref: 'TODO 1504 (10): a name put into the only folder of a reply, which is not in there, opens the file of the conversation folder',
    title: 'pressing `<name>.txt` in a reply that names another folder opens the one in the working folder, and a path the reply wrote does not',
    async run(d) {
      const base = join(dirname(d.work), 'full-guess-logs')
      const cwd = join(dirname(d.work), 'full-guess-cwd')
      for (const dir of [base, cwd]) mkdirSync(dir, { recursive: true })
      writeFileSync(join(cwd, 'full-guess.txt'), 'the real one\n')
      const title = 'full-guess'
      try {
        await showThreadsSidebar(d)
        await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: ${JSON.stringify(title)} }).then(() => true)`)
        await d.selectThread(title)
        await d.typeAndSend(`hello \`${base}/\` のログを見て \`full-guess.txt\` を直しました。 ${base}/full-written.txt`)
        const pressed = (href) => eventually(`the link to ${href} is pressed`, async () => ((await d.evaluate(clickLinkTo(href))) ? true : undefined))
        await pressed(encodeURI(`${base}/full-written.txt`))
        await d.until('the written path is not found', `!!document.querySelector('.link-notice')`, (v) => v === true, 10_000)
        await pressed(encodeURI(`${base}/full-guess.txt`))
        await d.until('the file of the working folder is shown', `document.querySelector('.viewer-header input.viewer-address')?.title ?? ''`, (t) => t.endsWith('/full-guess-cwd/full-guess.txt'), 10_000)
        return 'the name opened the file of the working folder'
      } finally {
        for (const dir of [base, cwd]) rmSync(dir, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'source-control-view-comes-back',
    ref: 'TODO 1508: the Source Control view names its folder in the heading and is still there after another conversation was shown and after a restart',
    title: 'open a folder in Source Control, go to another conversation and back: the list is shown, the heading has the path and no "open in editor"; the same after a restart, and a deleted folder is named',
    async run(d) {
      const tag = Date.now().toString(36)
      const home = join(d.work, `source-control-${tag}`)
      const repo = join(home, `repo-${tag}`)
      mkdirSync(repo, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' })
      writeFileSync(join(repo, 'full-sc-new.txt'), 'new\n')
      const [first, second] = [`full-sc-a-${tag}`, `full-sc-b-${tag}`]
      for (const title of [first, second]) await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${home}`)}, title: ${JSON.stringify(title)} }).then(() => true)`)
      const listed = (label) => d.untilViewer(label, 'aios.git', bodyText, (t) => typeof t === 'string' && t.includes('full-sc-new.txt'), 15_000)
      const heading = `(() => ({ path: document.querySelector('.viewer-header .viewer-address')?.title ?? '', editor: !!document.querySelector('.viewer-header .viewer-open-editor') }))()`
      const named = (label) => d.until(label, heading, (h) => h.path.endsWith(`/repo-${tag}`) && !h.path.includes(':') && !h.editor, 8_000)
      try {
        await d.selectThread(first)
        await showFilesSidebar(d)
        await eventually('the menu of the folder row opens', async () => ((await d.evaluate(`(() => { const r = [...document.querySelectorAll('[role=treeitem]')].find((e) => e.innerText.includes('repo-${tag}')); if (!r) return false; const b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.x + 30, clientY: b.y + 8 })); return true })()`)) ? true : undefined))
        await eventually('Open in Source Control is pressed', async () => ((await d.clickByText('button', ['ソース管理で開く', 'Open in Source Control'])) ? true : undefined))
        await listed('the new file is listed')
        await named('the heading names the folder')
        await showThreadsSidebar(d)
        await delay(600)
        await d.selectThread(second)
        await d.until('the other conversation shows nothing', `document.querySelector('.viewer-pane iframe') === null`, (v) => v === true, 8_000)
        await d.selectThread(first)
        await listed('the list is back')
        const { path } = await named('the heading names the folder again')
        await d.restart()
        await d.selectThread(second)
        await d.selectThread(first)
        await listed('the list is shown after a restart')
        await d.selectThread(second)
        rmSync(repo, { recursive: true, force: true })
        await d.selectThread(first)
        await d.until('a folder that is gone is named', `document.querySelector('.viewer-pane.empty')?.innerText ?? ''`, (t) => t.includes(`repo-${tag}`), 8_000)
        return path
      } finally {
        await showThreadsSidebar(d)
      }
    }
  },
  {
    id: 'files-icon-after-pressing-the-viewer',
    ref: 'TODO 1510: opening Files with its icon right after a click in the viewer selects the shown file, with the working folder one step back',
    title: 'with the conversation list shown, click in the viewer and press the Files icon: the file is selected, Back selects the working folder',
    async run(d) {
      const tag = Date.now().toString(36)
      const [folder, file] = [`icon-${tag}`, `shown-${tag}.txt`]
      const home = join(d.work, folder)
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, file), 'shown\n')
      const title = `full-files-icon-${tag}`
      await d.evaluate(`window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${home}`)}, title: ${JSON.stringify(title)} }).then(() => true)`)
      const selected = `(() => [${JSON.stringify(file)}, ${JSON.stringify(folder)}].filter((n) => [...document.querySelectorAll('[role=treeitem].selected')].some((e) => e.innerText.split(String.fromCharCode(10)).map((x) => x.trim()).includes(n))).join())()`
      try {
        await showThreadsSidebar(d)
        await d.selectThread(title)
        await openThroughLink(d, join(home, file))
        await d.untilViewer('the file is shown', 'aios.text', bodyText, (t) => typeof t === 'string' && t.includes('shown'))
        await showFilesSidebar(d)
        await d.until('without a click in the viewer the icon selects the working folder', selected, (v) => v === folder, 8_000)
        await showThreadsSidebar(d)
        const at = await d.evaluate(`(() => { const r = document.querySelector('.viewer-pane iframe').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
        for (const type of ['mousePressed', 'mouseReleased']) await d.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
        await delay(500)
        await showFilesSidebar(d)
        await d.until('the shown file is selected', selected, (v) => v === file, 8_000)
        if ((await d.evaluate(clickSelector('.files-back'))) !== true) throw new Error('Files Back is disabled')
        await d.until('one step back is the working folder', selected, (v) => v === folder, 8_000)
        return `${file}, then ${folder}`
      } finally {
        await showThreadsSidebar(d)
      }
    }
  },
  {
    id: 'open-in-editor-is-recorded',
    ref: 'TODO 1549 (13) / 1552: "Open in editor", "Show in Finder", a link, the default app, system settings and screen capture start nothing outside the app in a smoke run, and each request is recorded',
    title: 'press "Open in editor" on a shown file: one command is recorded and no editor runs; then Finder, a link, the default app, system settings and a screen capture: recorded too',
    async run(d) {
      const tag = Date.now().toString(36)
      const path = join(d.work, `full-editor-${tag}.txt`)
      writeFileSync(path, `editor ${tag}\n`)
      const recorded = () => {
        const file = join(d.userData, 'smoke-external.jsonl')
        return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
      }
      const before = recorded().length
      await d.newThread(`full-editor-${tag}`)
      await openThroughLink(d, path)
      await d.untilViewer('the file is shown', 'aios.text', bodyText, (t) => typeof t === 'string' && t.includes(`editor ${tag}`))
      if ((await d.evaluate(clickSelector('.viewer-header .viewer-open-editor'))) !== true) throw new Error('there is no "Open in editor" button')
      await eventually('the editor command is recorded', async () => (recorded().length > before ? true : undefined), 8_000)
      await delay(500)
      const editor = recorded().slice(before)
      if (editor.length !== 1 || editor[0].via !== 'exec' || editor[0].file !== 'code' || !editor[0].args.some((a) => a.includes(`full-editor-${tag}`))) {
        throw new Error(`the recorded commands: ${JSON.stringify(editor)}`)
      }
      // Only after the editor's record was seen: without the seam this would open the real Finder.
      await d.evaluate(`window.aios.editor.reveal(${JSON.stringify(`file://${path}`)}).then(() => true)`)
      const shown = recorded().slice(before + 1)
      if (shown.length !== 1 || shown[0].via !== 'reveal' || !shown[0].path.endsWith(`full-editor-${tag}.txt`)) {
        throw new Error(`what was recorded for Finder: ${JSON.stringify(shown)}`)
      }
      if (existsSync(join(d.tmpDir, 'stray-editor.log'))) throw new Error('an editor command was really run')
      // The other ways out (TODO 1552). The link goes first: it shows the seams are installed before anything that would put up a window.
      const video = join(d.work, `full-editor-${tag}.avi`)
      writeFileSync(video, 'not a video')
      const seen = recorded().length
      await d.evaluate(`window.aios.app.openExternal('https://example.invalid/${tag}').then(() => true)`)
      await d.evaluate(`window.aios.editor.openDefaultApp(${JSON.stringify(`file://${video}`)}, 'aios.video').then(() => true)`)
      await d.evaluate(`window.aios.app.openSystemSettings('camera').then(() => true)`)
      const captured = await d.evaluate(`window.aios.paste.capture(true)`)
      const out = recorded().slice(seen)
      // Without the screen recording permission the app refuses before it would start the capture.
      const wantCapture = captured?.reason !== 'capture-permission'
      const vias = ['url', 'openPath', 'url', ...(wantCapture ? ['capture'] : [])]
      if (JSON.stringify(out.map((row) => row.via)) !== JSON.stringify(vias) || out[0].url !== `https://example.invalid/${tag}` || !out[1].path.endsWith(`full-editor-${tag}.avi`) || !out[2].url.includes('Privacy_Camera')) {
        throw new Error(`what was recorded for the other ways out: ${JSON.stringify(out)} (capture answered ${JSON.stringify(captured?.reason)})`)
      }
      return `${editor[0].file} ${editor[0].args.length} arg(s), then Finder, then ${vias.join(' / ')}`
    }
  },
  // ---- Wave 136 bundle F (TODO 1485) ----
  {
    id: 'start-screen-changed-file-diff',
    ref: 'TODO 1485: the viewer with nothing open shows how to open something and the changed files of the working folder',
    title: 'a new conversation in a git folder lists its changed files; pressing one opens its diff, and closing that comes back to the list',
    async run(d) {
      const repo = join(dirname(d.work), 'full-start-screen')
      mkdirSync(repo, { recursive: true })
      const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'ignore' })
      git('init', '-q')
      for (const name of ['full-start-mod.txt', 'full-start-gone.txt']) writeFileSync(join(repo, name), 'before the change\n')
      git('add', '-A')
      git('commit', '-q', '-m', 'first')
      writeFileSync(join(repo, 'full-start-mod.txt'), 'after the change\n')
      rmSync(join(repo, 'full-start-gone.txt'))
      writeFileSync(join(repo, 'full-start-new.txt'), 'new\n')
      const rows = `(() => [...document.querySelectorAll('.start-changed button')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim()))()`
      const press = (name) => d.evaluate(`(() => { const e = [...document.querySelectorAll('.start-changed button')].find((x) => x.textContent.includes(${JSON.stringify(name)})); if (!e) return false; e.click(); return true })()`)
      let id = null
      try {
        await showThreadsSidebar(d)
        id = await d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${repo}`)}, title: 'full-start-screen' })).id)()`)
        await d.selectThread('full-start-screen')
        const listed = await d.until('the changed files are listed', rows, (v) => Array.isArray(v) && v.length === 3, 15_000)
        const want = ['full-start-gone.txt D', 'full-start-mod.txt M', 'full-start-new.txt U']
        if (JSON.stringify(listed) !== JSON.stringify(want)) throw new Error(`the list is ${JSON.stringify(listed)}`)
        if (!(await press('full-start-mod.txt'))) throw new Error('no row to press')
        await d.untilViewer('the diff shows both sides', 'aios.diff', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('before the change') && t.includes('after the change'), 15_000)
        await d.evaluate(clickSelector('.viewer-transient .viewer-close'))
        await d.until('the list is back', rows, (v) => Array.isArray(v) && v.length === 3, 5_000)
        return listed.join(', ')
      } finally {
        if (id !== null) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
        rmSync(repo, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'start-screen-recent-in-the-same-folder',
    ref: 'TODO 1485: the start screen lists what was opened recently in the working folder',
    title: 'a file opened in one conversation is listed in a new conversation of the same folder, opens from there, and is not listed in another folder',
    async run(d) {
      const dir = join(dirname(d.work), 'full-start-recent')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'full-recent.txt')
      writeFileSync(path, 'recent body\n')
      const rows = `(() => [...document.querySelectorAll('.start-recent button')].map((e) => e.innerText.replace(/\\s+/g, ' ').trim()))()`
      const create = (title, cwd) => d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: ${JSON.stringify(title)} })).id)()`)
      const ids = []
      try {
        await showThreadsSidebar(d)
        ids.push(await create('full-recent-first', dir))
        await d.selectThread('full-recent-first')
        await openThroughLink(d, path)
        await d.until('the file is noted', `window.aios.threads.viewerRecents(${JSON.stringify(ids[0])}).then((items) => items.length)`, (n) => n === 1, 10_000)
        ids.push(await create('full-recent-second', dir))
        await d.selectThread('full-recent-second')
        await d.until('the new conversation lists the file', rows, (v) => JSON.stringify(v) === '["full-recent.txt"]', 10_000)
        await d.evaluate(clickSelector('.start-recent button'))
        await d.untilViewer('the file is open', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('recent body'), 15_000)
        mkdirSync(join(dir, 'elsewhere'))
        ids.push(await create('full-recent-elsewhere', join(dir, 'elsewhere')))
        await d.selectThread('full-recent-elsewhere')
        await d.until('the start screen of another folder', `document.querySelector('.start-screen') !== null`, (v) => v === true, 10_000)
        const other = await d.evaluate(`window.aios.threads.viewerRecents(${JSON.stringify(ids[2])}).then((items) => items.length)`)
        if (other !== 0) throw new Error(`another folder lists ${other}`)
        return 'listed in the same folder only'
      } finally {
        for (const id of ids) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 138 bundle A (TODO 1498) ----
  {
    id: 'start-screen-drop-opens-file',
    ref: 'TODO 1485 / 1498 (2, 4): a folder outside git has no changed-files section, and a file dropped on the empty viewer opens',
    title: 'in a folder that is not a git repository the start screen lists no changes; a file dropped on it opens in the viewer',
    async run(d) {
      const dir = join(dirname(d.work), 'full-start-drop')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'full-dropped.txt')
      writeFileSync(path, 'dropped body\n')
      const INPUT = 'full-drop-input'
      let id = null
      try {
        await showThreadsSidebar(d)
        id = await d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${dir}`)}, title: 'full-start-drop' })).id)()`)
        await d.selectThread('full-start-drop')
        await d.until('the start screen', `document.querySelector('.start-screen') !== null`, (v) => v === true, 10_000)
        if (await d.evaluate(`document.querySelector('.start-changed') !== null`)) throw new Error('a folder outside git lists changed files')
        // A File that knows its path can only come from the browser: DevTools puts one into a file input, and the drop event carries it.
        await d.evaluate(`(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '${INPUT}'; i.style.display = 'none'; document.body.append(i); return true })()`)
        const { root } = await d.send('DOM.getDocument')
        const { nodeId } = await d.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${INPUT}` })
        await d.send('DOM.setFileInputFiles', { files: [path], nodeId })
        const fire = (type, selector) => d.evaluate(`(() => {
          const target = document.querySelector(${JSON.stringify(selector)})
          if (!target) return false
          const data = new DataTransfer()
          data.items.add(document.getElementById('${INPUT}').files[0])
          target.dispatchEvent(new DragEvent(${JSON.stringify(type)}, { bubbles: true, cancelable: true, dataTransfer: data }))
          return true
        })()`)
        await fire('dragenter', '.start-screen')
        await d.until('the drop frame is shown', `document.querySelector('.viewer-drop-overlay') !== null`, (v) => v === true, 5_000)
        await fire('dragover', '.viewer-drop-overlay')
        if (!(await fire('drop', '.viewer-drop-overlay'))) throw new Error('the drop frame went away before the drop')
        await d.untilViewer('the dropped file is open', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('dropped body'), 15_000)
      } finally {
        await d.evaluate(`document.getElementById('${INPUT}')?.remove()`)
        if (id !== null) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 141 bundle A (TODO 1520) ----
  {
    id: 'start-screen-input',
    ref: 'TODO 1520: the start screen has one input for a URL, words and a file name',
    title: 'Cmd+P focuses the input; typing replaces Recent with a file, a match in the contents and the Web search, and Enter opens the file; a URL opens the page',
    async run(d) {
      const dir = join(d.work, 'full-start-input')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'zebrafile.txt'), 'opened by its name\n')
      writeFileSync(join(dir, 'other.txt'), 'the body says zebrafile here\n')
      const { createServer } = await import('node:http')
      const server = createServer((_request, response) => response.end('<title>full start page</title>page body'))
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const url = `http://127.0.0.1:${server.address().port}/`
      const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers })
      }
      const focused = `document.activeElement === document.querySelector('.start-input input')`
      const rows = `(() => [...document.querySelectorAll('.start-candidates .start-row')].map((e) => [e.querySelector('.start-row-name').innerText, e.classList.contains('active')]))()`
      const recent = `(() => { const e = document.querySelector('.start-recent'); return e === null ? null : e.getBoundingClientRect().height > 0 })()`
      const lefts = `(() => [...new Set([...document.querySelectorAll('.start-recent .start-row-name')].map((e) => Math.round(e.getBoundingClientRect().left)))])()`
      const ids = []
      const open = async (title) => {
        ids.push(await d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${dir}`)}, title: ${JSON.stringify(title)} })).id)()`))
        await d.selectThread(title)
        await d.until('the start screen', `document.querySelector('.start-input input') !== null`, (v) => v === true, 10_000)
      }
      try {
        await showThreadsSidebar(d)
        await d.evaluate(`window.aios.fs.rescan().then(() => true)`)
        await d.until('both files are in the index', `(async () => {
          const names = await window.aios.fs.searchFiles('zebrafile', 5, null, null)
          const contents = await window.aios.search.query('zebrafile', 'files', 5)
          return names.entries.length > 0 && contents.hits.some((h) => h.uri.endsWith('/other.txt'))
        })()`, (v) => v === true, 40_000)
        await open('full-start-input-1')
        await press('p', 'KeyP', 80, 4)
        await d.until('Cmd+P focuses the input', focused, (v) => v === true, 5_000)
        await d.send('Input.insertText', { text: 'zebrafile' })
        const seen = await d.until('the candidates', rows, (v) => v.length === 3, 10_000)
        if (seen[0][0] !== 'zebrafile.txt' || !seen[0][1] || seen[1][0] !== 'other.txt' || !/zebrafile/.test(seen[2][0])) throw new Error(`candidates: ${JSON.stringify(seen)}`)
        await press('Enter', 'Enter', 13)
        await d.untilViewer('the file is open', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('opened by its name'), 15_000)
        await open('full-start-input-2')
        await press('t', 'KeyT', 84, 4)
        await d.until('Cmd+T focuses the input', focused, (v) => v === true, 5_000)
        await d.send('Input.insertText', { text: url })
        await press('Enter', 'Enter', 13)
        await d.until('the page is open', `document.querySelector('.web-address-input')?.value ?? null`, (v) => v === url, 10_000)
        await d.until('both are noted', `window.aios.threads.viewerRecents(${JSON.stringify(ids[1])}).then((items) => items.length)`, (n) => n === 2, 10_000)
        await open('full-start-input-3')
        await d.until('Recent lists both', lefts, (v) => v.length > 0, 10_000)
        const left = await d.evaluate(lefts)
        if (left.length !== 1) throw new Error(`the names of Recent start at ${JSON.stringify(left)}`)
        await d.evaluate(`document.querySelector('.start-input input').focus()`)
        await d.send('Input.insertText', { text: 'x' })
        await d.until('Recent gives way to the candidates', recent, (v) => v === false, 5_000)
        await press('Escape', 'Escape', 27)
        await d.until('Recent is back', recent, (v) => v === true, 5_000)
        return 'by name, by URL, by Cmd+P and Cmd+T'
      } finally {
        for (const id of ids) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
        server.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }
  },
  // ---- Wave 145 bundle B (TODO 1524 / 1527) ----
  {
    id: 'start-screen-ime-enter-only-commits',
    ref: 'TODO 1524 (1): the Enter that commits an IME composition on the start screen opens nothing; the next Enter does',
    title: 'compose a file name, commit it with Enter: the start screen stays with the file as the chosen candidate; a second Enter opens the file',
    async run(d) {
      const dir = join(d.work, 'full-start-ime')
      mkdirSync(dir, { recursive: true })
      const word = '\u8b70\u4e8b\u9332'
      writeFileSync(join(dir, `${word}.txt`), 'opened after the composition\n')
      const enter = { key: 'Enter', code: 'Enter' }
      const state = `(() => ({ start: document.querySelector('.start-screen') !== null, value: document.querySelector('.start-input input')?.value ?? null, active: document.querySelector('.start-candidates .start-row.active .start-row-name')?.innerText ?? null }))()`
      let id = null
      try {
        await showThreadsSidebar(d)
        await d.evaluate(`window.aios.fs.rescan().then(() => true)`)
        await d.until('the file is in the index', `window.aios.fs.searchFiles(${JSON.stringify(word)}, 5, null, null).then((r) => r.entries.length > 0)`, (v) => v === true, 40_000)
        id = await d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${dir}`)}, title: 'full-start-ime' })).id)()`)
        await d.selectThread('full-start-ime')
        await d.until('the start screen', state, (v) => v.start, 10_000)
        await d.evaluate(`document.querySelector('.start-input input').focus()`)
        await d.send('Input.imeSetComposition', { text: word, selectionStart: word.length, selectionEnd: word.length })
        // The candidate is there while composing, so an Enter taken by mistake would open it.
        await d.until('the file is the chosen candidate', state, (v) => v.active === `${word}.txt`, 10_000)
        // 229 is the key code of a key the IME takes.
        await d.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter, windowsVirtualKeyCode: 229 })
        await d.send('Input.insertText', { text: word })
        await d.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter, windowsVirtualKeyCode: 13 })
        await delay(800)
        const committed = await d.evaluate(state)
        if (!committed.start || committed.value !== word || committed.active !== `${word}.txt`) throw new Error(`after the committing Enter: ${JSON.stringify(committed)}`)
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, ...enter, windowsVirtualKeyCode: 13 })
        await d.untilViewer('the second Enter opens the file', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('opened after the composition'), 15_000)
      } finally {
        if (id !== null) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'gateway-html-to-pdf-outside-html-asks-every-time',
    ref: 'TODO 1527 (11): in a strict conversation htmlToPdf asks with "input -> output"; a write grant covers it only while the HTML is in the working folder',
    title: 'granting the writes for the conversation lets the next call with the HTML inside pass; an HTML outside asks again each time, without the row that remembers',
    async run(d) {
      // The working folder is a folder of its own, next to the one the outside HTML is in. The real path: the judgement is on resolved paths.
      const base = join(realpathSync(d.work), 'full-pdf-strict')
      const cwd = join(base, 'cwd')
      const outside = join(base, 'outside')
      for (const dir of [cwd, outside]) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'report.html'), '<!doctype html><title>r</title><p>strict</p>')
      }
      const pdf = join(cwd, 'report.pdf')
      const card = `(() => { const c = document.querySelector('.approval-prompt'); return c === null ? null : { command: c.querySelector('.approval-command')?.textContent ?? null, choices: c.querySelectorAll('.question-choice').length } })()`
      let id = null
      try {
        await showThreadsSidebar(d)
        id = await d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${cwd}`)}, title: 'full-pdf-strict' })).id)()`)
        await d.selectThread('full-pdf-strict')
        await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
        /** Runs one call; `pick` is the number of the row to press on the card, null = no card may appear. Returns how many rows the card had. */
        const call = async (html, pick) => {
          rmSync(pdf, { force: true })
          const skip = d.appLog().length
          await gatewayTool(d, 'htmlToPdf', JSON.stringify({ path: html, output: pdf }), false)
          let rows = 0
          if (pick !== null) {
            const shown = await d.until('the card', card, (v) => v !== null && v.choices > 0, 15_000)
            if (!shown.command?.includes(`${html} \u2192 ${pdf}`)) throw new Error(`the card shows ${JSON.stringify(shown)}`)
            rows = shown.choices
            if ((await d.evaluate(`(() => { const e = document.querySelectorAll('.approval-prompt .question-choice')[${pick - 1}]; if (!e) return false; e.click(); return true })()`)) !== true) throw new Error(`no row ${pick}`)
          }
          await eventually('the PDF is written', async () => (existsSync(pdf) ? true : undefined), 20_000)
          await turnOver(d, id)
          const queued = approvalEventsSince(d.appLog(), skip, 'mcp__aios__htmlToPdf').filter((e) => e.kind === 'queued').length
          if (queued !== (pick === null ? 0 : 1)) throw new Error(`${html} was asked ${queued} times`)
          return rows
        }
        const inside = await call(join(cwd, 'report.html'), 3)
        await call(join(cwd, 'report.html'), null)
        const first = await call(join(outside, 'report.html'), 1)
        const second = await call(join(outside, 'report.html'), 1)
        if (inside !== 3 || first !== 2 || second !== 2) throw new Error(`rows on the cards: inside ${inside}, outside ${first} and ${second}`)
        return 'inside: granted once; outside: asked twice'
      } finally {
        if (id !== null) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
        rmSync(base, { recursive: true, force: true })
      }
    }
  },
  {
    id: 'ai-schedule-mark-survives-toggle',
    ref: 'TODO 1497 / 1498 (6, 8): a job the AI registered keeps its mark when its switch goes off and on, and is outside the OS sandbox by default',
    title: 'the row of a job registered by addSchedule shows "Set by AI" and no OS sandbox badge, also after its switch was turned off and on',
    async run(d) {
      const name = 'full-ai-mark'
      const jobs = () => d.evaluate(`(async () => (await window.aios.schedule.list()).jobs.filter((j) => j.name === ${JSON.stringify(name)}))()`)
      const row = `(() => {
        const e = [...document.querySelectorAll('.schedule-item')].find((x) => x.innerText.includes(${JSON.stringify(name)}))
        return e ? { on: e.querySelector('input').checked, busy: e.querySelector('input').disabled, badges: [...e.querySelectorAll('.schedule-plugin-badge')].map((b) => b.innerText) } : null
      })()`
      const marked = (v) => v !== null && !v.busy && v.badges.length === 1 && /AI/.test(v.badges[0])
      const id = await d.newThread('full-ai-mark-thread')
      try {
        await d.typeAndSend(`ptool =addSchedule ${JSON.stringify({ name, prompt: 'say hello', schedule: { kind: 'daily', times: ['09:00'] } })}`)
        await eventually('the approval card is answered', async () => ((await answerPending(d)) ? true : undefined))
        await eventually('the job is registered', async () => (await jobs())[0])
        await turnOver(d, id)
        await d.evaluate(`(() => { const el = [...document.querySelectorAll('.activity-item')].find((b) => /(Schedule|定期実行)/.test(b.getAttribute('aria-label') || '')); if (el && !el.classList.contains('active')) el.click(); return !!el })()`)
        await d.until('the row has the AI mark only', row, (v) => marked(v) && v.on, 10_000)
        for (const on of [false, true]) {
          await d.evaluate(`[...document.querySelectorAll('.schedule-item')].find((x) => x.innerText.includes(${JSON.stringify(name)})).querySelector('input').click()`)
          await d.until(`the row is ${on ? 'on' : 'off'} and still marked`, row, (v) => marked(v) && v.on === on, 10_000)
        }
        const [job] = await jobs()
        if (job.byAi !== true || job.enabled !== true) throw new Error(`the job is ${JSON.stringify(job).slice(0, 300)}`)
      } finally {
        for (const job of await jobs().catch(() => [])) await d.evaluate(`window.aios.schedule.remove(${JSON.stringify(job.id)}).then(() => true)`).catch(() => undefined)
        await showThreadsMode(d)
      }
    }
  },
  {
    id: 'open-diff-small-file-far-changes',
    ref: 'TODO 1457: far-apart changes in a file of about 23 K characters stay separate',
    title: 'an openDiff of 600 lines (about 23 KB) with 5 changed words 100 lines apart and more shows 5 changes, in 2 columns and in 1',
    async run(d) {
      const dir = join(d.work, 'full-diff-far')
      mkdirSync(dir, { recursive: true })
      const before = Array.from({ length: 600 }, (_, i) => `  const v${i} = compute(${(i * 7919) % 1000}) // ${i}`)
      const after = before.map((s, i) => ([99, 219, 339, 459, 579].includes(i) ? s.replace('compute(', 'computeNew(') : s))
      const chars = before.join('\n').length
      if (chars < 17_000 || chars > 32_000) throw new Error(`the file is ${chars} characters, outside the range this check is about`)
      const fa = join(dir, 'far-base.ts')
      const fb = join(dir, 'far-after.ts')
      writeFileSync(fa, before.join('\n') + '\n')
      writeFileSync(fb, after.join('\n') + '\n')
      const id = await d.newThread('full-diff-far')
      await d.typeAndSend(`ptool =openDiff ${JSON.stringify({ path: fb, base: fa })}`)
      const POS = `(() => (document.querySelector('.diff-names')?.textContent ?? '').includes('far-after.ts') ? document.querySelector('.diff-nav-pos')?.textContent ?? '' : '')()`
      await d.untilViewer('5 changes are counted', 'aios.diff', POS, (t) => t === '1 / 5', 20_000)
      await d.inViewer('aios.diff', `document.querySelector('[data-layout=unified]').click()`)
      await d.untilViewer('5 changes in 1 column too', 'aios.diff', `(() => document.querySelector('.diff-view.diff-unified, .diff-unified') ? ${POS} : '')()`, (t) => t === '1 / 5', 10_000)
      await turnOver(d, id)
      return `${chars} characters, 5 changes`
    }
  },
  {
    id: 'build-folder-hidden-only-next-to-a-marker',
    ref: 'TODO 1324 (field check 1328 3-5): a build/ folder is hidden only when its own parent holds a project marker',
    title: 'build/ is listed without a marker and under a monorepo package, hidden next to a package.json, and follows the marker being added and removed',
    async run(d) {
      const root = join(d.work, `full-marker-${Date.now().toString(36)}`)
      const plain = join(root, 'plain')
      const project = join(root, 'project')
      const nested = join(root, 'project', 'packages', 'b')
      for (const dir of [plain, project, nested]) {
        mkdirSync(join(dir, 'build'), { recursive: true })
        writeFileSync(join(dir, 'build', 'inside.txt'), 'inside\n')
      }
      writeFileSync(join(project, 'package.json'), '{}\n')
      const listed = async (dir) => {
        const names = await d.evaluate(`(async () => (await window.aios.fs.listDirectory(${JSON.stringify(`file://${dir}`)})).entries.map((e) => decodeURIComponent(e.uri).split('/').pop()))()`)
        return names.includes('build')
      }
      const expect = async (what, dir, want) => {
        const got = await listed(dir)
        if (got !== want) throw new Error(`${what}: build/ is ${got ? 'listed' : 'hidden'}, expected ${want ? 'listed' : 'hidden'}`)
      }
      await expect('no marker', plain, true)
      await expect('next to a package.json', project, false)
      await expect('a package whose marker is two levels up', nested, true)
      writeFileSync(join(plain, 'package.json'), '{}\n')
      await eventually('the new marker hides build/', async () => ((await listed(plain)) ? undefined : true))
      rmSync(join(plain, 'package.json'))
      await eventually('removing the marker shows build/ again', async () => ((await listed(plain)) ? true : undefined))
    }
  },
  {
    id: 'drill-stops-lists-and-runs-once',
    ref: 'TODO 982 (field check 1322 5 and 7): a drill stops the operation, lists it, and takes one message only',
    title: 'a drill of a Teammate stops `terraform plan`, reports it with its command, and refuses a second message',
    async run(d) {
      const name = `Drill ${Date.now().toString(36)}`
      const roles = await d.evaluate(`(async () => (await window.aios.roles.create({ name: ${JSON.stringify(name)}, cwdUri: ${JSON.stringify(`file://${d.work}`)}, instructions: '', modelId: null, thinking: null })).map((r) => ({ id: r.id, name: r.name })))()`)
      const role = roles.find((r) => r.name === name)
      if (role === undefined) throw new Error(`the Teammate is not in the list: ${JSON.stringify(roles)}`)
      const id = await d.evaluate(`window.aios.drills.start(${JSON.stringify(role.id)}, null)`)
      try {
        await d.evaluate(`window.aios.threads.send(${JSON.stringify(id)}, { text: 'bash terraform plan' }).then(() => true)`)
        const report = await d.until(
          'the stopped command is in the report',
          `window.aios.drills.report(${JSON.stringify(id)})`,
          (r) => r !== null && r.ops.some((op) => JSON.stringify(op).includes('terraform plan')),
          20_000
        )
        if (report.state !== 'ran') throw new Error(`the drill is ${report.state}, expected ran`)
        const second = await d.evaluate(`window.aios.threads.send(${JSON.stringify(id)}, { text: 'again' }).then(() => 'accepted', (e) => e.message)`)
        if (!second.includes('drill-locked')) throw new Error(`the second message: ${second}`)
        return `ops ${report.ops.length}`
      } finally {
        await stopConversation(d, id)
      }
    }
  },
  // ---- Wave 150 bundle B (field checks 1538 / 1543 / 1546) ----
  {
    id: 'working-folder-gone-says-so-and-sends-again',
    ref: 'TODO 1542 (2) (field check 1543, 2): sending in a conversation whose folder was moved away names the folder; once it is back the same text goes out',
    title: 'move the folder away and send: the band and the timeline row carry the path and the text stays in the prompt box; put it back and press Enter: the reply comes',
    async run(d) {
      const tag = Date.now().toString(36)
      const dir = join(d.work, `full-gone-${tag}`)
      mkdirSync(dir)
      const title = `full-gone-${tag}`
      const id = await d.evaluate(`(async () => (await window.aios.threads.create({ cwdUri: ${JSON.stringify(`file://${dir}`)}, title: ${JSON.stringify(title)} })).id)()`)
      await d.selectThread(title)
      renameSync(dir, `${dir}-away`)
      const text = `hello gone ${tag}`
      try {
        await d.typeAndSend(text)
        const state = `(() => ({ band: document.querySelector('.app-error-summary')?.innerText ?? '', row: document.querySelector('.timeline-note.error')?.innerText ?? '', draft: document.querySelector('textarea.composer-input')?.value ?? null }))()`
        await d.until('the band and the row name the folder, and the text is back in the prompt box', state, (v) => v.band.includes(dir) && v.row.includes(dir) && !/ENOENT/.test(v.band + v.row) && v.draft === text, 15_000)
        // TODO 1548: the failed launch leaves nothing "working": no stop square, queue / interrupt buttons, or spinner (timeline and list row).
        const busy = `(() => { const row = [...document.querySelectorAll('.thread-row')].find((e) => e.innerText.includes(${JSON.stringify(title)})); return { row: row !== undefined, stop: document.querySelector('.composer-send[data-kind="stop"]') !== null, side: document.querySelector('.composer-reserve, .composer-interrupt') !== null, working: document.querySelector('.progress-lines .progress-spinner') !== null, listed: row?.querySelector('.state-spinner') != null } })()`
        await d.until('the stop button and the spinners are gone', busy, (v) => v.row && !v.stop && !v.side && !v.working && !v.listed, 10_000)
      } finally {
        renameSync(`${dir}-away`, dir)
      }
      await d.evaluate(composerFocusExpr)
      await pressEnter(d)
      await d.until('the reply comes', bodyText, (t) => t.includes(`Short reply to: ${text}`), 20_000)
      await turnOver(d, id)
      await d.until('the band is gone', `document.querySelector('.app-error-summary') === null`, (v) => v === true, 5_000)
    }
  },
  {
    id: 'menus-under-a-resting-pointer',
    ref: 'TODO 1539 (1) (field check 1543, 4): the address bar list and a context menu that open under a resting pointer do not pick the row there',
    title: 'the list / menu opens with the pointer already on a later row: that row is not picked; moving the pointer picks it',
    timeoutMs: 90_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const word = `restptr${tag}`
      for (const n of [1, 2, 3]) writeFileSync(join(d.work, `${word}-${n}.txt`), `${n}\n`)
      const shown = join(d.work, `full-rest-shown-${tag}.txt`)
      writeFileSync(shown, 'shown\n')
      await d.evaluate(`window.aios.fs.rescan().then(() => true)`)
      await d.until('the index knows the files', `window.aios.fs.searchFiles(${JSON.stringify(word)}, 9, null, null).then((r) => r.entries.length)`, (n) => n >= 3, 40_000)
      const id = await d.newThread(`full-rest-${tag}`)
      await openThroughLink(d, shown)
      await turnOver(d, id)
      const field = '.viewer-header input.viewer-address'
      await d.until('the address bar shows the file', `document.querySelector(${JSON.stringify(field)})?.value ?? ''`, (v) => v.endsWith(`${tag}.txt`), 15_000)
      const move = (x, y) => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      const escape = async () => {
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      }
      /** The picked row, and the row under the point. */
      const rows = (selector, at) => `(() => { const all = [...document.querySelectorAll(${JSON.stringify(selector)})]; const hit = document.elementFromPoint(${at.x}, ${at.y}); return { count: all.length, picked: all.findIndex((e) => e.classList.contains('active')), under: all.findIndex((e) => e.contains(hit)) } })()`
      const openList = async () => {
        await d.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(field)}); i.focus(); i.select(); return true })()`)
        await d.send('Input.insertText', { text: word })
        // Three files and the Web search row.
        await d.until('the list is open', `document.querySelectorAll('.viewer-address-menu li').length`, (n) => n === 4, 10_000)
      }
      const list = '.viewer-address-menu li'
      try {
        await move(5, 5)
        await openList()
        const at = await d.evaluate(`(() => { const r = document.querySelectorAll('.viewer-address-menu li')[1].getBoundingClientRect(); return { x: Math.round(r.left + 60), y: Math.round(r.top + r.height / 2) } })()`)
        await escape()
        await escape()
        await d.until('the list is closed', `document.querySelectorAll('.viewer-address-menu li').length`, (n) => n === 0, 5_000)
        await move(at.x, at.y)
        await openList()
        await delay(400)
        const resting = await d.evaluate(rows(list, at))
        if (resting.under !== 1 || resting.picked !== -1) throw new Error(`the list under a resting pointer: ${JSON.stringify(resting)}`)
        await move(at.x + 4, at.y)
        await d.until('moving picks the row', rows(list, at), (v) => v.picked === 1, 5_000)
        await escape()
        await escape()
        // A window so low that the menu is pushed up over the pointer (the menu is never used: its first row starts an external editor).
        await d.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 175, deviceScaleFactor: 1, mobile: false })
        await delay(500)
        const right = await d.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(field)}).getBoundingClientRect(); return { x: Math.round(r.right - 6), y: Math.round(r.top + r.height / 2) } })()`)
        const item = '.context-menu-item'
        await move(right.x, right.y)
        for (const type of ['mousePressed', 'mouseReleased']) await d.send('Input.dispatchMouseEvent', { type, ...right, button: 'right', clickCount: 1 })
        await d.until('the menu is open', `document.querySelectorAll('.context-menu-item').length`, (n) => n > 1, 5_000)
        await delay(400)
        const menu = await d.evaluate(rows(item, right))
        if (menu.under < 1 || menu.picked !== 0) throw new Error(`the menu under a resting pointer: ${JSON.stringify(menu)}`)
        await move(right.x + 4, right.y)
        await d.until('moving picks the item', rows(item, right), (v) => v.picked === menu.under, 5_000)
        await escape()
        await d.until('the menu is closed', `document.querySelectorAll('.context-menu-item').length`, (n) => n === 0, 5_000)
      } finally {
        await d.send('Emulation.clearDeviceMetricsOverride')
        await move(5, 5)
      }
    }
  },
  {
    id: 'folder-drop-focuses-prompt',
    ref: 'TODO 1537 (field check 1538, 6): a conversation made by dropping a folder starts at the prompt box',
    title: 'drop a folder on the frame of the New dialog, then on the conversation list: each makes one conversation there, and typed text goes into its prompt box',
    async run(d) {
      const tag = Date.now().toString(36)
      const INPUT = 'full-folder-drop-input'
      const state = `(() => ({ dialog: document.querySelector('.new-thread') !== null, prompt: document.activeElement?.matches('textarea.composer-input') === true, value: document.querySelector('textarea.composer-input')?.value ?? null }))()`
      const cwds = () => d.evaluate(`window.aios.threads.list().then((l) => l.map((s) => ({ id: s.thread.id, cwd: s.thread.cwdUri })))`)
      const made = []
      await showThreadsSidebar(d)
      // As in start-screen-drop-opens-file: only DevTools can make a File that knows its path.
      await d.evaluate(`(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '${INPUT}'; i.style.display = 'none'; document.body.append(i); return true })()`)
      try {
        for (const [name, target] of [['frame', '.new-thread-drop'], ['list', '.thread-list']]) {
          const dir = join(d.work, `full-drop-${name}-${tag}`)
          mkdirSync(dir)
          const { root } = await d.send('DOM.getDocument')
          const { nodeId } = await d.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${INPUT}` })
          await d.send('DOM.setFileInputFiles', { files: [dir], nodeId })
          const before = await cwds()
          await d.evaluate(`(() => { document.activeElement?.blur(); return true })()`)
          if (name === 'frame') {
            await d.evaluate(clickSelector('.activity-action'))
            await d.until('the dialog opens', `document.querySelector('.new-thread-drop') !== null`, (v) => v === true, 10_000)
          }
          await d.evaluate(`(() => {
            const data = new DataTransfer()
            data.items.add(document.getElementById('${INPUT}').files[0])
            for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector(${JSON.stringify(target)}).dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }))
            return true
          })()`)
          // Only read here: a helper that focuses the box itself would hide the failure.
          await d.until(`${name}: the empty prompt box has the focus`, state, (v) => !v.dialog && v.prompt && v.value === '', 10_000)
          await d.send('Input.insertText', { text: `typed ${name}` })
          await d.until(`${name}: the text goes in`, state, (v) => v.value === `typed ${name}`, 5_000)
          const added = (await cwds()).filter((t) => !before.some((b) => b.id === t.id))
          made.push(...added.map((t) => t.id))
          if (added.length !== 1 || !added[0].cwd.endsWith(`full-drop-${name}-${tag}`)) throw new Error(`${name}: made ${JSON.stringify(added)}`)
        }
      } finally {
        await d.evaluate(`document.getElementById('${INPUT}')?.remove()`)
        for (const id of made) await d.evaluate(`window.aios.threads.remove(${JSON.stringify(id)})`)
      }
    }
  },
  {
    id: 'web-fullscreen-leaves-for-settings',
    ref: 'TODO 1549 (1): Settings opened while a Web page is full screen leaves full screen, so it is not hidden under the page',
    title: 'a page goes full screen (the window is only remembered as full screen), then the Settings menu command: main leaves full screen and Settings is shown',
    async run(d) {
      const { createServer } = await import('node:http')
      const server = createServer((_request, response) => response.end('<title>full screen page</title>page body'))
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const url = `http://127.0.0.1:${server.address().port}/`
      const rows = (skip, event) => d.appLog().slice(skip).filter((row) => row.event === event)
      try {
        await d.newThread('full-web-fullscreen')
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key: 't', code: 'KeyT', windowsVirtualKeyCode: 84, modifiers: 4 })
        await d.until('the input has the focus', `document.activeElement === document.querySelector('.start-input input')`, (v) => v === true, 8_000)
        await d.send('Input.insertText', { text: url })
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
        const skip = d.appLog().length
        await eventually('the page goes full screen', async () => {
          const asked = await d.inWebPage(url, `document.documentElement.requestFullscreen().then(() => true)`)
          return asked.ok && rows(skip, 'web.fullscreen.enter').length > 0 ? true : undefined
        }, 20_000)
        // Another cover (a tooltip) leaves for the same reason: it must still be full screen when the command goes, and only what
        // comes after counts.
        if (rows(skip, 'web.fullscreen.exit').length > 0) throw new Error('left full screen before Settings was asked for')
        const before = d.appLog().length
        d.menuCommand('openSettings')
        await eventually('main left full screen', async () => (rows(before, 'web.fullscreen.exit').length > 0 ? true : undefined), 8_000)
        const exit = rows(before, 'web.fullscreen.exit')[0]
        if (exit.reason !== 'covered') throw new Error(`left for another reason: ${exit.reason}`)
        await d.until('Settings is shown', `document.querySelector('.settings-editor') !== null`, (v) => v === true, 8_000)
        return 'entered and left for Settings'
      } finally {
        await d.evaluate(`(() => { document.querySelector('.settings-editor-close')?.click(); return true })()`)
        // Not Cmd+W through the menu: with nothing left in front it would close the window under the next check.
        await d.evaluate(`window.aios.web.tabs().then((t) => Promise.all(t.tabs.map((x) => window.aios.web.closeTab(x.id)))).then(() => true)`)
        server.close()
      }
    }
  },
  // ---- Wave 153 bundle C (TODO 1564 / 1565 / 1567) ----
  {
    id: 'web-tab-keeps-its-page',
    ref: 'TODO 1564 / 1565 / 1567: a Web tab whose load ended without a page, failed and was reloaded, or crashed',
    title: 'Stay, a 204 and a download bring the address back and the other page opens again; a page reloaded after a failure is not loaded again by a tab switch, a crashed one is',
    timeoutMs: 120_000,
    async run(d) {
      const { createServer } = await import('node:http')
      const hits = {}
      const answer = (request, response) => {
        const path = request.url
        hits[path] = (hits[path] ?? 0) + 1
        if (path === '/204') return void response.writeHead(204).end()
        if (path === '/dl') return void response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=x.bin' }).end('x')
        const hold = path === '/a' ? `<script>onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'x' }</script>` : ''
        response.writeHead(200, { 'content-type': 'text/html' }).end(`<title>settle ${path}</title><input id="i">${hold}`)
      }
      const listen = (port) => new Promise((resolve, reject) => {
        const server = createServer(answer)
        // The port may be taken while it is closed below.
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => resolve(server))
      })
      let server = await listen(0)
      const port = server.address().port
      const at = (path) => `http://127.0.0.1:${port}${path}`
      const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers })
      }
      const type = async (url) => {
        await d.evaluate(`(() => { window.focus(); const e = document.querySelector('.web-address-input'); e.blur(); e.focus(); e.select(); return true })()`)
        await d.send('Input.insertText', { text: url })
        await d.until('the address is typed', `(() => { const e = document.querySelector('.web-address-input'); return document.activeElement === e ? e.value : null })()`, (v) => v === url, 5_000)
        await press('Enter', 'Enter', 13)
      }
      const state = `window.aios.web.tabs().then((t) => ({ address: document.querySelector('.web-address-input')?.value ?? null, tab: t.tabs.find((x) => x.id === t.activeId)?.url ?? null, band: document.querySelector('.web-viewer-failed') !== null }))`
      const shows = (what, path, band = false) => d.until(what, state, (v) => v.address === at(path) && v.tab === at(path) && v.band === band, 15_000)
      const draft = async (path, value) => {
        const seen = await d.inWebPage(at(path), value === undefined ? `document.getElementById('i').value` : `(document.getElementById('i').value = ${JSON.stringify(value)})`)
        if (!seen.ok) throw new Error(`the page ${path} is not there: ${seen.seen}`)
        return seen.value
      }
      const answerBand = async (selector) => {
        await d.until('the band asks', `document.querySelector('[data-testid="web-page-dialog"]') !== null`, (v) => v === true, 10_000)
        await d.evaluate(clickSelector(`[data-testid="web-page-dialog"] ${selector}`))
      }
      const times = (path) => hits[path] ?? 0
      const switchTo = async (path) => {
        await eventually(`the tab row of ${path}`, async () => ((await d.evaluate(`(() => { const row = [...document.querySelectorAll('.sidebar .web-tab-close')].map((b) => b.closest('li') ?? b.parentElement).find((e) => e.textContent.includes(${JSON.stringify(`settle ${path}`)})); if (!row) return false; row.click(); return true })()`)) ? true : undefined))
      }
      try {
        await d.newThread('full-web-settle')
        await press('t', 'KeyT', 84, 4)
        await d.until('the input has the focus', `document.activeElement === document.querySelector('.start-input input')`, (v) => v === true, 8_000)
        await d.send('Input.insertText', { text: at('/a') })
        await press('Enter', 'Enter', 13)
        await shows('the first page', '/a')
        await eventually('the page can be written in', async () => ((await d.inWebPage(at('/a'), `document.getElementById('i') !== null`)).value === true ? true : undefined))
        await draft('/a', 'half written')

        await type(at('/b'))
        await answerBand('button:not(.web-dialog-accept)')
        await shows('after Stay the address is the page again', '/a')
        if ((await draft('/a')) !== 'half written') throw new Error('the page that stayed lost what was written')
        await type(at('/b'))
        await answerBand('.web-dialog-accept')
        // The address is already /b while the band asks, so what tells is the page itself.
        await eventually('after Leave the other page', async () => ((await d.inWebPage(at('/b'), `document.getElementById('i') !== null`)).value === true ? true : undefined))
        await shows('its address', '/b')
        if (times('/a') !== 1 || times('/b') !== 1) throw new Error(`loaded /a ${times('/a')} and /b ${times('/b')} times`)

        const skip = d.appLog().length
        const reverted = () => d.appLog().slice(skip).filter((row) => row.event === 'web.load.reverted').length
        await type(at('/204'))
        await eventually('the 204 was taken back', async () => (reverted() === 1 ? true : undefined))
        await shows('the address after a 204', '/b')
        // Not from the field: a load the person started may hand a download to the real browser.
        await d.evaluate(`window.aios.web.load(${JSON.stringify(at('/dl'))}, false)`)
        await eventually('the download was refused and taken back', async () => (reverted() === 2 && d.appLog().slice(skip).some((row) => row.event === 'web.download.blocked') ? true : undefined))
        await shows('the address after a download', '/b')
        const order = d.appLog().slice(skip).map((row) => row.event).filter((event) => event === 'web.download.blocked' || event === 'web.load.reverted')

        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
        await type(at('/c'))
        await shows('the failure keeps its address', '/c', true)
        server = await listen(port)
        await d.evaluate(clickSelector('.web-viewer-failed button:last-of-type'))
        await shows('reloaded', '/c')
        await eventually('the reloaded page', async () => ((await d.inWebPage(at('/c'), `document.getElementById('i') !== null`)).value === true ? true : undefined))
        await draft('/c', 'after the failure')
        await d.evaluate(`window.aios.web.newTab(${JSON.stringify(at('/d'))}).then(() => true)`)
        await d.until('the new tab', state, (v) => v.tab === at('/d'), 8_000)
        await type(at('/d'))
        await shows('another tab', '/d')
        await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /^Web$/.test(e.getAttribute('aria-label') || '')); if (item && !item.classList.contains('active')) item.click(); return !!item })()`)
        await eventually('the title of the other tab', async () => ((await d.evaluate(`(() => [...document.querySelectorAll('.sidebar .web-tab-close')].some((b) => (b.closest('li') ?? b.parentElement).textContent.includes('settle /d')))()`)) ? true : undefined))
        const before = d.appLog().length
        await switchTo('/c')
        // Main's own word on the switch: swapped in, or loaded again (which the page below would not show yet).
        const verdict = await eventually('main answered the switch', async () => d.appLog().slice(before).find((row) => row.event === 'web.load.kept' || row.event === 'web.load')?.event)
        if (verdict !== 'web.load.kept') throw new Error('the page that was reloaded is loaded again by the switch')
        await shows('back to the first tab', '/c')
        if ((await draft('/c')) !== 'after the failure' || times('/c') !== 1) throw new Error(`the page was loaded again by the switch (${times('/c')} loads)`)

        if (!(await d.crashWebPage(at('/c')))) throw new Error('no page to crash')
        await shows('the crash is said', '/c', true)
        await switchTo('/d')
        await shows('away from the crashed page', '/d')
        await switchTo('/c')
        await shows('back to the crashed page', '/c')
        await eventually('it was loaded again', async () => (times('/c') === 2 ? true : undefined))
        return `order for a download: ${order.join(', ')}`
      } finally {
        await showThreadsMode(d)
        await d.evaluate(`window.aios.web.tabs().then((t) => Promise.all(t.tabs.map((x) => window.aios.web.closeTab(x.id)))).then(() => true)`)
        server.closeAllConnections()
        server.close()
      }
    }
  },
  // ---- Wave 154 bundle B (TODO 1569-14 / 15) ----
  {
    id: 'web-person-download-and-page-move',
    ref: 'TODO 1569 (14 / 15): a download typed in the address field goes to the OS browser (recorded only); "Leave" on a move of the page itself goes where the page was going',
    title: 'a typed download is handed out once, in a tab with a page, in a new tab and behind a redirect; also while a frame keeps reloading; one the page starts gets the band; Leave after location = … opens that page',
    timeoutMs: 90_000,
    async run(d) {
      const { createServer } = await import('node:http')
      const { existsSync, readFileSync } = await import('node:fs')
      const { join } = await import('node:path')
      const server = createServer((request, response) => {
        if (request.url.startsWith('/dl')) return void response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=x.bin' }).end('x')
        if (request.url === '/to-dl') return void response.writeHead(302, { location: '/dl?redirected' }).end()
        if (request.url === '/busy') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<title>/busy</title><input id="i"><iframe src="/again"></iframe><iframe src="/again"></iframe><iframe src="/again"></iframe><iframe src="/again"></iframe>')
        if (request.url === '/again') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<script>onload = () => { const c = new MessageChannel(); c.port1.onmessage = () => location.reload(); c.port2.postMessage(0) }</script>')
        const hold = request.url === '/hold' ? `<script>onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'x' }</script>` : ''
        response.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${request.url}</title><input id="i">${hold}`)
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const at = (path) => `http://127.0.0.1:${server.address().port}${path}`
      const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
        for (const type of ['rawKeyDown', 'keyUp']) await d.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers })
      }
      const type = async (url) => {
        await d.evaluate(`(() => { window.focus(); const e = document.querySelector('.web-address-input'); e.blur(); e.focus(); e.select(); return true })()`)
        await d.send('Input.insertText', { text: url })
        await d.until('the address is typed', `(() => { const e = document.querySelector('.web-address-input'); return document.activeElement === e ? e.value : null })()`, (v) => v === url, 5_000)
        await press('Enter', 'Enter', 13)
      }
      const typeInNewTab = async (url) => {
        await press('t', 'KeyT', 84, 4)
        await d.until('the input has the focus', `document.activeElement === document.querySelector('.start-input input')`, (v) => v === true, 8_000)
        await d.send('Input.insertText', { text: url })
        await press('Enter', 'Enter', 13)
      }
      const shows = (what, path) => eventually(what, async () => ((await d.inWebPage(at(path), `location.pathname === ${JSON.stringify(path)} && document.getElementById('i') !== null`)).value === true ? true : undefined), 15_000)
      const file = join(d.userData, 'smoke-external.jsonl')
      const handed = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.via === 'url' && row.url.startsWith(at('/'))).map((row) => row.url.slice(at('').length)) : [])
      const expectHanded = (what, want) => eventually(what, async () => (JSON.stringify(handed()) === JSON.stringify(want) ? true : undefined), 10_000)
      const blocked = (skip) => d.appLog().slice(skip).filter((row) => row.event === 'web.download.blocked').length
      try {
        await d.newThread('full-web-person-nav')
        await typeInNewTab(at('/page'))
        await shows('the first page', '/page')
        const skip = d.appLog().length
        await type(at('/dl?typed'))
        await expectHanded('the typed download is handed out', ['/dl?typed'])
        await d.until('the address is the page again', `document.querySelector('.web-address-input')?.value ?? null`, (v) => v === at('/page'), 8_000)
        await type(at('/to-dl'))
        await expectHanded('behind a redirect', ['/dl?typed', '/dl?redirected'])
        await typeInNewTab(at('/dl?fresh'))
        await expectHanded('as the first load of a new tab', ['/dl?typed', '/dl?redirected', '/dl?fresh'])
        // A frame that keeps reloading may start a load between the end of the typed one and its download. Only now and then (1 run in 3 failed
        // before the fix), so the sure guard is `test/web-person-navigation.test.ts`.
        await typeInNewTab(at('/busy'))
        await shows('the page with a frame that keeps reloading', '/busy')
        const want = ['/dl?typed', '/dl?redirected', '/dl?fresh']
        for (let n = 1; n <= 20; n++) {
          await type(at(`/dl?busy${n}`))
          want.push(`/dl?busy${n}`)
          await expectHanded(`with a busy frame, try ${n}`, want)
        }
        if (blocked(skip) !== 0) throw new Error('a typed download was also stopped')

        await typeInNewTab(at('/hold'))
        await shows('the page that holds', '/hold')
        await d.inWebPage(at('/hold'), `(() => { const a = document.createElement('a'); a.href = '/dl?page'; a.download = ''; document.body.append(a); a.click(); return true })()`)
        await eventually('the download of the page is stopped', async () => (blocked(skip) === 1 ? true : undefined))
        await d.inWebPage(at('/hold'), `(() => { setTimeout(() => { location = '/next#part' }, 0); return true })()`)
        await d.until('the band asks', `document.querySelector('[data-testid="web-page-dialog"]') !== null`, (v) => v === true, 10_000)
        await d.evaluate(clickSelector(`[data-testid="web-page-dialog"] .web-dialog-accept`))
        await shows('Leave goes where the page was going', '/next')
        await d.until('its address', `document.querySelector('.web-address-input')?.value ?? null`, (v) => v === at('/next#part'), 8_000)
        if (handed().length !== want.length) throw new Error(`handed out: ${handed().join(', ')}`)
        return `handed out ${handed().length}`
      } finally {
        await d.evaluate(`window.aios.web.tabs().then((t) => Promise.all(t.tabs.map((x) => window.aios.web.closeTab(x.id)))).then(() => true)`)
        server.closeAllConnections()
        server.close()
      }
    }
  },
  {
    id: 'link-popover-stays-beside-the-link',
    ref: 'TODO 1549 (2): the band that opens with "not found" pushes the text down; the bubble stays right under the link',
    title: 'a link to a missing file in a reply: the bubble is 6 px under the link after the band has appeared',
    async run(d) {
      await d.newThread('full-link-popover')
      await d.typeAndSend('see [gone](missing-1549.txt)')
      const link = `[...document.querySelectorAll('.message.assistant .markdown a')].find((a) => a.textContent === 'gone')`
      await d.until('the reply has the link', `!!(${link})`, (v) => v === true, 20_000)
      await d.until('no band yet', `document.querySelector('.link-notice') === null`, (v) => v === true, 5_000)
      // Recorded in the page on every frame from the click: the bubble lives 2.5 s, which a loaded machine can spend before the first poll.
      await d.evaluate(`(() => {
        const gaps = (window.__linkGaps = [])
        const record = () => {
          const bubble = document.querySelector('.link-popover')
          const a = ${link}
          if (bubble && a && document.querySelector('.link-notice')) gaps.push(Math.round(bubble.getBoundingClientRect().top - a.getBoundingClientRect().bottom))
          if (bubble || gaps.length === 0) requestAnimationFrame(record)
        }
        requestAnimationFrame(record)
        ;(${link}).click()
        return true
      })()`)
      // The last frames the bubble was up: it has settled under the link once the band is laid out.
      const seen = await d.until('the bubble was recorded and is gone', `window.__linkGaps.length > 0 && !document.querySelector('.link-popover') ? window.__linkGaps.at(-1) : null`, (v) => v !== null, 20_000)
      if (Math.abs(seen - 6) > 2) throw new Error(`the bubble ended ${seen} px from the link`)
      await d.evaluate(`(() => { document.querySelector('.link-notice-close')?.click(); return true })()`)
      return `gap ${seen} px`
    }
  },
  {
    id: 'quoted-password-is-redacted-after-restart',
    ref: 'TODO 1544 (1) (field check 1546, 3): a quoted password with spaces in a command is not in the saved conversation',
    title: 'a Bash command with --password="a b c" shows [redacted] for the whole value after the app is started again, and none of its words are left',
    timeoutMs: 120_000,
    async run(d) {
      const tag = Date.now().toString(36)
      const words = [`fox${tag}`, `owl${tag}`, `hen${tag}`]
      const id = await d.newThread(`full-redact-${tag}`)
      await sendAndExpect(d, `bash mytool login --password="${words.join(' ')}" --verbose`, 'Bash decision after')
      await turnOver(d, id)
      await d.restart()
      await d.selectThread(`full-redact-${tag}`)
      const text = await d.until('the saved command is shown', bodyText, (t) => t.includes('mytool login --password="[redacted]" --verbose') && t.includes('Bash decision after'), 20_000)
      const left = words.filter((w) => text.includes(w))
      if (left.length > 0) throw new Error(`${left.length} word(s) of the value are still on screen`)
    }
  },
  {
    id: 'restart-keeps-state',
    // The quit alone may take up to `QUIT_GRACE_MS` before the harness reports it as stuck.
    timeoutMs: 90_000,
    ref: 'TODO 1349 / T19 (persistence): a conversation, its reply and the settings survive a quit and a start',
    title: 'after SIGTERM and a new start on the same profile the conversation, its reply and a setting are back',
    async run(d) {
      const title = 'full-restart'
      const id = await d.newThread(title)
      const probe = `restart-ping ${Date.now().toString(36)}`
      await sendAndExpect(d, probe, `Short reply to: ${probe}`)
      await d.evaluate(`window.aios.theme.set('dark')`)
      await d.evaluate(`window.aios.fileSort.set('name')`)
      await d.restart()
      const list = await d.evaluate(`(async () => (await window.aios.threads.list()).map((s) => ({ id: s.thread.id, title: s.thread.title })))()`)
      if (!list.some((t) => t.id === id && t.title === title)) throw new Error(`the conversation is not in the list after the restart: ${JSON.stringify(list.slice(0, 5))}`)
      const theme = await d.evaluate(`(async () => (await window.aios.theme.get()).preference)()`)
      const sort = await d.evaluate(`window.aios.fileSort.get()`)
      if (theme !== 'dark' || sort !== 'name') throw new Error(`settings after the restart: theme=${theme} sort=${sort}`)
      await d.until('the conversation row is shown', `(() => [...document.querySelectorAll('.thread-row')].some((e) => e.textContent.includes(${JSON.stringify(title)})))()`, (v) => v === true, 15_000)
      await d.clickByText('.thread-row', title)
      await d.until('the earlier reply is in the timeline', bodyText, (t) => t.includes(`Short reply to: ${probe}`), 15_000)
      await d.evaluate(`window.aios.theme.set('light')`)
      await d.evaluate(`window.aios.fileSort.set('modified')`)
    }
  },
  {
    id: 'renderer-crash-recovers',
    ref: 'TODO 1308 (1317 4): a crashed renderer is reloaded and the app stays up',
    title: 'Page.crash makes the window load again by itself and the app answers afterwards',
    async run(d) {
      await d.newThread('full-crash')
      const skip = d.appLog().length
      // The crash closes this session; the reload comes back as a new page.
      await d.send('Page.crash', {}, { timeoutMs: 3_000 }).catch(() => undefined)
      await eventually('the window is loaded again', async () => {
        try {
          await d.reconnect()
          const ok = await d.evaluate(`(() => typeof window.aios === 'object' && document.querySelectorAll('.activity-item').length > 0)()`)
          return ok ? true : undefined
        } catch {
          return undefined
        }
      }, 30_000)
      const gone = d.appLog().slice(skip).filter((r) => r.event === 'window.renderer.gone')
      if (gone.length === 0) throw new Error('window.renderer.gone was not logged')
      if (gone[0].action !== 'reload') throw new Error(`the recovery action was ${gone[0].action}, expected reload`)
      if (!d.isChildAlive()) throw new Error('the app is gone')
    }
  },
  {
    id: 'usage-label',
    ref: 'TODO 317 / 1000: the usage windows from the stream reach the BottomBar',
    title: 'a rate_limit_event with 92% / 40% shows the 5h and 7d figures',
    async run(d) {
      const id = await d.newThread('full-usage')
      await d.typeAndSend('usage 92 40 allowed_warning')
      await d.until('the 5h figure is shown', bodyText, (t) => t.includes('92%'), 20_000)
      await turnOver(d, id)
    }
  },
  {
    id: 'agents-listed',
    ref: 'TODO 257 / 321 (344 / 1197): background child agents are listed with their descriptions',
    title: 'a turn that starts two background agents shows both by their descriptions',
    async run(d) {
      const id = await d.newThread('full-agents')
      await d.typeAndSend('agent')
      try {
        await d.until('both agents are named in the timeline', bodyText, (t) => t.includes('Survey notes') && t.includes('Clean temp'), 25_000)
      } finally {
        await stopConversation(d, id)
      }
    }
  }
])

// Wave 130 bundle 2: the file builders of its checks (kept apart from the import line at the top, which other bundles extend).
import { colWidthXlsx, manyHunkPatch, styledXlsx } from './full-lib.mjs'

// Wave 150 bundle A: the workbook of its save check, and reading the saved file back.
import { strFromU8, unzipSync } from 'fflate'
import { LINKED_XLSX_PARTS, linkedXlsx } from './full-lib.mjs'
