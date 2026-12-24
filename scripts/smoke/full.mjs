#!/usr/bin/env node
/**
 * `npm run smoke:full` (TODO 1381): the wider smoke test, run at the end of a wave (a few minutes at most). `npm run smoke`
 * (TODO 1307, four steps, about 4 seconds) stays as it is; this one starts the same way (the built app, a disposable profile, the
 * fake backend, CDP) and then runs every check in `full-points.mjs`, one after another.
 *
 *   node scripts/smoke/full.mjs [--keep] [--only <id>[,<id>…]] [--list]
 *
 *   --keep    leave the disposable directory under /tmp (for looking at it afterwards; it is printed)
 *   --only    run only these checks (a debugging aid; the isolation check at the end still runs)
 *   --list    print the checks (id, the TODO they came from) and stop
 *
 * Rules are those of `npm run smoke` (see `scripts/smoke/run.mjs`): a fresh `--user-data-dir` under /tmp, `HOME` untouched, the mock
 * keychain, the model never called, nothing outside this app's own pages is driven, the processes are stopped by pid / group, and
 * the run fails if the app's log shows a side effect outside the profile (`SIDE_EFFECT_EVENTS` in `lib.mjs`).
 * A failing check does not stop the others; each one has its own time limit and a screenshot on failure.
 *
 * Not part of `npm run check`: run it at the end of a wave, after `npm run build` (and `npm run smoke`).
 * Results go to `out/smoke/<time>-full/result.json` (the same shape as the quick smoke's) with the logs and screenshots.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import {
  FULL_RUN_SUFFIX,
  FULL_TOTAL_TIMEOUT_MS,
  POINT_TIMEOUT_MS,
  PointTimeout,
  abortedResult,
  duplicateIds,
  fullRunsToPrune,
  summarize,
  withLimit
} from './full-lib.mjs'
import { waitForLowLoad } from '../load-gate.mjs'
import { POINTS, stopBusyConversations } from './full-points.mjs'
import { ROOT, launch, preflight } from './harness.mjs'
import { quitProblem, runDirName, screenshotName, sideEffectsIn } from './lib.mjs'

const OUT_ROOT = join(ROOT, 'out', 'smoke')
/** How many `smoke:full` run directories to keep under `out/smoke/`. */
const KEEP_RUNS = 5

function parseArgs(argv) {
  const opts = { keep: false, only: null, list: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--keep') opts.keep = true
    else if (arg === '--list') opts.list = true
    else if (arg === '--only') opts.only = (argv[++i] ?? '').split(',').filter(Boolean)
    else {
      console.error(`smoke:full: unknown argument: ${arg}`)
      process.exit(2)
    }
  }
  if (opts.only !== null) {
    const unknown = opts.only.filter((id) => !POINTS.some((p) => p.id === id))
    if (unknown.length > 0) {
      console.error(`smoke:full: unknown check id: ${unknown.join(', ')}`)
      process.exit(2)
    }
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const dup = duplicateIds(POINTS)
  if (dup.length > 0) {
    console.error(`smoke:full: duplicate check ids: ${dup.join(', ')}`)
    process.exit(2)
  }
  if (opts.list) {
    for (const p of POINTS) console.log(`${p.id.padEnd(26)} ${p.ref}`)
    return
  }
  const problem = preflight()
  if (problem !== null) {
    console.error(`smoke:full: ${problem}`)
    process.exit(2)
  }
  if (!(await waitForLowLoad({ label: 'smoke:full' }))) process.exit(1)
  const selected = opts.only === null ? POINTS : POINTS.filter((p) => opts.only.includes(p.id))

  const startedAt = new Date()
  const runDir = join(OUT_ROOT, `${runDirName(startedAt)}${FULL_RUN_SUFFIX}`)
  mkdirSync(runDir, { recursive: true })
  if (existsSync(OUT_ROOT)) {
    for (const old of fullRunsToPrune(readdirSync(OUT_ROOT), KEEP_RUNS)) rmSync(join(OUT_ROOT, old), { recursive: true, force: true })
  }

  let app = null
  let failed = false
  let quit = null
  let cleaning = null
  const stop = async () => {
    cleaning ??= app === null ? Promise.resolve(null) : app.cleanup(runDir)
    return cleaning
  }
  const hardStop = globalThis.setTimeout(() => {
    console.error(`smoke:full: exceeded the overall limit of ${FULL_TOTAL_TIMEOUT_MS / 1000} s. Stopping.`)
    void stop().finally(() => process.exit(1))
  }, FULL_TOTAL_TIMEOUT_MS)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      console.error(`smoke:full: received ${signal}. Stopping.`)
      void stop().finally(() => process.exit(130))
    })
  }

  const results = []
  const notes = []
  try {
    app = await launch({ keep: opts.keep })
    const d = app.driver
    console.log(`smoke:full: temporary profile ${d.userData} / CDP 127.0.0.1:${d.port}`)
    for (const [index, point] of selected.entries()) {
      const t0 = Date.now()
      try {
        const detail = await withLimit(point.id, point.timeoutMs ?? POINT_TIMEOUT_MS, () => point.run(d))
        const ms = Date.now() - t0
        results.push({ id: point.id, title: point.title, ref: point.ref, ok: true, ms, detail: detail ?? null })
        console.log(`  ok   ${point.id.padEnd(26)} (${ms} ms) ${detail ?? ''}`)
      } catch (err) {
        const ms = Date.now() - t0
        const message = err instanceof Error ? err.message : String(err)
        let shot = null
        try {
          const data = await d.screenshot()
          if (data) {
            shot = join(runDir, screenshotName(point.id))
            writeFileSync(shot, Buffer.from(data, 'base64'))
          }
        } catch (shotErr) {
          notes.push(`screenshot of ${point.id} failed: ${shotErr instanceof Error ? shotErr.message : String(shotErr)}`)
        }
        results.push({ id: point.id, title: point.title, ref: point.ref, ok: false, ms, error: message, screenshot: shot })
        console.log(`  FAIL ${point.id.padEnd(26)} (${ms} ms)\n       ${message}`)
        if (shot !== null) console.log(`       screenshot: ${shot}`)
        failed = true
        if (err instanceof PointTimeout) {
          // The timed-out check is still running (it cannot be cancelled); another check on the same app would be hit by its late steps.
          const notRun = selected.slice(index + 1).map((p) => p.id)
          results.push(abortedResult(point.id, notRun))
          console.log(`  STOP ${abortedResult(point.id, notRun).error}`)
          break
        }
        await stopBusyConversations(d).catch((stopErr) => notes.push(`after ${point.id}: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`))
      }
    }
  } catch (err) {
    failed = true
    const message = err instanceof Error ? err.message : String(err)
    results.push({ id: 'launch', title: 'the app starts', ref: 'TODO 1307', ok: false, ms: 0, error: message })
    console.log(`  FAIL launch ${message}`)
  } finally {
    globalThis.clearTimeout(hardStop)
    quit = await stop()
    // After the cleanup, which adds its own notes.
    if (app !== null) notes.push(...app.driver.notes)
  }

  // A quit that had to be killed is a failure: it would hide a real one that never ends (TODO 1482).
  const quitTrouble = app === null ? null : quitProblem(quit)
  if (quitTrouble !== null) {
    failed = true
    results.push({ id: 'quit', title: 'the app quits by itself on SIGTERM and leaves no process behind', ref: 'TODO 1482', ok: false, ms: quit?.ms ?? 0, error: quitTrouble })
    console.log(`  FAIL quit     ${quitTrouble}`)
  } else if (quit !== null) console.log(`  ok   quit     the app quit by itself (${quit.ms} ms)`)

  // The run must not have reached outside its profile (the app's own log says what it did).
  const appLogs = join(runDir, 'app-logs')
  const effects = existsSync(appLogs) ? readdirSync(appLogs).flatMap((name) => sideEffectsIn(readFileSync(join(appLogs, name), 'utf8'))) : []
  if (effects.length > 0) {
    failed = true
    results.push({ id: 'isolation', title: 'nothing outside the throwaway profile was touched', ref: 'TODO 1307', ok: false, ms: 0, error: effects })
    console.log('  FAIL isolation something outside the throwaway profile was touched:')
    for (const e of effects) console.log(`       ${e.event} - ${e.why} (${e.ts})`)
  } else if (!existsSync(appLogs)) {
    notes.push('there was no app log, so whether anything outside was touched was not checked')
  }

  const total = Date.now() - startedAt.getTime()
  const summary = { startedAt: startedAt.toISOString(), totalMs: total, ok: !failed, quit, summary: summarize(results), results, notes }
  writeFileSync(join(runDir, 'result.json'), JSON.stringify(summary, null, 2) + '\n')
  for (const note of notes) console.log(`  note ${note}`)
  const s = summarize(results)
  console.log(`smoke:full: ${failed ? 'failed' : 'all passed'} - ${s.passed}/${s.total} checks (${(total / 1000).toFixed(1)} s) - ${runDir}`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => {
  console.error(`smoke:full: stopped on an exception: ${err instanceof Error ? err.stack : String(err)}`)
  process.exit(1)
})
