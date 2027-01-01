import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EditorLauncher } from '../src/main/editor/launcher.js'
import { getSmokeSeams, installSmokeSeams } from '../src/main/smoke-seams.js'

const dirs: string[] = []
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-seams-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('smoke seams (TODO 1391)', () => {
  it('moves a path into the profile trash instead of the real one', async () => {
    const userData = temp()
    const victim = join(temp(), 'ext.x')
    mkdirSync(victim)
    const seams = installSmokeSeams(userData)
    expect(getSmokeSeams()).toBe(seams)
    await seams.trashItem(victim)
    expect(existsSync(victim)).toBe(false)
    expect(readdirSync(join(userData, 'smoke-trash')).some((n) => n.endsWith('ext.x'))).toBe(true)
  })

  it('records a terminal launch script without running it and removes its directory', async () => {
    const userData = temp()
    const scriptDir = temp()
    const script = join(scriptDir, 'login.command')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    await installSmokeSeams(userData).openInTerminal(script)
    expect(readFileSync(join(userData, 'smoke-terminal', '1.command'), 'utf8')).toContain('echo hi')
    expect(existsSync(scriptDir)).toBe(false)
  })

  it('records an external app instead of starting it, through the real editor launcher', async () => {
    const userData = temp()
    const seams = installSmokeSeams(userData)
    const launcher = new EditorLauncher({
      assertAllowed: () => '/work/a.txt',
      getEditorId: () => 'vscode',
      run: seams.runExternalApp
    })
    await expect(launcher.open('file:///work/a.txt', { line: 3 })).resolves.toBe(true)
    seams.revealInFileManager('/work/b.txt')
    await expect(seams.openExternal('https://files.example/x.zip')).resolves.toBe('recorded')
    const lines = readFileSync(join(userData, 'smoke-external.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(lines).toEqual([
      { via: 'exec', file: 'code', args: ['-g', '/work/a.txt:3'] },
      { via: 'reveal', path: '/work/b.txt' },
      { via: 'url', url: 'https://files.example/x.zip' }
    ])
  })
})

describe('smokeIndexRoot (TODO 1391)', () => {
  it('accepts only a folder next to the disposable userData', async () => {
    const { smokeIndexRoot } = await import('../src/main/smoke-seams.js')
    const parent = temp()
    const userData = join(parent, 'ud')
    const work = join(parent, 'work')
    mkdirSync(userData)
    mkdirSync(work)
    expect(smokeIndexRoot({ AIOS_SMOKE_INDEX_ROOT: work }, userData)).not.toBeNull()
    expect(smokeIndexRoot({ AIOS_SMOKE_INDEX_ROOT: temp() }, userData)).toBeNull()
    expect(smokeIndexRoot({ AIOS_SMOKE_INDEX_ROOT: parent }, userData)).toBeNull()
    expect(smokeIndexRoot({}, userData)).toBeNull()
    expect(smokeIndexRoot({ AIOS_SMOKE_INDEX_ROOT: join(parent, 'missing') }, userData)).toBeNull()
  })
})
