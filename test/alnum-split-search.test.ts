/**
 * TODO 1560: words that mix letters and digits (`EC2`, `sha256`) must be found in Japanese text as well.
 *
 * A chunk that contains Japanese is segmented by kuromoji, which also cuts between letters and digits (`EC 2`), while a query without
 * Japanese is not segmented. The query now also looks up the phrase cut the way a Japanese chunk is (`buildMatchQuery`).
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
import { buildMatchQuery, detectLanguage, ensureTokenizer, indexShadowText } from '../src/index-kernel/tokenize.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({
  default: { subscribe: async () => ({ unsubscribe: async () => {} }) }
}))

const WORDS = ['EC2', 'sha256', 'MD5', 'log4j', 'iPhone15', 'utf8', 'python3', 'a9ea7396', 'x86_64', 'v0.152.0', 'iPhone15Pro']
const EVENT_TEXT = WORDS.map((word) => `会話で${word}の設定を見直した。`).join('\n')

let tokenizer: Awaited<ReturnType<typeof ensureTokenizer>>
let root: string
let db: Db
let fs: FsIndexer
let index: IndexService

beforeAll(async () => {
  tokenizer = await ensureTokenizer()
  root = makeTestDir('alnum-split')
  writeFileSync(join(root, 'ja.md'), WORDS.map((word) => `これは${word}のメモです。`).join('\n'))
  writeFileSync(join(root, 'en.md'), WORDS.map((word) => `notes about ${word} here`).join('\n'))
  writeFileSync(join(root, 'other.md'), 'EC と 2 は離れている。sha と 256 も離れている。\n')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  const store = new IndexStore(db)
  fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, store, root, [root])
  index = new IndexService({
    db,
    store,
    conversation: {
      readEventText: async (id) => (id === 'e1' ? { text: EVENT_TEXT, threadId: 't1', ts: 1 } : null),
      threadTitle: async () => null
    },
    transcripts: null,
    fsRules: () => fs.exclusionRules,
    onStatus: () => {}
  })
  await fs.scan()
  await index.build()
  await index.indexConversationEvents([{ id: 'e1', threadId: 't1', title: 'talk', ts: 1 }])
}, 30_000)

afterAll(async () => {
  await index.stop()
  await fs.stop()
  if (db.open) db.close()
  removeTestDir(root)
})

/** A small deterministic generator (mulberry32), so a failure can be reproduced. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('TODO 1560: the query expression', () => {
  it('ORs the phrase cut the way a Japanese chunk is, and re-judges the prefix match on its last part', () => {
    expect(buildMatchQuery('EC2', tokenizer)).toBe('("EC2" OR "EC 2")')
    // "EC 2"* would sweep everything that starts with 2 (P6).
    expect(buildMatchQuery('EC2', tokenizer, true)).toBe('("EC2"* OR "EC 2")')
    expect(buildMatchQuery('sha25', tokenizer, true)).toBe('("sha25"* OR "sha 25"*)')
    expect(buildMatchQuery('EC2 sha256', tokenizer)).toBe('("EC2" OR "EC 2") AND ("sha256" OR "sha 256")')
  })

  it('keeps the camelCase form next to it, and adds nothing when the index cuts at the same places anyway', () => {
    expect(buildMatchQuery('iPhone15Pro', tokenizer)).toBe('("iPhone15Pro" OR "i Phone15 Pro" OR "iPhone 15 Pro")')
    for (const same of ['kubernetes', 'foo.bar', 'file_name', '192.168.1.10', '2026-12-30', "don't", 'ünicode']) {
      expect(buildMatchQuery(same, tokenizer)).toBe(`"${same}"`)
    }
  })
})

describe('TODO 1560: long pasted words', () => {
  it('ASCII is cut exactly where kuromoji cuts it, without calling it', () => {
    const samples = ['a1b2c3', 'x86_64-linux2', 'v10rc3+build7', 'https://e.com/a9b?q=1z', 'CD2', 'NHK2', `${'k'.repeat(300)}7${'z'.repeat(5)}`]
    const words = (text: string): string => text.split(/[^a-zA-Z0-9]+/).filter((part) => part !== '').join(' ')
    for (const sample of samples) {
      const spy = vi.spyOn(tokenizer!, 'tokenize')
      const match = buildMatchQuery(sample, tokenizer) as string
      expect(spy).not.toHaveBeenCalled()
      spy.mockRestore()
      const cut = [...match.matchAll(/"([^"]*)"/g)].map((form) => words(form[1] as string))
      expect(cut, sample).toContain(words(tokenizer!.tokenize(sample).map((token) => token.surface_form).join(' ')))
    }
  })

  it('kuromoji is never given a long text: its time grows with the square of the length', () => {
    const spy = vi.spyOn(tokenizer!, 'tokenize')
    try {
      const hex = 'c0ffee1234567890'.repeat(500)
      for (const query of ['x'.repeat(8_000), hex, 'é'.repeat(8_000), Array.from({ length: 500 }, (_, i) => `é${i}`).join(' ')]) {
        spy.mockClear()
        buildMatchQuery(query, tokenizer)
        for (const [text] of spy.mock.calls) expect(text.length).toBeLessThanOrEqual(200)
        // At most the query itself once: linear in its length.
        expect(spy.mock.calls.reduce((sum, [text]) => sum + text.length, 0)).toBeLessThanOrEqual(query.length)
      }
    } finally {
      spy.mockRestore()
    }
  })

  /** Rows of `texts` (indexed as Japanese or not, as a chunk would be) that `query` finds. */
  function find(texts: readonly string[], query: string): unknown[] {
    const memory = new Database(':memory:')
    try {
      memory.exec(`CREATE VIRTUAL TABLE t USING fts5(body, content='', tokenize='unicode61')`)
      const insert = memory.prepare('INSERT INTO t(rowid, body) VALUES (?, ?)')
      texts.forEach((text, i) => insert.run(i + 1, indexShadowText(text, detectLanguage(text), tokenizer)))
      return memory.prepare('SELECT rowid FROM t WHERE t MATCH ? ORDER BY rowid').pluck().all(buildMatchQuery(query, tokenizer, true))
    } finally {
      memory.close()
    }
  }

  it('a long word is looked up by its first and its last parts, so its end still tells it from others', () => {
    const path = `https://example.com/${Array.from({ length: 30 }, (_, i) => `p${String.fromCharCode(97 + (i % 26))}`).join('/')}`
    const texts = [`${path}/id111`, `場所は${path}/id111です`, `場所は${path}/id222です`]
    expect(find(texts, `${path}/id111`)).toEqual([1, 2])
    expect(find(texts, `${path}/id222`)).toEqual([3])
    expect(find(texts, `${path}/id333`)).toEqual([])
    // Typed halfway: the prefix match is on the last part.
    expect(find(texts, `${path}/id22`)).toEqual([3])
    for (const word of ['a1b2c3d4e5f60718'.repeat(8), 'a1'.repeat(17), 'a1'.repeat(400)]) expect(find([`鍵は${word}です`], word)).toEqual([1])
  })

  it('words made only of short parts are looked up both ways until a small budget is used up, then as they are', () => {
    for (const word of ['é1'.repeat(95), 'a1'.repeat(100)]) {
      const parts = [...(buildMatchQuery(Array(40).fill(word).join(' '), tokenizer) as string).matchAll(/"([^"]*)"/g)]
        .map((form) => (form[1] as string).split(' '))
        .filter((phrase) => phrase.length > 1)
      expect(parts.flat().length).toBeLessThanOrEqual(64)
      expect(find([`鍵は${word}です`], word)).toEqual([1])
    }
  })

  it('what people really paste is not affected by the limits: every word is looked up as if it were alone', () => {
    const next = random(153)
    const bytes = (count: number): Buffer => Buffer.from(Array.from({ length: count }, () => Math.floor(next() * 256)))
    const pastes = {
      'a hex dump of 100 lines': Array.from({ length: 100 }, () => [...bytes(16)].map((byte) => byte.toString(16).padStart(2, '0')).join(' ')).join('\n'),
      '40 git hashes': Array.from({ length: 40 }, () => bytes(20).toString('hex')).join('\n'),
      '100 lines of base64': Array.from({ length: 100 }, () => bytes(57).toString('base64')).join('\n')
    }
    for (const [name, paste] of Object.entries(pastes)) {
      const alone = paste.split(/\s+/).map((word) => buildMatchQuery(word, tokenizer))
      // A repeated word is asked once (TODO 1569).
      expect(buildMatchQuery(paste, tokenizer), name).toBe([...new Set(alone.filter((match) => match !== null))].join(' AND '))
    }
  })
})

describe('TODO 1560: search', () => {
  it.each(WORDS)('%s is found in Japanese and English files, from the screen and from the gateway', async (word) => {
    for (const options of [{}, { forAgent: true }]) {
      const titles = (await index.search(word, 'files', options)).hits.map((hit) => hit.title).sort()
      expect(titles).toEqual(['en.md', 'ja.md'])
    }
  })

  it.each(WORDS)('%s is found in a Japanese conversation and inside its thread', async (word) => {
    expect((await index.search(word, 'conversation')).hits.map((hit) => hit.eventId)).toEqual(['e1'])
    expect((await index.searchThread(word, 't1')).eventIds).toEqual(['e1'])
  })
})

describe('TODO 1560: random words', () => {
  /** `buildMatchQuery` for a query without Japanese as it was before (every word plain, or with its camelCase phrase). */
  const before = (query: string, prefix: boolean): string =>
    buildMatchQuery(query, null, prefix) as string

  it('everything found before is still found, and a word taken from a Japanese text is found too', () => {
    const next = random(1560)
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T
    const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    const run = (chars: string): string =>
      Array.from({ length: 1 + Math.floor(next() * 4) }, () => chars[Math.floor(next() * chars.length)]).join('')
    const word = (): string => {
      let made = ''
      for (let i = 1 + Math.floor(next() * 4); i > 0; i -= 1) {
        made += next() < 0.55 ? run(letters) : run('0123456789')
        if (i > 1 && next() < 0.2) made += pick(['_', '.', '-', '/', ':'])
      }
      return made
    }
    const memory = new Database(':memory:')
    try {
      memory.exec(`CREATE VIRTUAL TABLE t USING fts5(body, content='', tokenize='unicode61')`)
      const insert = memory.prepare('INSERT INTO t(rowid, body) VALUES (?, ?)')
      const find = memory.prepare('SELECT rowid FROM t WHERE t MATCH ?').pluck()
      const words: { word: string; ja: number; en: number }[] = []
      for (let i = 0; i < 600; i += 1) {
        const made = word()
        const ja = `${pick(['これは', '会議で', '「', ''])}${made}${pick(['の設定', 'を見直す', '」と書く', ' です'])}`
        const en = `about ${made} and ${word()}`
        insert.run(i * 2 + 1, indexShadowText(ja, detectLanguage(ja), tokenizer))
        insert.run(i * 2 + 2, indexShadowText(en, detectLanguage(en), tokenizer))
        words.push({ word: made, ja: i * 2 + 1, en: i * 2 + 2 })
      }
      for (const entry of words) {
        const whole = new Set(find.all(buildMatchQuery(entry.word, tokenizer) as string))
        expect(whole.has(entry.ja), `${entry.word} in Japanese`).toBe(true)
        expect(whole.has(entry.en), `${entry.word} in English`).toBe(true)
        const typed = entry.word.slice(0, 1 + Math.floor(next() * entry.word.length))
        for (const [query, prefix] of [[entry.word, false], [entry.word, true], [typed, true], [entry.word.toLowerCase(), true]] as const) {
          const now = new Set(find.all(buildMatchQuery(query, tokenizer, prefix) as string))
          for (const rowid of find.all(before(query, prefix))) expect(now.has(rowid), query).toBe(true)
        }
      }
    } finally {
      memory.close()
    }
  }, 60_000)
})
