/**
 * TODO 1574: with explicit scan roots (a named profile's `roots`) nothing outside them gets a row, whichever way it arrives: the scan, the
 * watch (it covers the whole home), the replay, a listing's repair, a created file or a new conversation's working folder.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import type { FileChangeBatch } from '../src/shared/types.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'
import { makeFakeWatcher, type FakeWatcher } from './helpers/fake-watcher.js'

let home: string
let db: Db
let fake: FakeWatcher
let batches: FileChangeBatch[]
let indexer: FsIndexer

function make(roots: readonly string[] | null): FsIndexer {
  return new FsIndexer(
    db,
    { onScanStatus: () => {}, onFileChanges: (batch) => batches.push(batch) },
    new IndexStore(db),
    home,
    roots,
    {},
    {},
    { watcher: fake.backend }
  )
}

const names = (): string[] =>
  (db.prepare(`SELECT name FROM documents WHERE kind = 'file'`).pluck().all() as string[]).sort()
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25))
  expect(done()).toBe(true)
}
async function startAndScan(target: FsIndexer): Promise<void> {
  await target.start()
  await until(() => target.getScanStatus().state === 'done')
}

beforeEach(() => {
  home = realpathSync(makeTestDir('profile-scope'))
  for (const dir of ['work/app', 'private']) mkdirSync(join(home, dir), { recursive: true })
  writeFileSync(join(home, 'work', 'plan.md'), 'plan')
  writeFileSync(join(home, 'private', 'diary.md'), 'diary')
  writeFileSync(join(home, 'top.md'), 'top')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  fake = makeFakeWatcher()
  batches = []
})
afterEach(async () => {
  await indexer.stop()
  db.close()
  removeTestDir(home)
})

describe('FsIndexer with the roots of a profile (TODO 1574)', () => {
  it('the scan and the watch write rows only inside them; the change outside is still reported', async () => {
    indexer = make([join(home, 'work')])
    await startAndScan(indexer)
    expect(names()).toEqual(['plan.md'])

    writeFileSync(join(home, 'private', 'new.md'), 'x')
    writeFileSync(join(home, 'work', 'new-work.md'), 'x')
    renameSync(join(home, 'private'), join(home, 'moved'))
    fake.subscriptions.at(-1)?.emit([
      { type: 'create', path: join(home, 'moved') },
      { type: 'update', path: join(home, 'moved', 'diary.md') },
      { type: 'create', path: join(home, 'work', 'new-work.md') }
    ])
    await until(() => batches.length > 0)
    expect(batches[0]?.changes.map((change) => change.uri)).toContain(pathToUri(join(home, 'moved', 'diary.md')))
    await indexer.scanSubtree(join(home, 'moved'))
    expect(names()).toEqual(['new-work.md', 'plan.md'])
    expect((await indexer.searchFiles('diary', 20)).entries).toEqual([])
  })

  it('listing a folder outside, a file created there and a working folder there add nothing', async () => {
    indexer = make([join(home, 'work')])
    await startAndScan(indexer)
    // The home has a row (the parent of the root), so the listing compares it with the disk.
    const listing = await indexer.listDirectory(pathToUri(home))
    expect(listing.entries.map((entry) => entry.name).sort()).toEqual(['private', 'top.md', 'work'])
    await indexer.noteCreated([pathToUri(join(home, 'top.md'))])
    expect(await indexer.scanSubtree(join(home, 'private'))).toEqual({ state: 'skipped', reason: 'outside' })
    expect(names()).toEqual(['plan.md'])
    expect((await indexer.searchFiles('private', 20)).entries).toEqual([])
  })

  it('narrowing them drops the rows outside at the next launch, down to an empty list', async () => {
    indexer = make([home])
    await startAndScan(indexer)
    expect(names()).toEqual(['diary.md', 'plan.md', 'top.md'])
    await indexer.stop()

    indexer = make([join(home, 'work')])
    await startAndScan(indexer)
    expect(names()).toEqual(['plan.md'])
    await indexer.stop()

    indexer = make([])
    await startAndScan(indexer)
    expect(names()).toEqual([])
    fake.subscriptions.at(-1)?.emit([{ type: 'update', path: join(home, 'work', 'plan.md') }])
    await until(() => batches.length > 0)
    expect(names()).toEqual([])
  })
})
