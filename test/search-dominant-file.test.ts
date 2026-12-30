/**
 * TODO 1561: a big file that repeats the word in every line must not push the other files out of the results,
 * and a search that did not see everything has to say so (`truncated`).
 *
 * A real SQLite (in memory) and a real disk (`~/.aios-test/<run>/`). The model is not called.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService } from '../src/index-kernel/service.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

vi.mock('@parcel/watcher', () => ({
  default: { subscribe: async () => ({ unsubscribe: async () => {} }) }
}))

const LOGS = 6
const NOTES = ['note0.md', 'note1.md', 'note2.md', 'note3.md', 'note4.md']
const LOG_NAMES = Array.from({ length: LOGS }, (_, i) => `big${i}.log`)
const EVERYTHING = [...LOG_NAMES, ...NOTES].sort()

let root: string
let db: Db
let store: IndexStore
let fs: FsIndexer
let index: IndexService

beforeAll(async () => {
  root = makeTestDir('dominant-file')
  const logs = join(root, 'work', 'logs')
  mkdirSync(logs, { recursive: true })
  mkdirSync(join(root, 'notes'))
  // About 250 KB each, and the word is in every chunk many times.
  for (const name of LOG_NAMES) {
    writeFileSync(join(logs, name), Array.from({ length: 4000 }, (_, i) => `${i} request timeout Retry timeout, Retry later timeout`).join('\n'))
  }
  // A long text around one word ranks below every chunk of the logs.
  const filler = 'plain words about something else entirely. '.repeat(18)
  for (const name of NOTES) writeFileSync(join(root, 'notes', name), `${filler}timeout Retry\n`)
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new IndexStore(db)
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
}, 60_000)

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await index.stop()
  await fs.stop()
  if (db.open) db.close()
  removeTestDir(root)
})

const titlesOf = (hits: readonly { title: string }[]): string[] => hits.map((hit) => hit.title).sort()

describe('TODO 1561: files that repeat the word do not hide the others', () => {
  it('the logs alone fill more chunks than one query fetches', () => {
    const chunks = db
      .prepare(`SELECT COUNT(*) FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.name LIKE 'big%'`)
      .pluck()
      .get() as number
    expect(chunks).toBeGreaterThan(1000)
  })

  it.each([
    ['the screen', {}],
    ['the gateway', { forAgent: true, limit: 20 }]
  ])('%s: every file is found, once, and nothing is left out', async (_name, options) => {
    const found = await index.search('timeout', 'files', options)
    expect(titlesOf(found.hits)).toEqual(EVERYTHING)
    expect(found).toMatchObject({ total: EVERYTHING.length, truncated: false })
    // Best first, as without the wider query.
    const scores = found.hits.map((hit) => hit.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
  })

  it('a word with capitals (smart case) finds them too', async () => {
    expect(titlesOf((await index.search('Retry', 'files')).hits)).toEqual(EVERYTHING)
  })

  it('the section outside the working folder and the search inside a folder are filled the same way', async () => {
    const work = join(root, 'work')
    const split = await index.search('timeout', 'files', { cwd: work, cwdUri: pathToUri(work) })
    expect(titlesOf(split.cwd?.hits ?? [])).toEqual(LOG_NAMES)
    expect(titlesOf(split.hits)).toEqual(NOTES)
    expect(titlesOf((await index.search('timeout', 'files', { scope: root })).hits)).toEqual(EVERYTHING)
  })

  it('a full page says that there is more, and runs only one query', async () => {
    const query = vi.spyOn(store, 'search')
    expect(await index.search('timeout', 'files', { limit: 3 })).toMatchObject({ truncated: true })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('a slow query is not run a second time, and the missing part is reported', async () => {
    let offset = 0
    const now = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offset)
    const original = store.search.bind(store)
    const query = vi.spyOn(store, 'search').mockImplementation((...args) => {
      offset += 5_000
      return original(...args)
    })
    const found = await index.search('timeout', 'files')
    expect(query).toHaveBeenCalledTimes(1)
    expect(found.hits.length).toBeLessThan(EVERYTHING.length)
    expect(found.truncated).toBe(true)
  })
})
