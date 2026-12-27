#!/usr/bin/env node
/**
 * `npm run smoke:nightly`: `npm run smoke:full` on the last commit of main, once a night, away from the working tree.
 *
 *   --now         run it now
 *   --install     register the LaunchAgent (every night at NIGHTLY_TIME); --uninstall removes it
 *   --status      print the last result
 *   --scheduled   what launchd passes: skipped outside the night
 *
 * It works in its own checkout next to the repository (`<repo>-nightly`, a detached worktree that shares `node_modules`), so neither the
 * files nor the `out/` of a wave in progress are touched. The result goes to `out/check/nightly-smoke.json` of the main checkout, where
 * `scripts/release.mjs` reads it and stops after a failure. The model is never called.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NIGHTLY_LABEL, NIGHTLY_RESULT, NIGHTLY_TIME, idsToRerun, inNightWindow, launchAgentPlist } from './nightly-lib.mjs'

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.trim()}`)
  return res.stdout.trim()
}

const HERE = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
/** The main checkout, also when this is started from a worktree. */
const MAIN = dirname(git(HERE, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
const TREE = `${MAIN}-nightly`
const RESULT = join(MAIN, NIGHTLY_RESULT)
const LOG = join(MAIN, 'out', 'check', 'nightly-smoke.log')
const PLIST = join(homedir(), 'Library', 'LaunchAgents', `${NIGHTLY_LABEL}.plist`)

/** Bring the nightly checkout to `commit`. Tracked changes in it are somebody's work: stop instead of discarding them. */
function prepareTree(commit) {
  if (!existsSync(TREE)) git(MAIN, ['worktree', 'add', '--detach', TREE, commit])
  else {
    if (git(TREE, ['status', '--porcelain', '--untracked-files=no']) !== '') throw new Error(`${TREE} has uncommitted changes; not touching them`)
    git(TREE, ['checkout', '--detach', commit])
  }
  const modules = join(TREE, 'node_modules')
  if (!existsSync(modules)) symlinkSync(realpathSync(join(MAIN, 'node_modules')), modules)
}

function npmRun(args) {
  return spawnSync('npm', ['run', ...args], { cwd: TREE, stdio: 'inherit' }).status ?? 1
}

/** Run smoke:full in the nightly checkout; returns its result.json (null when it wrote none). */
function smokeFull(only) {
  const out = join(TREE, 'out', 'smoke')
  const before = new Set(existsSync(out) ? readdirSync(out) : [])
  const status = npmRun(['smoke:full', ...(only === null ? [] : ['--', '--only', only.join(',')])])
  const made = (existsSync(out) ? readdirSync(out) : []).filter((d) => !before.has(d) && d.endsWith('-full')).sort().at(-1)
  const file = made === undefined ? null : join(out, made, 'result.json')
  if (file === null || !existsSync(file)) return { status, report: null, dir: null }
  return { status, report: JSON.parse(readFileSync(file, 'utf8')), dir: join(out, made) }
}

function save(result) {
  mkdirSync(dirname(RESULT), { recursive: true })
  writeFileSync(`${RESULT}.tmp`, JSON.stringify(result, null, 2) + '\n')
  renameSync(`${RESULT}.tmp`, RESULT)
}

function notify(text) {
  // The text goes in as an argument, not as script source.
  spawnSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "smoke:nightly"', '-e', 'end run', text])
}

function runOnce() {
  const commit = git(MAIN, ['rev-parse', 'refs/heads/main'])
  const t0 = Date.now()
  const finish = (ok, extra) => {
    const result = { ok, commit, at: new Date().toISOString(), totalMs: Date.now() - t0, ...extra }
    save(result)
    console.log(`smoke:nightly: ${ok ? 'passed' : 'FAILED'} ${commit.slice(0, 12)} ${JSON.stringify(extra)}`)
    if (!ok) notify(`smoke:full failed: ${extra.failed.join(', ')}`)
    return ok ? 0 : 1
  }
  try {
    prepareTree(commit)
    if (npmRun(['build:app']) !== 0) return finish(false, { failed: ['build'] })
    const first = smokeFull(null)
    if (first.report === null) {
      // It did not start (the load stayed high, say): that says nothing about the app, so the last verdict stays.
      console.error(`smoke:nightly: smoke:full wrote no result (exit ${first.status}); the last verdict is kept`)
      return 1
    }
    const summary = { checks: first.report.summary, dir: first.dir }
    if (first.status === 0) return finish(true, { failed: [], flaky: [], ...summary })
    const failed = first.report.results.filter((r) => !r.ok).map((r) => r.id)
    const list = spawnSync('node', ['scripts/smoke/full.mjs', '--list'], { cwd: TREE, encoding: 'utf8' }).stdout
    const rerun = idsToRerun(first.report.results, list.split('\n').map((l) => l.split(' ')[0]))
    if (rerun !== null && smokeFull(rerun).status === 0) return finish(true, { failed: [], flaky: rerun, ...summary })
    return finish(false, { failed, ...summary })
  } catch (err) {
    return finish(false, { failed: [err instanceof Error ? err.message : String(err)] })
  }
}

function install() {
  mkdirSync(dirname(PLIST), { recursive: true })
  mkdirSync(dirname(LOG), { recursive: true })
  const script = join(MAIN, 'scripts', 'smoke', 'nightly.mjs')
  if (!existsSync(script)) throw new Error(`${script} does not exist yet; merge it into main first`)
  writeFileSync(PLIST, launchAgentPlist({ node: process.execPath, script, root: MAIN, path: process.env.PATH ?? '', log: LOG }))
  const domain = `gui/${process.getuid()}`
  spawnSync('launchctl', ['bootout', `${domain}/${NIGHTLY_LABEL}`])
  const res = spawnSync('launchctl', ['bootstrap', domain, PLIST], { encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`launchctl bootstrap: ${res.stderr.trim()}`)
  console.log(`smoke:nightly: registered for ${NIGHTLY_TIME.hour}:${String(NIGHTLY_TIME.minute).padStart(2, '0')} every night (${PLIST})`)
}

const mode = process.argv[2]
if (mode === '--install') install()
else if (mode === '--uninstall') {
  spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${NIGHTLY_LABEL}`])
  rmSync(PLIST, { force: true })
  console.log('smoke:nightly: removed')
} else if (mode === '--status') console.log(existsSync(RESULT) ? readFileSync(RESULT, 'utf8') : 'smoke:nightly: no result yet')
else if (mode === '--now') process.exit(runOnce())
else if (mode === '--scheduled') {
  if (inNightWindow(new Date().getHours())) process.exit(runOnce())
  mkdirSync(dirname(LOG), { recursive: true })
  appendFileSync(LOG, `smoke:nightly: ${new Date().toISOString()} skipped, the night is over\n`)
} else {
  console.error('usage: npm run smoke:nightly -- --now | --install | --uninstall | --status')
  process.exit(2)
}
