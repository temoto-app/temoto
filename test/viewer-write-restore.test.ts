/**
 * TODO 1465: a text save that fails partway must not leave a mix of the new and the old contents. The original bytes are written back;
 * if even that fails, the result says the file may be damaged. The tree is under home (the pitfall of phase 1).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { AuditLog } from '../src/main/capability/audit.js'
import { CredentialStore } from '../src/main/capability/credentials.js'
import { CapabilityBroker, type PluginPolicy } from '../src/main/capability/broker.js'
import { ViewerBroker } from '../src/main/capability/viewer.js'
import type { CapabilityName, ResolvedViewer } from '../src/shared/plugin.js'
import { restoreDraft } from '../src/renderer/src/viewer-drafts.js'
import { serializeCellEdits } from '../src/shared/xlsx-cells.js'
import { makeXlsx } from './helpers/xlsx.js'
import { pathToUri } from '../src/common/uri.js'
import { makeTestDir, removeTestDir, testExclusions } from './helpers/tmp.js'

vi.mock('electron', () => ({ utilityProcess: { fork: () => null } }))
// Wraps writeSync: from the `from`-th call, `times` calls write half and then throw ENOSPC (the default stays the real one).
const failing = vi.hoisted(() => ({ from: 0, times: 0, calls: 0 }))
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>()
  return {
    ...actual,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      failing.calls += 1
      if (failing.from > 0 && failing.calls >= failing.from && failing.calls < failing.from + failing.times) {
        const [fd, buf, off, len, pos] = args as unknown as [number, Buffer, number, number, number]
        actual.writeSync(fd, buf, off, Math.max(1, len >> 1), pos)
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return (actual.writeSync as (...a: unknown[]) => number)(...args)
    }) as typeof actual.writeSync
  }
})

const TEXT = 'test.text'
const ORIGINAL = 'the original contents, line one\nline two\n'
const NEXT = 'REPLACED BY A MUCH LONGER TEXT THAT DOES NOT FIT ON THE DISK ANY MORE\n'
const rules = testExclusions(homedir())

let root: string
let dbDir: string
let db: Db
let audit: AuditLog
let viewer: ViewerBroker
let file: string
let uri: string

function policy(id: string): PluginPolicy {
  return {
    id,
    declared: { credentials: [], networkHosts: [], fsRead: [root], fsWrite: [], indexSources: [], ui: false },
    consented: new Set<CapabilityName>(['fs'])
  }
}

const resolveViewer = (target: string): ResolvedViewer =>
  target.endsWith('.xlsx')
    ? { pluginId: TEXT, name: 'office', url: 'aios-plugin://test.text/v.html', editable: false, delivery: 'url', cellEdits: true }
    : { pluginId: TEXT, name: 'txt', url: 'aios-plugin://test.text/v.html', editable: true, delivery: 'text' }

beforeAll(() => {
  root = makeTestDir('viewer-write-restore')
  dbDir = makeTestDir('viewer-write-restore-db')
  file = join(root, 'note.txt')
  uri = pathToUri(file)
  db = new Database(join(dbDir, 'aios.db'))
  db.pragma(`key = '${'f'.repeat(64)}'`)
  runMigrations(db)
  audit = new AuditLog(db)
  const broker = new CapabilityBroker({
    scope: { rules },
    audit,
    credentials: new CredentialStore(dbDir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
    policyOf: (id) => (id === TEXT ? policy(id) : null),
    index: { put: async () => undefined, remove: async () => undefined },
    notify: () => undefined
  })
  viewer = new ViewerBroker({ broker, audit, scope: { rules }, resolveViewer })
})

afterAll(() => {
  audit.dispose()
  db.close()
  removeTestDir(root)
  removeTestDir(dbDir)
})

beforeEach(() => {
  failing.from = 0
  failing.times = 0
  failing.calls = 0
  writeFileSync(file, ORIGINAL)
  viewer.open(uri)
})

describe('TODO 1465: a text save that fails partway', () => {
  it('writes the original contents back, and the same save works once there is room', async () => {
    const mtime = statSync(file).mtimeMs
    failing.from = 1
    failing.times = 1
    expect(await viewer.write(TEXT, uri, NEXT, mtime)).toMatchObject({ ok: false, reason: 'io' })
    expect(readFileSync(file, 'utf8')).toBe(ORIGINAL)
    // The restore is not an outside change: the window's base mtime still matches, so a retry is not a conflict.
    expect(await viewer.write(TEXT, uri, NEXT, mtime)).toMatchObject({ ok: true, reason: null })
    expect(readFileSync(file, 'utf8')).toBe(NEXT)
  })

  it('says the file may be damaged when writing the original back fails too', async () => {
    failing.from = 1
    failing.times = 2
    expect(await viewer.write(TEXT, uri, NEXT, statSync(file).mtimeMs)).toMatchObject({ ok: false, reason: 'damaged' })
  })

  it('a draft carried across a failed save is not reported as a conflict on return (futimes drops sub-millisecond parts)', async () => {
    let before = 0
    let after = 0
    // Not every time differs after the round trip through futimes; find one that does.
    for (let i = 0; i < 200 && before === after; i += 1) {
      writeFileSync(file, ORIGINAL)
      before = statSync(file).mtimeMs
      failing.calls = 0
      failing.from = 1
      failing.times = 1
      await viewer.write(TEXT, uri, NEXT, before)
      after = statSync(file).mtimeMs
    }
    expect(after).not.toBe(before)
    const restored = restoreDraft(
      { text: NEXT, baseMtimeMs: before },
      { kind: 'text', text: ORIGINAL, truncated: false, size: ORIGINAL.length, mtimeMs: after }
    )
    expect(restored).toMatchObject({ draft: NEXT, conflict: false })
  })

  it('says an .xlsx may be damaged when its cell save and writing the original back both fail', async () => {
    const book = join(root, 'book.xlsx')
    const bookUri = pathToUri(book)
    writeFileSync(book, makeXlsx({ sheets: [{ name: 'S', body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }] }))
    viewer.open(bookUri)
    const draft = serializeCellEdits([{ sheet: 'xl/worksheets/sheet1.xml', ref: 'A1', value: { t: 'n', v: 5 } }])
    failing.from = 1
    failing.times = 2
    expect(await viewer.write(TEXT, bookUri, draft, statSync(book).mtimeMs)).toMatchObject({ ok: false, reason: 'damaged' })
    viewer.close(TEXT, bookUri)
  })
})
