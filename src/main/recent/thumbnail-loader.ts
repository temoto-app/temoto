/**
 * The `ThumbnailLoader` over electron's `nativeImage` (QuickLook on macOS), shared by the recent-files popup (384 px) and the Files tree's
 * hover preview (480 px, TODO 1414). The `nativeImage` is passed in so this file does not import electron.
 *
 * TODO 1450: when QuickLook cannot make a thumbnail (avi, mkv, webm, a PNG whose header reads but whose pixels do not), electron's
 * `createThumbnailFromPath` does not fail: it returns the file's **icon** (the generic document icon, or the default app's icon). That
 * is not a picture of the file, so it is dropped (null: the bubble shows the name and details only, the recent popup its own file icon).
 * Measured with Electron 44 on a Retina Mac (wave 131 bundle C): every icon came back as a 1024x1024 PNG with fully transparent corners,
 * while every real thumbnail fitted the requested side times the backing scale (480 -> at most 960) and had opaque corners.
 */
import { extname } from 'node:path'
import { RECENT_EXTENSIONS } from '@shared/recent-files.js'
import { pngDimensions, shrinkToFit, type ThumbnailLoader } from './thumbnail.js'

export interface NativeImageLike {
  isEmpty(): boolean
  toPNG(): Buffer
  /** BGRA pixels of the 1x representation (electron's `toBitmap`). */
  toBitmap(): Buffer
  getSize(): { width: number; height: number }
}
export interface NativeImageApi {
  createThumbnailFromPath(path: string, size: { width: number; height: number }): Promise<NativeImageLike>
  createFromBuffer(buffer: Buffer): { resize(options: { width: number; height: number; quality: 'best' }): Pick<NativeImageLike, 'toPNG'> }
}

/** The largest backing scale of a Mac screen. QuickLook makes a real thumbnail at most the requested side times this. */
export const MAX_BACKING_SCALE = 2

/**
 * Whether QuickLook handed back an icon instead of a thumbnail (TODO 1450).
 * - Larger than the request at the largest backing scale: QuickLook sizes a thumbnail to the request; an icon comes at its own size.
 * - For a video, any transparent corner: a frame of a video is opaque, an icon has a transparent margin (this also catches an icon that
 *   happened to fit the size, e.g. on a 1x screen, which was not measured).
 */
export function isIconFallback(
  dims: { readonly width: number; readonly height: number },
  size: number,
  video: boolean,
  cornersOpaque: () => boolean
): boolean {
  const ceiling = size * MAX_BACKING_SCALE
  if (dims.width > ceiling || dims.height > ceiling) return true
  return video && !cornersOpaque()
}

/** Whether the four corner pixels of a BGRA bitmap are fully opaque. A bitmap of the wrong length counts as not opaque. */
export function cornersOpaqueOf(bitmap: Uint8Array, width: number, height: number): boolean {
  if (width <= 0 || height <= 0 || bitmap.length < width * height * 4) return false
  const alpha = (x: number, y: number): number => bitmap[(y * width + x) * 4 + 3] ?? 0
  return alpha(0, 0) === 255 && alpha(width - 1, 0) === 255 && alpha(0, height - 1) === 255 && alpha(width - 1, height - 1) === 255
}

function isVideoPath(path: string): boolean {
  return RECENT_EXTENSIONS.video.includes(extname(path).slice(1).toLowerCase())
}

export function nativeThumbnailLoader(api: NativeImageApi, size: number): ThumbnailLoader {
  return async (path) => {
    const image = await api.createThumbnailFromPath(path, { width: size, height: size })
    if (image.isEmpty()) return null
    // TODO 1179: `toDataURL()` stretches to the square asked for. Build from the real pixels (`toPNG()`, keeping the aspect ratio) and shrink only when the long side exceeds `size`.
    const png = image.toPNG()
    const dims = pngDimensions(png)
    // If the PNG header cannot be read (empty, or not a PNG), do not make a data URL that would become a broken <img>.
    if (dims === null) return null
    const cornersOpaque = (): boolean => {
      const { width, height } = image.getSize()
      return cornersOpaqueOf(image.toBitmap(), width, height)
    }
    if (isIconFallback(dims, size, isVideoPath(path), cornersOpaque)) return null
    const target = shrinkToFit(dims.width, dims.height, size)
    const out = target === null ? png : api.createFromBuffer(png).resize({ ...target, quality: 'best' }).toPNG()
    return `data:image/png;base64,${out.toString('base64')}`
  }
}
