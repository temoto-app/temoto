/**
 * TODO 1414: the preview of the Files hover bubble - the display-size arithmetic and main's re-validation (`FilePreviewer`).
 * The model, QuickLook and the real file system outside a temp directory are never touched.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// R3: a stalled `lstat` (a hung mount) is simulated for chosen paths only; everything else is the real file system.
const hung = vi.hoisted(() => new Set<string>())
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return { ...real, lstat: (path: string, ...rest: unknown[]) => (hung.has(String(path)) ? new Promise(() => undefined) : (real.lstat as (...a: unknown[]) => unknown)(path, ...rest)) }
})
import { PREVIEW_FETCH_SIZE, PREVIEW_MAX_CSS, previewDisplaySize } from '../src/shared/file-preview.js'
import { pathFromUri } from '../src/common/fs-policy.js'
import { pathToUri } from '../src/common/uri.js'
import { forbiddenPlaceOf } from '../src/main/fs/safe-real-path.js'
import { testExclusions } from './helpers/tmp.js'
import { FilePreviewer } from '../src/main/fs/preview.js'

describe('previewDisplaySize', () => {
  it('never exceeds 240 px on either side, whatever the source size', () => {
    expect(previewDisplaySize({ width: 3840, height: 2160 }, null)).toEqual({ width: 240, height: 135 })
    expect(previewDisplaySize({ width: 100, height: 8000 }, null)).toEqual({ width: 3, height: 240 })
    expect(previewDisplaySize({ width: 9000, height: 9000 }, null)).toEqual({ width: 240, height: 240 })
  })

  it('does not enlarge a source smaller than the limit', () => {
    expect(previewDisplaySize({ width: 64, height: 64 }, { width: 64, height: 64 })).toEqual({ width: 64, height: 64 })
    expect(previewDisplaySize({ width: 245, height: 219 }, null)).toEqual({ width: 240, height: 215 })
    expect(previewDisplaySize({ width: 200, height: 100 }, { width: 400, height: 200 })).toEqual({ width: 200, height: 100 })
  })

  it('without a source size, a bitmap at the fetch limit is shown at half and a smaller one as is', () => {
    expect(previewDisplaySize(null, { width: PREVIEW_FETCH_SIZE, height: 270 })).toEqual({ width: PREVIEW_MAX_CSS, height: 135 })
    expect(previewDisplaySize(null, { width: 100, height: 50 })).toEqual({ width: 100, height: 50 })
    expect(previewDisplaySize(null, null)).toBeNull()
    expect(previewDisplaySize({ width: 0, height: 10 }, null)).toBeNull()
  })
})

/** A PNG data URL whose header says `width` x `height` (the body is not a real image; only the header is read). */
function pngUrl(width: number, height: number): string {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return `data:image/png;base64,${buf.toString('base64')}`
}

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'previewer-')))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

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

const make = (
  load: (uri: string) => Promise<string | null>,
  videoUrl: (uri: string) => string | null = () => 'aios-res://local/tok/x.mp4',
  timeoutMs?: number,
  graceMs = 10
): FilePreviewer =>
  new FilePreviewer(gate(join(dir, 'vol')), { thumbnailFor: (uri: unknown) => load(uri as string) }, { videoUrl, graceMs, ...(timeoutMs === undefined ? {} : { timeoutMs }) })

const write = (name: string, body = 'data'): string => {
  const p = join(dir, name)
  writeFileSync(p, body)
  return p
}

describe('FilePreviewer', () => {
  it('returns the shrunken picture with its pixel size for an image', async () => {
    const p = write('a.png')
    const result = await make(async () => pngUrl(480, 270)).preview(pathToUri(p))
    expect(result).toEqual({ image: { dataUrl: pngUrl(480, 270), width: 480, height: 270 }, videoUrl: null })
  })

  it('adds the playable URL only for a playable video, and a still frame for the rest', async () => {
    const mp4 = write('c.mp4')
    const avi = write('c.avi')
    const previewer = make(async () => pngUrl(480, 270))
    expect((await previewer.preview(pathToUri(mp4)))?.videoUrl).toBe('aios-res://local/tok/x.mp4')
    expect(await previewer.preview(pathToUri(avi))).toEqual({ image: { dataUrl: pngUrl(480, 270), width: 480, height: 270 }, videoUrl: null })
  })

  it('still plays a video whose frame could not be made, and gives nothing when neither exists', async () => {
    const mp4 = write('d.mp4')
    expect(await make(async () => null).preview(pathToUri(mp4))).toEqual({ image: null, videoUrl: 'aios-res://local/tok/x.mp4' })
    expect(await make(async () => null, () => null).preview(pathToUri(mp4))).toBeNull()
  })

  it('returns null on a loader failure, a picture without a readable header, and a time-out', async () => {
    const p = write('e.png')
    expect(await make(async () => Promise.reject(new Error('boom'))).preview(pathToUri(p))).toBeNull()
    expect(await make(async () => 'data:image/png;base64,AAAA').preview(pathToUri(p))).toBeNull()
    expect(await make(() => new Promise(() => undefined), undefined, 20).preview(pathToUri(p))).toBeNull()
  })

  it('re-validates the URI in main: non-strings, excluded paths, volumes, other kinds, folders, links and missing files get nothing and never reach the loader', async () => {
    const load = vi.fn(async () => pngUrl(10, 10))
    const previewer = make(load)
    mkdirSync(join(dir, 'denied'))
    mkdirSync(join(dir, 'vol'))
    mkdirSync(join(dir, 'folder.png'))
    const real = write('real.png')
    symlinkSync(real, join(dir, 'link.png'))
    const cases: unknown[] = [
      42,
      null,
      'relative/a.png',
      pathToUri(write('denied/../notes.txt')),
      pathToUri(join(dir, 'denied', 'a.png')),
      pathToUri(write('vol/a.png')),
      pathToUri(write('doc.pdf')),
      pathToUri(join(dir, 'folder.png')),
      pathToUri(join(dir, 'link.png')),
      pathToUri(join(dir, 'missing.png'))
    ]
    for (const input of cases) expect(await previewer.preview(input)).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })

  it('runs one picture at a time and answers only the latest of the waiting requests (the older ones get null at once)', async () => {
    const files = ['g1', 'g2', 'g3', 'g4'].map((n) => pathToUri(write(`${n}.png`)))
    let active = 0
    let peak = 0
    const started: string[] = []
    const releases: Array<() => void> = []
    const previewer = make(async (uri) => {
      active += 1
      peak = Math.max(peak, active)
      started.push(uri)
      await new Promise<void>((resolve) => releases.push(resolve))
      active -= 1
      return pngUrl(10, 10)
    })
    const all = files.map((uri) => previewer.preview(uri))
    await new Promise((r) => setTimeout(r, 30))
    expect(started).toEqual([files[0]])
    // g2 and g3 were replaced while g1 ran; g4 is the one that runs next.
    expect(await Promise.all([all[1], all[2]])).toEqual([null, null])
    releases.shift()?.()
    await new Promise((r) => setTimeout(r, 30))
    expect(started).toEqual([files[0], files[3]])
    releases.shift()?.()
    const results = await Promise.all(all)
    expect(peak).toBe(1)
    expect(results.map((r) => r !== null)).toEqual([true, false, false, true])
  })

  it('R3: a stalled stat times out and does not hold the queue for the next request', async () => {
    const stuck = write('stuck.png')
    const fine = write('fine.png')
    hung.add(stuck)
    try {
      const previewer = make(async () => pngUrl(10, 10), undefined, 40)
      const first = previewer.preview(pathToUri(stuck))
      const second = previewer.preview(pathToUri(fine))
      expect(await first).toBeNull()
      // The stalled request gave up at its deadline and the queue moved on to the next one.
      expect(await second).not.toBeNull()
    } finally {
      hung.delete(stuck)
    }
  })

  it('R5: a late frame still gives a playable video its URL, and the slot waits for the abandoned job only up to the grace', async () => {
    const mp4 = write('late.mp4')
    const png = write('late.png')
    const never = new Promise<string | null>(() => undefined)
    const previewer = make(() => never, undefined, 20, 30)
    const started = Date.now()
    expect(await previewer.preview(pathToUri(mp4))).toEqual({ image: null, videoUrl: 'aios-res://local/tok/x.mp4' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(45)
    // An image has nothing to offer when its picture is late.
    expect(await previewer.preview(pathToUri(png))).toBeNull()
  })

  it('R5: refuses new requests while too many abandoned picture jobs are still stuck', async () => {
    const load = vi.fn(() => new Promise<string | null>(() => undefined))
    const previewer = make(load, undefined, 10, 5)
    for (const n of ['h1', 'h2']) expect(await previewer.preview(pathToUri(write(`${n}.png`)))).toBeNull()
    expect(load).toHaveBeenCalledTimes(2)
    expect(await previewer.preview(pathToUri(write('h3.png')))).toBeNull()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('R6: a file under a symlinked folder that leads into the volumes folder or the cloud provider folder gets nothing and never reaches the loader', async () => {
    mkdirSync(join(dir, 'vol', 'movies'), { recursive: true })
    mkdirSync(join(dir, 'Library', 'CloudStorage', 'Drive'), { recursive: true })
    writeFileSync(join(dir, 'vol', 'movies', 'clip.mp4'), 'x')
    writeFileSync(join(dir, 'Library', 'CloudStorage', 'Drive', 'p.png'), 'x')
    mkdirSync(join(dir, 'Movies'))
    symlinkSync(join(dir, 'vol', 'movies'), join(dir, 'Movies', 'nas'))
    symlinkSync(join('..', 'Library', 'CloudStorage', 'Drive'), join(dir, 'Movies', 'drive'))
    // A chain: a link to a link, and a relative `..` hop.
    symlinkSync(join(dir, 'Movies', 'nas'), join(dir, 'Movies', 'chain'))
    const load = vi.fn(async () => pngUrl(10, 10))
    const videoUrl = vi.fn(() => 'aios-res://local/tok/x.mp4')
    const previewer = make(load, videoUrl)
    for (const rel of ['Movies/nas/clip.mp4', 'Movies/drive/p.png', 'Movies/chain/clip.mp4']) {
      expect(await previewer.preview(pathToUri(join(dir, rel)))).toBeNull()
    }
    expect(load).not.toHaveBeenCalled()
    expect(videoUrl).not.toHaveBeenCalled()
    // A link to an ordinary folder still works.
    mkdirSync(join(dir, 'real'))
    writeFileSync(join(dir, 'real', 'ok.png'), 'x')
    symlinkSync(join(dir, 'real'), join(dir, 'Movies', 'fine'))
    expect(await previewer.preview(pathToUri(join(dir, 'Movies', 'fine', 'ok.png')))).not.toBeNull()
  })

  it('TODO 1433: an allowed volume is previewed directly and through a symlink; one that is not allowed is not, and a swapped link is judged again', async () => {
    const vol = join(dir, 'vol')
    mkdirSync(join(vol, 'Work'), { recursive: true })
    mkdirSync(join(vol, 'Other'))
    writeFileSync(join(vol, 'Work', 'a.png'), 'x')
    writeFileSync(join(vol, 'Other', 'b.png'), 'x')
    mkdirSync(join(dir, 'Movies'))
    symlinkSync(join(vol, 'Work'), join(dir, 'Movies', 'work'))
    symlinkSync(join(vol, 'Other'), join(dir, 'Movies', 'other'))
    const load = vi.fn(async () => pngUrl(10, 10))
    const previewer = new FilePreviewer(
      gate(vol, [join(vol, 'Work')]),
      { thumbnailFor: () => load() },
      { videoUrl: () => null, graceMs: 10 }
    )
    expect(await previewer.preview(pathToUri(join(vol, 'Work', 'a.png')))).not.toBeNull()
    expect(await previewer.preview(pathToUri(join(dir, 'Movies', 'work', 'a.png')))).not.toBeNull()
    const calls = load.mock.calls.length
    expect(await previewer.preview(pathToUri(join(vol, 'Other', 'b.png')))).toBeNull()
    expect(await previewer.preview(pathToUri(join(dir, 'Movies', 'other', 'b.png')))).toBeNull()
    mkdirSync(join(dir, 'real'))
    writeFileSync(join(dir, 'real', 'b.png'), 'x')
    symlinkSync(join(dir, 'real'), join(dir, 'Movies', 'swap'))
    const u = pathToUri(join(dir, 'Movies', 'swap', 'b.png'))
    expect(await previewer.preview(u)).not.toBeNull()
    unlinkSync(join(dir, 'Movies', 'swap'))
    symlinkSync(join(vol, 'Other'), join(dir, 'Movies', 'swap'))
    expect(await previewer.preview(u)).toBeNull()
    expect(load.mock.calls.length).toBe(calls + 1)
  })
})
