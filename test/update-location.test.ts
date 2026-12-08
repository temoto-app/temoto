// TODO 1397: whether this user can swap the install location, judged before an update is downloaded. Another user's ownership cannot be
// reproduced in a test, so the judgment is a pure function of the stat / access facts and is fixed here as a table; the fact reading is checked
// against chmod-ed temporary folders (never the real /Applications or ~/Applications).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { judgeInstallLocation, readInstallLocationFacts, type InstallLocationFacts } from '../src/main/update/location.js'
import { currentUid, fsEntryFacts, type FsEntryFacts } from '../src/common/os/fs-entry.js'

const ME = 501
const OTHER = 502
const ROOT = 0

const dir = (over: Partial<FsEntryFacts> = {}): FsEntryFacts => ({
  kind: 'directory',
  exists: true,
  uid: ME,
  mode: 0o40755,
  dev: 1,
  access: null,
  ...over
})
const missing: FsEntryFacts = { kind: null, exists: false, uid: null, mode: null, dev: null, access: 'ENOENT' }
const unreadable: FsEntryFacts = { kind: null, exists: null, uid: null, mode: null, dev: null, access: 'UNKNOWN' }

const facts = (over: Partial<InstallLocationFacts> = {}): InstallLocationFacts => ({
  uid: ME,
  parent: dir(),
  link: dir(),
  versionsDevice: 1,
  ...over
})

// /Applications is root:admin 775 (an administrator can write it, a standard user cannot); not sticky.
const applications = (access: string | null): FsEntryFacts => dir({ uid: ROOT, mode: 0o40775, access })

describe('TODO 1397: judgeInstallLocation (the paths that work today stay open)', () => {
  const rows: ReadonlyArray<readonly [string, InstallLocationFacts, string]> = [
    ['one administrator, /Applications/Temoto.app of their own (the development machine too)', facts({ parent: applications(null) }), 'ok'],
    ['~/Applications/Temoto.app, the per-user install', facts(), 'ok'],
    ['~/Applications missing .app (a swap that died between its renames): the folder is writable', facts({ link: missing }), 'ok'],
    ['the 103 symlink form in ~/Applications (the symlink is not moved to another folder)', facts({ link: dir({ kind: 'symlink', access: 'EACCES' }) }), 'ok'],
    ['root runs it', facts({ uid: ROOT, parent: applications(null), link: dir({ uid: OTHER }) }), 'ok'],
    ['a root-owned .app that is group-writable (a one-person machine)', facts({ parent: applications(null), link: dir({ uid: ROOT, mode: 0o40775 }) }), 'ok'],
    ['the owner of the .app cannot be read: go on as before', facts({ parent: applications(null), link: dir({ uid: null, mode: 0o40775 }) }), 'ok'],
    ['sticky folder, the .app is this user\'s', facts({ parent: dir({ uid: OTHER, mode: 0o41777 }), link: dir({ uid: ME }) }), 'ok'],
    ['no uid on this OS: the sticky rule is not applied', facts({ uid: null, parent: dir({ uid: OTHER, mode: 0o41777 }), link: dir({ uid: OTHER }) }), 'ok'],
    // The report of 2026-12-07: user A put it in /Applications, administrator B starts it.
    ['an administrator starts another user\'s /Applications/Temoto.app (755)', facts({ parent: applications(null), link: dir({ uid: OTHER, access: 'EACCES' }) }), 'blocked:bundle:update-location-unwritable'],
    ['a standard user: /Applications is not writable', facts({ parent: applications('EACCES'), link: dir({ uid: OTHER, access: 'EACCES' }) }), 'blocked:parent:update-location-unwritable'],
    ['a read-only volume', facts({ parent: dir({ access: 'EROFS' }) }), 'blocked:parent:update-location-unwritable'],
    ['installed with sudo (root-owned .app, EPERM)', facts({ parent: applications(null), link: dir({ uid: ROOT, access: 'EPERM' }) }), 'blocked:bundle:update-location-unwritable'],
    ['a sticky folder holding another user\'s .app (access says writable)', facts({ parent: dir({ uid: ROOT, mode: 0o41777 }), link: dir({ uid: OTHER }) }), 'blocked:sticky:update-location-unwritable'],
    ['TODO 1397 (2026-12-08): another non-root user\'s .app, group-writable for this administrator, is not swapped', facts({ parent: applications(null), link: dir({ uid: OTHER, mode: 0o40775 }) }), 'blocked:owner:update-location-unwritable'],
    ['the versions folder is on another disk', facts({ parent: dir({ dev: 1 }), versionsDevice: 2 }), 'blocked:volume:update-swap-cross-volume'],
    // Could not tell: go on as before (never stop a working update by mistake, unlike 1383).
    ['the folder cannot be read at all', facts({ parent: unreadable }), 'unknown:parent'],
    ['access of the folder fails with something other than a denial', facts({ parent: dir({ access: 'EIO' }) }), 'unknown:parent'],
    ['access of the .app fails with something other than a denial', facts({ link: dir({ access: 'ELOOP' }) }), 'unknown:bundle'],
    ['the .app cannot be described', facts({ link: unreadable }), 'unknown:link'],
    ['devices unknown: not compared', facts({ parent: dir({ dev: null }), versionsDevice: null }), 'ok']
  ]
  it.each(rows)('%s', (_name, input, expected) => {
    const verdict = judgeInstallLocation(input)
    const key =
      verdict.kind === 'blocked' ? `blocked:${verdict.step}:${verdict.code}` : verdict.kind === 'unknown' ? `unknown:${verdict.step}` : 'ok'
    expect(key).toBe(expected)
  })

  it('says, for the log, whether the .app belongs to another user', () => {
    const verdict = judgeInstallLocation(facts({ parent: applications(null), link: dir({ uid: OTHER, access: 'EACCES' }) }))
    expect(verdict).toMatchObject({ kind: 'blocked', path: 'link', errno: 'EACCES', ownedByOther: true })
    expect(judgeInstallLocation(facts({ parent: applications('EACCES') }))).toMatchObject({ ownedByOther: false })
  })
})

describe('TODO 1397: reading the facts (chmod-ed temporary folders, no side effect)', () => {
  let base: string
  let folder: string
  let link: string
  let versions: string

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aios-location-')))
    folder = join(base, 'Applications')
    link = join(folder, 'Temoto.app')
    versions = join(base, 'share', 'versions')
    mkdirSync(join(link, 'Contents'), { recursive: true })
    mkdirSync(join(base, 'share'))
  })
  afterEach(() => {
    chmodSync(folder, 0o755)
    chmodSync(link, 0o755)
    rmSync(base, { recursive: true, force: true })
  })

  const probe = { entry: fsEntryFacts, uid: currentUid }
  const isRoot = currentUid() === 0

  it('an own, writable location is ok (and the versions folder that does not exist yet borrows the root\'s device)', () => {
    const read = readInstallLocationFacts(link, versions, probe)
    expect(read.link).toMatchObject({ kind: 'directory', exists: true, access: null })
    expect(read.versionsDevice).toBe(read.parent.dev)
    expect(judgeInstallLocation(read)).toEqual({ kind: 'ok' })
  })

  it.skipIf(isRoot)('an .app that cannot be written (555) is blocked at the bundle', () => {
    chmodSync(link, 0o555)
    expect(judgeInstallLocation(readInstallLocationFacts(link, versions, probe))).toMatchObject({
      kind: 'blocked',
      step: 'bundle',
      code: 'update-location-unwritable',
      errno: 'EACCES'
    })
  })

  it.skipIf(isRoot)('a folder that cannot be written (555) is blocked at the folder', () => {
    chmodSync(folder, 0o555)
    expect(judgeInstallLocation(readInstallLocationFacts(link, versions, probe))).toMatchObject({ kind: 'blocked', step: 'parent' })
  })

  it('a symlink at the location is described, not followed', () => {
    rmSync(link, { recursive: true })
    mkdirSync(join(base, 'share', 'versions', '0.1.0', 'Temoto.app'), { recursive: true })
    symlinkSync(join(base, 'share', 'versions', '0.1.0', 'Temoto.app'), link)
    const read = readInstallLocationFacts(link, versions, probe)
    expect(read.link.kind).toBe('symlink')
    expect(judgeInstallLocation(read)).toEqual({ kind: 'ok' })
    rmSync(link)
    mkdirSync(link)
  })

  it('a missing location reads as missing', () => {
    expect(fsEntryFacts(join(base, 'nothing'), false)).toMatchObject({ kind: null, exists: false, access: 'ENOENT' })
  })
})
