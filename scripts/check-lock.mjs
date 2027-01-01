/**
 * TODO 1569 item 1 (1504 item 8): only one `npm run check` / `npm run check:quick` runs on this machine at a time, whichever checkout or
 * worktree it is started from. The load gate (`load-gate.mjs`) looks at the load once, at the start, and the 1-minute average rises late, so
 * runs that start together all passed it (wave 153: three worktrees, load 56, time-dependent tests failed).
 *
 * The mark is a directory with a fixed name (`checkLockDir`) that holds one file named after its owner, `owner-<pid>-<ms>-<uuid>`:
 *  - taking it: a directory that already contains our owner file is renamed onto the fixed name. A rename onto a directory that is not
 *    empty fails, so of any number of runs exactly one gets it, and the mark is never seen without its owner.
 *  - reclaiming it from a dead owner: that owner's file is removed **by its name**. The token is in the name, so a slow waiter can never
 *    remove the mark of the run that took over in the meantime. A crash at any point leaves nothing that blocks the next run.
 *  - the place is a folder only this user can write to, and it is checked before it is read (`assertOwnDir`). Only names of exactly that form
 *    are removed, one file at a time and never recursively; anything else in there stops the run with the reason.
 *
 *   AIOS_CHECK_LOCK=0       turns this gate off
 *   AIOS_LOAD_WAIT_MINUTES  the longest wait, shared with the load gate (default 30; `0` does not wait at all; see `loadWaitAfterLock`)
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { constants, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { LOAD_WAIT_MINUTES, setting } from './load-gate.mjs'

export const LOCK_POLL_MS = 5_000
/** An owner whose pid is alive but whose start time cannot be read (no `ps`) is given up after this long. */
export const LOCK_MAX_AGE_MS = 3 * 60 * 60_000
/** `ps` gives the start time in whole seconds, so a process is called a later one only past this margin. */
const START_MARGIN_MS = 2_000

const OWNER_NAME = /^owner-(\d+)-(\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** One place per user. The home of the user database, not `HOME` / `TMPDIR`: those differ between the places a run is started from. */
export function checkLockDir() {
  return join(userInfo().homedir, '.cache', 'aios-check', 'check.lock')
}

/** Throws unless `path` is a real directory (not a symlink) that belongs to this user and that nobody else can write to. */
function assertOwnDir(path, uid) {
  const st = lstatSync(path)
  if (!st.isDirectory()) throw new Error(`${path} is not a real directory`)
  // Windows has neither a uid nor these mode bits.
  if (uid === undefined) return
  if (st.uid !== uid) throw new Error(`${path} belongs to another user (uid ${st.uid})`)
  if ((st.mode & 0o022) !== 0) throw new Error(`${path} can be written to by other users`)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code !== 'ESRCH'
  }
}

/** When the process with this pid started (epoch ms), or null when it cannot be read. */
function startedAt(pid) {
  const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  const ms = res.status === 0 ? Date.parse(`${res.stdout.trim()} UTC`) : NaN
  return Number.isFinite(ms) ? ms : null
}

/** What is in the mark's directory, after checking that it is ours; empty when there is none. */
function names(dir, uid) {
  try {
    assertOwnDir(dir, uid)
    return readdirSync(dir)
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

/** Removes one owner's file, then the directory if that left it empty (`rmdir` refuses when another run has moved in). */
function vacate(dir, name) {
  try {
    unlinkSync(join(dir, name))
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  try {
    rmdirSync(dir)
  } catch {
    // Taken by another run, or already gone.
  }
}

function tryTake(dir, name, text, uid) {
  const claim = `${dir}.${name}`
  mkdirSync(claim, { mode: 0o700 })
  try {
    writeFileSync(join(claim, name), text, { flag: 'wx' })
    renameSync(claim, dir)
    return true
  } catch (err) {
    vacate(claim, name)
    // EPERM / EACCES: what Windows answers when the target exists. Anywhere else, with nobody there, they are real errors.
    const occupied = ['ENOTEMPTY', 'EEXIST'].includes(err.code) || (['EPERM', 'EACCES'].includes(err.code) && names(dir, uid).length > 0)
    if (occupied) return false
    throw err
  }
}

/** The live owner of the mark, or null. Marks of dead owners are removed on the way; a name that is not ours is left alone and is an error. */
function currentOwner({ dir, uid, now, alive, started }) {
  const found = names(dir, uid)
  const foreign = found.filter((name) => !OWNER_NAME.test(name))
  if (foreign.length > 0) throw new Error(`${dir} holds something this script did not make (${foreign.join(', ')}); look at it and remove it by hand`)
  for (const name of found) {
    const m = OWNER_NAME.exec(name)
    const pid = Number(m[1])
    const at = Number(m[2])
    if (alive(pid)) {
      const start = started(pid)
      // The pid was reused when its process started after the mark was made.
      if (start === null ? now() - at <= LOCK_MAX_AGE_MS : start <= at + START_MARGIN_MS) {
        let cwd = '(unknown)'
        try {
          cwd = readFileSync(join(dir, name), 'utf8').trim()
        } catch {
          // It finished just now; the next look finds the mark free.
        }
        return { name, pid, at, cwd }
      }
    }
    vacate(dir, name)
  }
  return null
}

/**
 * Waits until no other check runs on this machine and takes the mark.
 * @returns {Promise<{ release: () => void, waitedMs: number } | null>} null = not taken within the longest wait, or the place cannot be
 *   trusted or used (the reason is logged)
 */
export async function acquireCheckLock(options) {
  const { label, dir = checkLockDir(), env = process.env, log = console.log } = options
  if (env.AIOS_CHECK_LOCK?.trim() === '0') return { release: () => {}, waitedMs: 0 }
  try {
    return await waitAndTake({ ...options, dir, env, log })
  } catch (err) {
    log(`${label}: not started: the mark of the running check cannot be used: ${err.message}. AIOS_CHECK_LOCK=0 turns this gate off.`)
    return null
  }
}

async function waitAndTake({
  label,
  cwd,
  dir,
  env,
  log,
  pid = process.pid,
  uid = process.getuid?.(),
  alive = isAlive,
  started = startedAt,
  sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
  now = Date.now
}) {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
  assertOwnDir(dirname(dir), uid)
  const minutes = setting(env.AIOS_LOAD_WAIT_MINUTES, LOAD_WAIT_MINUTES)
  const begin = now()
  const deadline = begin + minutes * 60_000
  let told = ''
  for (;;) {
    const owner = currentOwner({ dir, uid, now, alive, started })
    if (owner === null) {
      const name = `owner-${pid}-${now()}-${randomUUID()}`
      if (tryTake(dir, name, `${cwd}\n`, uid)) return { release: () => vacate(dir, name), waitedMs: now() - begin }
      // Another run was faster. Look again at once to see who it is.
      continue
    }
    const who = `pid ${owner.pid}, ${owner.cwd}, since ${new Date(owner.at).toISOString()}`
    const left = deadline - now()
    if (left <= 0) {
      log(
        `${label}: not started: another check is still running on this machine (${who}) after waiting up to ${minutes} min. ` +
          'Run it again later, or set AIOS_LOAD_WAIT_MINUTES / AIOS_CHECK_LOCK=0 (no gate).'
      )
      return null
    }
    if (told !== owner.name) {
      log(`${label}: waiting for another check on this machine: ${who} (gives up in ${Math.ceil(left / 60_000)} min)`)
      told = owner.name
    }
    await sleep(Math.min(LOCK_POLL_MS, left))
  }
}

/**
 * Releases the mark however this process ends: a normal exit, `process.exit`, an exception, or SIGINT / SIGTERM / SIGHUP. On a signal `stop`
 * runs first (it ends the children, which would otherwise keep the machine busy after the mark is gone). SIGKILL is left to the reclaim.
 */
export function releaseOnExit(lock, stop = async () => {}) {
  process.on('exit', () => lock.release())
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      const code = 128 + constants.signals[signal]
      // Ctrl-C can arrive twice (from the terminal and forwarded by npm); `stop` has its own limit.
      if (stopping) return
      stopping = true
      void stop().finally(() => process.exit(code))
    })
  }
}
