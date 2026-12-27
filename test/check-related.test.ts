/** `npm run check:quick`: which tests a change selects, and when it falls back to all of them. */
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { nameToLookFor, namesChanged, runsEverything, scansTree, testsByText } from '../scripts/check-related.mjs'
// @ts-expect-error -- untyped .mjs
import { parseCheckArgs } from '../scripts/check.mjs'

describe('runsEverything', () => {
  it('runs everything for the vitest config, a tsconfig and the test setup', () => {
    for (const f of ['vitest.config.ts', 'tsconfig.test.json', 'test/setup/app-identity.ts']) expect(runsEverything(['src/a.ts', f], '')).toContain(f)
  })

  it('does not count a version bump, and counts a dependency', () => {
    const bump = '--- a/package.json\n+++ b/package.json\n@@ -4 +4 @@\n-  "version": "0.140.1",\n+  "version": "0.141.0",\n'
    expect(runsEverything(['package.json'], bump)).toBeNull()
    expect(runsEverything(['package.json'], `${bump}+    "left-pad": "1.0.0",\n`)).toContain('left-pad')
    expect(runsEverything(['src/a.ts'], '')).toBeNull()
  })
})

describe('tests chosen by their text', () => {
  it('finds a test that reads the changed file as text', () => {
    expect(namesChanged("readFileSync('src/renderer/src/styles.css')", ['src/renderer/src/styles.css'])).toBe(true)
    expect(namesChanged("readFileSync('src/other.css')", ['src/renderer/src/styles.css'])).toBe(false)
  })

  it('needs the folder for a common name', () => {
    expect(nameToLookFor('plugins/diff/main.ts')).toBe('diff/main.ts')
    expect(nameToLookFor('src/shared/thread.ts')).toBe('thread.ts')
  })

  it('knows a test that walks the source tree from one that only imports or uses a temporary folder', () => {
    expect(scansTree("for (const f of readdirSync(join(root, 'src'))) {}")).toBe(true)
    expect(scansTree("import { a } from '../src/shared/a'\nreaddirSync(tmp)")).toBe(false)
  })

  it('selects the theme test for a style sheet change in this repository', () => {
    expect(testsByText(process.cwd(), ['src/renderer/src/styles.css'])).toContain('test/theme-tokens.test.ts')
  })
})

describe('parseCheckArgs', () => {
  it('needs the base commit for a quick run, and refuses what it does not know', () => {
    expect(parseCheckArgs([])).toEqual({ quick: false, since: null })
    expect(parseCheckArgs(['--quick', '--since', 'HEAD^1'])).toEqual({ quick: true, since: 'HEAD^1' })
    for (const argv of [['--quick'], ['--quick', '--since'], ['--quick', '--since', '--x'], ['--fast']]) expect(typeof parseCheckArgs(argv)).toBe('string')
  })
})
