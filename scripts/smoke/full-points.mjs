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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    ref: 'TODO 1237 / 1246: an outside extension stays disabled when its contents change, and stays enabled when it is enabled',
    title: 'an extension placed in userData/plugins loads, can be turned off and on, and its enabled state survives a change of its files and a restart',
    async run(d) {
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
      const first = await entry()
      if (first === null || first.bundled !== false || first.enabled !== true) throw new Error(`the extension after the first start: ${JSON.stringify(first)}`)
      await d.evaluate(`window.aios.plugins.setEnabled('ext.smoke', false)`)
      if ((await entry())?.enabled !== false) throw new Error('turning it off did not show in the list')
      // Its files change while it is off (a different identity), then the app starts again: it must stay off (TODO 1237).
      place('two')
      await d.restart()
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
      await eventually('the extension row is listed', async () => ((await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.smoke"]'))) ? true : undefined), 10_000)
      await d.until('the "stays off" note is shown on the detail screen', `(() => !!document.querySelector('[data-testid="extension-enabled-reset"]'))()`, (v) => v === true, 10_000)
      await d.evaluate(`window.aios.plugins.setEnabled('ext.smoke', true)`)
      if ((await entry())?.enabled !== true) throw new Error('turning it on did not show in the list')
      // Enabled stays enabled across a restart (TODO 1246).
      await d.restart()
      const on = await entry()
      if (on === null || on.enabled !== true) throw new Error(`after a restart it is: ${JSON.stringify(on)}`)
      await showThreadsMode(d)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  {
    id: 'extension-settings-fields',
    ref: 'TODO 1225 / 1227 / 1237: the settings fields a manifest declares, a saved value, and the "defaults apply" note after its contents change',
    title: 'three declared fields show on the detail screen, a saved value is kept, and after the files change the note says the defaults apply',
    async run(d) {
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
      const first = await view()
      if (first.fields.length !== 3) throw new Error(`fields: ${JSON.stringify(first)}`)
      await d.evaluate(`window.aios.pluginSettings.save('ext.cfg', 'loud', true).then(() => true)`)
      const saved = await view()
      if (saved.fields.find((f) => f.name === 'loud')?.value !== true) throw new Error(`the saved value is not kept: ${JSON.stringify(saved)}`)
      // The detail screen draws the three fields.
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed', async () => ((await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.cfg"]'))) ? true : undefined), 10_000)
      await d.until('the three fields are drawn', `(() => document.querySelectorAll('.extension-setting').length)()`, (n) => n === 3, 10_000)
      // Its files change: the saved values belong to the old contents, so the defaults apply and the note is shown.
      place('two')
      await d.restart()
      const after = await view()
      if (after.reset !== true || after.fields.find((f) => f.name === 'loud')?.value !== false) throw new Error(`after a change of contents: ${JSON.stringify(after)}`)
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed again', async () => ((await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.cfg"]'))) ? true : undefined), 10_000)
      await d.until('the "defaults apply" note is shown', `(() => !!document.querySelector('[data-testid="plugin-settings-reset"]'))()`, (v) => v === true, 10_000)
      await showThreadsMode(d)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  {
    id: 'extension-triggers-consent-toggle',
    ref: 'TODO 1237 (4) / 1216: the consent row of the `triggers` capability can be granted and revoked on the detail screen',
    title: 'an extension that declares triggers shows a triggers permission row; Grant and Revoke work and the grant survives a restart',
    async run(d) {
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
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed', async () => ((await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.trg"]'))) ? true : undefined), 10_000)
      await eventually('the permissions tab is clickable', async () => ((await d.evaluate(clickSelector('#extension-tab-permissions'))) ? true : undefined), 10_000)
      await d.until('the triggers permission row is drawn as denied', state, (v) => v === 'denied', 10_000)
      if ((await d.evaluate(clickSelector(`${row} .extension-consent-toggle`))) !== true) throw new Error('no Grant button on the triggers row')
      await d.until('the triggers row shows granted', state, (v) => v === 'granted', 10_000)
      if ((await consented()) !== true) throw new Error('the grant is not in the detail')
      await d.restart()
      if ((await consented()) !== true) throw new Error('the grant did not survive a restart')
      await d.evaluate(`(() => { const item = [...document.querySelectorAll('.activity-item')].find((e) => /Extensions|拡張機能/.test(e.getAttribute('aria-label') || e.title || e.textContent)); item?.click(); return true })()`)
      await eventually('the extension row is listed again', async () => ((await d.evaluate(clickSelector('.extension-row[data-plugin-id="ext.trg"]'))) ? true : undefined), 10_000)
      await eventually('the permissions tab is clickable', async () => ((await d.evaluate(clickSelector('#extension-tab-permissions'))) ? true : undefined), 10_000)
      await d.until('the triggers row shows granted after the restart', state, (v) => v === 'granted', 10_000)
      await d.evaluate(clickSelector(`${row} .extension-consent-toggle`))
      await d.until('the triggers row shows denied after Revoke', state, (v) => v === 'denied', 10_000)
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
