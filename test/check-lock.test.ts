/**
 * TODO 1569 item 1: one check at a time on this machine. The clock, the sleep, and whether a pid is alive are injected, and the mark is made in a
 * temporary folder, so no real check runs and nothing waits. The two tests at the end use real processes and wait for events only.
 */
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- check-lock.mjs is .mjs and has no types (the same setup as load-gate.mjs)
import { LOCK_MAX_AGE_MS, LOCK_POLL_MS, acquireCheckLock, checkLockDir } from '../scripts/check-lock.mjs'
// @ts-expect-error -- load-gate.mjs is .mjs and has no types
import { loadWaitAfterLock, waitForLowLoad } from '../scripts/load-gate.mjs'

type Lock = { release: () => void; waitedMs: number }

const T0 = Date.UTC(2027, 0, 1)
let base: string
let dir: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'check-lock-test-'))
  dir = join(base, 'check.lock')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

/** A machine with a clock and a process table (pid -> start time; `null` = `ps` gives no answer). */
function machine() {
  const m = {
    clock: T0,
    processes: new Map<number, number | null>(),
    lines: [] as string[],
    slept: [] as number[],
    onSleep: () => {},
    run(pid: number, env: Record<string, string> = {}): Promise<Lock | null> {
      if (!m.processes.has(pid)) m.processes.set(pid, m.clock)
      return acquireCheckLock({
        label: 'check',
        cwd: `/work/tree-${pid}`,
        dir,
        env,
        pid,
        alive: (p: number) => m.processes.has(p),
        started: (p: number) => m.processes.get(p) ?? null,
        now: () => m.clock,
        sleep: async (ms: number) => {
          m.slept.push(ms)
          m.clock += ms
          m.onSleep()
        },
        log: (line: string) => m.lines.push(line)
      })
    }
  }
  return m
}

describe('TODO 1569 (1): acquireCheckLock', () => {
  it('takes a free mark at once and silently, and release leaves nothing behind', async () => {
    const m = machine()
    const lock = await m.run(1)
    expect(lock?.waitedMs).toBe(0)
    expect(readdirSync(dir)).toHaveLength(1)
    expect(m.lines).toEqual([])
    lock!.release()
    expect(readdirSync(base)).toEqual([])
  })

  it('waits for the running check, names it once, and goes on when it ends', async () => {
    const m = machine()
    const first = await m.run(1)
    m.onSleep = () => {
      if (m.slept.length === 3) first!.release()
    }
    const second = await m.run(2)
    expect(second?.waitedMs).toBe(3 * LOCK_POLL_MS)
    expect(m.lines).toHaveLength(1)
    expect(m.lines[0]).toContain('pid 1, /work/tree-1, since 2027-01-01T00:00:00.000Z')
    second!.release()
    expect(readdirSync(base)).toEqual([])
  })

  it('gives up with the reason after the longest wait, and leaves the mark of the running check', async () => {
    const m = machine()
    await m.run(1)
    expect(await m.run(2, { AIOS_LOAD_WAIT_MINUTES: '1' })).toBeNull()
    expect(m.slept.reduce((a, b) => a + b, 0)).toBe(60_000)
    expect(m.lines.at(-1)).toContain('check: not started')
    expect(m.lines.at(-1)).toContain('/work/tree-1')
    expect(readdirSync(dir)[0]).toMatch(/^owner-1-/)
    expect(readdirSync(base)).toEqual(['check.lock'])
  })

  it('a run that waited long for the mark still has time for the load of the check before it to fall', async () => {
    const m = machine()
    const first = await m.run(1)
    m.onSleep = () => {
      if (m.clock >= T0 + 29.5 * 60_000) first!.release()
    }
    const second = await m.run(2)
    expect(second!.waitedMs).toBe(29.5 * 60_000)
    // The load stays over the limit for two minutes after the first check ended.
    const quietAt = m.clock + 2 * 60_000
    const go = await waitForLowLoad({
      label: 'check',
      env: { AIOS_LOAD_WAIT_MINUTES: String(loadWaitAfterLock(second!.waitedMs, {})) },
      loadavg: () => [m.clock < quietAt ? 56 : 12, 0, 0],
      now: () => m.clock,
      sleep: async (ms: number) => void (m.clock += ms),
      log: () => {}
    })
    expect(go).toBe(true)
  })

  it('the wait for the load: the rest of the shared limit, at least 5 minutes, never over a lower limit that was set', () => {
    const min = 60_000
    expect(loadWaitAfterLock(0, {})).toBe(30)
    expect(loadWaitAfterLock(10 * min, {})).toBe(20)
    expect(loadWaitAfterLock(30 * min, {})).toBe(5)
    expect(loadWaitAfterLock(3 * min, { AIOS_LOAD_WAIT_MINUTES: '3' })).toBe(3)
    expect(loadWaitAfterLock(0, { AIOS_LOAD_WAIT_MINUTES: '0' })).toBe(0)
  })

  it('of many runs that start together exactly one gets the mark, also over a dead owner', async () => {
    const m = machine()
    await m.run(99)
    m.processes.delete(99)
    const got = await Promise.all([1, 2, 3, 4, 5, 6].map((pid) => m.run(pid, { AIOS_LOAD_WAIT_MINUTES: '0' })))
    expect(got.filter((l) => l !== null)).toHaveLength(1)
    expect(readdirSync(dir)).toHaveLength(1)
  })

  it('a run that saw a dead owner does not remove the mark of the run that took over in the meantime', async () => {
    const m = machine()
    await m.run(99)
    m.processes.delete(99)
    // The slow run (2) is between "99 is dead" and its removal when the fast run (1) reclaims and takes the mark.
    let fast: Promise<Lock | null> | undefined
    const slow = await acquireCheckLock({
      label: 'check',
      cwd: '/work/slow',
      dir,
      env: { AIOS_LOAD_WAIT_MINUTES: '0' },
      pid: 2,
      alive: (p: number) => {
        // Everything up to the mark being taken is synchronous, so the fast run has it when this returns.
        if (p === 99 && fast === undefined) fast = m.run(1)
        return m.processes.has(p)
      },
      started: () => T0,
      now: () => m.clock,
      log: () => {}
    })
    expect(await fast).not.toBeNull()
    expect(slow).toBeNull()
    expect(readdirSync(dir)[0]).toMatch(/^owner-1-/)
  })

  it('a pid that was reused after the mark was made is not the owner', async () => {
    const m = machine()
    await m.run(1)
    m.processes.set(1, T0 + 10_000)
    m.clock += 20_000
    expect((await m.run(2))?.waitedMs).toBe(0)
  })

  it('a confirmed owner is never given up for its age; one whose start time is unknown is, after the limit', async () => {
    const m = machine()
    await m.run(1)
    m.clock += LOCK_MAX_AGE_MS + 1
    expect(await m.run(2, { AIOS_LOAD_WAIT_MINUTES: '0' })).toBeNull()
    m.processes.set(1, null)
    m.clock = T0 + LOCK_MAX_AGE_MS
    expect(await m.run(2, { AIOS_LOAD_WAIT_MINUTES: '0' })).toBeNull()
    m.clock += 1
    expect(await m.run(2, { AIOS_LOAD_WAIT_MINUTES: '0' })).not.toBeNull()
  })

  it('an empty mark does not block', async () => {
    mkdirSync(dir)
    expect(await machine().run(1)).not.toBeNull()
  })

  it('a name that is not exactly ours stops the run and is left as it is, with the marks next to it', async () => {
    const m = machine()
    m.processes.set(1, T0)
    for (const name of ['notes.txt', 'owner-99-1-x', 'owner-99-1-00000000-0000-0000-0000-000000000000.bak']) {
      mkdirSync(join(dir, name), { recursive: true })
      writeFileSync(join(dir, name, 'keep'), 'x')
      const dead = 'owner-98-1-00000000-0000-0000-0000-000000000000'
      writeFileSync(join(dir, dead), '')
      expect(await m.run(1)).toBeNull()
      expect(m.lines.at(-1)).toContain('check: not started')
      expect(m.lines.at(-1)).toContain(name)
      expect(readdirSync(dir).sort()).toEqual([dead, name].sort())
      expect(existsSync(join(dir, name, 'keep'))).toBe(true)
      rmSync(dir, { recursive: true })
    }
  })

  it('a folder under a name of our form is not removed recursively', async () => {
    const name = 'owner-99-1-00000000-0000-0000-0000-000000000000'
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, 'keep'), 'x')
    const m = machine()
    expect(await m.run(1)).toBeNull()
    expect(m.lines.at(-1)).toContain('not started')
    expect(existsSync(join(dir, name, 'keep'))).toBe(true)
  })

  it('a symlink in place of the mark or of its folder is refused, and nothing behind it is touched', async () => {
    const victim = join(base, 'victim')
    const file = join(victim, 'owner-99-1-00000000-0000-0000-0000-000000000000')
    mkdirSync(victim)
    writeFileSync(file, 'x')
    symlinkSync(victim, dir)
    const m = machine()
    expect(await m.run(1)).toBeNull()
    expect(m.lines.at(-1)).toContain('not a real directory')
    symlinkSync(victim, join(base, 'folder'))
    dir = join(base, 'folder', 'check.lock')
    expect(await m.run(1)).toBeNull()
    expect(m.lines.at(-1)).toContain('not a real directory')
    expect(readdirSync(victim)).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')('a place that belongs to another user or that others can write to is refused', async () => {
    const lines: string[] = []
    const run = (uid?: number): Promise<Lock | null> =>
      acquireCheckLock({ label: 'check', cwd: '/x', dir, env: {}, ...(uid === undefined ? {} : { uid }), log: (l: string) => lines.push(l) })
    expect(await run(userInfo().uid + 1)).toBeNull()
    expect(lines.at(-1)).toContain('belongs to another user')
    chmodSync(base, 0o777)
    expect(await run()).toBeNull()
    expect(lines.at(-1)).toContain('can be written to by other users')
    chmodSync(base, 0o700)
    mkdirSync(dir)
    chmodSync(dir, 0o777)
    expect(await run()).toBeNull()
    expect(existsSync(dir)).toBe(true)
  })

  it('AIOS_CHECK_LOCK=0 turns the gate off; any other value does not', async () => {
    const m = machine()
    await m.run(1)
    const off = await m.run(2, { AIOS_CHECK_LOCK: '0' })
    off!.release()
    expect(readdirSync(dir)[0]).toMatch(/^owner-1-/)
    for (const value of ['', '1', 'no']) expect(await m.run(2, { AIOS_CHECK_LOCK: value, AIOS_LOAD_WAIT_MINUTES: '0' })).toBeNull()
  })

  it('the place is in the home of the user database: TMPDIR, HOME and the checkout do not change it', () => {
    const before = { TMPDIR: process.env.TMPDIR, HOME: process.env.HOME }
    try {
      process.env.TMPDIR = base
      process.env.HOME = base
      expect(checkLockDir()).toBe(join(userInfo().homedir, '.cache', 'aios-check', 'check.lock'))
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe.skipIf(process.platform === 'win32')('TODO 1569 (1): the mark and the end of the process', () => {
  /** A process that takes the mark with the real pid and start time, prints "held", then does `after`. */
  function holder(after: string) {
    const url = pathToFileURL(join(__dirname, '../scripts/check-lock.mjs')).href
    const code = `
      import { acquireCheckLock, releaseOnExit } from ${JSON.stringify(url)}
      const lock = await acquireCheckLock({ label: 'check', cwd: '/x', dir: ${JSON.stringify(dir)}, env: {} })
      releaseOnExit(lock, async () => console.log('stopped'))
      console.log('held')
      ${after}`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const held = new Promise<void>((resolve) =>
      child.stdout.on('data', (chunk) => {
        out += String(chunk)
        if (out.includes('held')) resolve()
      })
    )
    const closed = new Promise<number | null>((resolve) => child.on('close', (status) => resolve(status)))
    return { child, held, closed, out: () => out }
  }

  it('is removed on SIGINT / SIGTERM / SIGHUP (after the children are stopped), process.exit and an exception', async () => {
    for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
      const h = holder('setInterval(() => {}, 1000)')
      await h.held
      expect(existsSync(dir)).toBe(true)
      h.child.kill(signal)
      expect(await h.closed).toBe(status)
      expect(h.out()).toContain('stopped')
      expect(existsSync(dir)).toBe(false)
    }
    for (const [after, status] of [['process.exit(3)', 3], ["throw new Error('x')", 1]] as const) {
      const h = holder(after)
      expect(await h.closed).toBe(status)
      expect(h.out()).toContain('held')
      expect(existsSync(dir)).toBe(false)
    }
  })

  it('a live process is waited for, and after SIGKILL its mark is reclaimed', async () => {
    const h = holder('setInterval(() => {}, 1000)')
    await h.held
    const take = (): Promise<Lock | null> =>
      acquireCheckLock({ label: 'check', cwd: '/y', dir, env: { AIOS_LOAD_WAIT_MINUTES: '0' }, log: () => {} })
    expect(await take()).toBeNull()
    h.child.kill('SIGKILL')
    await h.closed
    expect(existsSync(dir)).toBe(true)
    const lock = await take()
    expect(lock).not.toBeNull()
    lock!.release()
  })
})
