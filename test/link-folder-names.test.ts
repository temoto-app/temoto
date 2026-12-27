/**
 * @vitest-environment jsdom
 *
 * TODO 1486: a file name next to the only folder an answer names links into it; a relative path carries that folder as a further base.
 * TODO 1501: relative folders beside an absolute one do not block it, and names in the body link too.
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

  it('a name put into the folder says so; a path the answer wrote does not (TODO 1504)', () => {
    expect(linksOf('/tmp/abc/ の `a.png`、b.md、`/tmp/abc/c.png`、/tmp/abc/d.png、[e](/tmp/abc/e.png)').slice(1)).toEqual([
      ['/tmp/abc/a.png', 'a.png', '/tmp/abc/'],
      ['/tmp/abc/b.md', 'b.md', '/tmp/abc/'],
      ['/tmp/abc/c.png', '/tmp/abc/c.png', null],
      ['/tmp/abc/d.png', '/tmp/abc/d.png', null],
      ['/tmp/abc/e.png', 'e', null]
    ])
  })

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
    '/tmp/abc/ と [ここ](/tmp/def/) の `a.png`',
    '/tmp/abc/ の `a.png`\n\n```\ncp x /tmp/def/\n```',
    '/tmp/abc の `a.png`',
    '/tmp/abc/ と /tmp/rel-1.2 の `a.png`',
    '/tmp/abc/に生成した `a.png`',
    // Not file names
    '/tmp/abc/ の `README` `v1.2` `a.b.c` `foo.bar` `console.log` `Node.js` `res.json` `.md` `*.png` `x@y.md` `example.com` `e.g`',
    // Not a code block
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

  it('a long run of particles after a relative folder stays fast (one reading only)', () => {
    const t0 = performance.now()
    for (const run of ['には'.repeat(24), 'には'.repeat(5000), '**には**'.repeat(24), '内には'.repeat(16)]) {
      renderMarkdown(`/tmp/abc/ と ref/ ${run}x a.png`, { linkPaths: true, folderNames: true })
    }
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

describe('TODO 1501: the reported answer', () => {
  const base = '/Users/axkzm/git/ag6s_migration/'
  const file = 'meeting_notes_2026-12-24.md'
  const answer = (name: string, folder: string, gap: string, bullet = ''): string =>
    [`${bullet}保存先：${gap}${base}`, `${bullet}ファイル名：${gap}${name}`, `${bullet}同じ場所にあるフォルダ：${gap}${folder}`].join('\n')
  const table: Array<[string, string]> = [
    ['inline code, label and value on separate lines', answer(`\`${file}\``, '`meeting_ref_2026-12-24/`', '\n')],
    ['body text, label and value on separate lines', answer(file, 'meeting_ref_2026-12-24/', '\n')],
    ['inline code, a list', answer(`\`${file}\``, '`meeting_ref_2026-12-24/`', ' ', '- ')],
    ['body text, a list', answer(file, 'meeting_ref_2026-12-24/', ' ', '- ')],
    ['body text, one line each', answer(file, 'meeting_ref_2026-12-24/', ' ')],
    ['a list with the value on a second line', `- 保存先：\n  ${base}\n- ファイル名：\n  ${file}\n- フォルダ：\n  meeting_ref_2026-12-24/`]
  ]
  for (const [title, source] of table) {
    it(title, () => expect(names(source).filter(([, text]) => text === file)).toEqual([[`${base}${file}`, file]]))
  }
})

describe('TODO 1501: names in the body', () => {
  const at = (name: string): [string, string] => [encodeURI(`/tmp/abc/${name}`), name]
  const table: Array<[string, Array<[string, string]>]> = [
    ['a.md を作成', [at('a.md')]],
    ['a.mdを作成', [at('a.md')]],
    ['（a.md）と(b.md)', [at('a.md'), at('b.md')]],
    ['a.md、b.md。', [at('a.md'), at('b.md')]],
    ['a.mdとb.md', [at('a.md'), at('b.md')]],
    ['詳細はREADME.mdにあります', [at('README.md')]],
    ['ファイル名:a.md', [at('a.md')]],
    ['Saved to report.xlsx.', [at('report.xlsx')]],
    ['**a.md** と a.md:12', [at('a.md'), at('a.md:12')]],
    ['レポート.pdf と 議事録_2026.md', [at('レポート.pdf'), at('議事録_2026.md')]],
    ['| ファイル |\n|---|\n| a.md |', [at('a.md')]]
  ]
  for (const [text, expected] of table) {
    it(JSON.stringify(text), () => expect(names(`/tmp/abc/\n\n${text}`)).toEqual(expected))
  }

  const none = [
    'rect.h response.json docs.rs e.log socket.io.js',
    'Node.js Svelte.js console.log e.g. v1.2 a.b.c example.com',
    'example.com/a.md github.com/a/b.md x@y.md `npm test a.md`',
    'https://example.org/a.md と [a.md](https://example.org/)',
    'ファイル名README.md と 設計のdraft.md とまとめ.md',
    "a.md.bak Bob's.md *.png {name}.md ../x/a.md /compact/a.md",
    '```\na.md\n```',
    '![a.md](x.png)'
  ]
  for (const text of none) {
    it(JSON.stringify(text), () => {
      expect(names(`/tmp/abc/\n\n${text}`).filter(([href]) => href.startsWith('/tmp/abc/') || href.startsWith('x/'))).toEqual([])
    })
  }

  it('a part of an absolute path is not linked a second time', () => {
    expect(linksOf('/tmp/abc/ と /tmp/abc/sub.d/a.md').map(([href]) => href)).toEqual(['/tmp/abc/', '/tmp/abc/sub.d/a.md'])
  })

  it('a relative path is linked whole, with the folder as a further base', () => {
    expect(linksOf('/tmp/abc/ の src/x.ts を直した').slice(1)).toEqual([['src/x.ts', 'src/x.ts', '/tmp/abc/']])
  })

  it('without a folder, or while the answer arrives, the body stays as it was', () => {
    expect(linksOf('a.md と src/x.ts')).toEqual([])
    expect(linksOf('/tmp/abc/ の a.md', false)).toEqual([['/tmp/abc/', '/tmp/abc/', null]])
    expect(linksOf('/tmp/abc/ /tmp/def/ a.md')).toHaveLength(2)
  })

  it('long lines stay fast', () => {
    for (const line of ['a.md、'.repeat(20000), 'はa'.repeat(50000), 'a.mdと'.repeat(200), `ref/ ${' の'.repeat(50000)} a.md`, 'a/'.repeat(50000)]) {
      const t0 = performance.now()
      renderMarkdown(`/tmp/abc/\n\n${line}`, { linkPaths: true, folderNames: true })
      expect(performance.now() - t0).toBeLessThan(2000)
    }
  })
})

describe('TODO 1501: names that belong to a relative folder', () => {
  const inRef = (name: string): [string, string, string] => [`/tmp/abc/ref/${name}`, name, '/tmp/abc/']
  const table: Array<[string, Array<[string, string, string | null]>]> = [
    ['ref/a.xlsx', [['ref/a.xlsx', 'ref/a.xlsx', '/tmp/abc/']]],
    ['ref/ の a.xlsx と b.pdf', [inRef('a.xlsx'), inRef('b.pdf')]],
    ['`ref/` (`a.xlsx`、`b.pdf`)', [inRef('a.xlsx'), inRef('b.pdf')]],
    ['- ref/\n  - a.xlsx\n  - `b.pdf`', [inRef('a.xlsx'), inRef('b.pdf')]],
    ['フォルダ: ref/\n\n- a.xlsx', [inRef('a.xlsx')]],
    ['ref/ と a.xlsx', []],
    ['ref/ を作り、a.xlsx に書いた', []],
    ['ref/\na.xlsx', [['/tmp/abc/a.xlsx', 'a.xlsx', '/tmp/abc/']]],
    ['- ref/\n- a.xlsx', [['/tmp/abc/a.xlsx', 'a.xlsx', '/tmp/abc/']]],
    ['../ref/ の a.xlsx', []]
  ]
  for (const [text, expected] of table) {
    it(JSON.stringify(text), () => expect(linksOf(`/tmp/abc/\n\n${text}`).slice(1)).toEqual(expected))
  }

  it('a `~/` folder is the answer folder, not a relative one', () => {
    expect(linksOf('`~/out/` の a.xlsx')).toEqual([
      ['~/out/', '~/out/', null],
      ['~/out/a.xlsx', 'a.xlsx', '~/out/']
    ])
  })
})

describe('TODO 1501 review: a written path keeps its href', () => {
  const table: Array<[string, string[]]> = [
    ['- `src/renderer/`\n  - `src/shared/x.ts` も合わせて変更\n  - `test/x.test.ts` を追加', ['src/shared/x.ts', 'test/x.test.ts']],
    ['変更したフォルダ: `src/`\n\n1. `docs/x.md`\n2. `test/a.ts`', ['docs/x.md', 'test/a.ts']],
    ['- src/renderer/\n  - src/shared/x.ts', ['src/shared/x.ts']]
  ]
  for (const [text, expected] of table) {
    it(JSON.stringify(text), () => {
      expect(linksOf(`/tmp/abc/ を直しました。\n\n${text}`).slice(1).map(([href]) => href)).toEqual(expected)
    })
  }
})

describe('TODO 1501 review: a name that may belong to a relative folder is not linked to the answer folder', () => {
  const inDocs = '/tmp/abc/docs/index.ts'
  const table: Array<[string, string[]]> = [
    ['- `docs/` — README.md、guide.md', []],
    ['docs/ フォルダの README.md を更新しました。', []],
    ['docs/フォルダの README.md を更新しました。', []],
    ['README.md を docs/ に追加しました。', []],
    ['`README.md` を `docs/` に追加しました。', []],
    ['Updated README.md in docs/.', []],
    ['次のdocs/ の README.md', []],
    ['README.md を [ここ](docs/) に置いた', []],
    ['`cd docs/` して README.md を開く', []],
    ['| フォルダ | ファイル |\n|---|---|\n| `docs/` | `README.md` |', []],
    ['| `docs/` | 中身 |\n|---|---|\n| a | README.md |', []],
    ['### docs/\n\n次のファイルを足しました。\n\n- README.md', []],
    ['out/ 以下に a.png を出力', []],
    ['`docs/`: `index.ts` and `main.ts`', [inDocs]],
    ['- docs/ の説明\n  - README.md', []],
    ['- docs/\n\n  README.md を更新', []],
    ['- docs/\n  - sub/\n    - README.md', []],
    ['a/ と b/\n\n- README.md', []],
    ['> out/\n\n- a.png', ['/tmp/abc/a.png']],
    ['> ### out/\n\n- a.png', ['/tmp/abc/a.png']],
    ['### docs/\n\n### ほか\n\n- a.png', ['/tmp/abc/a.png']]
  ]
  for (const [text, expected] of table) {
    it(JSON.stringify(text), () => {
      expect(names(`/tmp/abc/ です。\n\n${text}`).map(([href]) => href)).toEqual(expected)
    })
  }
})

describe('TODO 1501 review: the end of a longer name, and words that are not files', () => {
  const none = [
    '「旧 README.md」',
    '「My Report 2026.pdf」',
    '『月次 報告.pdf』',
    '"My Report.pdf"',
    "'My Report.pdf'",
    '“旧 README.md”',
    '「【重要】契約書.pdf」',
    '図（改）版.pdf と 図(改)版.pdf と [旧]a.md',
    'TypeScript/Next.js と Vue/Nuxt.js と Node.js/Express.js',
    'user@host:report.md へコピー',
    'user@host:docs/report.md へコピー'
  ]
  for (const text of none) {
    it(JSON.stringify(text), () => expect(linksOf(`/tmp/abc/\n\n${text}`).slice(1)).toEqual([]))
  }

  it('a quoted name, and a path under a lower-case folder, still link', () => {
    expect(names('/tmp/abc/\n\n「README.md」と「a.md、b.md」').map(([, text]) => text)).toEqual(['README.md', 'a.md', 'b.md'])
    expect(linksOf('/tmp/abc/ の src/App.js').at(-1)).toEqual(['src/App.js', 'src/App.js', '/tmp/abc/'])
  })

  it('a folder longer than 1024 characters names nothing', () => {
    expect(linksOf(`/tmp/${'d/'.repeat(600)} \`a.png\``)).toHaveLength(1)
    expect(linksOf(`/tmp/abc/\n\n\`${'d/'.repeat(600)}\` の a.png`)).toHaveLength(1)
  })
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
