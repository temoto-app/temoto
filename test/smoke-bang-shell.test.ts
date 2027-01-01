// TODO 1552 (3): in a smoke run the Composer's `!` keeps the PATH the run narrowed (no shell startup files), while a normal launch
// still asks a login shell. The startup files here are the test's own (`ZDOTDIR`), never the owner's.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { runShellCommand } from '../src/main/session/shell-run.js'
import { installSmokeSeams } from '../src/main/smoke-seams.js'

const MARKER = '/from-a-startup-file'
const NARROW = '/usr/bin:/bin'
let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'smoke-bang-'))
  for (const file of ['.zshenv', '.zprofile']) writeFileSync(join(dir, file), `export PATH="${MARKER}:$PATH"\n`)
  vi.stubEnv('ZDOTDIR', dir)
  vi.stubEnv('PATH', NARROW)
})
afterAll(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const request = () => ({ command: 'printf %s "$PATH"', cwd: dir, timeoutMs: 10_000, maxOutputChars: 10_000 })

describe.runIf(process.platform === 'darwin')('the `!` shell in a smoke run', () => {
  it('reads the startup files in a normal launch', async () => {
    const result = await runShellCommand(request())
    expect(result.status).toBe('ok')
    expect(result.stdout.split(':')).toContain(MARKER)
  })

  it('keeps the PATH it was given with the smoke seams', async () => {
    const result = await installSmokeSeams(dir).runShell(request())
    expect(result.status).toBe('ok')
    expect(result.stdout).toBe(NARROW)
  })
})
