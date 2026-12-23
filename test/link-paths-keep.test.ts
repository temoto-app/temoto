/**
 * TODO 1487 / 1486: what was a link (and what was not) before those changes, pinned as a table of input -> [href, text].
 */
import { describe, expect, it } from 'vitest'
import { findPaths, inlineCodeHref } from '../src/shared/markdown/link-paths.js'

const found = (text: string): string[] => findPaths(text).map((hit) => text.slice(hit.start, hit.end))

describe('findPaths: unchanged by TODO 1487', () => {
  const table: Array<[string, string[]]> = [
    // A path with spaces is not linked by its head
    ['/Users/a/My Docs/x.md', []],
    ['/Users/a/My Docs/x.md を開く', []],
    ['/Users/a/My 書類/x.md', []],
    ['/Users/a/My 書類（旧）/x.md', []],
    ['/Users/a/My 書類！/x.md', []],
    // Known and left as is (review after wave 136): a name with a space and then an ideographic comma is cut at the comma, so the head is linked
    ['/Users/a/My 書類、古い/x.md', ['/Users/a/My']],
    ['/Users/a/Google Drive/My Drive/x.md', []],
    ['/Users/a/My おもちゃ/x.md', []],
    ['/Users/a/My もの/bin/x', ['/bin/x']],
    ['/Users/a/Library/Application Support/x', []],
    ['/Users/a/abc (1)/x.md', []],
    ['/Users/a/My Projects/bin/x', []],
    ['/Users/a/x.app の控え/y', []],
    ['/tmp/a b/x.png', []],
    // Japanese after a path
    ['/tmp/a.png は元の画像', ['/tmp/a.png']],
    ['出力は/tmp/a.pngは元', ['/tmp/a.png']],
    ['結果は/tmp/x/にあります', ['/tmp/x/にあります']],
    ['/tmp/a.txt、次に /tmp/b.txt。', ['/tmp/a.txt', '/tmp/b.txt']],
    ['/tmp/a.png /tmp/b.png', ['/tmp/a.png', '/tmp/b.png']],
    ['/tmp/abc/ に生成しました', ['/tmp/abc/']],
    ['/Users/日本語 の/話', []]
  ]
  for (const [text, expected] of table) {
    it(JSON.stringify(text), () => expect(found(text)).toEqual(expected))
  }
})

describe('inlineCodeHref: unchanged by TODO 1486', () => {
  const table: Array<[string, string | null]> = [
    ['a.png', null],
    ['README', null],
    ['b/x.png', 'b/x.png'],
    ['./x.md', './x.md'],
    ['/tmp/abc/', '/tmp/abc/'],
    ['/tmp/My Dir/', null],
    ['/tmp/abc/a.png:3', '/tmp/abc/a.png:3']
  ]
  for (const [content, expected] of table) {
    it(JSON.stringify(content), () => expect(inlineCodeHref(content)).toBe(expected))
  }
})

describe('TODO 1487: Japanese text that holds a `/` further on does not take the link away', () => {
  const table: Array<[string, string[]]> = [
    ['/tmp/レポート.html に生成。/tmp/a b/x.png', ['/tmp/レポート.html']],
    ['/tmp/a.html を作り、docs/x.md も更新', ['/tmp/a.html']],
    ['/tmp/x/ に置き、/tmp/y/ は空', ['/tmp/x/', '/tmp/y/']],
    ['/tmp/abc/ (a.png、b/x.png)', ['/tmp/abc/']],
    ['/tmp/abc/ と docs/x.md', ['/tmp/abc/']],
    ['/tmp/a.png と/tmp/b.png', ['/tmp/a.png', '/tmp/b.png']],
    ['/tmp/a.png には/tmp/b.png', ['/tmp/a.png', '/tmp/b.png']]
  ]
  for (const [text, expected] of table) {
    it(JSON.stringify(text), () => expect(found(text)).toEqual(expected))
  }
})
