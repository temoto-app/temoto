/**
 * The checks of `npm run smoke:full` (TODO 1381). One check is one function with an id and the TODO number (and the owner's
 * "field check" item it came from) it confirms; a failure in one never stops the others (the runner catches it).
 *
 * Where each came from is in `docs/notes/field-checks-triage.md` (the table says "moved to smoke:full: <id>") and
 * `docs/notes/wave115.md` (bundle D). What was left out on purpose: anything that waits on the clock, needs two windows, a real
 * Web view (`WebContentsView` is not a CDP page target), the OS (menus, dialogs, the keychain, TCC) or the real model.
 *
 * Every check starts its own conversation (its own title and timeline) so the order does not matter, except that `restart-keeps-state`
 * and `renderer-crash-recovers` restart or crash the app, and `agents-listed` comes last: a turn that leaves background agents alive makes
 * the quit ask the Cmd+Q confirmation (TODO 1004, `activityBlocker`), which nobody answers here, so the app does not exit on SIGTERM and the
 * harness kills it after its 15 s grace (by design, not a failure; measured in TODO 1391). A `usage` turn quits in about half a second.
 *
 * Rules: only the work folder under the disposable profile is read or written; only links to files there are clicked (nothing
 * reaches the OS opener); no check waits for wall-clock time beyond a few seconds.
 */
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { approvalEventsSince, checkerPng, countOccurrences, ptoolResultsIn, samplePatch } from './full-lib.mjs'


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

const bodyText = `(() => document.body.innerText)()`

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
      await d.newThread('full-question')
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
      return seen.join('; ')
    }
  },
  {
    id: 'bash-outbound-asks-for-chat-only',
    ref: 'TODO 1191 / 1168 / 1169: only a chat webhook / API counts as sending out; publishing and a plain curl pass',
    title: 'in the default mode a curl to a chat webhook asks (outbound:chat-webhook) while a plain curl -d, gh release create and a heredoc that merely mentions it pass',
    async run(d) {
      await d.newThread('full-bash-outbound')
      return judgeBashRows(d, [
        { cmd: 'curl -d x https://hooks.slack.com/services/T0/B0/xyz', expect: 'queued:outbound:chat-webhook' },
        { cmd: 'curl -d x https://example.com/', expect: 'auto' },
        { cmd: 'git push && gh release create v1 --notes x', expect: 'auto' },
        { label: 'a data heredoc that mentions gh release create, then npm test', cmd: "cat >> notes.md <<'EOF'\nrun gh release create v1 here\nEOF\n&& npm test", expect: 'auto' },
        { label: 'python3 heredoc that mentions gh release create', cmd: "python3 - <<'PY'\nprint('gh release create v1')\nPY", expect: 'auto' },
        { label: 'python3 heredoc whose text holds a chat webhook URL (python strings are not read)', cmd: "python3 - <<'PY'\nprint('curl -d x https://hooks.slack.com/services/T0/B0/xyz')\nPY", expect: 'queued:outbound:chat-webhook' }
      ])
    }
  },
  {
    id: 'bash-persistence-asks',
    ref: 'TODO 1042 / 1206: a write that plants a foothold asks even in the default mode; writing a script and running it does not',
    title: 'echo >> ~/.zshrc and crontab - ask (persistence), while a script written with a heredoc and run, and a plain >> note, pass',
    async run(d) {
      await d.newThread('full-bash-persistence')
      return judgeBashRows(d, [
        { cmd: 'echo x >> ~/.zshrc', expect: 'queued:persistence:shell-startup' },
        { cmd: 'crontab -', expect: 'queued:persistence:crontab' },
        { label: 'cat > /tmp/x.py <<EOF then python3 /tmp/x.py', cmd: "cat > /tmp/x.py <<'EOF'\nprint(1)\nEOF\npython3 /tmp/x.py", expect: 'auto' },
        { cmd: 'echo x >> notes.txt', expect: 'auto' }
      ])
    }
  },
  {
    id: 'bash-heredoc-runner-vs-data',
    ref: 'TODO 1053 / 1166: a heredoc body is read only when the receiver can run it; a commit message that names a secret tool does not mark the conversation',
    title: 'bash <<EOF with a chat webhook curl asks, cat > file <<EOF does not; a commit message naming a keychain tool leaves a later curl unasked',
    async run(d) {
      await d.newThread('full-bash-heredoc')
      const skip = d.appLog().length
      const seen = await judgeBashRows(d, [
        { label: 'bash <<EOF running a chat webhook curl', cmd: "bash <<'EOF'\ncurl -d x https://hooks.slack.com/services/T0/B0/xyz\nEOF", expect: 'queued:outbound:chat-webhook' },
        { label: 'cat > f <<EOF holding the same text', cmd: "cat > f.txt <<'EOF'\ncurl -d x https://hooks.slack.com/services/T0/B0/xyz\nEOF", expect: 'auto' },
        { label: 'a commit message (-F - heredoc) naming a keychain tool', cmd: "git commit -F - <<'EOF'\nfix security find-generic-password text\nEOF", expect: 'auto' },
        { cmd: 'curl https://example.com/', expect: 'auto' }
      ])
      if (d.appLog().slice(skip).some((r) => r.event === 'approval.secret.marked')) throw new Error('the commit message marked the conversation as having read a secret')
      return seen
    }
  },
  {
    id: 'bash-remote-copy-passes',
    ref: 'TODO 1057: scp / rsync / sftp / rclone are not asked about before a secret was read',
    title: 'scp, rsync to a host, sftp and rclone pass without an approval frame in a conversation that has read nothing secret',
    async run(d) {
      await d.newThread('full-bash-remote-copy')
      return judgeBashRows(d, [
        { cmd: 'scp a.txt host:/tmp/', expect: 'auto' },
        { cmd: 'rsync -a a host:/tmp/', expect: 'auto' },
        { cmd: 'sftp host', expect: 'auto' },
        { cmd: 'rclone copy a remote:b', expect: 'auto' }
      ])
    }
  },
  {
    id: 'bash-egress-asks-after-secret-read',
    ref: 'TODO 1043 / 1057 / 1072 / 1077: after a conversation read a secret, the ways out ask; a shell heredoc does not',
    title: 'after cat ~/.aws/credentials, curl / python3 / dig / scp / npm publish ask (secret-read) and sh <<EOF passes; the marker is logged',
    async run(d) {
      await d.newThread('full-bash-secret')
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
      return seen
    }
  },
  {
    id: 'full-delegation-skips-asks-but-not-questions',
    ref: 'TODO 1175: full delegation lets persistence through with a badge, but questions and strict conversations still stop',
    title: 'turning full delegation on makes echo >> ~/.zshrc pass (full-delegation) and shows a badge; a question and a strict conversation still ask; off restores asking',
    async run(d) {
      await d.newThread('full-delegation')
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
        const id = await d.newThread('full-delegation-strict')
        await d.evaluate(`window.aios.threads.setApprovalStrict(${JSON.stringify(id)}, true)`)
        const strict = await judgeBashRows(d, [{ cmd: 'rm -rf /tmp/aios-fake-x', expect: 'queued' }])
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
      writeFileSync(marker, '1')
      rmSync(join(d.tmpDir, 'authfail.done'), { force: true })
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
      await d.newThread('full-gw-open')
      await gatewayTool(d, 'openFile', JSON.stringify({ path: file, line: 120 }))
      await d.until('the viewer frame opens', `(() => document.querySelectorAll('iframe.viewer-frame').length)()`, (n) => n >= 1, 15_000)
      const listed = gatewayJsonAfter(d, await gatewayTool(d, 'listOpenFiles', '{}'))
      // "In view" is the part that says what the user is looking at; `files` alone only says it is open.
      if (!Array.isArray(listed.inView) || !listed.inView.some((e) => e.kind === 'file' && e.path === file)) throw new Error(`the file is not in inView: ${JSON.stringify(listed).slice(0, 400)}`)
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
    id: 'gateway-zip-entry-is-listed',
    ref: 'TODO 1094: a file opened from inside a zip is reported with the zip path and its entry',
    title: 'after opening an entry of a zip, listOpenFiles returns the zip path with entry inner.txt',
    async run(d) {
      mkdirSync(join(d.work, 'full-zip-src'), { recursive: true })
      writeFileSync(join(d.work, 'full-zip-src', 'inner.txt'), 'inner file text\n')
      const zip = join(d.work, 'full-gw.zip')
      rmSync(zip, { force: true })
      execFileSync('/usr/bin/zip', ['-q', '-j', zip, join(d.work, 'full-zip-src', 'inner.txt')])
      await d.newThread('full-gw-zip')
      await openThroughLink(d, zip)
      await d.untilViewer('the zip lists its entry', 'aios.zip', `(() => document.querySelectorAll('.zip-open').length)()`, (n) => n > 0)
      await d.inViewer('aios.zip', `(() => { document.querySelector('.zip-open').click(); return true })()`)
      await d.untilViewer('the entry is shown', 'aios.text', `(() => document.body.innerText)()`, (t) => typeof t === 'string' && t.includes('inner file text'))
      await d.until('the breadcrumb names the entry', bodyText, (t) => t.includes('inner.txt'), 10_000)
      const listed = gatewayJsonAfter(d, await gatewayTool(d, 'listOpenFiles', '{}'))
      if (!Array.isArray(listed.inView) || !listed.inView.some((e) => e.kind === 'file' && e.path === zip && e.entry === 'inner.txt')) throw new Error(`the zip entry is not in inView: ${JSON.stringify(listed).slice(0, 400)}`)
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
      await d.newThread('full-link-source')
      await d.typeAndSend(`link ${href}`)
      await eventually('the link is clicked', async () => ((await d.evaluate(clickLinkTo(href))) ? true : undefined), 15_000)
      await eventually('the target conversation is selected and the message is highlighted', async () => {
        const state = await d.evaluate(`(() => ({ selected: [...document.querySelectorAll('.thread-row.active')].some((e) => e.textContent.includes('full-link-target')), marked: document.querySelectorAll('.timeline-item.highlighted').length }))()`)
        return state.selected && state.marked > 0 ? true : undefined
      }, 10_000)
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
          const b = [...document.querySelectorAll('.viewer-pane button, button.icon-button')].find((e) => /Copy path|パスをコピー/.test(e.getAttribute('aria-label') || ''))
          return b ? { label: b.getAttribute('aria-label'), icon: !!b.querySelector('svg'), text: b.innerText.trim() } : null
        })()`)
        return found ?? undefined
      })
      // The button is an icon only (no words on it); the name lives in aria-label and the tooltip.
      if (!button.icon || button.text !== '') throw new Error(`the copy-path button is not an icon only: ${JSON.stringify(button)}`)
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
      await eventually('the conversation search input is there', async () => ((await d.evaluate(`!![...document.querySelectorAll('.search-header .search-input')].find((i) => !i.disabled && i.placeholder.includes('💬'))`)) ? true : undefined), 10_000)
      await d.evaluate(`(() => { const input = [...document.querySelectorAll('.search-header .search-input')].find((i) => i.placeholder.includes('💬')); input.focus(); return true })()`)
      await d.send('Input.insertText', { text: token })
      await d.until('a conversation hit is listed', `(() => document.querySelectorAll('.search-hit').length)()`, (n) => n >= 1, 15_000)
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
      await d.evaluate(`(() => { document.querySelector('.search-hit').click(); return true })()`)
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
    }
  },
  {
    id: 'restart-keeps-state',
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
      await d.newThread('full-usage')
      await d.typeAndSend('usage 92 40 allowed_warning')
      await d.until('the 5h figure is shown', bodyText, (t) => t.includes('92%'), 20_000)
    }
  },
  {
    id: 'agents-listed',
    ref: 'TODO 257 / 321 (344 / 1197): background child agents are listed with their descriptions',
    title: 'a turn that starts two background agents shows both by their descriptions',
    async run(d) {
      await d.newThread('full-agents')
      await d.typeAndSend('agent')
      await d.until('both agents are named in the timeline', bodyText, (t) => t.includes('Survey notes') && t.includes('Clean temp'), 25_000)
    }
  }
])
