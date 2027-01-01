/**
 * TODO 1569: a search term has an upper bound (`search-limits.ts`). A longer one is cut, searched, and the result says so — in the index
 * process for every caller, so no search takes seconds just because of the length of its term.
 *
 * A real SQLite (in memory) and a real disk (`~/.aios-test/<run>/`). The model is not called.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService } from '../src/index-kernel/service.js'
import { IndexKernel } from '../src/index-kernel/kernel.js'
import type { FileSearchResult } from '../src/shared/types.js'
import { buildMatchQuery, ensureTokenizer } from '../src/index-kernel/tokenize.js'
import {
  clipSearchQuery,
  MAX_SEARCH_FILTER_CHARS,
  MAX_SEARCH_FILTER_WORDS,
  MAX_SEARCH_QUERY_CHARS,
  MAX_SEARCH_QUERY_WORDS
} from '../src/shared/search-limits.js'
import { isFilterWord, parseQueryFilter } from '../src/shared/query-filter.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({
  default: { subscribe: async () => ({ unsubscribe: async () => {} }) }
}))

const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i}`).join(' ')

describe('clipSearchQuery', () => {
  it('leaves a term at the limits as it is', () => {
    const chars = 'a'.repeat(MAX_SEARCH_QUERY_CHARS)
    expect(clipSearchQuery(chars)).toEqual({ query: chars, clipped: false })
    const many = words(MAX_SEARCH_QUERY_WORDS)
    expect(clipSearchQuery(`${many}  `)).toEqual({ query: `${many}  `, clipped: false })
  })

  it('cuts one character or one word over', () => {
    expect(clipSearchQuery('a'.repeat(MAX_SEARCH_QUERY_CHARS + 1))).toEqual({
      query: 'a'.repeat(MAX_SEARCH_QUERY_CHARS),
      clipped: true
    })
    expect(clipSearchQuery(words(MAX_SEARCH_QUERY_WORDS + 1))).toEqual({ query: words(MAX_SEARCH_QUERY_WORDS), clipped: true })
  })

  it('counts after NFKC, where one character can be many', () => {
    // One square "apartment" sign is four katakana after NFKC, and NFKC can also put spaces in.
    const clip = clipSearchQuery('㌀'.repeat(MAX_SEARCH_QUERY_CHARS))
    expect(clip.clipped).toBe(true)
    expect(clip.query.normalize('NFKC').length).toBeLessThanOrEqual(MAX_SEARCH_QUERY_CHARS)
    expect(clipSearchQuery('ﷺ'.repeat(100)).clipped).toBe(true)
  })

  it('does not leave half a word at the cut', () => {
    const latin = `${'x'.repeat(MAX_SEARCH_QUERY_CHARS - 4)} hello`
    expect(clipSearchQuery(latin).query).toBe('x'.repeat(MAX_SEARCH_QUERY_CHARS - 4))
    const sentence = '設定の画面を確かめる。'
    const clip = clipSearchQuery(sentence.repeat(200))
    expect(clip.query.endsWith('確かめる')).toBe(true)
  })

  it('does not split a surrogate pair, and handles megabytes at once', () => {
    const clip = clipSearchQuery(`a${'𠮷'.repeat(5_000_000)}`)
    expect(clip.query).toBe(`a${'𠮷'.repeat(MAX_SEARCH_QUERY_CHARS - 1)}`)
  })
})

describe('clipSearchQuery keeps the file filters', () => {
  it('searches the word behind a long run of white space', () => {
    for (const blank of [' ', '\n', '\u3000']) {
      expect(clipSearchQuery(`${blank.repeat(MAX_SEARCH_QUERY_CHARS + 1)}hello`)).toEqual({ query: 'hello', clipped: false })
    }
  })

  it('keeps the filters written after a long text', () => {
    const paragraph = '設定の画面を確かめる。'.repeat(120)
    for (const filter of ['ext:md', 'name:22719', '*.pdf', 'ｅｘｔ：md']) {
      for (const text of [paragraph, words(MAX_SEARCH_QUERY_WORDS * 2)]) {
        const clip = clipSearchQuery(`${text} ${filter}`)
        expect(clip.clipped).toBe(true)
        expect(clip.query.endsWith(` ${filter}`)).toBe(true)
      }
    }
  })

  it('leaves out a filter that does not fit, whole', () => {
    const long = `name:${'x'.repeat(MAX_SEARCH_FILTER_CHARS - 8)}`
    for (const over of ['name:abcdef', 'ext:markdown', '*.markdown']) {
      const clip = clipSearchQuery(`${words(MAX_SEARCH_QUERY_WORDS)} ${long} ${over}`)
      expect(clip).toEqual({ query: `${words(MAX_SEARCH_QUERY_WORDS)} ${long}`, clipped: true })
    }
    const counted = clipSearchQuery(`${'word '.repeat(200)}${Array.from({ length: 100 }, (_, i) => `name:n${i}`).join(' ')}`)
    expect(counted.clipped).toBe(true)
    expect(parseQueryFilter(counted.query).names).toHaveLength(MAX_SEARCH_FILTER_WORDS)
    // Nothing but a filter too long to keep: blank, and said so.
    expect(clipSearchQuery(`name:${'x'.repeat(1_000_000)}`)).toEqual({ query: '', clipped: true })
  })

  it('does not let words such as "image" take the place of a filter', () => {
    const clip = clipSearchQuery(`${'an image and a photo '.repeat(40)}ext:md`)
    expect(clip.clipped).toBe(true)
    expect(parseQueryFilter(clip.query).exts).toEqual(['md'])
  })

  it('does not read a huge word before bounding it', () => {
    const started = Date.now()
    // One character that grows 18 times under NFKC: normalizing such a word whole would take hundreds of megabytes.
    for (const head of ['*.', 'ext:', 'name:', '', '＊．']) {
      const clip = clipSearchQuery(`${head}${'ﷺ'.repeat(3_000_000)} hello`)
      expect(clip.clipped, head).toBe(true)
      expect(clip.query.length, head).toBeLessThan(3 * MAX_SEARCH_QUERY_CHARS)
    }
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('keeps an over-long word that starts with *. as a word to look for', () => {
    // Review of wave 155: such a word was taken for a filter unread and dropped whole, so the search ran without it (or with nothing).
    const long = `*.md)${'あ'.repeat(2_100)}`
    const alone = clipSearchQuery(long)
    expect(alone.clipped).toBe(true)
    expect(alone.query).not.toBe('')
    expect(parseQueryFilter(alone.query).exts).toEqual([])
    const withWord = clipSearchQuery(`${long} hello`)
    expect(withWord.query).not.toBe('hello')
    expect(withWord.query.includes('あ')).toBe(true)
    const letters = clipSearchQuery(`*.${'a'.repeat(2_100)}`)
    expect(letters.query).not.toBe('')
    expect(parseQueryFilter(letters.query).exts).toEqual([])
  })

  it('counts outside the basic plane the same way when collecting and when cutting', () => {
    // 619 characters and 10 words after NFKC, 1,219 UTF-16 units before it.
    const bold = Array.from({ length: 10 }, () => '𝐀'.repeat(60)).join(' ')
    expect(clipSearchQuery(bold)).toEqual({ query: bold, clipped: false })
    const behind = clipSearchQuery(`${bold} ${words(MAX_SEARCH_QUERY_WORDS)}`)
    expect(behind.query.startsWith(`${bold} w0 `)).toBe(true)
    expect(behind.clipped).toBe(true)
  })

  it('keeps the limits, invents no filter and is done after one cut (random terms)', () => {
    let seed = 1569
    const next = (n: number): number => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    const pick = <T>(list: readonly T[]): T => list[next(list.length)] as T
    const pieces = [' ', ' ', '\n', '\u3000', '。', '、', 'a', 'word', 'image', 'の写真', '設定', '㌀', 'ﷺ', '¨', '𠮷', '𝐀', '.', '「', '*', '*.md)', ':']
    const filterWords = [
      'ext:md', 'ext:markdown', 'name:abc', 'name:abcdef', '*.pdf', '*.markdown', 'ext:txt,log',
      `name:${'x'.repeat(490)}`, `name:${'𝐀'.repeat(300)}`, `ext:${'md,'.repeat(200)}`
    ]
    const size = (text: string): number => Array.from(text).reduce((sum, char) => sum + Array.from(char.normalize('NFKC')).length, 0)
    const count = (text: string): number => Array.from(text, (char) => char.normalize('NFKC')).join('').split(/\s+/).filter((w) => w !== '').length
    for (let round = 0; round < 600; round += 1) {
      const length = next(3) === 0 ? 3_000 : next(1_200)
      let raw = ''
      while (raw.length < length) {
        if (next(12) === 0) raw += ` ${pick(filterWords)} `
        else raw += pick(pieces).repeat(next(8) === 0 ? 1 + next(700) : 1 + next(5))
      }
      if (next(2) === 0) raw += ` ${pick(filterWords)}`
      const clip = clipSearchQuery(raw)
      const label = `round ${round}`
      if (size(raw) <= MAX_SEARCH_QUERY_CHARS && count(raw) <= MAX_SEARCH_QUERY_WORDS) {
        expect(clip, label).toEqual({ query: raw, clipped: false })
        continue
      }
      const filtersOf = (text: string): string[] => text.split(/\s+/).filter((word) => word !== '' && isFilterWord(word))
      const before = filtersOf(raw)
      const after = filtersOf(clip.query)
      // Every filter that came out is one that went in, as it was; one left out is said.
      expect(after.filter((word) => !before.includes(word)), label).toEqual([])
      if (after.length < before.length) expect(clip.clipped, label).toBe(true)
      const text = clip.query.split(/\s+/).filter((word) => !isFilterWord(word)).join(' ')
      expect(size(text), label).toBeLessThanOrEqual(MAX_SEARCH_QUERY_CHARS)
      expect(count(text), label).toBeLessThanOrEqual(MAX_SEARCH_QUERY_WORDS)
      expect(clipSearchQuery(clip.query), label).toEqual({ query: clip.query, clipped: false })
      // Blank only when there was nothing to look for but filters too long to keep.
      const nothingLeft = raw.split(/\s+/).every((word) => word === '' || (isFilterWord(word) && size(word) > MAX_SEARCH_FILTER_CHARS))
      expect(clip.query.trim() === '', label).toBe(nothingLeft)
    }
  })
})

describe('buildMatchQuery', () => {
  it('looks a repeated word up once', () => {
    expect(buildMatchQuery('alpha beta alpha beta alpha', null)).toBe('"alpha" AND "beta"')
  })
})

describe('searches through the index', () => {
  let root: string
  let db: Db
  let fs: FsIndexer
  let index: IndexService
  const known = words(MAX_SEARCH_QUERY_WORDS)

  beforeAll(async () => {
    await ensureTokenizer()
    root = makeTestDir('query-limit')
    writeFileSync(join(root, 'notes.md'), `${known}\n検索語の上限を確かめる。\n`)
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    const store = new IndexStore(db)
    fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, root, [root])
    index = new IndexService({
      db,
      store,
      conversation: { readEventText: async () => null, threadTitle: async () => null },
      transcripts: null,
      fsRules: () => fs.exclusionRules,
      onStatus: () => {}
    })
    await fs.scan()
    await index.build()
  }, 30_000)

  afterAll(async () => {
    await index.stop()
    await fs.stop()
    db.close()
    removeTestDir(root)
  })

  it('says nothing for a term within the limits', async () => {
    const result = await index.search(known, 'files', { forAgent: true })
    expect(result.hits.length).toBe(1)
    expect(result.queryClipped).toBeUndefined()
    expect(result.truncated).toBe(false)
  })

  it('searches the beginning of a longer body search and says so, for the screen and for the model', async () => {
    for (const forAgent of [false, true]) {
      const result = await index.search(`${known} absent`, 'files', { forAgent })
      expect(result.hits.length).toBe(1)
      expect(result).toMatchObject({ truncated: true, queryClipped: true })
    }
  })

  it('says so even when nothing matches', async () => {
    const result = await index.search(`absent ${known}`, 'files', {})
    expect(result).toMatchObject({ hits: [], truncated: true, queryClipped: true })
  })

  it('applies a filter written after a long term, in the body search and the file name search', async () => {
    const long = `${known} ${'absent '.repeat(5)}`
    // The screen's search reads the filters (the gateway's `search` looks every word up as typed, filters included).
    const kept = await index.search(`${long} ext:md`, 'files', {})
    expect(kept.hits.length).toBe(1)
    expect(kept.queryClipped).toBe(true)
    expect(await index.search(`${long} ext:pdf`, 'files', {})).toMatchObject({ hits: [], queryClipped: true })
    const blank = ' '.repeat(MAX_SEARCH_QUERY_CHARS + 1)
    const behind = await index.search(`${blank}w100`, 'files', {})
    expect(behind.hits.length).toBe(1)
    expect(behind.queryClipped).toBeUndefined()
    expect(behind.tooShort).toBeUndefined()
    expect((await fs.searchFiles(`${blank}notes`)).entries.map((entry) => entry.name)).toEqual(['notes.md'])
  })

  it('applies the filters of a long file name search through the kernel, which turns them into name terms', async () => {
    const kernel = new IndexKernel({ notify: () => {}, call: async () => null })
    await kernel.methods['open']?.({ file: null, key: null, userVersion: 0, home: root, roots: [root] })
    try {
      await kernel.methods['fs.rescan']?.({})
      const long = 'notes '.repeat(200)
      for (const method of ['fs.searchFiles', 'fs.searchFilesForAgent']) {
        const ask = async (query: string): Promise<FileSearchResult> =>
          (await kernel.methods[method]?.({ query, limit: 20 })) as FileSearchResult
        const kept = await ask(`${long}ext:md name:notes`)
        expect(kept.entries.map((entry) => entry.name), method).toEqual(['notes.md'])
        expect(kept.queryClipped, method).toBe(true)
        expect((await ask(`${long}ext:pdf`)).entries, method).toEqual([])
        expect((await ask(`${long}name:absent`)).entries, method).toEqual([])
      }
    } finally {
      await kernel.methods['stop']?.({})
    }
  })

  it('marks the in-thread search', async () => {
    expect((await index.searchThread(`${known} absent`, 't1')).truncated).toBe(true)
  })

  it('marks the file name search', async () => {
    const long = await fs.searchFiles(Array(MAX_SEARCH_QUERY_WORDS + 1).fill('notes').join(' '))
    expect(long.queryClipped).toBe(true)
    expect(long.entries.map((entry) => entry.name)).toEqual(['notes.md'])
    expect((await fs.searchFiles('notes')).queryClipped).toBeUndefined()
  })

  // Without the bound, 8,000 katakana took about 30 s in the word segmentation alone.
  it('answers a very long Japanese term quickly', async () => {
    const kana = 'アイウエオカキクケコサシスセソタチツテトナニヌネノ'
    const started = Date.now()
    const result = await index.search(kana.repeat(4_000), 'files', { forAgent: true })
    expect(result.queryClipped).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 20_000)
})
