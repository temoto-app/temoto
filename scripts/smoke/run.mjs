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
 * The launch, the CDP driving helpers and the cleanup are in `harness.mjs` (shared with `npm run smoke:full`, TODO 1381); the
 * four steps and the report are here. Safety (the same rules as proxy verification, `docs/notes/parallel-work-and-verification.md`):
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
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { ROOT, launch, preflight } from './harness.mjs'
import {
  SMOKE_STEPS,
  TOTAL_TIMEOUT_MS,
  WaitTimeout,
  linkPrompt,
  quitProblem,
  replyProbe,
  runDirName,
  runsToPrune,
  screenshotName,
  sideEffectsIn,
  waitFor
} from './lib.mjs'

const OUT_ROOT = join(ROOT, 'out', 'smoke')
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

/** The pid of the frontmost app (read-only `lsappinfo`), or null. Used only to report whether the smoke window took the front. */
function frontPid() {
  const front = spawnSync('lsappinfo', ['front'], { encoding: 'utf8' }).stdout?.trim()
  if (!front) return null
  const info = spawnSync('lsappinfo', ['info', '-only', 'pid', front], { encoding: 'utf8' }).stdout ?? ''
  const m = /"pid"\s*=\s*(\d+)/.exec(info)
  return m ? Number(m[1]) : null
}

// ---- The page-side expressions (always IIFEs: Runtime.evaluate keeps top-level `const` between calls) ----

const bodyHas = (text) => `(() => document.body.innerText.includes(${JSON.stringify(text)}))()`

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
  const problem = preflight()
  if (problem !== null) {
    console.error(`smoke: ${problem}`)
    process.exit(2)
  }

  const startedAt = new Date()
  const runDir = join(OUT_ROOT, runDirName(startedAt))
  mkdirSync(runDir, { recursive: true })
  if (existsSync(OUT_ROOT)) {
    for (const old of runsToPrune(readdirSync(OUT_ROOT), KEEP_RUNS)) rmSync(join(OUT_ROOT, old), { recursive: true, force: true })
  }

  const nonce = Math.random().toString(36).slice(2, 10)
  const frontBefore = frontPid()
  const results = []
  let app = null
  let d = null
  let failed = false
  let quit = null
  let cleaning = null
  const stop = () => {
    cleaning ??= app === null ? Promise.resolve(null) : app.cleanup(runDir)
    return cleaning
  }

  const hardStop = globalThis.setTimeout(() => {
    console.error(`smoke: exceeded the overall limit of ${TOTAL_TIMEOUT_MS / 1000} s. Stopping.`)
    failed = true
    void stop().finally(() => process.exit(1))
  }, TOTAL_TIMEOUT_MS)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      console.error(`smoke: received ${signal}. Stopping.`)
      void stop().finally(() => process.exit(130))
    })
  }

  async function screenshot(stepId) {
    if (d === null) return null
    try {
      const data = await d.screenshot()
      if (!data) return null
      const file = join(runDir, screenshotName(stepId))
      writeFileSync(file, Buffer.from(data, 'base64'))
      return file
    } catch (err) {
      d.notes.push(`screenshot failed: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /** With `--break <step>` the step waits for something that never exists (a quick, deliberate failure). */
  const breakIf = async (stepId) => {
    if (opts.breakStep === stepId) await d.until(`--break ${stepId}`, bodyHas(`never-${nonce}-never`), (v) => v === true, 3000)
  }

  const steps = {
    async window() {
      app = await launch({ keep: opts.keep })
      d = app.driver
      console.log(`smoke: temporary profile ${d.userData} / CDP 127.0.0.1:${d.port}`)
      const visibility = await d.evaluate(`document.visibilityState`)
      if (visibility !== 'visible') throw new Error(`the window is not visible (visibilityState=${visibility})`)
      const front = frontPid()
      if (front !== null && front !== frontBefore && d.ownsPid(front)) {
        d.notes.push('the smoke window took the foreground (AIOS_SHOW_INACTIVE had no effect)')
      }
      await breakIf('window')
      return `banner ${JSON.stringify(d.banner)}`
    },

    async reply() {
      const thread = await d.newThread(`smoke-${nonce}`)
      const probe = replyProbe(nonce)
      await d.typeAndSend(probe.text)
      await d.until(`the reply "${probe.expected}" is rendered`, bodyHas(probe.expected), (v) => v === true, 25_000)
      d.snapshot()
      await breakIf('reply')
      return `thread ${thread}`
    },

    async viewer() {
      const noteMarker = `smoke-note-${nonce}`
      const notePath = join(d.work, `smoke-note-${nonce}.txt`)
      writeFileSync(notePath, `${noteMarker}\nThe smoke test opened this file in the viewer.\n`)
      await d.typeAndSend(linkPrompt(notePath))
      await waitFor(
        'click the link in the reply',
        async () => ((await d.evaluate(clickLinkTo(notePath))) ? { ok: true, value: true } : { ok: false, seen: 'no link' }),
        { timeoutMs: 15_000 }
      )
      const frames = await d.until(
        'the aios.text iframe appears in the ViewerPane',
        viewerFrameState,
        (v) => Array.isArray(v) && v.some((src) => typeof src === 'string' && src.startsWith('aios-plugin://aios.text/')),
        15_000
      )
      // The file's contents must be drawn inside the plugin's own frame (a separate target, reached over its own session).
      await d.untilViewer(`"${noteMarker}" is rendered inside the viewer`, 'aios.text', bodyHas(noteMarker), (v) => v === true)
      d.snapshot()
      await breakIf('viewer')
      return `${frames.length} iframe(s)`
    },

    async settings() {
      const clicked = await d.evaluate(clickSettings)
      if (!clicked) throw new Error('the Activity Bar has no settings gear')
      const state = await d.until('the settings items are listed', settingsState, (v) => v?.items > 0, 10_000)
      await breakIf('settings')
      return `${state.items} item(s)`
    }
  }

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
    quit = await stop()
  }
  const notes = d === null ? [] : d.notes

  // A quit that had to be killed is a failure: it would hide a real one that never ends (TODO 1482).
  const quitTrouble = app === null ? null : quitProblem(quit)
  if (quitTrouble !== null) {
    failed = true
    results.push({ id: 'quit', title: 'the app quits by itself on SIGTERM and leaves no process behind', ok: false, ms: quit?.ms ?? 0, error: quitTrouble })
    console.log(`  FAIL quit     ${quitTrouble}`)
  } else if (quit !== null) console.log(`  ok   quit     the app quit by itself (${quit.ms} ms)`)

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

main().catch((err) => {
  console.error(`smoke: stopped on an exception: ${err instanceof Error ? err.stack : String(err)}`)
  process.exit(1)
})
