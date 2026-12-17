/**
 * The `ThumbnailLoader` over electron's `nativeImage` (QuickLook on macOS), shared by the recent-files popup (384 px) and the Files tree's
 * hover preview (480 px, TODO 1414). The `nativeImage` is passed in so this file does not import electron.
 */
import { pngDimensions, shrinkToFit, type ThumbnailLoader } from './thumbnail.js'

export interface NativeImageLike {
  isEmpty(): boolean
  toPNG(): Buffer
}
export interface NativeImageApi {
  createThumbnailFromPath(path: string, size: { width: number; height: number }): Promise<NativeImageLike>
  createFromBuffer(buffer: Buffer): { resize(options: { width: number; height: number; quality: 'best' }): NativeImageLike }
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
    const target = shrinkToFit(dims.width, dims.height, size)
    const out = target === null ? png : api.createFromBuffer(png).resize({ ...target, quality: 'best' }).toPNG()
    return `data:image/png;base64,${out.toString('base64')}`
  }
}
