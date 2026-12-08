/**
 * TODO 1378 (wave 116 bundle E, ARCHITECTURE 8.4.1): the Electron fuses of the shell and the distributed build, and the guard that nothing in
 * the app runs its own executable as Node again (which would need the `RunAsNode` fuse back on).
 * Neither codesign nor the app is run. The fuse wire is flipped on a clone of the framework binary in a temporary directory.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { APP_FUSES, flipAppFuses, fuseProblems, readAppFuses, shellFuseAdvice } from '../scripts/app-shell.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const ENABLED = 49
const DISABLED = 48

describe('APP_FUSES (TODO 1378)', () => {
  it('turns RunAsNode and the --inspect arguments off and keeps NODE_OPTIONS on (plugin-host permission model, TODO 499)', async () => {
    const { FuseV1Options } = await import('@electron/fuses')
    expect(APP_FUSES).toEqual({
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: true,
      [FuseV1Options.EnableNodeCliInspectArguments]: false
    })
  })

  it('fuseProblems is empty for the configured wire and names each fuse that differs', () => {
    const good = { version: '1', 0: DISABLED, 1: DISABLED, 2: ENABLED, 3: DISABLED, 4: DISABLED }
    expect(fuseProblems(good)).toEqual([])
    expect(fuseProblems({ ...good, 0: ENABLED })).toEqual(['RunAsNode is enabled, expected disabled'])
    expect(fuseProblems({ ...good, 2: DISABLED, 3: ENABLED })).toEqual([
      'EnableNodeOptionsEnvironmentVariable is disabled, expected enabled',
      'EnableNodeCliInspectArguments is enabled, expected disabled'
    ])
    expect(fuseProblems({ version: '1' })).toHaveLength(3)
  })
})

describe('shellFuseAdvice: the dogfood shell against the code it points at (review 8)', () => {
  const flipped = { version: '1', 0: DISABLED, 1: DISABLED, 2: ENABLED, 3: DISABLED }
  const stock = { version: '1', 0: ENABLED, 1: DISABLED, 2: ENABLED, 3: ENABLED }

  it('says nothing when they match, in both directions', () => {
    expect(shellFuseAdvice(flipped, true)).toBeNull()
    expect(shellFuseAdvice(stock, false)).toBeNull()
  })

  it('asks for --remake-app when 1378 code runs in an unflipped shell', () => {
    expect(shellFuseAdvice(stock, true)).toMatch(/RunAsNode is enabled, expected disabled.*--remake-app/)
  })

  it('warns that pre-1378 code in a flipped shell loses the gateway in every conversation', () => {
    expect(shellFuseAdvice(flipped, false)).toMatch(/before TODO 1378.*every conversation would lose the gateway.*--remake-app/)
  })

  it('promote-stable.sh runs the check at the end, only as guidance (never remakes the shell itself)', () => {
    const promote = readFileSync(join(root, 'scripts/promote-stable.sh'), 'utf8')
    const at = promote.indexOf('check-shell-fuses.mjs" "$app"')
    expect(at).toBeGreaterThan(promote.indexOf('applied commit'))
    expect(promote.slice(at)).not.toContain('make-app.mjs')
    const script = readFileSync(join(root, 'scripts/check-shell-fuses.mjs'), 'utf8')
    expect(script).not.toMatch(/flipAppFuses|make-app|writeFile/)
  })
})

describe('flipAppFuses on the bundled Electron framework', () => {
  const framework = join(root, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework')
  const work = mkdtempSync(join(tmpdir(), 'aios-fuses-'))
  afterAll(() => rmSync(work, { recursive: true, force: true }))

  it.skipIf(process.platform !== 'darwin' || !existsSync(framework))('flips the wire of a copy and reads it back as configured', async () => {
    const app = join(work, 'Probe.app')
    const dir = join(app, 'Contents', 'Frameworks', 'Electron Framework.framework')
    mkdirSync(dir, { recursive: true })
    // A clone (APFS) of the real binary: nothing outside the temporary directory is written.
    execFileSync('cp', ['-c', framework, join(dir, 'Electron Framework')])
    const before = (await readAppFuses(app)) as Record<string, number>
    expect(before[0]).toBe(ENABLED)
    await flipAppFuses(app)
    expect(fuseProblems(await readAppFuses(app))).toEqual([])
    // The original is untouched.
    expect(((await readAppFuses(join(root, 'node_modules', 'electron', 'dist', 'Electron.app'))) as Record<string, number>)[0]).toBe(ENABLED)
    // scripts/check-shell-fuses.mjs (promote-stable.sh's guidance) on the flipped copy: quiet for this code, a warning for code
    // without tools/mcp-gateway (from before 1378).
    const check = (code: string): string =>
      execFileSync(process.execPath, [join(root, 'scripts/check-shell-fuses.mjs'), app, code], { encoding: 'utf8' })
    expect(check(root)).toBe('')
    expect(check(work)).toContain('before TODO 1378')
  })
})

describe('the fuses are flipped before signing, in the shell and the distributed build', () => {
  it.each(['scripts/release.mjs', 'scripts/make-app.mjs'])('%s calls flipAppFuses before signApp', (file) => {
    const source = readFileSync(join(root, file), 'utf8')
    const flip = source.indexOf('await flipAppFuses(app)')
    const sign = source.indexOf('signApp(app, ', flip)
    expect(flip).toBeGreaterThan(0)
    expect(sign).toBeGreaterThan(flip)
  })

  it('the release checks the fuses of the extracted .app and that the gateway relay runs from it', () => {
    const source = readFileSync(join(root, 'scripts/release.mjs'), 'utf8')
    expect(source).toContain('fuseProblems(await readAppFuses(app))')
    expect(source).toContain("'out/mcp-gateway/aios-mcp-gateway'")
    expect(source).not.toContain("'out/main/gateway.js'")
  })
})

describe('nothing in the app runs its own executable as Node (the RunAsNode fuse is off)', () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name)
      return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx|mjs|js)$/.test(name) ? [full] : []
    })
  }

  it('no source sets ELECTRON_RUN_AS_NODE to 1 or forks with child_process', () => {
    const offenders: string[] = []
    for (const file of [...files(join(root, 'src')), ...files(join(root, 'plugins')).filter((f) => !f.includes('node_modules'))]) {
      const text = readFileSync(file, 'utf8')
      if (/ELECTRON_RUN_AS_NODE['"]?\s*[:=]\s*['"]1['"]/.test(text)) offenders.push(`${file}: ELECTRON_RUN_AS_NODE=1`)
      if (/\bimport\s*\{[^}]*\bfork\b[^}]*\}\s*from\s*['"](node:)?child_process['"]/.test(text)) offenders.push(`${file}: child_process.fork`)
    }
    expect(offenders).toEqual([])
  })

  it('the gateway command written for both backends is the relay, not process.execPath', () => {
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    expect(main).toContain('gatewayCommand: gatewayRelayPath(app.getAppPath())')
    expect(main).not.toMatch(/gateway\w*:\s*process\.execPath/)
  })
})
