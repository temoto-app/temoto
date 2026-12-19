/**
 * TODO 1450: QuickLook's icon (handed back by `createThumbnailFromPath` when it cannot make a thumbnail) is not a preview.
 *
 * The sizes and corners are those measured with Electron 44 on a Retina Mac (wave 131 bundle C): avi / mkv / webm / a broken PNG came
 * back as a 1024x1024 PNG with transparent corners; real thumbnails (mp4 640x360, png 960x720, a 64 px png at its own size) fit 2x the request.
 * `nativeImage` is a fake. The model is not called.
 */
import { describe, expect, it } from 'vitest'
import { cornersOpaqueOf, isIconFallback, nativeThumbnailLoader, type NativeImageApi } from '../src/main/recent/thumbnail-loader.js'

/** A PNG header with the given size (only the IHDR the loader reads). */
function pngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

/** A BGRA bitmap whose every pixel has `alpha`. */
function bitmap(width: number, height: number, alpha: number): Buffer {
  const buf = Buffer.alloc(width * height * 4, 0x80)
  for (let i = 3; i < buf.length; i += 4) buf[i] = alpha
  return buf
}

function fakeApi(png: { width: number; height: number }, alpha: number): NativeImageApi {
  return {
    createThumbnailFromPath: async () => ({
      isEmpty: () => false,
      toPNG: () => pngHeader(png.width, png.height),
      toBitmap: () => bitmap(8, 8, alpha),
      getSize: () => ({ width: 8, height: 8 })
    }),
    createFromBuffer: () => ({ resize: (target) => ({ toPNG: () => pngHeader(target.width, target.height) }) })
  }
}

describe('isIconFallback (TODO 1450)', () => {
  it('an image larger than twice the request is an icon (QuickLook sizes a real thumbnail to the request)', () => {
    expect(isIconFallback({ width: 1024, height: 1024 }, 480, false, () => true)).toBe(true)
    expect(isIconFallback({ width: 960, height: 720 }, 480, false, () => true)).toBe(false)
    expect(isIconFallback({ width: 64, height: 64 }, 480, false, () => true)).toBe(false)
  })

  it('for a video, transparent corners mark an icon even within the size; an image with transparent corners is kept', () => {
    expect(isIconFallback({ width: 480, height: 480 }, 480, true, () => false)).toBe(true)
    expect(isIconFallback({ width: 640, height: 360 }, 480, true, () => true)).toBe(false)
    expect(isIconFallback({ width: 480, height: 480 }, 480, false, () => false)).toBe(false)
  })

  it('cornersOpaqueOf reads the four corners of a BGRA bitmap', () => {
    expect(cornersOpaqueOf(bitmap(4, 3, 255), 4, 3)).toBe(true)
    const holed = bitmap(4, 3, 255)
    holed[(2 * 4 + 3) * 4 + 3] = 0 // bottom-right corner
    expect(cornersOpaqueOf(holed, 4, 3)).toBe(false)
    expect(cornersOpaqueOf(bitmap(2, 2, 255), 4, 3)).toBe(false)
  })
})

describe('nativeThumbnailLoader drops the icon (TODO 1450)', () => {
  it('avi / mkv / webm / a broken png: the 1024 px icon gives null', async () => {
    for (const name of ['clip.avi', 'clip.mkv', 'clip.webm', 'broken.png']) {
      await expect(nativeThumbnailLoader(fakeApi({ width: 1024, height: 1024 }, 0), 480)(`/tmp/x/${name}`), name).resolves.toBeNull()
    }
  })

  it('a video thumbnail with transparent corners within the size gives null; with opaque corners it is kept', async () => {
    await expect(nativeThumbnailLoader(fakeApi({ width: 480, height: 480 }, 0), 480)('/tmp/x/clip.mp4')).resolves.toBeNull()
    const kept = await nativeThumbnailLoader(fakeApi({ width: 640, height: 360 }, 255), 480)('/tmp/x/clip.mp4')
    expect(kept).toMatch(/^data:image\/png;base64,/)
  })

  it('a real image thumbnail is kept (shrunk to the request), also a square PNG with transparent corners', async () => {
    const big = await nativeThumbnailLoader(fakeApi({ width: 960, height: 720 }, 255), 480)('/tmp/x/large.png')
    expect(big).toMatch(/^data:image\/png;base64,/)
    const logo = await nativeThumbnailLoader(fakeApi({ width: 480, height: 480 }, 0), 480)('/tmp/x/logo.png')
    expect(logo).toMatch(/^data:image\/png;base64,/)
  })
})
