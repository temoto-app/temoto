#!/usr/bin/env node
/**
 * `npm run smoke` (TODO 1307): start the built app once with a disposable profile and the fake backend, drive it over CDP and
 * confirm four things: the window appears, one message gets a rendered reply, a file opens in the viewer, settings open.
 *
 *   node scripts/smoke/run.mjs [--keep] [--break <step>]
 *
 *   --keep          leave the disposable directory under /tmp (for looking at it afterwards; it is printed)
 *   --break <step>  make that step expect something that never appears (to see a failure reported and its screenshot kept)
 *
 * Safety (the same rules as proxy verification, `docs/notes/parallel-work-and-verification.md`):
 * - always a fresh `mktemp -d` under /tmp as `--user-data-dir`, removed at the end; the real userData, its encrypted DB and its
 *   `SingletonLock` are never opened, and the dogfood app is never touched;
 * - `HOME` is not changed; `--use-mock-keychain` keeps safeStorage off the keychain (no dialog can appear);
 * - the model is never called: the CLI is the fake backend (`spikes/27-fake-backend/bin`), first on `PATH`;
 * - no OS-wide input: every action is CDP inside this app's own page; the window is shown inactive (`AIOS_SHOW_INACTIVE`);
 * - only links to a file under the disposable directory are clicked (nothing goes to `shell.openExternal`);
 * - whatever way the run ends, the processes it started are stopped by pid / process group, never by name.
 *
 * Not part of `npm run check` (owner decision 2026-11-22): run it after a merge and at the end of a wave.
 * Results (and on failure a screenshot and the logs) go to `out/smoke/<time>/`.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  chmodSync,
  statSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { setTimeout as delay } from 'node:timers/promises'
import { CdpSession, listTargets } from './cdp.mjs'
import {
  QUIT_GRACE_MS,
  SMOKE_STEPS,
  TOTAL_TIMEOUT_MS,
  WaitAbort,
  WaitTimeout,
  devToolsPortOf,
  electronArgs,
  linkPrompt,
  appDirProblem,
  missingBuildFiles,
  ownedProcesses,
  pageTargetOf,
  parsePs,
  replyProbe,
  runDirName,
  runsToPrune,
  screenshotName,
  sideEffectsIn,
  smokeEnv,
  socketPathFits,
  survivors,
  viewerTargetOf,
  waitFor
} from './lib.mjs'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const OUT_ROOT = join(ROOT, 'out', 'smoke')
const FAKE_BIN_SRC = join(ROOT, 'spikes', '27-fake-backend', 'bin')
const FIXTURES = join(ROOT, 'test', 'fixtures')
/** How many run directories to keep under `out/smoke/`. */
const KEEP_RUNS = 10

function parseArgs(argv) {
  const opts = { keep: false, breakStep: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--keep') opts.keep = true
    else if (arg === '--break') opts.breakStep = argv[++i] ?? null
    else {
      console.error(`smoke: unknown argument: ${arg}`)
      process.exit(2)
    }
  }
  if (opts.breakStep !== null && !SMOKE_STEPS.some((s) => s.id === opts.breakStep)) {
    console.error(`smoke: the --break step must be one of ${SMOKE_STEPS.map((s) => s.id).join(' / ')}`)
    process.exit(2)
  }
  return opts
}

function psRows() {
  const res = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' })
  return parsePs(res.stdout ?? '')
}


/** The pid of the frontmost app (read-only `lsappinfo`), or null. Used only to report whether the smoke window took the front. */
function frontPid() {
  const front = spawnSync('lsappinfo', ['front'], { encoding: 'utf8' }).stdout?.trim()
  if (!front) return null
  const info = spawnSync('lsappinfo', ['info', '-only', 'pid', front], { encoding: 'utf8' }).stdout ?? ''
  const m = /"pid"\s*=\s*(\d+)/.exec(info)
  return m ? Number(m[1]) : null
}

/** A free loopback port: bind port 0, read what the OS gave, release it. */
async function freePort() {
  const { createServer } = await import('node:net')
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0))
    })
  })
}

/** Copy the fake backend next to a `{"type":"commonjs"}` package.json (it is CJS; spikes/ is an ESM package). */
function installFakeBackend(binDir) {
  mkdirSync(binDir, { recursive: true })
  for (const name of readdirSync(FAKE_BIN_SRC)) {
    const from = join(FAKE_BIN_SRC, name)
    const to = join(binDir, name)
    copyFileSync(from, to)
    if (statSync(from).mode & 0o111) chmodSync(to, 0o755)
  }
  writeFileSync(join(binDir, 'package.json'), '{"type":"commonjs"}\n')
}

// ---- The page-side expressions (always IIFEs: Runtime.evaluate keeps top-level `const` between calls) ----

const PAGE_STATE = `(() => ({
  ready: document.readyState,
  api: typeof window.aios,
  activity: document.querySelectorAll('.activity-item').length,
  banner: document.querySelector('.instance-banner')?.textContent ?? null,
  visibility: document.visibilityState
}))()`

const PROFILE_QUIET = `(async () => {
  await window.aios.input.setAsciiForSearch(false)
  await window.aios.notifications.setEnabled(false)
  return true
})()`

const bodyHas = (text) => `(() => document.body.innerText.includes(${JSON.stringify(text)}))()`

const clickByText = (selector, text) => `(() => {
  const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.includes(${JSON.stringify(text)}))
  if (!el) return false
  el.click()
  return true
})()`

const focusComposer = `(() => {
  const ta = document.querySelector('textarea.composer-input')
  if (!ta || ta.disabled) return false
  ta.focus()
  return document.activeElement === ta
})()`

const composerValue = `(() => document.querySelector('textarea.composer-input')?.value ?? null)()`

/** A link in the timeline that points at `href` (only that exact file is clicked, so no external opener can run). */
const clickLinkTo = (href) => `(() => {
  const el = [...document.querySelectorAll('a')].find((a) => a.getAttribute('href') === ${JSON.stringify(href)})
  if (!el) return false
  el.click()
  return true
})()`

const viewerFrameState = `(() => [...document.querySelectorAll('iframe.viewer-frame')].map((f) => f.getAttribute('src')))()`

const settingsState = `(() => ({
  items: document.querySelectorAll('.settings-item').length,
  pressed: [...document.querySelectorAll('button.activity-item[aria-pressed="true"]')].map((b) => b.getAttribute('aria-label'))
}))()`

const clickSettings = `(() => {
  const labels = ['Settings', '設定']
  const el = [...document.querySelectorAll('button.activity-item')].find((b) => labels.includes(b.getAttribute('aria-label')))
  if (!el) return false
  el.click()
  return true
})()`

// ---- The run ----

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (process.platform !== 'darwin') {
    console.error('smoke: runs on macOS only (it relies on --use-mock-keychain and lsappinfo)')
    process.exit(2)
  }
  const appProblem = appDirProblem(ROOT, existsSync)
  if (appProblem !== null) {
    console.error(`smoke: ${appProblem}.`)
    process.exit(2)
  }
  const missing = missingBuildFiles((rel) => existsSync(join(ROOT, rel)))
  if (missing.length > 0) {
    console.error(`smoke: build output not found (${missing.join(', ')}). Run npm run build first.`)
    process.exit(2)
  }
  const require = createRequire(import.meta.url)
  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    console.error('smoke: Electron is missing (fetch it with node node_modules/electron/install.js)')
    process.exit(2)
  }

  const startedAt = new Date()
  const runDir = join(OUT_ROOT, runDirName(startedAt))
  mkdirSync(runDir, { recursive: true })
  if (existsSync(OUT_ROOT)) {
    for (const old of runsToPrune(readdirSync(OUT_ROOT), KEEP_RUNS)) rmSync(join(OUT_ROOT, old), { recursive: true, force: true })
  }

  // A short path directly under /tmp (os.tmpdir() is under /var/folders and too long for the gateway socket).
  const tmp = mkdtempSync('/tmp/aios-smoke-')
  // Until the step loop owns the cleanup, an exception on the way removes the directory (see the catch at the bottom).
  setupTmp = opts.keep ? null : tmp
  const userData = join(tmp, 'ud')
  const work = join(tmp, 'work')
  const fakeBin = join(tmp, 'bin')
  const fakeLog = join(tmp, 'fake.log')
  mkdirSync(userData)
  mkdirSync(work)
  installFakeBackend(fakeBin)
  if (!socketPathFits(userData)) throw new Error(`userData path is too long: ${userData}`)
  const nonce = Math.random().toString(36).slice(2, 10)
  const noteMarker = `smoke-note-${nonce}`
  const notePath = join(work, `smoke-note-${nonce}.txt`)
  writeFileSync(notePath, `${noteMarker}\nThe smoke test opened this file in the viewer.\n`)

  const port = await freePort()
  const stdoutPath = join(tmp, 'electron.stdout.log')
  const stderrPath = join(tmp, 'electron.stderr.log')
  const { openSync, closeSync } = await import('node:fs')
  const outFd = openSync(stdoutPath, 'a')
  const errFd = openSync(stderrPath, 'a')
  const frontBefore = frontPid()

  const results = []
  const notes = []
  let child = null
  let page = null
  let cleaned = false
  let failed = false
  let lastSnapshot = []
  let quit = null

  const snapshot = () => {
    if (child?.pid === undefined) return
    const owned = ownedProcesses(psRows(), child.pid)
    if (owned.length > 0) lastSnapshot = owned
  }

  async function cleanup() {
    if (cleaned) return
    cleaned = true
    page?.close()
    if (child?.pid !== undefined) {
      snapshot()
      const known = lastSnapshot
      // `exitCode` / `signalCode` come from the 'exit' event (a reaped child); `kill(pid, 0)` would also succeed on a zombie.
      const exited = () => child.exitCode !== null || child.signalCode !== null
      if (!exited()) {
        const t0 = Date.now()
        try {
          process.kill(child.pid, 'SIGTERM')
        } catch {
          // Already gone.
        }
        const deadline = t0 + QUIT_GRACE_MS
        while (!exited() && Date.now() < deadline) await delay(100)
        quit = { ms: Date.now() - t0, forced: !exited() }
        if (quit.forced) notes.push(`did not exit within ${QUIT_GRACE_MS / 1000} s of SIGTERM, so it was killed with SIGKILL`)
      }
      // Whatever is left of this run (the group, then anything seen earlier that is still the same process) is killed.
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // The group is already empty.
      }
      for (const row of survivors(known, psRows())) {
        try {
          process.kill(row.pid, 'SIGKILL')
        } catch {
          // Gone in between.
        }
      }
      await delay(300)
      const left = survivors(known, psRows())
      if (left.length > 0) notes.push(`processes still alive after cleanup: ${left.map((r) => r.pid).join(', ')}`)
    }
    closeSync(outFd)
    closeSync(errFd)
    // Keep the logs of this run next to the results (the app writes its own log under <userData>/logs/).
    for (const [from, name] of [
      [stdoutPath, 'electron.stdout.log'],
      [stderrPath, 'electron.stderr.log'],
      [fakeLog, 'fake-backend.log']
    ]) {
      if (existsSync(from)) copyFileSync(from, join(runDir, name))
    }
    const logs = join(userData, 'logs')
    if (existsSync(logs)) cpSync(logs, join(runDir, 'app-logs'), { recursive: true })
    const stray = psRows().filter((row) => row.command.includes(tmp))
    if (stray.length > 0) notes.push(`processes still referencing the temporary directory: ${stray.map((r) => r.pid).join(', ')}`)
    if (opts.keep) notes.push(`--keep: ${tmp} kept`)
    else rmSync(tmp, { recursive: true, force: true })
  }

  const hardStop = globalThis.setTimeout(() => {
    console.error(`smoke: exceeded the overall limit of ${TOTAL_TIMEOUT_MS / 1000} s. Stopping.`)
    failed = true
    void cleanup().finally(() => process.exit(1))
  }, TOTAL_TIMEOUT_MS)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      console.error(`smoke: received ${signal}. Stopping.`)
      void cleanup().finally(() => process.exit(130))
    })
  }

  async function screenshot(stepId) {
    if (page === null) return null
    try {
      const data = await page.screenshot()
      const file = join(runDir, screenshotName(stepId))
      writeFileSync(file, Buffer.from(data, 'base64'))
      return file
    } catch (err) {
      notes.push(`screenshot failed: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  const evaluate = (expr) => page.evaluate(expr)
  const until = (what, expr, check, timeoutMs) =>
    waitFor(
      what,
      async () => {
        const value = await evaluate(expr)
        return check(value) ? { ok: true, value } : { ok: false, seen: value }
      },
      { timeoutMs }
    )
  /** With `--break <step>` the step waits for something that never exists (a quick, deliberate failure). */
  const breakIf = async (stepId) => {
    if (opts.breakStep === stepId) await until(`--break ${stepId}`, bodyHas(`never-${nonce}-never`), (v) => v === true, 3000)
  }

  async function typeAndSend(text) {
    await until('the Composer gets focus', focusComposer, (v) => v === true, 10_000)
    await page.send('Input.insertText', { text })
    await until('text goes into the Composer', composerValue, (v) => v === text, 5000)
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
    await page.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...key })
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  }

  const steps = {
    async window() {
      child = spawn(electronBin, electronArgs({ appDir: ROOT, userDataDir: userData, port }), {
        cwd: ROOT,
        env: smokeEnv(process.env, { fakeBinDir: fakeBin, fixturesDir: FIXTURES, fakeLog }),
        stdio: ['ignore', outFd, errFd],
        // A process group of its own, so the cleanup can stop exactly this app and its helpers.
        detached: true
      })
      child.on('exit', (code, signal) => {
        if (!cleaned) notes.push(`the app exited midway (code=${code}, signal=${signal})`)
      })
      // The DevTools port must be this run's: Chromium writes it into this userData.
      await waitFor(
        'DevToolsActivePort',
        async () => {
          if (child.exitCode !== null || child.signalCode !== null) throw new WaitAbort('the app exited right after launch (see electron.stderr.log)')
          const file = join(userData, 'DevToolsActivePort')
          if (!existsSync(file)) return { ok: false, seen: 'not yet' }
          const got = devToolsPortOf(readFileSync(file, 'utf8'))
          if (got !== port) throw new WaitAbort(`DevTools port differs: ${got} (expected ${port})`)
          return { ok: true, value: got }
        },
        { timeoutMs: 30_000 }
      )
      const target = await waitFor(
        'the main window page target',
        async () => {
          const found = pageTargetOf(await listTargets(port))
          return found ? { ok: true, value: found } : { ok: false, seen: 'no page' }
        },
        { timeoutMs: 30_000 }
      )
      snapshot()
      page = await CdpSession.connect(target.webSocketDebuggerUrl)
      const state = await until(
        'the screen renders (window.aios, the Activity Bar and the banner)',
        PAGE_STATE,
        // The band arrives one async step after the Activity Bar, so it is part of the wait (a missing band times out here).
        (v) => v?.ready === 'complete' && v.api === 'object' && v.activity > 0 && v.banner !== null,
        30_000
      )
      // Before anything gets focus: no OS-wide side effects from this profile. The ASCII-for-search helper switches the
      // Mac's input source (the owner may be typing Japanese elsewhere), and a reply in an unfocused window posts a desktop
      // notification. Both are settings of the disposable DB.
      await evaluate(PROFILE_QUIET)
      // The window has no OS focus (shown inactive); without this, focus / blur inside the page do not take effect.
      await page.send('Emulation.setFocusEmulationEnabled', { enabled: true })
      // The band of a non-default profile (item 192) proves this is the disposable profile, not the real one.
      if (state.banner === null || !state.banner.includes(userData)) {
        throw new Error(`the non-default profile banner is missing or shows a different path: ${JSON.stringify(state.banner)}`)
      }
      if (state.visibility !== 'visible') throw new Error(`the window is not visible (visibilityState=${state.visibility})`)
      const front = frontPid()
      if (front !== null && front !== frontBefore && lastSnapshot.some((row) => row.pid === front)) {
        notes.push('the smoke window took the foreground (AIOS_SHOW_INACTIVE had no effect)')
      }
      await breakIf('window')
      return `banner ${JSON.stringify(state.banner)}`
    },

    async reply() {
      const title = `smoke-${nonce}`
      const thread = await evaluate(`(async () => {
        const t = await window.aios.threads.create({ cwdUri: ${JSON.stringify(pathToFileURL(work).href)}, title: ${JSON.stringify(title)} })
        return { id: t.id, backend: t.backend ?? null }
      })()`)
      await waitFor(
        'the conversation row appears in the list and can be selected',
        async () => {
          const clicked = await evaluate(clickByText('.thread-row', title))
          if (!clicked) return { ok: false, seen: 'no row' }
          const ready = await evaluate(focusComposer)
          return ready ? { ok: true, value: true } : { ok: false, seen: 'no Composer' }
        },
        { timeoutMs: 15_000 }
      )
      const probe = replyProbe(nonce)
      await typeAndSend(probe.text)
      await until(`the reply "${probe.expected}" is rendered`, bodyHas(probe.expected), (v) => v === true, 25_000)
      snapshot()
      await breakIf('reply')
      return `thread ${thread.id}`
    },

    async viewer() {
      await typeAndSend(linkPrompt(notePath))
      await waitFor(
        'click the link in the reply',
        async () => ((await evaluate(clickLinkTo(notePath))) ? { ok: true, value: true } : { ok: false, seen: 'no link' }),
        { timeoutMs: 15_000 }
      )
      const frames = await until(
        'the aios.text iframe appears in the ViewerPane',
        viewerFrameState,
        (v) => Array.isArray(v) && v.some((src) => typeof src === 'string' && src.startsWith('aios-plugin://aios.text/')),
        15_000
      )
      // The file's contents must be drawn inside the plugin's own frame (a separate target, reached over its own session).
      await waitFor(
        `"${noteMarker}" is rendered inside the viewer`,
        async () => {
          const target = viewerTargetOf(await listTargets(port), 'aios.text')
          if (target === null) return { ok: false, seen: 'no viewer target' }
          const frame = await CdpSession.connect(target.webSocketDebuggerUrl)
          try {
            const has = await frame.evaluate(bodyHas(noteMarker))
            return has ? { ok: true, value: true } : { ok: false, seen: 'no body text' }
          } finally {
            frame.close()
          }
        },
        { timeoutMs: 15_000 }
      )
      snapshot()
      await breakIf('viewer')
      return `${frames.length} iframe(s)`
    },

    async settings() {
      const clicked = await evaluate(clickSettings)
      if (!clicked) throw new Error('the Activity Bar has no settings gear')
      const state = await until('the settings items are listed', settingsState, (v) => v?.items > 0, 10_000)
      await breakIf('settings')
      return `${state.items} item(s)`
    }
  }

  console.log(`smoke: temporary profile ${userData} / CDP 127.0.0.1:${port}`)
  setupTmp = null
  try {
    for (const step of SMOKE_STEPS) {
      const t0 = Date.now()
      try {
        const detail = await waitForStep(step, () => steps[step.id]())
        const ms = Date.now() - t0
        results.push({ id: step.id, title: step.title, ok: true, ms, detail })
        console.log(`  ok   ${step.id.padEnd(8)} ${step.title} (${ms} ms) ${detail ?? ''}`)
      } catch (err) {
        const ms = Date.now() - t0
        const message = err instanceof Error ? err.message : String(err)
        const shot = await screenshot(step.id)
        results.push({ id: step.id, title: step.title, ok: false, ms, error: message, screenshot: shot })
        console.log(`  FAIL ${step.id.padEnd(8)} ${step.title} (${ms} ms)\n       ${message}`)
        if (shot !== null) console.log(`       screenshot: ${shot}`)
        failed = true
        break
      }
    }
  } finally {
    globalThis.clearTimeout(hardStop)
    await cleanup()
  }

  // The run must not have reached outside its profile (the app's own log says what it did).
  const appLogs = join(runDir, 'app-logs')
  const effects = existsSync(appLogs)
    ? readdirSync(appLogs).flatMap((name) => sideEffectsIn(readFileSync(join(appLogs, name), 'utf8')))
    : []
  if (effects.length > 0) {
    failed = true
    results.push({ id: 'isolation', title: 'nothing outside the throwaway profile was touched', ok: false, error: effects })
    console.log('  FAIL isolation something outside the throwaway profile was touched:')
    for (const e of effects) console.log(`       ${e.event} — ${e.why} (${e.ts})`)
  } else if (!existsSync(appLogs)) {
    notes.push('there was no app log, so whether anything outside was touched was not checked')
  }

  const total = Date.now() - startedAt.getTime()
  const summary = { startedAt: startedAt.toISOString(), totalMs: total, ok: !failed, quit, results, notes }
  writeFileSync(join(runDir, 'result.json'), JSON.stringify(summary, null, 2) + '\n')
  for (const note of notes) console.log(`  note ${note}`)
  console.log(`smoke: ${failed ? 'failed' : 'all 4 steps passed'} (${(total / 1000).toFixed(1)} s) — ${runDir}`)
  process.exit(failed ? 1 : 0)
}

/** Bound one step by its own timeout (on top of the waits inside it). */
async function waitForStep(step, run) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = globalThis.setTimeout(() => reject(new WaitTimeout(`step ${step.id} exceeded its limit of ${step.timeoutMs} ms`)), step.timeoutMs)
  })
  try {
    return await Promise.race([run(), limit])
  } finally {
    globalThis.clearTimeout(timer)
  }
}

/** The disposable directory while the run is still being set up (nothing is spawned yet), so an exception can remove it. */
let setupTmp = null

main().catch((err) => {
  console.error(`smoke: stopped on an exception: ${err instanceof Error ? err.stack : String(err)}`)
  if (setupTmp !== null) rmSync(setupTmp, { recursive: true, force: true })
  process.exit(1)
})
