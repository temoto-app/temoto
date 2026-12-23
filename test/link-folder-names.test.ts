/**
 * @vitest-environment jsdom
 *
 * TODO 1486: a file name next to the only folder an answer names links into it; a relative path carries that folder as a further base.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderMarkdown } from '../src/shared/markdown/render.js'
import { isBareFileName } from '../src/shared/markdown/link-paths.js'
import { resolveLinkRequest, type LinkRequestDeps } from '../src/main/fs/link.js'
import { uriToPath } from '../src/common/uri.js'

/** [href, text, data-link-folder] of the links. */
const linksOf = (source: string, folderNames = true): Array<[string, string, string | null]> => {
  const box = document.createElement('div')
  box.innerHTML = renderMarkdown(source, { linkPaths: true, folderNames }).html
  return Array.from(box.querySelectorAll('a')).map((a) => [a.getAttribute('href') ?? '', a.textContent ?? '', a.getAttribute('data-link-folder')])
}
/** The links on file names (not the ones whose text is a path, or the Markdown link of the table). */
const names = (source: string): Array<[string, string]> =>
  linksOf(source)
    .filter(([, text]) => !/^[/~]|^file:|^ここ$/.test(text))
    .map(([href, text]) => [href, text])

describe('one folder: file names link into it', () => {
  const table: Array<[string, Array<[string, string]>]> = [
    ['`/tmp/abc/` に生成しました (`a.png`、`b.md`)', [['/tmp/abc/a.png', 'a.png'], ['/tmp/abc/b.md', 'b.md']]],
    ['/tmp/abc/ に生成しました (`a.png`)', [['/tmp/abc/a.png', 'a.png']]],
    ['`a.png` を /tmp/abc/ に置いた', [['/tmp/abc/a.png', 'a.png']]],
    ['~/out/: `r.csv:3`', [['~/out/r.csv:3', 'r.csv:3']]],
    ['file:///tmp/abc/ の `a.png`', [['/tmp/abc/a.png', 'a.png']]],
    // The same folder twice, the /private spelling, and a file inside it do not make a second folder
    ['/tmp/abc/ と /private/tmp/abc/ と /tmp/abc/x.png の `a.png`', [['/tmp/abc/a.png', 'a.png']]],
    ['`/tmp/abc` は /tmp/abc/ です。`a.png`', [['/tmp/abc/a.png', 'a.png']]],
    ['`/tmp/My Out/` に `レポート.pdf`', [['/tmp/My%20Out/%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88.pdf', 'レポート.pdf']]]
  ]
  for (const [source, expected] of table) {
    it(JSON.stringify(source), () => expect(names(source)).toEqual(expected))
  }

  it('a relative path keeps its href and carries the folder', () => {
    expect(linksOf('/tmp/abc/ の `b/x.png`').at(-1)).toEqual(['b/x.png', 'b/x.png', '/tmp/abc/'])
    expect(linksOf('/tmp/abc/ の `../x.png`').at(-1)).toEqual(['../x.png', '../x.png', null])
  })
})

describe('no name is linked', () => {
  const none = [
    '`a.png` を作った',
    '/tmp/abc/ と /tmp/def/ の `a.png`',
    '/tmp/abc/ と /tmp/abc/sub/ の `a.png`',
    '/tmp/abc/ と ~/abc/ の `a.png`',
    '`/tmp/abc/` と `/tmp/def` の `a.png`',
    '/tmp/abc/ と /Users/a/My Docs/ の `a.png`',
    '/tmp/abc/ と out/ の `a.png`',
    '/tmp/abc/ と `src/renderer/` の `a.png`',
    '/tmp/abc/ と [ここ](/tmp/def/) の `a.png`',
    '/tmp/abc/ の `a.png`\n\n```\ncp x /tmp/def/\n```',
    '/tmp/abc の `a.png`',
    '/tmp/abc/ と /tmp/rel-1.2 の `a.png`',
    '/tmp/abc/ と `s/a/b/` の `a.png`',
    '/tmp/abc/に生成した `a.png`',
    // Not file names
    '/tmp/abc/ の `README` `v1.2` `a.b.c` `foo.bar` `console.log` `Node.js` `res.json` `.md` `*.png` `x@y.md` `example.com` `e.g`',
    // Only inline code, not the body or a code block
    '/tmp/abc/ の a.png',
    '/tmp/abc/\n\n```\n`a.png`\n```'
  ]
  for (const source of none) {
    it(JSON.stringify(source), () => expect(names(source)).toEqual([]))
  }

  it('without folderNames (an answer still arriving) nothing changes', () => {
    expect(linksOf('/tmp/abc/ の `a.png` `b/x.png`', false)).toEqual([
      ['/tmp/abc/', '/tmp/abc/', null],
      ['b/x.png', 'b/x.png', null]
    ])
  })

  it('and/or, km/h and a URL are not relative folders', () => {
    expect(names('/tmp/abc/ に and/or km/h 入力/出力 https://example.com/x/ `a.png`').map(([, text]) => text)).toEqual([
      'https://example.com/x/',
      'a.png'
    ])
  })

  it('a long sentence without spaces stays fast', () => {
    const t0 = performance.now()
    renderMarkdown(`/tmp/abc/ ${'あ。'.repeat(50000)}x/y`, { linkPaths: true, folderNames: true })
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it('isBareFileName', () => {
    expect(['a/b.png', 'a b.png', 'this.h', 'obj.a.h'].map(isBareFileName)).toEqual([false, false, false, false])
  })

  // An extension that also reads as a property or a domain (review after the merge).
  const byShape: Array<[string, boolean]> = [
    ['a.png', true],
    ['b.md', true],
    ['report-2026.html', true],
    ['レポート.html', true],
    ['rect.h', false],
    ['response.json', false],
    ['e.log', false],
    ['socket.io.js', false],
    ['docs.rs', false],
    ['server.log:12', false],
    ['main.c', true],
    ['index.js', true],
    ['package.json', true],
    ['lib.rs:3', true],
    ['build-2.log', true],
    ['user_data.json', true],
    ['MyView.h', true],
    ['結果.json', true],
    ['vite.config.js', true],
    ['x.test.ts', true]
  ]
  for (const [name, linked] of byShape) {
    it(`${name}: ${linked ? 'a file name' : 'not a file name'}`, () => {
      expect(isBareFileName(name)).toBe(linked)
      expect(names(`/tmp/abc/ の \`${name}\``)).toHaveLength(linked ? 1 : 0)
    })
  }
})

describe('main: the folder is a further base for a relative link', () => {
  let root = ''
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'aios-link-folder-')))
    for (const file of ['cwd/b/both.png', 'out/b/both.png', 'out/b/only.png', 'out/leave.png', 'shell/b/only.png']) {
      mkdirSync(join(root, file, '..'), { recursive: true })
      writeFileSync(join(root, file), 'x')
    }
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const resolvedPath = (href: string, folder: unknown): string => {
    const deps: LinkRequestDeps = {
      gate: { assertAllowed: (uri) => uriToPath(uri) },
      home: root,
      threadContext: () => ({ cwd: join(root, 'cwd'), memoryDirs: [], shellDirs: () => [join(root, 'shell')] })
    }
    const result = resolveLinkRequest({ href, threadId: 't', baseUri: null, ...(folder === undefined ? {} : { folder }) }, deps)
    return result.ok ? uriToPath(result.uri).slice(root.length + 1) : result.reason
  }

  it('the cwd wins, then the folder, then the shell', () => {
    expect(resolvedPath('b/both.png', join(root, 'out/'))).toBe('cwd/b/both.png')
    expect(resolvedPath('b/only.png', join(root, 'out/'))).toBe('out/b/only.png')
    expect(resolvedPath('b/only.png', '~/out/')).toBe('out/b/only.png')
    expect(resolvedPath('b/only.png', undefined)).toBe('shell/b/only.png')
    expect(resolvedPath('b/only.png', 'out/')).toBe('shell/b/only.png')
  })

  it('a link does not leave the folder, and a wrong type is refused', () => {
    expect(resolvedPath('../leave.png', join(root, 'out/b'))).toContain('link-not-found')
    expect(resolvedPath('b/only.png', 1)).toContain('invalid-value')
  })
})
