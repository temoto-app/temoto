/**
 * TODO 1539 (2): the Swift helpers ask for the oldest macOS the bundled Electron runs on (13.0), not the macOS of the build machine.
 *
 * Without `-target`, swiftc writes the build machine's macOS into the binary and the helper does not start on older systems.
 * The first block reads the build scripts and always runs. The second reads the built binaries (`otool`) and skips a helper that is not built
 * or is older than its sources (an `out/` left from before a change). Also runs in `npm run test:bundle`, right after the helpers are built.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const MINIMUM = '13.0'

/** `tools/<name>/` whose build.sh runs swiftc (the Go gateway relay is not one of them). */
const helpers = readdirSync(join(root, 'tools')).filter((name) => {
  const script = join(root, 'tools', name, 'build.sh')
  return existsSync(script) && /^\s*swiftc\b/m.test(readFileSync(script, 'utf8'))
})

describe('Swift helper build scripts', () => {
  it('finds the helpers', () => {
    expect(helpers).toContain('speech-helper')
    expect(helpers.length).toBeGreaterThanOrEqual(5)
  })

  it.each(helpers)('%s passes -target for the minimum macOS', (name) => {
    // Join continuation lines so that the whole swiftc command is one line.
    const script = readFileSync(join(root, 'tools', name, 'build.sh'), 'utf8').replace(/\\\n/g, ' ')
    const commands = script.split('\n').filter((line) => /^\s*swiftc\b/.test(line))
    for (const command of commands) expect(command).toContain(`-target "$(uname -m)-apple-macos${MINIMUM}"`)
  })
})

describe('Swift helper binaries in the build output', () => {
  for (const name of helpers) {
    const binary = join(root, 'out', name, name)
    const sources = readdirSync(join(root, 'tools', name)).map((file) => statSync(join(root, 'tools', name, file)).mtimeMs)
    const built = existsSync(binary) && statSync(binary).mtimeMs >= Math.max(...sources)

    it.skipIf(!built)(`${name} records the minimum macOS`, () => {
      const commands = execFileSync('otool', ['-l', binary], { encoding: 'utf8' })
      expect([...commands.matchAll(/^\s*minos (\S+)$/gm)].map((match) => match[1])).toEqual([MINIMUM])
    })
  }
})
