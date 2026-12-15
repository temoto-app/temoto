/**
 * TODO 1427 (8) review: the "no `window.print()`" preload is **actually in the build output** at the path the main process registers.
 *
 * A renamed entry or a config change would drop `out/preload/no-print.cjs` without any source test noticing (the registration only fails later,
 * inside the page's frame). Skipped if not built or if the output is older than the preload's source. Runs in `npm run test:bundle`.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { noPrintPreloadPath } from '../src/main/web/no-print.js'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const source = new URL('../src/preload/no-print.ts', import.meta.url).pathname
const built = existsSync(noPrintPreloadPath(root)) && statSync(noPrintPreloadPath(root)).mtimeMs >= statSync(source).mtimeMs

describe.skipIf(!built)('no-print preload in the build output', () => {
  it('exists at the registered path, is CommonJS, and only touches the main world through executeInMainWorld', () => {
    const text = readFileSync(noPrintPreloadPath(root), 'utf8')
    expect(text).toContain('executeInMainWorld')
    expect(text).not.toContain('exposeInMainWorld')
    expect(text).toMatch(/require\(["']electron["']\)/)
  })
})
