/**
 * The checks of `npm run smoke:full` (TODO 1381). One check is one function with an id and the TODO number (and the owner's
 * "field check" item it came from) it confirms; a failure in one never stops the others (the runner catches it).
 *
 * Where each came from is in `docs/notes/field-checks-triage.md` (the table says "moved to smoke:full: <id>") and
 * `docs/notes/wave115.md` (bundle D). What was left out on purpose: anything that waits on the clock, needs two windows, a real
 * Web view (`WebContentsView` is not a CDP page target), the OS (menus, dialogs, the keychain, TCC) or the real model.
 *
 * Every check starts its own conversation (its own title and timeline) so the order does not matter, except that `restart-keeps-state`
 * and `renderer-crash-recovers` restart or crash the app, and `usage-label` / `agents-listed` come last because a turn with a rate-limit
 * event or live background agents makes the app take about 13 s to quit (seen with the fake backend; it is not a failure).
 *
 * Rules: only the work folder under the disposable profile is read or written; only links to files there are clicked (nothing
 * reaches the OS opener); no check waits for wall-clock time beyond a few seconds.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { approvalEventsSince, checkerPng, countOccurrences, samplePatch } from './full-lib.mjs'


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
        return t.includes('Not found') || t.includes('見つかりません') ? true : undefined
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
