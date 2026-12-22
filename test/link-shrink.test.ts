/**
 * TODO 1479: a path written in a reply with Japanese text right after it (no space) is a link that includes that text. When nothing is there,
 * `fs.resolveLink` opens the longest real name that the link starts with. The tree is built under the real home, since `tmpdir()` falls under the exclusions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToUri } from '../src/common/uri.js'
import { FsAccess } from '../src/main/fs/access.js'
import { resolveLinkWithSearch, type LinkSearchDeps } from '../src/main/fs/link.js'
import { findPaths } from '../src/shared/markdown/link-paths.js'

let home: string
let dir: string
let fsAccess: FsAccess

const resolve = (href: string, extra: Partial<LinkSearchDeps> = {}) =>
  resolveLinkWithSearch(
    { href, threadId: 't', baseUri: null },
    { gate: fsAccess, home, threadContext: () => ({ cwd: home, memoryDirs: [] }), ...extra }
  )

/** The result for a folder / a file at `path` below the test folder. */
const folder = (path: string) => ({ ok: true, uri: pathToUri(join(dir, path)), directory: true })
const file = (path: string) => ({ ok: true, uri: pathToUri(join(dir, path)) })

const LONG_NAME = 'お知らせのまとめとメモの控えと予算のA案のB案のC案'
const NFD_NAME = 'ガイド'.normalize('NFD')

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(homedir(), '.aios-shrink-test-')))
  dir = join(home, 'x')
  mkdirSync(join(dir, '資料'), { recursive: true })
  for (const name of ['まとめ', LONG_NAME, NFD_NAME, 'report-dir']) mkdirSync(join(dir, name), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(dir, 'a.md'), 'm\n')
  writeFileSync(join(dir, 'report'), 'r\n')
  mkdirSync(join(home, '.ssh'), { recursive: true })
  writeFileSync(join(home, '.ssh', 'id_ed25519'), 'k\n')
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  writeFileSync(join(dir, '日本語のメモ.txt'), 'm\n')
  fsAccess = new FsAccess(home, [home])
})

afterAll(() => rmSync(home, { recursive: true, force: true }))

describe('TODO 1479: Japanese text stuck to the end of a path', () => {
  it('opens the folder for the link that the reply makes of a path with Japanese stuck to it', async () => {
    const [found] = findPaths(`結果は${dir}/にあります`)
    // The home is under `/Users`, a top-level folder that the body rule knows.
    expect(found).toBeDefined()
    expect(await resolve(found!.href)).toEqual({ ok: true, uri: pathToUri(dir), directory: true })
  })

  it('shortens to the longest part that exists', async () => {
    expect(await resolve(`${dir}にあります`)).toEqual({ ok: true, uri: pathToUri(dir), directory: true })
    expect(await resolve(`${dir}/資料にあります`)).toEqual({ ok: true, uri: pathToUri(join(dir, '資料')), directory: true })
    expect(await resolve(`${dir}/資料/にあるPDFです`)).toEqual({ ok: true, uri: pathToUri(join(dir, '資料')), directory: true })
    expect(await resolve(`${dir}/a.txtです`)).toEqual({ ok: true, uri: pathToUri(join(dir, 'a.txt')) })
    expect(await resolve(`${dir}/a.txt:42です`)).toEqual({ ok: true, uri: pathToUri(join(dir, 'a.txt')), line: 42 })
    expect(await resolve(`~/x/にあります`)).toEqual({ ok: true, uri: pathToUri(dir), directory: true })
  })

  it('does not shorten a Japanese name that exists', async () => {
    expect(await resolve(`${dir}/日本語のメモ.txt`)).toEqual({ ok: true, uri: pathToUri(join(dir, '日本語のメモ.txt')) })
    expect(await resolve(`${dir}/資料`)).toEqual({ ok: true, uri: pathToUri(join(dir, '資料')), directory: true })
  })

  it('does not turn a mistyped or missing name into its folder or another file', async () => {
    for (const href of [
      `${dir}/nofile.txt`,
      `${dir}/typo`,
      `${dir}/typoにあります`,
      `${dir}/a.tx`,
      `${dir}/レポート.pdf`,
      `${dir}/レポート.pdfです`,
      `${dir}/資料/nofile.txt`,
      `${dir}/無い/にあります`
    ]) {
      const result = await resolve(href)
      expect(result.ok, href).toBe(false)
      expect(!result.ok && result.reason, href).toContain('link-not-found')
    }
  })

  it('leaves a relative link alone', async () => {
    expect((await resolve('x/にあります')).ok).toBe(false)
  })

  it('skips an excluded candidate, answering the same whether it exists or not', async () => {
    for (const path of [`${dir}/node_modulesにあります`, `${home}/.ssh/id_ed25519にあります`, `${home}/.ssh/nothingにあります`]) {
      const result = await resolve(path)
      expect(result.ok, path).toBe(false)
      expect(!result.ok && result.handoffUri, path).toBeUndefined()
    }
  })

  it('takes the real name even where it ends in hiragana, is followed by kanji, or has many runs', async () => {
    expect(await resolve(`${dir}/まとめにあります`)).toEqual(folder('まとめ'))
    expect(await resolve(`${dir}/資料参照`)).toEqual(folder('資料'))
    expect(await resolve(`${dir}/${LONG_NAME}にあります`)).toEqual(folder(LONG_NAME))
  })

  it('opens another real entry that the name starts with', async () => {
    expect(await resolve(`${dir}/資料のコピー`)).toEqual(folder('資料'))
    expect(await resolve(`${dir}/reportの控え`)).toEqual(file('report'))
    expect(await resolve(`${dir}/メモのまとめ`)).toEqual({ ok: true, uri: pathToUri(dir), directory: true })
  })

  it('compares names whatever their normalization and case', async () => {
    expect(await resolve(`${dir}/${NFD_NAME.normalize('NFC')}にあります`)).toEqual(folder(NFD_NAME))
    expect(await resolve(`${dir}/Reportの控え`)).toEqual(file('report'))
  })

  it('keeps the line written after the name', async () => {
    expect(await resolve(`${dir}/a.mdの#L42`)).toEqual({ ...file('a.md'), line: 42 })
    expect(await resolve(`${dir}/a.mdの:42`)).toEqual({ ...file('a.md'), line: 42 })
    expect(await resolve(`${dir}/a.md:42:3です`)).toEqual({ ...file('a.md'), line: 42, column: 3 })
  })

  it('does not list or look into a parent that the gate refuses', async () => {
    let asked = 0
    const exists = (): boolean => {
      asked += 1
      return false
    }
    const result = await resolve(`${dir}/node_modules/pkgにあります`, { exists, isDirectory: exists })
    expect(result.ok).toBe(false)
    // Only the look at the link as written (file, then folder): nothing below the refused parent.
    expect(asked).toBe(2)
  })

  it('does not shorten in a folder with more entries than the cap', async () => {
    expect((await resolve(`${dir}/まとめにあります`, { maxEntries: 3 })).ok).toBe(false)
  })
})
