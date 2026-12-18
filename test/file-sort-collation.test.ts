/**
 * The name order of the file tree is the same as VS Code's Explorer (TODO 1437): `Intl.Collator` with numeric and base sensitivity —
 * case-insensitive, digits as numbers, language-aware — instead of the byte order of the folded name. The SQL of the index only sorts by
 * bytes, so the index rows are re-sorted in the index process, and a folder over `MAX_ROWS` is cut after sorting, not before.
 *
 * Real SQLite (in memory) and the real disk. The model is not called.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { COLLATED_SORT_CAP, FsIndexer, MAX_ROWS, listComparator, sortForList, sortForListByBytes } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

const GA_NFD = 'が.txt'.normalize('NFD')

/** Names whose byte order and collation order differ (numbers, case, punctuation, Japanese). */
const MIXED = [
  'file10.txt',
  'File2.txt',
  'file1.txt',
  'b.txt',
  '株.txt',
  'あ.txt',
  'A.txt',
  'Zebra.txt',
  GA_NFD,
  'か.txt',
  'ぎ.txt',
  '_notes.txt',
  '10.txt',
  '9.txt'
]
const MIXED_SORTED = [
  '_notes.txt',
  '9.txt',
  '10.txt',
  'A.txt',
  'b.txt',
  'file1.txt',
  'File2.txt',
  'file10.txt',
  'Zebra.txt',
  'あ.txt',
  'か.txt',
  GA_NFD,
  'ぎ.txt',
  '株.txt'
]

const file = (name: string) => ({ name, isDirectory: false, mtimeMs: 0 })

describe('name comparison (TODO 1437)', () => {
  it('case-insensitive, numeric, Japanese and ASCII mixed', () => {
    expect(sortForList(MIXED.map(file), 'name').map((i) => i.name)).toEqual(MIXED_SORTED)
    expect([...MIXED.map(file)].sort(listComparator('name')).map((i) => i.name)).toEqual(MIXED_SORTED)
  })

  it('NFD and NFC spellings of the same name stay next to each other', () => {
    const nfc = 'が.txt'.normalize('NFC')
    const sorted = sortForList(['ぎ.txt', nfc, 'か.txt', GA_NFD, 'ご.txt'].map(file), 'name').map((i) => i.name)
    expect(sorted[0]).toBe('か.txt')
    expect(new Set(sorted.slice(1, 3))).toEqual(new Set([nfc, GA_NFD]))
    expect(sorted.slice(3)).toEqual(['ぎ.txt', 'ご.txt'])
    // The tie-break is deterministic: the same input in another order gives the same output.
    const again = sortForList(['ご.txt', GA_NFD, 'ぎ.txt', 'か.txt', nfc].map(file), 'name').map((i) => i.name)
    expect(again).toEqual(sorted)
  })

  it('names equal to the collator (case only) have a total order', () => {
    const a = sortForList(['a', 'A', 'b'].map(file), 'name').map((i) => i.name)
    const b = sortForList(['A', 'b', 'a'].map(file), 'name').map((i) => i.name)
    expect(a).toEqual(b)
    expect(a[2]).toBe('b')
  })

  it('directories stay first, and modified keeps newest first', () => {
    const items = [
      { name: 'dir10', isDirectory: true, mtimeMs: 0 },
      { name: 'Dir9', isDirectory: true, mtimeMs: 0 },
      { name: 'x.txt', isDirectory: false, mtimeMs: 5 },
      { name: 'y.txt', isDirectory: false, mtimeMs: 9 }
    ]
    expect(sortForList(items, 'name').map((i) => i.name)).toEqual(['Dir9', 'dir10', 'x.txt', 'y.txt'])
    expect(sortForList(items, 'modified').map((i) => i.name)).toEqual(['Dir9', 'dir10', 'y.txt', 'x.txt'])
  })
})

describe('stable locale and the byte-order fallback (TODO 1437 review R3 / R4)', () => {
  it('kanji are in the fixed ja order whatever LANG the process started with', () => {
    expect(sortForList(['山', '株', '阿', '愛', 'zoo', 'あ'].map(file), 'name').map((i) => i.name)).toEqual([
      'zoo',
      'あ',
      '阿',
      '愛',
      '株',
      '山'
    ])
  })

  it('the fallback for huge folders is the old byte order of the folded name', () => {
    expect(COLLATED_SORT_CAP).toBeGreaterThan(MAX_ROWS)
    expect(sortForListByBytes(['file10', 'File2', '_x', '9', 'dir'].map(file)).map((i) => i.name)).toEqual([
      '9',
      '_x',
      'dir',
      'file10',
      'File2'
    ])
  })
})

describe('listings from the index rows (TODO 1437)', () => {
  let root: string
  let db: Db
  let fs: FsIndexer

  beforeAll(async () => {
    root = makeTestDir('file-sort-collation')
    mkdirSync(join(root, 'mixed'))
    for (const name of MIXED) writeFileSync(join(root, 'mixed', name), 'x\n')
    mkdirSync(join(root, 'big'))
    // More than MAX_ROWS names starting with "f", and one name that comes first by collation but last by bytes ("é" folds to 0xC3).
    for (let i = 0; i < MAX_ROWS + 20; i += 1) writeFileSync(join(root, 'big', `f${String(i).padStart(5, '0')}.txt`), '')
    writeFileSync(join(root, 'big', 'éa.txt'), '')
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    fs = new FsIndexer(db, { onScanStatus: () => {}, onFileChanges: () => {} }, new IndexStore(db), root, [root])
    await fs.scan()
  }, 60_000)

  afterAll(async () => {
    await fs.stop()
    db.close()
    removeTestDir(root)
  })

  it('more than 10 entries: the first 10 are in collation order (the tree shows those before "… N more")', async () => {
    const listing = await fs.listDirectory(pathToUri(join(root, 'mixed')), { sortOrder: 'name' })
    expect(listing.live).toBe(false)
    const got = listing.entries.map((e) => e.name)
    // APFS may return the name in either normalization; compare in NFC.
    expect(got.map((n) => n.normalize('NFC'))).toEqual(MIXED_SORTED.map((n) => n.normalize('NFC')))
    expect(got.slice(0, 10).map((n) => n.normalize('NFC'))).toEqual(MIXED_SORTED.slice(0, 10).map((n) => n.normalize('NFC')))
  })

  it('a folder over MAX_ROWS is sorted before it is cut', async () => {
    const listing = await fs.listDirectory(pathToUri(join(root, 'big')), { sortOrder: 'name' })
    expect(listing.live).toBe(false)
    const got = listing.entries.map((e) => e.name.normalize('NFC'))
    expect(got).toHaveLength(MAX_ROWS)
    expect(got[0]).toBe('éa.txt')
    expect(got[1]).toBe('f00000.txt')
  })
})
