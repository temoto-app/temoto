/**
 * Which tests `npm run check:quick` runs: the ones a change can reach. The full `npm run check` stays the judge at the end of a wave and
 * before a release; this only shortens the merges in between.
 *
 * A test is selected when any of these holds:
 *  - it imports a changed file, directly or through other modules (vitest's own module graph);
 *  - its text names a changed file (tests that read a source, a style sheet or a JSON table as text do not import it);
 *  - it walks the source tree (`SCANS_TREE`), so any change may matter to it.
 * A change to what every test depends on (`runsEverything`) selects the whole suite.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

/** Names too common to identify a file by themselves; the parent folder is added (`diff/main.ts`). */
const COMMON_NAME = /^(index|main|types|viewer|manifest|run|host|data|package|README)\.[a-z]+$/

const SCANS_TREE = /\b(readdirSync|readdir|globSync|ls-files)\b/
/** A folder of the repository as a string (`'src'`, `'../plugins'`, `'src/renderer/'`), but not an import, which the module graph covers. */
const NAMES_SOURCE = /(?<!from |import\(|importActual\(|vi\.mock\()['"`](?:\.{1,2}\/)*(?:src|plugins|scripts|compat|test)(?:\/[\w-]+)*\/?['"`]|ls-files/

/** They walk folders called `src` or `plugins`, but only in fixtures they make themselves (and `lint:comments` checks the real tree anyway). */
const OWN_FIXTURES = new Set(['comments-i18n.test.ts', 'publish-copy.test.ts'])

/** Whether the test text walks the repository's own folders. */
export function scansTree(text) {
  return SCANS_TREE.test(text) && NAMES_SOURCE.test(text)
}

/** The text by which a test would refer to this file. */
export function nameToLookFor(file) {
  const name = basename(file)
  return COMMON_NAME.test(name) ? `${basename(dirname(file))}/${name}` : name
}

/** Whether the test text names one of the changed files. */
export function namesChanged(text, changed) {
  return changed.some((file) => text.includes(nameToLookFor(file)))
}

/**
 * The reason to run every test, or null. `packageDiff` is the diff text of package.json and package-lock.json: a version bump alone (the
 * first merge of every wave) is not a reason, any other changed line is.
 * @param {readonly string[]} changed repo-relative paths
 * @param {string} packageDiff
 * @returns {string | null}
 */
export function runsEverything(changed, packageDiff) {
  const shared = changed.find((f) => /^(vitest\.config\.ts|tsconfig[^/]*\.json|test\/setup\/.*)$/.test(f))
  if (shared !== undefined) return `${shared} changed`
  const line = packageDiff.split('\n').find((l) => /^[+-](?![+-]{2} )/.test(l) && !/^[+-]\s*"version": "[^"]*",?\s*$/.test(l))
  return line === undefined ? null : `package.json or package-lock.json changed beyond a version: ${line.trim().slice(0, 80)}`
}

/** The tests whose text decides (see above), repo-relative. */
export function testsByText(root, changed) {
  return readdirSync(join(root, 'test'))
    .filter((name) => name.endsWith('.test.ts'))
    .filter((name) => {
      const text = readFileSync(join(root, 'test', name), 'utf8')
      return (scansTree(text) && !OWN_FIXTURES.has(name)) || namesChanged(text, changed)
    })
    .map((name) => `test/${name}`)
}

/** The tests that import a changed file, by vitest's module graph (nothing is run). Repo-relative. */
export async function testsByImport(root, changed) {
  const { createVitest } = await import('vitest/node')
  // package.json is one of vitest's `forceRerunTriggers`; `runsEverything` has already judged it.
  const related = changed.filter((f) => !/^package(-lock)?\.json$/.test(f)).map((f) => join(root, f))
  if (related.length === 0) return []
  const vitest = await createVitest('test', { root, watch: false, reporters: [], related })
  try {
    return (await vitest.getRelevantTestSpecifications()).map((s) => relative(root, s.moduleId))
  } finally {
    await vitest.close()
  }
}
