import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- a plain script without types
import { disposeRunDirectory } from '../scripts/smoke/harness.mjs'

const made: string[] = []
function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'wave156-c-dispose-'))
  made.push(path)
  return path
}
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true })
})

function run(): { tmp: string; files: [string, string][]; logs: string } {
  const tmp = dir()
  writeFileSync(join(tmp, 'out.log'), 'x')
  mkdirSync(join(tmp, 'logs'))
  writeFileSync(join(tmp, 'logs', 'a.log'), 'y')
  return { tmp, files: [[join(tmp, 'out.log'), 'stdout.log']], logs: join(tmp, 'logs') }
}

describe('disposing of a smoke run (TODO 1572-11)', () => {
  it('without a result directory still removes the temporary directory', () => {
    const made = run()
    disposeRunDirectory(made)
    expect(existsSync(made.tmp)).toBe(false)
  })

  it('copies the logs into the result directory, then removes the temporary one', () => {
    const made = run()
    const runDir = dir()
    disposeRunDirectory({ ...made, runDir })
    expect(readFileSync(join(runDir, 'stdout.log'), 'utf8')).toBe('x')
    expect(readFileSync(join(runDir, 'app-logs', 'a.log'), 'utf8')).toBe('y')
    expect(existsSync(made.tmp)).toBe(false)
  })

  it('removes the temporary directory even when a copy fails', () => {
    const made = run()
    expect(() => disposeRunDirectory({ ...made, runDir: join(dir(), 'missing', 'deeper') })).toThrow()
    expect(existsSync(made.tmp)).toBe(false)
  })

  it('keeps the temporary directory with keep', () => {
    const made = run()
    disposeRunDirectory({ ...made, keep: true })
    expect(existsSync(made.tmp)).toBe(true)
  })
})
