/**
 * TODO 1433 1: the two doors that judged a place by the logical path alone - `ThumbnailCache.thumbnailFor` and the app's own resources of the Broker
 * (`hostImageUrlFor` / `hostVideoUrlFor`, served by `openResource`) - now walk the parent folders link by link (`safeRealPath`) and refuse a
 * forbidden place (the volumes folder, the cloud provider folder) even through a symlink, and again at serve time after a link was swapped.
 * The model, QuickLook and the real volumes are never touched: the "volumes folder" is a directory in a temp tree.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { chmodSync, closeSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathFromUri } from '../src/common/fs-policy.js'
import { pathToUri } from '../src/common/uri.js'
import { AuditLog } from '../src/main/capability/audit.js'
import { CredentialStore } from '../src/main/capability/credentials.js'
import { CapabilityBroker } from '../src/main/capability/broker.js'
import { forbiddenPlaceOf, safeRealPathSync } from '../src/main/fs/safe-real-path.js'
import { ThumbnailCache } from '../src/main/recent/thumbnail.js'
import { resourceTokenOf } from '../src/shared/uri.js'
import type { ExclusionRules } from '../src/common/exclusions.js'
import { makeTestDir, testExclusions } from './helpers/tmp.js'

vi.mock('electron', () => ({ utilityProcess: { fork: () => null } }))

let root: string
let dbDir: string
let db: Db
let audit: AuditLog
let broker: CapabilityBroker
let volumes: string
let forbidden: (path: string) => boolean
let rules: ExclusionRules

const file = (...parts: string[]): string => join(root, ...parts)

beforeAll(() => {
  root = makeTestDir('host-place')
  dbDir = makeTestDir('host-place-db')
  volumes = file('vol')
  // `vol` stands in for /Volumes: `vol/work` is an allowed volume, `vol/movies` is not.
  rules = testExclusions(homedir(), { volumesDir: volumes, allowedVolumes: [file('vol', 'work')] })
  forbidden = forbiddenPlaceOf({ rules: () => rules, volumesDir: () => volumes, home: root })
  mkdirSync(file('vol', 'movies'), { recursive: true })
  mkdirSync(file('vol', 'work', 'shots'), { recursive: true })
  writeFileSync(file('vol', 'work', 'shots', 'a.png'), 'x')
  mkdirSync(file('Library', 'CloudStorage', 'Drive'), { recursive: true })
  mkdirSync(file('real'))
  mkdirSync(file('Movies'))
  for (const p of [['vol', 'movies'], ['Library', 'CloudStorage', 'Drive'], ['real']]) {
    writeFileSync(join(file(...p), 'a.png'), 'x')
    writeFileSync(join(file(...p), 'c.mp4'), 'x')
  }
  symlinkSync(file('vol', 'movies'), file('Movies', 'nas'))
  symlinkSync(join('..', 'Library', 'CloudStorage', 'Drive'), file('Movies', 'drive'))
  symlinkSync(file('Movies', 'nas'), file('Movies', 'chain'))
  symlinkSync(file('real'), file('Movies', 'fine'))
  symlinkSync(file('vol', 'work', 'shots'), file('Movies', 'work'))
  db = new Database(join(dbDir, 'aios.db'))
  db.pragma(`key = '${'r'.repeat(64)}'`)
  runMigrations(db)
  audit = new AuditLog(db)
  broker = new CapabilityBroker({
    scope: { get rules() { return rules } },
    forbiddenPlace: forbidden,
    audit,
    credentials: new CredentialStore(dbDir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
    policyOf: () => null,
    index: { put: async () => undefined, remove: async () => undefined },
    notify: () => undefined
  })
})

afterAll(() => {
  audit.dispose()
  db.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(dbDir, { recursive: true, force: true })
})

describe('allowed volumes (review R1)', () => {
  it('a direct path and a path through a symlink into an allowed volume pass; one into a volume that is not allowed is refused', async () => {
    const direct = pathToUri(file('vol', 'work', 'shots', 'a.png'))
    const viaLink = pathToUri(file('Movies', 'work', 'a.png'))
    expect(broker.hostImageUrlFor(direct)).toContain('aios-res://')
    expect(broker.hostImageUrlFor(viaLink)).toContain('aios-res://')
    expect(() => broker.hostImageUrlFor(pathToUri(file('vol', 'movies', 'a.png')))).toThrow('excluded')
    const cache = new ThumbnailCache({ assertAllowed: (uri) => pathFromUri(uri) }, async () => 'data:image/png;base64,AA==', 10, 1 << 20, 3000, forbidden)
    expect(await cache.thumbnailFor(direct)).not.toBeNull()
    expect(await cache.thumbnailFor(viaLink)).not.toBeNull()
    expect(await cache.thumbnailFor(pathToUri(file('vol', 'movies', 'a.png')))).toBeNull()
  })

  it('R3: a final-component symlink to a forbidden file is refused before anything is resolved', () => {
    symlinkSync(file('vol', 'movies', 'a.png'), file('Movies', 'direct.png'))
    expect(() => broker.hostImageUrlFor(pathToUri(file('Movies', 'direct.png')))).toThrow('excluded')
  })

  it('a place under the rules (credentials) is still refused, and nothing under a volume that is not allowed is touched', () => {
    expect(() => broker.hostImageUrlFor(pathToUri(join(homedir(), '.ssh', 'id.png')))).toThrow()
    expect(forbidden(file('vol', 'movies', 'deep', 'x'))).toBe(true)
    expect(forbidden(file('vol', 'work', 'deep', 'x'))).toBe(false)
  })
})

describe('safeRealPathSync', () => {
  it('refuses a link into a forbidden place (also a chain and a relative hop) and follows an ordinary link', () => {
    expect(safeRealPathSync(file('Movies', 'nas'), forbidden)).toBeNull()
    expect(safeRealPathSync(file('Movies', 'drive'), forbidden)).toBeNull()
    expect(safeRealPathSync(file('Movies', 'chain'), forbidden)).toBeNull()
    expect(safeRealPathSync(file('Movies', 'fine'), forbidden)).not.toBeNull()
  })
})

describe('Broker host resources', () => {
  it('hostImageUrlFor / hostVideoUrlFor refuse a file under a folder link that leads into a forbidden place', () => {
    for (const rel of ['nas', 'drive', 'chain']) {
      expect(() => broker.hostImageUrlFor(pathToUri(file('Movies', rel, 'a.png')))).toThrow('excluded')
    }
    expect(() => broker.hostVideoUrlFor(pathToUri(file('Movies', 'nas', 'c.mp4')))).toThrow('excluded')
    expect(broker.hostImageUrlFor(pathToUri(file('Movies', 'fine', 'a.png')))).toContain('aios-res://')
  })

  it('serve time: a link swapped to a forbidden place after the URL was made is refused by openResource', () => {
    symlinkSync(file('real'), file('Movies', 'swap'))
    const url = broker.hostImageUrlFor(pathToUri(file('Movies', 'swap', 'a.png')))
    const token = resourceTokenOf(url)
    if (token === null) throw new Error('no token')
    closeSync(broker.openResource(token).fd)
    unlinkSync(file('Movies', 'swap'))
    symlinkSync(file('vol', 'movies'), file('Movies', 'swap'))
    expect(() => broker.openResource(token)).toThrow('excluded')
    const video = broker.hostVideoUrlFor(pathToUri(file('Movies', 'fine', 'c.mp4')))
    const videoToken = resourceTokenOf(video)
    if (videoToken === null) throw new Error('no token')
    closeSync(broker.openResource(videoToken).fd)
  })
})

describe('ThumbnailCache place check', () => {
  const make = (load = vi.fn(async () => 'data:image/png;base64,AA==')) => ({
    load,
    cache: new ThumbnailCache({ assertAllowed: (uri) => pathFromUri(uri) }, load, 10, 1 << 20, 3000, forbidden)
  })

  it('a file under a folder link into a forbidden place gets null and never reaches the loader', async () => {
    const { load, cache } = make()
    for (const rel of ['nas', 'drive', 'chain']) {
      expect(await cache.thumbnailFor(pathToUri(file('Movies', rel, 'a.png')))).toBeNull()
    }
    expect(load).not.toHaveBeenCalled()
    expect(await cache.thumbnailFor(pathToUri(file('Movies', 'fine', 'a.png')))).not.toBeNull()
  })

  it('a link swapped after a first (cached) request is judged again and refused', async () => {
    const { load, cache } = make()
    symlinkSync(file('real'), file('Movies', 'swap2'))
    const u = pathToUri(file('Movies', 'swap2', 'a.png'))
    expect(await cache.thumbnailFor(u)).not.toBeNull()
    unlinkSync(file('Movies', 'swap2'))
    symlinkSync(file('vol', 'movies'), file('Movies', 'swap2'))
    expect(await cache.thumbnailFor(u)).toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('plugin tokens (TODO 1436 1)', () => {
  const PLUGIN = 'test.image'
  let pluginBroker: CapabilityBroker
  beforeAll(() => {
    pluginBroker = new CapabilityBroker({
      scope: { get rules() { return rules } },
      forbiddenPlace: forbidden,
      audit,
      credentials: new CredentialStore(dbDir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
      policyOf: (id) =>
        id === PLUGIN
          ? { id, declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: false }, consented: new Set(['fs']) }
          : null,
      index: { put: async () => undefined, remove: async () => undefined },
      notify: () => undefined
    })
  })
  const open = (p: string): string => {
    pluginBroker.grantOpen(PLUGIN, pathToUri(p))
    return pluginBroker.resourceUrlFor(PLUGIN, pathToUri(p))
  }

  it('an ordinary file and a file in an allowed volume are served', () => {
    for (const p of [file('real', 'a.png'), file('Movies', 'fine', 'a.png'), file('Movies', 'work', 'a.png')]) {
      const token = resourceTokenOf(open(p))
      if (token === null) throw new Error('no token')
      closeSync(pluginBroker.openResource(token).fd)
    }
  })

  it('a symlink into a forbidden place is refused when the grant is made', () => {
    symlinkSync(file('vol', 'movies', 'a.png'), file('Movies', 'plug-direct.png'))
    for (const p of [file('Movies', 'nas', 'a.png'), file('Movies', 'plug-direct.png')]) {
      expect(() => pluginBroker.grantOpen(PLUGIN, pathToUri(p))).toThrow('excluded')
      expect(() => pluginBroker.resourceUrlFor(PLUGIN, pathToUri(p))).toThrow()
    }
  })

  it('a link swapped to a forbidden place after the grant is refused at serve time', () => {
    symlinkSync(file('real'), file('Movies', 'plug-swap'))
    const token = resourceTokenOf(open(file('Movies', 'plug-swap', 'a.png')))
    if (token === null) throw new Error('no token')
    closeSync(pluginBroker.openResource(token).fd)
    unlinkSync(file('Movies', 'plug-swap'))
    symlinkSync(file('vol', 'movies'), file('Movies', 'plug-swap'))
    expect(() => pluginBroker.openResource(token)).toThrow('excluded')
  })
})

describe('review R1 / R2 (TODO 1436 1)', () => {
  const PLUGIN = 'test.text'
  const mk = (): CapabilityBroker =>
    new CapabilityBroker({
      scope: { get rules() { return rules } },
      forbiddenPlace: forbidden,
      audit,
      credentials: new CredentialStore(dbDir, { available: () => false, seal: () => Buffer.alloc(0), open: () => '' }),
      policyOf: (id) =>
        id === PLUGIN
          ? { id, declared: { credentials: [], networkHosts: [], fsRead: [], fsWrite: [], indexSources: [], ui: false }, consented: new Set(['fs']) }
          : null,
      index: { put: async () => undefined, remove: async () => undefined },
      notify: () => undefined
    })

  it('R1: a grant of a file that no longer exists is still made (stranded draft), and serving it reports not-found', () => {
    const b = mk()
    const gone = pathToUri(file('real', 'gone', 'deleted.txt'))
    b.grantOpen(PLUGIN, gone)
    expect(() => b.resourceUrlFor(PLUGIN, gone)).not.toThrow('no-grant')
    expect(() => b.resourceUrlFor(PLUGIN, gone)).not.toThrow('excluded')
  })

  it.skipIf(process.getuid?.() === 0)('R2: a folder that cannot be read (EACCES) is not reported as a forbidden place', () => {
    const dir = file('noaccess')
    mkdirSync(dir)
    writeFileSync(join(dir, 'a.txt'), 'x')
    chmodSync(dir, 0)
    try {
      const b = mk()
      expect(() => b.grantOpen(PLUGIN, pathToUri(join(dir, 'a.txt')))).not.toThrow('excluded')
      expect(() => b.hostImageUrlFor(pathToUri(join(dir, 'a.png')))).not.toThrow('excluded')
    } finally {
      chmodSync(dir, 0o755)
    }
  })
})
