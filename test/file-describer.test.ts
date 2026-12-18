import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileDetail } from '../src/shared/file-detail.js'
import { pathFromUri } from '../src/common/fs-policy.js'
import { pathToUri } from '../src/common/uri.js'
import { forbiddenPlaceOf } from '../src/main/fs/safe-real-path.js'
import { testExclusions } from './helpers/tmp.js'
import { FsAccess } from '../src/main/fs/access.js'
import { DESCRIBE_CONCURRENCY, DESCRIBE_QUEUE_LIMIT, FileDescriber } from '../src/main/fs/describe.js'
import * as fx from './helpers/describe-fixtures.js'

let dir: string
beforeEach(() => {
  // realpath: /var is a link to /private/var, and a symlink target is compared in its resolved form.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'describer-')))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** A gate that allows everything except paths containing `/denied/`; `volumesPath` is a folder we choose. */
/** `allowed`: mount paths of allowed volumes. The place rule is the real one (`forbiddenPlaceOf` over the exclusion rules), with `dir` as home. */
const gate = (volumes: string, allowed: readonly string[] = []): { assertAllowed(uri: string): string; forbiddenPlace(path: string): boolean } => ({
  forbiddenPlace: forbiddenPlaceOf({
    rules: () => testExclusions(dir, { volumesDir: volumes, allowedVolumes: allowed }),
    volumesDir: () => volumes,
    home: dir
  }),
  assertAllowed: (uri: string) => {
    const p = pathFromUri(uri)
    if (p.includes('/denied/')) throw new Error('excluded')
    return p
  }
})

const write = (name: string, buf: Buffer): string => {
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}

describe('FileDescriber', () => {
  it('returns size, dates and the header detail for a regular file', async () => {
    const p = write('a.png', fx.png(640, 480))
    const d = new FileDescriber(gate(join(dir, 'vol')), {})
    const r = await d.describe(pathToUri(p))
    expect(r).toMatchObject({ status: 'ok', sizeBytes: statSync(p).size, detail: { kind: 'png', image: { width: 640, height: 480 } } })
    expect(r.status === 'ok' && r.mtimeMs > 0).toBe(true)
  })

  it('gives the size and dates without detail for a broken file, and never throws', async () => {
    const p = write('broken.png', fx.png(640, 480).subarray(0, 20))
    const r = await new FileDescriber(gate(join(dir, 'vol')), {}).describe(pathToUri(p))
    expect(r.status).toBe('ok')
    expect(r.status === 'ok' && r.detail?.image).toBeUndefined()
  })

  it('remembers by path + mtime + size, and reads again when the file changes', async () => {
    const p = write('a.wav', fx.wav({ rate: 8000, channels: 1, bits: 16, seconds: 0.1 }))
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'wav' }))
    const d = new FileDescriber(gate(join(dir, 'vol')), { describe: impl })
    await d.describe(pathToUri(p))
    await d.describe(pathToUri(p))
    expect(impl).toHaveBeenCalledTimes(1)
    // Same size, new mtime: a new key.
    const t = new Date(Date.now() + 5000)
    utimesSync(p, t, t)
    await d.describe(pathToUri(p))
    expect(impl).toHaveBeenCalledTimes(2)
    // New size, same mtime: a new key as well.
    writeFileSync(p, Buffer.concat([fx.wav({ rate: 8000, channels: 1, bits: 16, seconds: 0.1 }), Buffer.alloc(10)]))
    utimesSync(p, t, t)
    await d.describe(pathToUri(p))
    expect(impl).toHaveBeenCalledTimes(3)
  })

  it('never touches a file under the volumes folder or the cloud provider folder', async () => {
    const vol = join(dir, 'Volumes')
    mkdirSync(join(vol, 'Disk'), { recursive: true })
    mkdirSync(join(dir, 'Library', 'CloudStorage', 'Dropbox'), { recursive: true })
    const onVolume = join(vol, 'Disk', 'a.png')
    const inCloud = join(dir, 'Library', 'CloudStorage', 'Dropbox', 'a.png')
    writeFileSync(onVolume, fx.png(1, 1))
    writeFileSync(inCloud, fx.png(1, 1))
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'png' }))
    const d = new FileDescriber(gate(vol), { describe: impl })
    expect(await d.describe(pathToUri(onVolume))).toEqual({ status: 'skipped' })
    expect(await d.describe(pathToUri(inCloud))).toEqual({ status: 'skipped' })
    expect(impl).not.toHaveBeenCalled()
  })

  it('follows a symlink only to a place it would read itself', async () => {
    const vol = join(dir, 'Volumes')
    mkdirSync(vol)
    mkdirSync(join(dir, 'denied'))
    const real = write('real.png', fx.png(10, 20))
    const inVolume = join(vol, 'x.png')
    writeFileSync(inVolume, fx.png(1, 1))
    writeFileSync(join(dir, 'denied', 'secret.png'), fx.png(1, 1))
    symlinkSync(real, join(dir, 'ok-link.png'))
    symlinkSync(inVolume, join(dir, 'vol-link.png'))
    symlinkSync(join(dir, 'denied', 'secret.png'), join(dir, 'denied-link.png'))
    const d = new FileDescriber(gate(vol), {})
    expect(await d.describe(pathToUri(join(dir, 'ok-link.png')))).toMatchObject({ status: 'ok', detail: { image: { width: 10, height: 20 } } })
    expect(await d.describe(pathToUri(join(dir, 'vol-link.png')))).toEqual({ status: 'skipped' })
    expect(await d.describe(pathToUri(join(dir, 'denied-link.png')))).toEqual({ status: 'skipped' })
  })

  it('TODO 1414 R6: refuses a file under a symlinked folder that leads into the volumes folder or the cloud provider folder', async () => {
    mkdirSync(join(dir, 'vol', 'movies'), { recursive: true })
    mkdirSync(join(dir, 'Library', 'CloudStorage', 'Drive'), { recursive: true })
    writeFileSync(join(dir, 'vol', 'movies', 'a.png'), fx.png(10, 10))
    writeFileSync(join(dir, 'Library', 'CloudStorage', 'Drive', 'b.png'), fx.png(10, 10))
    mkdirSync(join(dir, 'Movies'))
    symlinkSync(join(dir, 'vol', 'movies'), join(dir, 'Movies', 'nas'))
    symlinkSync(join(dir, 'Library', 'CloudStorage', 'Drive'), join(dir, 'Movies', 'drive'))
    const d = new FileDescriber(gate(join(dir, 'vol')), {})
    expect(await d.describe(pathToUri(join(dir, 'Movies', 'nas', 'a.png')))).toEqual({ status: 'skipped' })
    expect(await d.describe(pathToUri(join(dir, 'Movies', 'drive', 'b.png')))).toEqual({ status: 'skipped' })
  })

  it('compares the place case-insensitively, as every other path rule does (/volumes is /Volumes)', async () => {
    const vol = join(dir, 'Volumes')
    mkdirSync(join(vol, 'Disk'), { recursive: true })
    const onVolume = join(vol, 'Disk', 'a.png')
    writeFileSync(onVolume, fx.png(1, 1))
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'png' }))
    const d = new FileDescriber(gate(vol), { describe: impl })
    expect(await d.describe(pathToUri(join(dir, 'VOLUMES', 'disk', 'a.png')))).toEqual({ status: 'skipped' })
    expect(impl).not.toHaveBeenCalled()
  })

  it('refuses a link by its readlink target alone: a relative link into the volumes folder, even when the target is gone', async () => {
    const vol = join(dir, 'Volumes')
    mkdirSync(vol)
    symlinkSync(join('Volumes', 'gone', 'x.png'), join(dir, 'rel-link.png'))
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'png' }))
    const d = new FileDescriber(gate(vol), { describe: impl })
    expect(await d.describe(pathToUri(join(dir, 'rel-link.png')))).toEqual({ status: 'skipped' })
    expect(impl).not.toHaveBeenCalled()
  })

  it('does not open a folder, a missing path, or a FIFO (and does not hang on the FIFO)', async () => {
    mkdirSync(join(dir, 'folder'))
    const fifo = join(dir, 'pipe')
    execFileSync('mkfifo', [fifo])
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'unknown' }))
    const d = new FileDescriber(gate(join(dir, 'vol')), { describe: impl })
    expect(await d.describe(pathToUri(join(dir, 'folder')))).toEqual({ status: 'skipped' })
    expect(await d.describe(pathToUri(join(dir, 'missing.png')))).toEqual({ status: 'skipped' })
    expect(await d.describe(pathToUri(fifo))).toEqual({ status: 'skipped' })
    expect(impl).not.toHaveBeenCalled()
  })

  it('skips a file that is not on this machine (size set, no blocks) without opening it', async () => {
    const p = join(dir, 'placeholder.bin')
    writeFileSync(p, '')
    truncateSync(p, 4 * 1024 * 1024)
    const st = statSync(p)
    if (st.blocks !== 0) return // this file system allocates sparse files; nothing to assert here
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'unknown' }))
    expect(await new FileDescriber(gate(join(dir, 'vol')), { describe: impl }).describe(pathToUri(p))).toEqual({ status: 'skipped' })
    expect(impl).not.toHaveBeenCalled()
  })

  it('refuses what the exclusion rules refuse (the real FsAccess gate)', async () => {
    const access = new FsAccess('/Users/someone')
    const impl = vi.fn(async (): Promise<FileDetail> => ({ kind: 'text' }))
    const d = new FileDescriber(access, { describe: impl })
    expect(await d.describe(pathToUri('/Users/someone/.ssh/id_ed25519'))).toEqual({ status: 'skipped' })
    expect(await d.describe('http://example.com/a.png')).toEqual({ status: 'skipped' })
    expect(await d.describe('not a uri')).toEqual({ status: 'skipped' })
    expect(impl).not.toHaveBeenCalled()
  })

  it('answers size and dates when the read takes too long, and does not remember that', async () => {
    const p = write('slow.png', fx.png(2, 2))
    const impl = vi.fn(() => new Promise<FileDetail>(() => undefined))
    const d = new FileDescriber(gate(join(dir, 'vol')), { timeoutMs: 30, describe: impl })
    const r = await d.describe(pathToUri(p))
    expect(r).toMatchObject({ status: 'ok', sizeBytes: statSync(p).size, detail: null })
    await d.describe(pathToUri(p))
    expect(impl).toHaveBeenCalledTimes(2)
  })

  it('reads at most two files at a time and queues a bounded number', async () => {
    let running = 0
    let peak = 0
    const releases: Array<() => void> = []
    const impl = (): Promise<FileDetail> => {
      running += 1
      peak = Math.max(peak, running)
      return new Promise<FileDetail>((resolve) => {
        releases.push(() => {
          running -= 1
          resolve({ kind: 'text' })
        })
      })
    }
    const d = new FileDescriber(gate(join(dir, 'vol')), { timeoutMs: 60_000, describe: impl })
    const total = DESCRIBE_CONCURRENCY + DESCRIBE_QUEUE_LIMIT + 3
    const pending = Array.from({ length: total }, (_, i) => d.describe(pathToUri(write(`f${i}.txt`, Buffer.from(`file ${i}`)))))
    await vi.waitFor(() => expect(releases.length).toBe(DESCRIBE_CONCURRENCY))
    expect(peak).toBe(DESCRIBE_CONCURRENCY)
    // The three beyond the queue are answered right away.
    const skipped = await Promise.all(pending.slice(-3))
    expect(skipped.every((r) => r.status === 'skipped')).toBe(true)
    while (releases.length > 0) {
      releases.shift()?.()
      await new Promise((r) => setTimeout(r, 5))
    }
    const all = await Promise.all(pending)
    expect(all.filter((r) => r.status === 'ok')).toHaveLength(DESCRIBE_CONCURRENCY + DESCRIBE_QUEUE_LIMIT)
    expect(peak).toBe(DESCRIBE_CONCURRENCY)
  })

  it('TODO 1433: an allowed volume is read directly and through a symlink; one that is not allowed is not, and a swapped link is judged again', async () => {
    const vol = join(dir, 'Volumes')
    mkdirSync(join(vol, 'Work'), { recursive: true })
    mkdirSync(join(vol, 'Other'))
    writeFileSync(join(vol, 'Work', 'a.png'), fx.png(10, 20))
    writeFileSync(join(vol, 'Other', 'b.png'), fx.png(10, 20))
    mkdirSync(join(dir, 'Movies'))
    symlinkSync(join(vol, 'Work'), join(dir, 'Movies', 'work'))
    symlinkSync(join(vol, 'Other'), join(dir, 'Movies', 'other'))
    const d = new FileDescriber(gate(vol, [join(vol, 'Work')]), {})
    const ok = { status: 'ok', detail: { image: { width: 10, height: 20 } } }
    expect(await d.describe(pathToUri(join(vol, 'Work', 'a.png')))).toMatchObject(ok)
    expect(await d.describe(pathToUri(join(dir, 'Movies', 'work', 'a.png')))).toMatchObject(ok)
    expect(await d.describe(pathToUri(join(vol, 'Other', 'b.png')))).toEqual({ status: 'skipped' })
    expect(await d.describe(pathToUri(join(dir, 'Movies', 'other', 'b.png')))).toEqual({ status: 'skipped' })
    // A folder link re-pointed from an ordinary folder to a volume that is not allowed (a fresh describer: no cache).
    mkdirSync(join(dir, 'real'))
    writeFileSync(join(dir, 'real', 'b.png'), fx.png(10, 20))
    symlinkSync(join(dir, 'real'), join(dir, 'Movies', 'swap'))
    const u = pathToUri(join(dir, 'Movies', 'swap', 'b.png'))
    expect(await new FileDescriber(gate(vol, [join(vol, 'Work')]), {}).describe(u)).toMatchObject({ status: 'ok' })
    unlinkSync(join(dir, 'Movies', 'swap'))
    symlinkSync(join(vol, 'Other'), join(dir, 'Movies', 'swap'))
    expect(await new FileDescriber(gate(vol, [join(vol, 'Work')]), {}).describe(u)).toEqual({ status: 'skipped' })
  })
})
