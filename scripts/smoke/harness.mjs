/**
 * The launch harness of `npm run smoke:full` (TODO 1381): starts the built app once (or again, for a restart) with a disposable
 * profile and the fake backend, hands a driver object to the checks, and stops everything the run started.
 *
 * It follows the same rules as `run.mjs` (`npm run smoke`, TODO 1307) and reuses the pure helpers in `lib.mjs` and the CDP client
 * in `cdp.mjs`: a fresh `mktemp -d` under /tmp as `--user-data-dir`, `HOME` untouched, `--use-mock-keychain`, the model never
 * called (the CLI is the fake backend first on `PATH`), no OS-wide input (every action is CDP inside this app's own pages), and
 * the processes are stopped by pid / process group, never by name. `run.mjs` itself is left as it is (the four-step smoke stays
 * the quick one); this file is the same launch in a reusable form.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { CdpSession, listTargets } from './cdp.mjs'
import {
  QUIT_GRACE_MS,
  QUIT_LEFTOVER_MS,
  QUIT_QUESTION_MS,
  WaitAbort,
  appDirProblem,
  devToolsPortOf,
  electronArgs,
  missingBuildFiles,
  ownedProcesses,
  pageTargetOf,
  parsePs,
  quitProblem,
  quitQuestionIn,
  selfForcedQuitIn,
  smokeEnv,
  socketPathFits,
  survivors,
  viewerTargetOf,
  waitFor
} from './lib.mjs'

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const FAKE_BIN_SRC = join(ROOT, 'spikes', '27-fake-backend', 'bin')
const FIXTURES = join(ROOT, 'test', 'fixtures')

function psRows() {
  const res = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' })
  return parsePs(res.stdout ?? '')
}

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
  // The app's `PATH` holds only this directory and the OS's (see `smokeEnv`); the fake CLI is a node script.
  symlinkSync(process.execPath, join(binDir, 'node'))
  // A net under the app's own seam (`src/main/smoke-seams.ts`): if an editor is ever started for real, it is one of these, which only
  // note it. Without them a missing `code` would make the app fall back to `open -a` and start the installed editor.
  for (const name of ['code', 'cursor', 'zed']) {
    writeFileSync(join(binDir, name), `#!/bin/sh\necho "${name} $*" >> "$(dirname "$0")/../stray-editor.log"\n`)
    chmodSync(join(binDir, name), 0o755)
  }
}

/** The checks that run before the app is started. Returns an error message, or null when the build and Electron are there. */
export function preflight() {
  if (process.platform !== 'darwin') return 'runs on macOS only (it relies on --use-mock-keychain and lsappinfo)'
  const appProblem = appDirProblem(ROOT, existsSync)
  if (appProblem !== null) return appProblem
  // TODO 1378 (review): the relay is built by its own script, not electron-vite; (re)build it when missing or older than its source, so a
  // smoke run after `npm run dev` or a relay change exercises the current relay. A failure (no C compiler) is reported as missing below.
  const relayBuild = join(ROOT, 'tools', 'mcp-gateway', 'build.sh')
  if (existsSync(relayBuild)) spawnSync('sh', [relayBuild, '--if-stale'], { cwd: ROOT, stdio: 'inherit' })
  const missing = missingBuildFiles((rel) => existsSync(join(ROOT, rel)))
  if (missing.length > 0) return `build output not found (${missing.join(', ')}). Run npm run build first.`
  return null
}

const PROFILE_QUIET = `(async () => {
  await window.aios.input.setAsciiForSearch(false)
  await window.aios.notifications.setEnabled(false)
  return true
})()`

const composerFocus = `(() => {
  const ta = document.querySelector('textarea.composer-input')
  if (!ta || ta.disabled) return false
  ta.focus()
  return document.activeElement === ta
})()`

const composerText = `(() => document.querySelector('textarea.composer-input')?.value ?? null)()`

/**
 * Copy what a run left behind into `runDir`, then remove its temporary directory (unless `keep`). Without `runDir` (an ad-hoc
 * caller of `cleanup()`, TODO 1572-11) nothing is copied and the directory is still removed; it is removed even when a copy fails.
 * @param {{ tmp: string, runDir?: string, keep?: boolean, files?: [string, string][], logs?: string }} options
 */
export function disposeRunDirectory({ tmp, runDir, keep = false, files = [], logs }) {
  try {
    if (runDir === undefined) return
    for (const [from, name] of files) {
      if (existsSync(from)) copyFileSync(from, join(runDir, name))
    }
    if (logs !== undefined && existsSync(logs)) cpSync(logs, join(runDir, 'app-logs'), { recursive: true })
  } finally {
    if (!keep) rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * Start the app and return the driver. `cleanup()` stops everything (and removes the disposable directory unless `keep`).
 * The driver is the only thing a check sees: it never touches the child process or the temporary paths directly.
 */
export async function launch({ keep = false } = {}) {
  const require = createRequire(import.meta.url)
  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) throw new Error('Electron is missing (fetch it with node node_modules/electron/install.js)')

  // A short path directly under /tmp (os.tmpdir() is under /var/folders and too long for the gateway socket).
  const tmp = mkdtempSync('/tmp/aios-smoke-')
  const userData = join(tmp, 'ud')
  const work = join(tmp, 'work')
  const fakeBin = join(tmp, 'bin')
  const fakeLog = join(tmp, 'fake.log')
  mkdirSync(userData)
  mkdirSync(work)
  installFakeBackend(fakeBin)
  if (!socketPathFits(userData)) {
    rmSync(tmp, { recursive: true, force: true })
    throw new Error(`userData path is too long: ${userData}`)
  }
  const stdoutPath = join(tmp, 'electron.stdout.log')
  const stderrPath = join(tmp, 'electron.stderr.log')
  const outFd = openSync(stdoutPath, 'a')
  const errFd = openSync(stderrPath, 'a')

  const notes = []
  let child = null
  let port = 0
  let page = null
  let mainWsUrl = null
  let cleaned = false
  let quitting = false
  let lastSnapshot = []
  let banner = null

  const snapshot = () => {
    if (child?.pid === undefined) return
    const owned = ownedProcesses(psRows(), child.pid)
    if (owned.length > 0) lastSnapshot = owned
  }

  async function stopChild() {
    if (child?.pid === undefined) return null
    snapshot()
    const known = lastSnapshot
    const exited = () => child.exitCode !== null || child.signalCode !== null
    let quit = null
    if (!exited()) {
      const t0 = Date.now()
      try {
        process.kill(child.pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
      const question = () => quitQuestionIn(readAppLog().filter((row) => Date.parse(row.ts) >= t0))
      while (!exited() && Date.now() < t0 + QUIT_GRACE_MS) {
        if (Date.now() >= t0 + QUIT_QUESTION_MS && question() !== null) break
        await delay(100)
      }
      const forced = !exited()
      quit = { ms: Date.now() - t0, forced, waitingFor: forced ? question() : null, code: child.exitCode, signal: child.signalCode, selfForced: false, left: [] }
      if (!forced) {
        // Its log file is closed by then, so this line is only on the standard streams.
        quit.selfForced = [stdoutPath, stderrPath].some((path) => selfForcedQuitIn(readFileSync(path, 'utf8'), t0))
        // Looked at before the group is killed below, which would hide a helper the app did not stop.
        const left = () => survivors(known, psRows()).filter((row) => row.pid !== child.pid)
        const until = Date.now() + QUIT_LEFTOVER_MS
        while (left().length > 0 && Date.now() < until) await delay(100)
        quit.left = left().map((row) => `${row.pid} ${row.command.slice(0, 160)}`)
      }
    }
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
    return quit
  }

  /** The JSON rows of the app's own log files (`<userData>/logs/`), oldest first. */
  function readAppLog() {
    const dir = join(userData, 'logs')
    if (!existsSync(dir)) return []
    const rows = []
    for (const name of readdirSync(dir).sort()) {
      for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
        if (!line.startsWith('{')) continue
        try {
          rows.push(JSON.parse(line))
        } catch {
          // Not a JSON line.
        }
      }
    }
    return rows
  }

  /** Spawn the app on a new DevTools port and connect to its main window page. */
  async function start() {
    port = await freePort()
    quitting = false
    child = spawn(electronBin, electronArgs({ appDir: ROOT, userDataDir: userData, port }), {
      cwd: ROOT,
      env: smokeEnv(process.env, { fakeBinDir: fakeBin, fixturesDir: FIXTURES, fakeLog, indexRoot: work }),
      stdio: ['ignore', outFd, errFd],
      // A process group of its own, so the cleanup can stop exactly this app and its helpers.
      detached: true
    })
    const mine = child
    mine.on('exit', (code, signal) => {
      if (!cleaned && !quitting && child === mine) notes.push(`the app exited midway (code=${code}, signal=${signal})`)
    })
    await waitFor(
      'DevToolsActivePort',
      async () => {
        if (mine.exitCode !== null || mine.signalCode !== null) throw new WaitAbort('the app exited right after launch (see electron.stderr.log)')
        const file = join(userData, 'DevToolsActivePort')
        if (!existsSync(file)) return { ok: false, seen: 'not yet' }
        const got = devToolsPortOf(readFileSync(file, 'utf8'))
        if (got !== port) return { ok: false, seen: `stale or different port: ${got}` }
        return { ok: true, value: got }
      },
      { timeoutMs: 30_000 }
    )
    await connectPage()
    snapshot()
    const state = await waitFor(
      'the screen renders (window.aios, the Activity Bar and the profile banner)',
      async () => {
        const v = await page.evaluate(`(() => ({
          ready: document.readyState,
          api: typeof window.aios,
          activity: document.querySelectorAll('.activity-item').length,
          banner: document.querySelector('.instance-banner')?.textContent ?? null
        }))()`)
        return v?.ready === 'complete' && v.api === 'object' && v.activity > 0 && v.banner !== null ? { ok: true, value: v } : { ok: false, seen: v }
      },
      { timeoutMs: 30_000 }
    )
    // Before anything gets focus: no OS-wide side effects from this profile (the input source helper and notifications).
    await page.evaluate(PROFILE_QUIET)
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    banner = state.banner
    if (!state.banner.includes(userData)) throw new Error(`the non-default profile banner shows a different path: ${JSON.stringify(state.banner)}`)
  }

  async function attachWindow(target) {
    const session = await CdpSession.connect(target.webSocketDebuggerUrl)
    const evalIn = (expr) => session.evaluate(expr)
    await waitFor('the window renderer is ready', async () => {
      try {
        const ok = await evalIn(`(() => typeof window.aios === 'object' && document.querySelectorAll('.activity-item').length > 0)()`)
        return ok ? { ok: true, value: true } : { ok: false, seen: 'not ready' }
      } catch (err) {
        return { ok: false, seen: String(err) }
      }
    }, { timeoutMs: 20_000 })
    return {
      evaluate: evalIn,
      send: (method, params, opts) => session.send(method, params, opts),
      until: (what, expr, check, timeoutMs = 15_000) =>
        waitFor(what, async () => { const value = await evalIn(expr); return check(value) ? { ok: true, value } : { ok: false, seen: value } }, { timeoutMs }),
      close: () => session.close(),
      /** Close this window (the smoke menu's Close goes to the newest window, which is expected to be this one) and wait until its page is gone. */
      async closeWindow() {
        // `window.close()` in this page closes this BrowserWindow only (the menu's Close would go to whichever window it picks).
        await evalIn('(() => { setTimeout(() => window.close(), 0); return true })()')
        await waitFor('the window is gone', async () => {
          const alive = (await listTargets(port)).some((t) => t.id === target.id)
          return alive ? { ok: false, seen: 'still open' } : { ok: true, value: true }
        }, { timeoutMs: 10_000 })
        session.close()
      }
    }
  }

  async function connectPage() {
    page?.close()
    const target = await waitFor(
      'the main window page target',
      async () => {
        const found = pageTargetOf(await listTargets(port))
        return found ? { ok: true, value: found } : { ok: false, seen: 'no page' }
      },
      { timeoutMs: 30_000 }
    )
    page = await CdpSession.connect(target.webSocketDebuggerUrl)
    mainWsUrl = target.webSocketDebuggerUrl
    return target
  }

  const evaluate = (expr) => page.evaluate(expr)
  const until = (what, expr, check, timeoutMs = 15_000) =>
    waitFor(
      what,
      async () => {
        const value = await evaluate(expr)
        return check(value) ? { ok: true, value } : { ok: false, seen: value }
      },
      { timeoutMs }
    )

  const driver = {
    userData,
    work,
    /** The run's temporary directory: the fake backend's log and its marker files (`authfail.done`, `loggedout`) sit here. */
    tmpDir: tmp,
    get port() {
      return port
    },
    notes,
    /** The text of the non-default profile band (it names this run's userData). */
    get banner() {
      return banner
    },
    /** Whether `pid` belongs to the processes this run started (the last snapshot). */
    ownsPid: (pid) => lastSnapshot.some((row) => row.pid === pid),
    /** Press a menu accelerator the app's menu owns (only `closeTabOrWindow` is allowed by `src/main/smoke-menu.ts`). */
    menuCommand(name) {
      writeFileSync(join(userData, 'smoke-menu-command'), name)
    },
    /**
     * Open a second window (File > New Window, through `src/main/smoke-menu.ts`) and return a small handle on its page:
     * `evaluate(expr)`, `until(what, expr, check, timeoutMs)` and `close()` (drops only the connection; the window stays until the app quits).
     * Menu commands the smoke menu sends go to the **newest** window (none is focused), so they act on this one.
     */
    async openSecondWindow() {
      const before = new Set((await listTargets(port)).filter((t) => pageTargetOf([t]) !== null).map((t) => t.id))
      writeFileSync(join(userData, 'smoke-menu-command'), 'newWindow')
      const target = await waitFor(
        'the second window page target',
        async () => {
          const found = (await listTargets(port)).find((t) => pageTargetOf([t]) !== null && !before.has(t.id))
          return found ? { ok: true, value: found } : { ok: false, seen: 'no second page' }
        },
        { timeoutMs: 20_000 }
      )
      return attachWindow(target)
    },
    /**
     * After a `restart()` that restored several windows: handles on every window page except the one the driver itself is on
     * (`evaluate` / `until` / `close` / `closeWindow` as for `openSecondWindow`). Which window is "main" is not defined, so a check
     * should tell windows apart by what they show.
     */
    async otherWindows() {
      const targets = (await listTargets(port)).filter((t) => pageTargetOf([t]) !== null && t.webSocketDebuggerUrl !== mainWsUrl)
      return Promise.all(targets.map((t) => attachWindow(t)))
    },
    /** Take a snapshot of the processes this run owns (for the cleanup, which kills by pid, never by name). */
    snapshot,
    /** The page-side `Runtime.evaluate`. Expressions are IIFEs (top-level `const` is kept between calls). */
    evaluate,
    until,
    send: (method, params, opts) => page.send(method, params, opts),
    async screenshot() {
      return page === null ? null : page.screenshot()
    },
    /** A function that returns the DOM text of the whole page. */
    bodyHas: (text) => evaluate(`(() => document.body.innerText.includes(${JSON.stringify(text)}))()`),
    /** Click the first element matching `selector` whose text includes one of `texts`. Returns whether something was clicked. */
    clickByText: (selector, texts) =>
      evaluate(`(() => {
        const wanted = ${JSON.stringify([].concat(texts))}
        const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => wanted.some((t) => e.textContent.includes(t)))
        if (!el) return false
        el.click()
        return true
      })()`),
    /** Select the row whose title includes `title` and wait for the Composer. */
    async selectThread(title) {
      await waitFor(
        `the row "${title}" is selectable and the Composer appears`,
        async () => {
          const clicked = await driver.clickByText('.thread-row', title)
          if (!clicked) return { ok: false, seen: 'no row' }
          return (await evaluate(composerFocus)) ? { ok: true, value: true } : { ok: false, seen: 'no Composer' }
        },
        { timeoutMs: 15_000 }
      )
    },
    /**
     * Create a conversation (in the work folder by default; `{ scratch: true }` for one without a folder), select its row and wait
     * for the Composer. Returns the id.
     */
    async newThread(title, { scratch = false } = {}) {
      const input = scratch ? `{ scratch: true, title: ${JSON.stringify(title)} }` : `{ cwdUri: ${JSON.stringify(`file://${work}`)}, title: ${JSON.stringify(title)} }`
      const created = await evaluate(`(async () => (await window.aios.threads.create(${input})).id)()`)
      await driver.selectThread(title)
      return created
    },
    /** Type into the focused Composer and press Enter (CDP key events inside this page only). */
    async typeAndSend(text) {
      await until('the Composer gets focus', composerFocus, (v) => v === true, 10_000)
      await page.send('Input.insertText', { text })
      await until('text goes into the Composer', composerText, (v) => v === text, 5000)
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
      await page.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', ...key })
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    },
    /** Run `fn(frameSession)` in the plugin viewer iframe of `pluginId` (a separate CDP target). */
    async inViewer(pluginId, expr) {
      const target = viewerTargetOf(await listTargets(port), pluginId)
      if (target === null) return { ok: false, seen: 'no viewer target' }
      const frame = await CdpSession.connect(target.webSocketDebuggerUrl)
      try {
        return { ok: true, value: await frame.evaluate(expr) }
      } catch (err) {
        return { ok: false, seen: err instanceof Error ? err.message : String(err) }
      } finally {
        frame.close()
      }
    },
    /** Wait until `check(value)` holds for `expr` evaluated inside the viewer iframe of `pluginId`. */
    untilViewer(what, pluginId, expr, check, timeoutMs = 15_000) {
      return waitFor(
        what,
        async () => {
          const r = await driver.inViewer(pluginId, expr)
          if (!r.ok) return r
          return check(r.value) ? { ok: true, value: r.value } : { ok: false, seen: r.value }
        },
        { timeoutMs }
      )
    },
    /** Run `expr` as if the person had just acted (`userGesture`) in the Web view page whose URL starts with `prefix`. */
    async inWebPage(prefix, expr) {
      const target = (await listTargets(port)).find((t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(prefix))
      if (target === undefined) return { ok: false, seen: 'no web page target' }
      const frame = await CdpSession.connect(target.webSocketDebuggerUrl)
      try {
        const res = await frame.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true })
        return res.exceptionDetails ? { ok: false, seen: res.exceptionDetails.text } : { ok: true, value: res.result?.value }
      } finally {
        frame.close()
      }
    },
    /** Crash the renderer of the Web view page whose URL starts with `prefix` (a fresh session: nothing can answer on it afterwards). */
    async crashWebPage(prefix) {
      const target = (await listTargets(port)).find((t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(prefix))
      if (target === undefined) return false
      const frame = await CdpSession.connect(target.webSocketDebuggerUrl)
      await frame.send('Page.crash', {}, { timeoutMs: 3_000 }).catch(() => undefined)
      frame.close()
      return true
    },
    /** The JSON rows of the app's own log files (`<userData>/logs/`), oldest first. */
    appLog: readAppLog,
    /**
     * Quit the app (SIGTERM, as a normal quit) and start it again on the same userData. The page is reconnected. Throws (after the new start, so the
     * later checks have an app) when the quit was not a clean one: what comes back after a kill says nothing about a quit.
     */
    async restart() {
      quitting = true
      page?.close()
      page = null
      const problem = quitProblem(await stopChild())
      await start()
      if (problem !== null) throw new Error(`the quit before the restart: ${problem}`)
    },
    /** Reconnect to the main window page (after a renderer crash the page target is a new one). */
    reconnect: connectPage,
    isChildAlive: () => child !== null && child.exitCode === null && child.signalCode === null
  }

  /** Stop the app and copy the logs next to the results. Safe to call twice. */
  async function cleanup(runDir) {
    if (cleaned) return null
    cleaned = true
    page?.close()
    const quit = await stopChild()
    closeSync(outFd)
    closeSync(errFd)
    const stray = psRows().filter((row) => row.command.includes(tmp))
    if (stray.length > 0) notes.push(`processes still referencing the temporary directory: ${stray.map((r) => r.pid).join(', ')}`)
    disposeRunDirectory({
      tmp,
      runDir,
      keep,
      files: [
        [stdoutPath, 'electron.stdout.log'],
        [stderrPath, 'electron.stderr.log'],
        [fakeLog, 'fake-backend.log']
      ],
      logs: join(userData, 'logs')
    })
    if (keep) notes.push(`--keep: ${tmp} kept`)
    return quit
  }

  try {
    await start()
  } catch (err) {
    // Nothing owns the cleanup yet: stop what was started and remove the directory before the error goes up.
    await stopChild()
    cleaned = true
    if (!keep) rmSync(tmp, { recursive: true, force: true })
    throw err
  }
  return { driver, cleanup }
}
