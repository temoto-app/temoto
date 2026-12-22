/**
 * TODO 1463: a file whose version changed but whose indexed text did not keeps its chunks and FTS rows.
 *
 * The first half is the saving itself (a log past the 256 KB extraction limit that keeps being appended to). The second half is its pair: **every
 * path that wants the rebuild must still rebuild**, or the index would stay stale with nothing to notice it.
 * Uses a real DB and real files. The model is not called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { IndexStore } from '../src/index-kernel/store.js'
import { IndexService } from '../src/index-kernel/service.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

let root: string
let db: Db
let store: IndexStore
let index: IndexService
let clock = 1

beforeEach(() => {
  root = makeTestDir('keep-chunks')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  store = new IndexStore(db)
  index = new IndexService({
    db,
    store,
    conversation: { readEventText: async () => null, threadTitle: async () => null },
    transcripts: null,
    onStatus: () => undefined
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await index.stop()
  db.close()
  removeTestDir(root)
})

/** Records the file as a scan / the watch would. `clock` makes the version differ on every call unless `mtimeMs` is given. */
function record(name: string, mtimeMs = (clock += 1000)): number {
  return store.upsertFsEntry({
    parentId: store.ensureDirectory(root, 1),
    name,
    isDirectory: false,
    ext: name.slice(name.lastIndexOf('.') + 1),
    size: statSync(join(root, name)).size,
    mtimeMs,
    seenAt: 1
  }).id
}

const chunkIds = (id: number): number[] =>
  db.prepare(`SELECT id FROM chunks WHERE document_id = ? ORDER BY seq`).pluck().all(id) as number[]
const rowOf = (id: number): { index_state: string; content_hash: string | null; version: string } =>
  db.prepare(`SELECT index_state, content_hash, version FROM documents WHERE id = ?`).get(id) as {
    index_state: string
    content_hash: string | null
    version: string
  }
const hits = async (query: string): Promise<number> => (await index.search(query, 'files')).hits.length

async function indexed(name: string, body: string): Promise<{ id: number; ids: number[] }> {
  writeFileSync(join(root, name), body)
  const id = record(name)
  await index.build()
  expect(rowOf(id).index_state).toBe('indexed')
  const ids = chunkIds(id)
  expect(ids.length).toBeGreaterThan(0)
  return { id, ids }
}

describe('TODO 1463: the same text under a new version keeps its chunks', () => {
  it('a log past the extraction limit that keeps growing is not re-indexed', async () => {
    const line = 'needleword 2026-12-22 something happened in the log\n'
    const { id, ids } = await indexed('app.log', line.repeat(Math.ceil((300 * 1024) / line.length)))
    const replace = vi.spyOn(store, 'replaceChunks')
    for (let i = 0; i < 5; i += 1) {
      appendFileSync(join(root, 'app.log'), 'another line\n')
      record('app.log')
      expect(rowOf(id).index_state).toBe('pending')
      await index.build()
      expect(rowOf(id).index_state).toBe('indexed')
    }
    expect(replace).not.toHaveBeenCalled()
    expect(chunkIds(id)).toEqual(ids)
    expect(await hits('needleword')).toBe(1)
  })

  it('a touched file is not re-indexed, and its failure record and lossy mark are still maintained', async () => {
    const { id, ids } = await indexed('a.md', '# title\n\nbody words\n')
    record('a.md')
    db.prepare(`INSERT INTO index_failures (document_id, reason, at) VALUES (?, 'x', 1)`).run(id)
    await index.build()
    expect(chunkIds(id)).toEqual(ids)
    expect(db.prepare(`SELECT COUNT(*) FROM index_failures`).pluck().get()).toBe(0)
  })
})

describe('TODO 1463: everything that wants a rebuild still gets one', () => {
  const rebuilt = (id: number, before: readonly number[]): void => {
    const after = chunkIds(id)
    expect(rowOf(id).index_state).toBe('indexed')
    expect(rowOf(id).content_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(after).toHaveLength(before.length)
    expect(Math.min(...after)).toBeGreaterThan(Math.max(...before))
  }

  it('changed text: the old term is gone and the new one is found', async () => {
    const { id, ids } = await indexed('a.txt', 'oldneedle\n')
    writeFileSync(join(root, 'a.txt'), 'newneedle\n')
    record('a.txt')
    await index.build()
    rebuilt(id, ids)
    expect(await hits('oldneedle')).toBe(0)
    expect(await hits('newneedle')).toBe(1)
  })

  it('a requeued document (965 / 1152 / the 1009 hash mismatch) is rebuilt although nothing changed', async () => {
    const { id, ids } = await indexed('a.txt', 'same words\n')
    expect(store.requeueIndexed(id)).toBe(true)
    await index.build()
    rebuilt(id, ids)
  })

  it('a requeued document whose version also changes before the build reaches it is rebuilt', async () => {
    const { id, ids } = await indexed('a.txt', 'same words\n')
    store.requeueIndexed(id)
    record('a.txt')
    await index.build()
    rebuilt(id, ids)
  })

  it('a document that was pending for its version when the rebuild round passed it is rebuilt (chunks at or below rebuild_below)', async () => {
    const { id, ids } = await indexed('a.txt', 'same words\n')
    record('a.txt')
    // The shadow text rule changes now (1152): the round only requeues `indexed` rows, so this one is never marked.
    store.raiseFtsRebuildBelow()
    expect(store.requeueIndexed(id)).toBe(false)
    await index.build()
    rebuilt(id, ids)
  })

  it('chunks cut by an older chunk rule are replaced when the file is touched', async () => {
    const { id, ids } = await indexed('a.txt', 'same words\n')
    db.prepare(`UPDATE chunks SET byte_start = byte_start + 1 WHERE document_id = ?`).run(id)
    record('a.txt')
    await index.build()
    rebuilt(id, ids)
  })

  it('a document whose chunks were dropped in bulk while the hash stayed is rebuilt', async () => {
    const { id, ids } = await indexed('a.txt', 'same words\n')
    store.markSkippedBulk([id])
    expect(rowOf(id).content_hash).not.toBeNull()
    expect(chunkIds(id)).toEqual([])
    record('a.txt')
    await index.build()
    rebuilt(id, ids)
    expect(await hits('words')).toBe(1)
  })

  it('the hash used to check excerpts stays readable while a requeued document waits', async () => {
    const { id } = await indexed('a.txt', 'same words\n')
    const hash = store.contentHashOf(id)
    store.requeueIndexed(id)
    expect(store.contentHashOf(id)).toBe(hash)
  })
})
