/**
 * TODO 1376 item 1: `ViewerBroker.write(..., { create: true })` writes a draft whose file is gone back to its original path as a NEW file.
 *
 * It goes through the same grant + exclusion check as an overwrite and opens with `O_CREAT | O_EXCL | O_NOFOLLOW`: it never touches an existing file or
 * a link, makes no folder, and a refused or failed create leaves nothing behind. The normal save of a missing file is still `not-found`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { pathToUri } from '../src/common/uri.js'
import { makeTestDir, removeTestDir, testExclusions } from './helpers/tmp.js'

vi.mock('electron', () => ({ utilityProcess: { fork: () => null } }))

const supported = process.platform !== 'win32'
const TEXT = 'test.text'
const IMAGE = 'test.image'
const rules = testExclusions(homedir())

let root: string
let dbDir: string
let db: Db
let audit: AuditLog
let broker: CapabilityBroker
let viewer: ViewerBroker

function policy(id: string): PluginPolicy {
  return {
    id,
    declared: { credentials: [], networkHosts: [], fsRead: [root], fsWrite: [], indexSources: [], ui: false },
    consented: new Set<CapabilityName>(['fs'])
  }
}

function resolveViewer(uri: string): ResolvedViewer | null {
  if (uri.endsWith('.png')) {
    return { pluginId: IMAGE, name: 'img', url: 'aios-plugin://test.image/v.html', editable: false, delivery: 'url' }
  }
  return { pluginId: TEXT, name: 'txt', url: 'aios-plugin://test.text/v.html', editable: true, delivery: 'text' }
}

beforeAll(() => {
  if (!supported) return
  root = makeTestDir('recreate-test')
  dbDir = makeTestDir('recreate-db')
  writeFileSync(join(root, 'plain.md'), 'hello\n')
  db = new Database(join(dbDir, 'aios.db'))
  db.pragma(`key = '${'f'.repeat(64)}'`)
  runMigrations(db)
  audit = new AuditLog(db)
  broker = new CapabilityBroker({
    scope: { rules },
    audit,
    credentials: new CredentialStore(dbDir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
    policyOf: (id) => (id === TEXT || id === IMAGE ? policy(id) : null),
    index: { put: async () => undefined, remove: async () => undefined },
    notify: () => undefined
  })
  viewer = new ViewerBroker({ broker, audit, scope: { rules }, resolveViewer })
})

afterAll(() => {
  if (!supported) return
  audit.dispose()
  db.close()
  removeTestDir(root)
  removeTestDir(dbDir)
})


describe.skipIf(!supported)('TODO 1376 item 1: recreating a file whose draft is kept', () => {
  it('writes the body to the original path as a new file (and the normal save of a missing file stays not-found)', async () => {
    const path = join(root, 'gone.md')
    const uri = pathToUri(path)
    viewer.open(uri)
    expect(await viewer.write(TEXT, uri, 'draft body\n', null)).toMatchObject({ ok: false, reason: 'not-found' })
    expect(existsSync(path)).toBe(false)
    const result = await viewer.write(TEXT, uri, 'draft body\n', null, undefined, { create: true })
    expect(result).toMatchObject({ ok: true, reason: null })
    expect(readFileSync(path, 'utf8')).toBe('draft body\n')
    expect(statSync(path).mode & 0o111).toBe(0)
    viewer.close(TEXT, uri)
  })

  it('refuses when something is at the path by now (conflict) and leaves it as it is', async () => {
    const path = join(root, 'back.md')
    writeFileSync(path, 'restored\n')
    const uri = pathToUri(path)
    viewer.open(uri)
    expect(await viewer.write(TEXT, uri, 'draft body\n', null, undefined, { create: true })).toMatchObject({ ok: false, reason: 'conflict' })
    expect(readFileSync(path, 'utf8')).toBe('restored\n')
    viewer.close(TEXT, uri)
  })

  it('makes no folder: a missing parent is not-found and nothing is created', async () => {
    const path = join(root, 'no-such-dir', 'x.md')
    const uri = pathToUri(path)
    viewer.open(uri)
    expect(await viewer.write(TEXT, uri, 'draft body\n', null, undefined, { create: true })).toMatchObject({ ok: false, reason: 'not-found' })
    expect(existsSync(join(root, 'no-such-dir'))).toBe(false)
    viewer.close(TEXT, uri)
  })

  it('does not create through a dangling link', async () => {
    const target = join(root, 'link-target.md')
    const link = join(root, 'dangling.md')
    symlinkSync(target, link)
    const uri = pathToUri(link)
    viewer.open(uri)
    expect(await viewer.write(TEXT, uri, 'draft body\n', null, undefined, { create: true })).toMatchObject({ ok: false, reason: 'denied' })
    expect(existsSync(target)).toBe(false)
    viewer.close(TEXT, uri)
  })

  it('a body over the size limit is refused before anything is created', async () => {
    const path = join(root, 'big.md')
    const uri = pathToUri(path)
    viewer.open(uri)
    expect(await viewer.write(TEXT, uri, 'x'.repeat(2 * 1024 * 1024 + 1), null, undefined, { create: true })).toMatchObject({
      ok: false,
      reason: 'too-large'
    })
    expect(existsSync(path)).toBe(false)
    viewer.close(TEXT, uri)
  })
})
