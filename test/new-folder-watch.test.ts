/**
 * TODO 1231: files written one by one into a folder just made directly under the home reach the tree, whatever the folder's name.
 *
 * The owner's report: a folder named with one kanji (U+682A) made directly under the home, then ten Markdown files written into it
 * over 15 minutes, and the Files tree (looked at 9 minutes in, while the files were still being written) did not show them although
 * Finder did. This drives the whole index-side chain with the **real FSEvents watch** (`@parcel/watcher`, not mocked): the folder is
 * made after the watch is up, listed once while empty (the moment the tree opens it), then files arrive one by one (a plain write, and
 * a write to a temporary name followed by a rename, as editors and agents do). After each file:
 * - the watch diff reaches `onFileChanges` with the `parentUri` the tree holds for that folder (the URI built from the parent's listing
 *   entry); the renderer refreshes an open folder only when these two strings are equal;
 * - the listing of the folder has every file written so far.
 * Names: a kanji, kana written in NFD and in NFC, and ASCII (the comparison the report asked for).
 *
 * The renderer side (re-opening a folder asks its listing again; an older answer does not overwrite a newer one) is in
 * `file-tree-relist.test.ts`. The real SQLite (in memory) and the real disk (`~/.aios-test/<run>/`). No model is called.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { FsIndexer } from '../src/index-kernel/indexer.js'
import { IndexStore } from '../src/index-kernel/store.js'
import type { FileChange } from '../src/shared/types.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

let home: string
let db: Db
let fs: FsIndexer
const pushed: FileChange[] = []

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Polls until `check` holds (FSEvents delivers after its latency, and later under load), then returns whether it did. */
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const until = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return true
    if (Date.now() > until) return false
    await sleep(50)
  }
}

const listNames = async (uri: string): Promise<string[]> =>
  (await fs.listDirectory(uri)).entries.map((entry) => entry.name).sort()

beforeEach(async () => {
  home = makeTestDir('new-folder-watch')
  mkdirSync(join(home, 'Documents'))
  writeFileSync(join(home, 'Documents', 'note.md'), 'note\n')
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  pushed.length = 0
  fs = new FsIndexer(
    db,
    { onScanStatus: () => {}, onFileChanges: (batch) => pushed.push(...batch.changes) },
    new IndexStore(db),
    home,
    [home]
  )
  await fs.scan()
  // The watch of `start()` (set up under the home), without the volume matching and the scheduler around it.
  await (fs as unknown as { startWatching(options: { saveMark: boolean }): Promise<void> }).startWatching({ saveMark: false })
})

afterEach(async () => {
  await fs.stop()
  if (db.open) db.close()
  removeTestDir(home)
})

const KANJI = '株'
const KANA_NFD = 'がいよう'.normalize('NFD')
const KANA_NFC = 'ぶんしょ'.normalize('NFC')
const ASCII = 'stocks'

/** Makes the folder, lists it while empty (the tree opens it), then writes four files one at a time and checks each arrives. */
async function fillOneByOne(name: string): Promise<void> {
  const dir = join(home, name)
  mkdirSync(dir)
  // The tree learns the folder from the home's listing; its URI is what the tree keys the open folder by.
  let folderUri: string | undefined
  expect(
    await waitFor(async () => {
      folderUri = (await fs.listDirectory(pathToUri(home))).entries.find(
        (entry) => entry.name.normalize('NFC') === name.normalize('NFC')
      )?.uri
      return folderUri !== undefined
    })
  ).toBe(true)
  const uri = folderUri as string
  // Opened while still empty.
  expect(await listNames(uri)).toEqual([])

  const written: string[] = []
  for (let i = 0; i < 4; i += 1) {
    const file = `memo${i}.md`
    if (i % 2 === 1) {
      // Written to a temporary name and renamed into place.
      writeFileSync(join(dir, `.${file}.tmp`), `# ${i}\n`)
      renameSync(join(dir, `.${file}.tmp`), join(dir, file))
    } else {
      writeFileSync(join(dir, file), `# ${i}\n`)
    }
    written.push(file)
    const fileUri = pathToUri(join(dir, file))
    // The diff the renderer reacts to: same parent URI as the open folder.
    expect(
      await waitFor(() => pushed.some((change) => change.uri === fileUri && change.type !== 'delete')),
      `no watch diff for ${file}`
    ).toBe(true)
    expect(pushed.find((change) => change.uri === fileUri)?.parentUri).toBe(uri)
    expect(await listNames(uri)).toEqual([...written].sort())
  }
}

describe('a folder made directly under the home, filled one file at a time (TODO 1231)', () => {
  it('kanji: every file reaches the open folder and its listing', { timeout: 60_000 }, () => fillOneByOne(KANJI))
  it('kana in NFD: every file reaches the open folder and its listing', { timeout: 60_000 }, () => fillOneByOne(KANA_NFD))
  it('kana in NFC: every file reaches the open folder and its listing', { timeout: 60_000 }, () => fillOneByOne(KANA_NFC))
  it('ASCII: every file reaches the open folder and its listing', { timeout: 60_000 }, () => fillOneByOne(ASCII))
})
