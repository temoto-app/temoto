#!/usr/bin/env node
/**
 * A stand-in for local CI (TODO 745, `npm run check`).
 *
 * There is no CI (`.github/workflows`), and at each merge typecheck / test / lint / build had been run by hand.
 * This puts them into one command: typecheck → lint → test → build.
 *
 * - **Duplicates inside build are removed**: `npm run build` also runs typecheck and `test:bundle` internally, so once typecheck has
 *   been run on its own first, only `npm run build:app` (the rest of `build`, without typecheck) is called. `test:bundle` (the vitest run
 *   of the files that use `out/`) is excluded from the `test` stage before the build (`BUNDLE_TESTS`). If the previous build's `out/`
 *   remains, it inspects the stale artifacts and fails (this was hit at the merge right after a version bump). It runs at the end of
 *   `build:app` against the new `out/`, so excluding it here loses no check.
 * - **If test fails, only the failed files are re-run once.** If they pass, they are reported as "flaky"; if they fail again, as "failed".
 *   This is so that a time-dependent test (712), which fails now and then, does not have to be judged each time as "really broken or not".
 *   Flaky cases are appended to `out/check/flaky.jsonl`, one line per case (material for 712).
 * - **If every test passed and the only error is vitest's `Timeout calling "onTaskUpdate"` unhandled error** (a load symptom, TODO 1365 item 16),
 *   the whole suite is run once more (`classifyUnhandledOnly`). A pass is recorded in `flaky.jsonl`; anything else is a failure as usual.
 * - When it finishes, it checks that no vitest process is left over (the pitfall of wave 34). This run waits for its own children to
 *   finish before going on, so it should leave nothing behind, but it also reports whether remnants of other runs exist.
 *
 * **It waits for a low machine load before it starts** (TODO 1499 item 23, `load-gate.mjs`), and does not start if the load stays high.
 *
 * **Only one check runs on this machine at a time** (TODO 1569 item 1, `check-lock.mjs`): a second one, from any checkout, waits for the first.
 *
 * **`npm run check:quick -- --since <commit>`** is the short form for the merges in the middle of a wave: the same stages, but only the tests the
 * change since that commit (uncommitted work included) can reach (`check-related.mjs`), with typecheck and lint side by side. It neither writes nor removes the
 * stamp of a full run, so publishing still needs `npm run check`.
 *
 * It stops at the stage that failed. (Running everything and summarizing at the end was not adopted: when typecheck fails, the time
 * would be wasted on running the heavy build too.)
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Buffer } from 'node:buffer'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireCheckLock, releaseOnExit } from './check-lock.mjs'
import { runsEverything, testsByImport, testsByText } from './check-related.mjs'
import { loadWaitAfterLock, waitForLowLoad } from './load-gate.mjs'
import { ownedProcesses, parsePs, survivors } from './smoke/lib.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT_DIR = join(ROOT, 'out', 'check')
const FLAKY_LOG = join(OUT_DIR, 'flaky.jsonl')
/**
 * TODO 1185: the mark for when everything passed (`{ commit, at }`). `npm run publish:public` checks whether HEAD has been checked.
 * It is written only when the working tree was clean at both the start and the end of the run and HEAD was the same, so a run that
 * includes uncommitted changes leaves no mark.
 */
const PASSED_STAMP = join(OUT_DIR, 'passed.json')
/** The tests that check the built artifacts in `out/` (`npm run test:bundle`). They run against the new `out/` in the build stage. */
const BUNDLE_TESTS = [
  'test/index-bundle.test.ts',
  'test/build-stamp-bundle.test.ts',
  'test/renderer-csp.test.ts',
  'test/local-provider-bundle.test.ts',
  'test/no-print-bundle.test.ts'
]
const EXCLUDE_BUNDLE = BUNDLE_TESTS.flatMap((f) => ['--exclude', f])

/** The stages running now. They are all async (`spawnSync` would hold back the signal handlers until the stage ends). */
const children = new Set()
let stopping = false

function start(cmd, args, options) {
  if (stopping) throw new Error('check: stopping')
  const child = spawn(cmd, args, options)
  children.add(child)
  child.on('close', () => children.delete(child))
  return child
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = start(cmd, args, { stdio: 'inherit', cwd: ROOT })
    child.on('error', reject)
    child.on('close', (status) => resolve(status ?? 1))
  })
}

function psRows() {
  return parsePs(spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' }).stdout ?? '')
}

function kill(rows, signal) {
  for (const { pid } of rows) {
    try {
      process.kill(pid, signal)
    } catch {
      // Already gone.
    }
  }
}

/** Ends the running stages with everything below them (a signal to `npm` / `npx` alone leaves the vitest workers running). */
async function stopChildren() {
  stopping = true
  const rows = psRows()
  const owned = [...children].flatMap((c) => ownedProcesses(rows, c.pid))
  kill(owned, 'SIGTERM')
  let left = owned
  for (let i = 0; i < 20 && left.length > 0; i++) {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 250))
    left = survivors(owned, psRows())
  }
  kill(left, 'SIGKILL')
}

function relPath(absPath) {
  return relative(ROOT, absPath)
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * TODO 761 (fix of 745): from the results of the re-run, separates "flaky" from "real failures". It is a pure function with no side effects
 * (no spawn, no file reads or writes), so `test/check-script.test.ts` checks it directly.
 *
 * It looks at the exit code of the re-run. If it is non-zero (a crash of vitest itself, etc.), only the files that the JSON explicitly marks
 * as "passed" are flaky, and every other file (either not listed, or listed as failed) is a "real failure". This keeps a real failure from
 * slipping through, by mistaking a file that is merely not listed for a flaky (= passed) one.
 *
 * @param {readonly string[]} failedFiles the names of the files that failed in the first run.
 * @param {{ testResults: readonly { name: string, status: string }[] } | null} retryReport the JSON report of the re-run (null if it cannot be read).
 * @param {number | null} retryExitCode the exit code of the re-run.
 * @returns {{ ok: boolean, flaky: string[], stillFailed: string[], reportMissing: boolean }}
 */
export function classifyRetry(failedFiles, retryReport, retryExitCode) {
  if (retryReport === null) {
    return { ok: false, flaky: [], stillFailed: [...failedFiles], reportMissing: true }
  }
  const passed = new Set(retryReport.testResults.filter((t) => t.status === 'passed').map((t) => t.name))
  const flaky = failedFiles.filter((f) => passed.has(f))
  const stillFailed = failedFiles.filter((f) => !passed.has(f))
  const ok = stillFailed.length === 0 && retryExitCode === 0
  return { ok, flaky, stillFailed, reportMissing: false }
}

// eslint-disable-next-line no-control-regex -- strips the ANSI color codes vitest writes
const ANSI = /\u001b\[[0-9;]*m/g

/**
 * TODO 1365 item 16: "every test passed, and the only failure is vitest's own `Timeout calling "onTaskUpdate"` unhandled error". Under a heavy
 * machine load (Spotlight indexing many worktrees) the worker's RPC to the main process times out after the tests are done, vitest prints
 * "Vitest caught N unhandled errors" and exits 1. Such a run is worth one rerun of the whole suite. A pure function (no spawn, no file I/O;
 * `test/check-script.test.ts` checks it).
 *
 * It is true only when ALL of these hold, so a real failure is never swallowed:
 *  - the JSON report is readable and no test file failed (and `numFailedTests` is not positive);
 *  - the output has "Vitest caught N unhandled error(s)" with N >= 1;
 *  - exactly N lines are `<Name>Error: Timeout calling "onTaskUpdate"` (so any other unhandled error, or one more than the timeouts, is not it).
 *
 * @param {{ testResults: readonly { name: string, status: string }[], numFailedTests?: number } | null} report
 * @param {string} output vitest's stderr text (ANSI colors are removed here)
 * @returns {{ retry: boolean, count: number }}
 */
export function classifyUnhandledOnly(report, output) {
  const none = { retry: false, count: 0 }
  if (report === null) return none
  if (report.testResults.some((t) => t.status === 'failed')) return none
  if (typeof report.numFailedTests === 'number' && report.numFailedTests > 0) return none
  const text = output.replace(ANSI, '')
  const caught = /Vitest caught (\d+) unhandled errors?/.exec(text)
  if (caught === null) return none
  const total = Number(caught[1])
  if (!(total >= 1)) return none
  const timeouts = text.split('\n').filter((line) => /^\s*(?:[A-Za-z]*Error:\s*)?(?:\[vitest-worker\]:\s*)?Timeout calling "onTaskUpdate"/.test(line)).length
  return timeouts === total ? { retry: true, count: total } : none
}

/**
 * Runs a child with stderr piped, forwards every stderr chunk to `sink` as it arrives (so a killed or stuck run still leaves the failure
 * details on screen) and also collects the text for the judgment. Async because `spawnSync` can only hand the text over at the end.
 * @param {string} cmd
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} options `stdio[2]` must be 'pipe'
 * @param {{ write: (chunk: string) => unknown }} [sink]
 * @returns {Promise<{ status: number | null, stderr: string }>}
 */
export function spawnTee(cmd, args, options, sink = process.stderr) {
  return new Promise((resolve, reject) => {
    const child = start(cmd, args, options)
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
      sink.write(chunk)
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stderr }))
  })
}

/**
 * TODO 1365 review: what to do after a failed run, as a pure function. The rerun of an unhandled-only run goes through the same path as the
 * first run (JSON report, rerun of only the failed files, flaky record), but only one whole-suite rerun is ever made: on the second attempt an
 * unhandled-only run fails.
 * @param {{ report: { testResults: readonly { name: string, status: string }[], numFailedTests?: number } | null, stderr: string, attempt: number }} input
 * @returns {{ action: 'fail' } | { action: 'rerun-failed', files: string[] } | { action: 'rerun-all', count: number }}
 */
export function nextAfterFirstRun({ report, stderr, attempt }) {
  if (report === null) return { action: 'fail' }
  const files = report.testResults.filter((t) => t.status === 'failed').map((t) => t.name)
  if (files.length > 0) return { action: 'rerun-failed', files }
  const unhandled = classifyUnhandledOnly(report, stderr)
  if (unhandled.retry && attempt === 1) return { action: 'rerun-all', count: unhandled.count }
  return { action: 'fail' }
}

/**
 * Runs the whole suite with vitest's json reporter. Failed files are rerun once on their own (flaky vs real failure). If every test passed and
 * the only error is vitest's `Timeout calling "onTaskUpdate"` (TODO 1365 item 16, a load symptom), the whole suite is run once more through
 * this same path (`attempt` 2); a pass is recorded as flaky, and a second unhandled-only run fails.
 * `files` narrows the run (check:quick); empty means every test.
 */
async function runTests(attempt = 1, files = []) {
  mkdirSync(OUT_DIR, { recursive: true })
  const jsonPath = join(OUT_DIR, 'test-result.json')
  if (existsSync(jsonPath)) rmSync(jsonPath)
  // stdout stays live; stderr is forwarded live and also collected (spawnTee).
  const first = await spawnTee(
    'npx',
    ['vitest', 'run', '--reporter=default', '--reporter=json', `--outputFile=${jsonPath}`, ...EXCLUDE_BUNDLE, ...files],
    { stdio: ['inherit', 'inherit', 'pipe'], cwd: ROOT }
  )
  if (first.status === 0) return 0

  const report = readJson(jsonPath)
  if (report === null) {
    console.error('check: could not read the test JSON report. Treating it as a failure without a rerun.')
    return first.status ?? 1
  }
  const next = nextAfterFirstRun({ report, stderr: first.stderr, attempt })
  if (next.action === 'fail') {
    // Every file passes in the JSON report, yet the exit code is non-zero (a problem in vitest itself, or the unhandled error came back).
    return first.status ?? 1
  }
  if (next.action === 'rerun-all') {
    console.log(
      `\ncheck: all tests passed, but vitest reported ${next.count} unhandled error(s), all \`Timeout calling "onTaskUpdate"\` (machine load). Rerunning the whole suite once.`
    )
    const code = await runTests(2, files)
    if (code === 0) {
      appendFileSync(FLAKY_LOG, `${JSON.stringify({ ts: new Date().toISOString(), kind: 'unhandled-onTaskUpdate', count: next.count })}\n`)
      console.log('check: recorded as flaky (the unhandled `Timeout calling "onTaskUpdate"` did not come back on the rerun)')
    }
    return code
  }
  const failedFiles = next.files

  console.log(
    `\ncheck: rerunning only the failed files (${failedFiles.length}): ${failedFiles.map(relPath).join(', ')}`
  )
  const retryJsonPath = join(OUT_DIR, 'test-retry.json')
  if (existsSync(retryJsonPath)) rmSync(retryJsonPath)
  const retryCode = await run('npx', ['vitest', 'run', '--reporter=default', '--reporter=json', `--outputFile=${retryJsonPath}`, ...failedFiles])
  const retryReport = readJson(retryJsonPath)
  const { ok, flaky, stillFailed, reportMissing } = classifyRetry(failedFiles, retryReport, retryCode)
  if (reportMissing) {
    console.error('check: could not read the rerun JSON report. Treating it as a failure.')
    return 1
  }
  for (const file of flaky) {
    appendFileSync(
      FLAKY_LOG,
      `${JSON.stringify({ ts: new Date().toISOString(), file: relPath(file) })}\n`
    )
    console.log(`check: recorded as flaky (passed on rerun): ${relPath(file)}`)
  }
  if (stillFailed.length > 0) {
    console.error(`check: still failing after the rerun (a real failure): ${stillFailed.map(relPath).join(', ')}`)
    return 1
  }
  if (!ok) {
    // Every file is passed, yet the re-run's exit code is non-zero (a problem in vitest itself). It fails on the safe side.
    console.error('check: the rerun exited non-zero (all passed in the JSON). Treating it as a failure.')
    return retryCode === 0 ? 1 : retryCode
  }
  return 0
}

/** Checks whether any vitest process is left over (the pitfall of wave 34). It does not fail if there are none; it only reports. */
function reportLeftoverVitest() {
  const res = spawnSync('pgrep', ['-f', 'vitest'], { encoding: 'utf8' })
  const pids = res.status === 0 ? res.stdout.trim().split('\n').filter((s) => s !== '') : []
  if (pids.length === 0) {
    console.log('check: no leftover vitest processes')
  } else {
    console.warn(`check: leftover vitest processes found (they may be unrelated to this run): ${pids.join(', ')}`)
  }
}

/** The HEAD commit, and whether the working tree is clean. Returns null if git is not usable. */
function treeState() {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
  if (head.status !== 0 || status.status !== 0) return null
  return { commit: head.stdout.trim(), clean: status.stdout.trim() === '' }
}

function git(args) {
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr.trim()}`)
  return res.stdout
}

/** The options, or a string with what is wrong. */
export function parseCheckArgs(argv) {
  if (argv.length === 0) return { quick: false, since: null }
  if (argv[0] !== '--quick') return `unknown argument: ${argv[0]}`
  if (argv.length !== 3 || argv[1] !== '--since' || argv[2] === '' || argv[2].startsWith('-')) {
    return 'usage: npm run check:quick -- --since <commit> (the commit before the merge; in a bundle, main)'
  }
  return { quick: true, since: argv[2] }
}

/** The tests for the change since `since`; an empty `files` with `all` true means every test. */
async function selectTests(since) {
  const base = git(['rev-parse', '--verify', `${since}^{commit}`]).trim()
  const names = [...git(['diff', '--name-only', '--no-renames', '-z', base]).split('\0'), ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')]
  const changed = [...new Set(names.filter((f) => f !== ''))]
  const everything = runsEverything(changed, git(['diff', '-U0', base, '--', 'package.json', 'package-lock.json']))
  if (everything !== null) return { all: true, files: [], why: everything }
  const picked = new Set([...(await testsByImport(ROOT, changed)), ...testsByText(ROOT, changed)])
  for (const file of BUNDLE_TESTS) picked.delete(file)
  return { all: false, files: [...picked].sort(), why: `${changed.length} changed file(s) since ${base.slice(0, 12)}` }
}

/** Runs a command with its output held back, so that two can run side by side; prints it when the command ends. */
function runHeld(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = start(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    child.stdout.on('data', (c) => chunks.push(c))
    child.stderr.on('data', (c) => chunks.push(c))
    child.on('error', reject)
    child.on('close', (status) => {
      process.stdout.write(Buffer.concat(chunks))
      resolve(status ?? 1)
    })
  })
}

async function runQuick(since) {
  await step('typecheck + lint', async () => {
    const codes = await Promise.all([runHeld('npm', ['run', 'typecheck']), runHeld('npm', ['run', 'lint'])])
    return codes.find((c) => c !== 0) ?? 0
  })
  let picked = { all: true, files: [], why: '' }
  await step('test (related)', async () => {
    picked = await selectTests(since)
    console.log(`check: ${picked.all ? 'every test' : `${picked.files.length} test file(s)`} - ${picked.why}`)
    return picked.all || picked.files.length > 0 ? runTests(1, picked.files) : 0
  })
  await step('build', () => run('npm', ['run', 'build:app']))
  console.log('\ncheck: quick check passed. It is not the full check: run `npm run check` at the end of the wave and before a release')
}

async function step(name, fn) {
  console.log(`\n=== check: ${name} ===`)
  const begin = Date.now()
  const code = await fn().catch((err) => {
    if (stopping) return 1
    throw err
  })
  const ms = Date.now() - begin
  // `stopChildren` ends the process once the children are gone; do not report the stage they were killed in as a failure.
  if (stopping) await new Promise(() => {})
  if (code !== 0) {
    console.error(`\ncheck: ${name} failed (${ms}ms, exit ${code})`)
    process.exit(code)
  }
  console.log(`check: ${name} passed (${ms}ms)`)
}

// TODO 761 (fix of 745): so that `classifyRetry` can be imported and checked from `test/check-script.test.ts`, the main body runs only
// when this file is run directly (importing it alone does not run it).
if (import.meta.url === `file://${process.argv[1]}`) {
  // Before anything is touched: a run that is refused leaves the stamp of the last one as it was.
  const opts = parseCheckArgs(process.argv.slice(2))
  if (typeof opts === 'string') {
    console.error(`check: ${opts}`)
    process.exit(2)
  }
  // The mark first, then the load: the check that has just ended still shows in the average. Both share one longest wait, with a floor for the load.
  const lock = await acquireCheckLock({ label: 'check', cwd: ROOT })
  if (lock === null) process.exit(1)
  releaseOnExit(lock, stopChildren)
  const waitMinutes = loadWaitAfterLock(lock.waitedMs)
  if (!(await waitForLowLoad({ label: 'check', env: { ...process.env, AIOS_LOAD_WAIT_MINUTES: String(waitMinutes) } }))) process.exit(1)
  if (opts.quick) {
    await runQuick(opts.since)
    reportLeftoverVitest()
    process.exit(0)
  }
  const before = treeState()
  rmSync(PASSED_STAMP, { force: true })
  await step('typecheck', () => run('npm', ['run', 'typecheck']))
  await step('lint', () => run('npm', ['run', 'lint']))
  await step('test', () => runTests())
  await step('build', () => run('npm', ['run', 'build:app']))

  console.log('\ncheck: typecheck / lint / test / build all passed')
  const after = treeState()
  if (before !== null && after !== null && before.clean && after.clean && before.commit === after.commit) {
    mkdirSync(OUT_DIR, { recursive: true })
    writeFileSync(PASSED_STAMP, JSON.stringify({ commit: after.commit, at: new Date().toISOString() }) + '\n')
    console.log(`check: ${after.commit.slice(0, 12)} recorded as checked in ${relPath(PASSED_STAMP)}`)
  } else {
    console.log('check: there were uncommitted changes (or HEAD changed), so the checked stamp is not written')
  }
  reportLeftoverVitest()
}
