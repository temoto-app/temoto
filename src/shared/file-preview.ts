/**
 * The preview in the Files tree's hover bubble (TODO 1414, ARCHITECTURE 5.3.1): a shrunken image, or for a video a still frame plus
 * (when it can be played) a muted looping `aios-res://` URL. main makes the shrunken picture; the original image never reaches the renderer.
 */

/** The widest the preview is shown (CSS px). Whatever the source size, nothing is shown larger than this (owner decision 2026-12-13). */
export const PREVIEW_MAX_CSS = 240
/** The long side of the picture main fetches: twice `PREVIEW_MAX_CSS`, for Retina. */
export const PREVIEW_FETCH_SIZE = 480

export interface FilePreviewImage {
  /** A PNG data URL. Its long side is at most `PREVIEW_FETCH_SIZE` pixels. */
  readonly dataUrl: string
  /** The pixel size of that picture. */
  readonly width: number
  readonly height: number
}

/** What `fs.preview` returns. Null = show no preview (every failure ends here; nothing is displayed as an error). */
export interface FilePreview {
  readonly image: FilePreviewImage | null
  /** A video that may be played muted in the bubble (`aios-res://` with a token), else null (still frame only). */
  readonly videoUrl: string | null
}

/**
 * The CSS size to show a preview at. `source` is the real size of the file's picture when known (from the header), else null.
 * A source smaller than the limit is shown at its own size (never enlarged); a bigger one is fitted inside `PREVIEW_MAX_CSS` x `PREVIEW_MAX_CSS`.
 * Without a source size, the fetched bitmap stands in: a bitmap at the fetch limit was shrunk, so it is shown at half (Retina); a smaller one was not.
 */
export function previewDisplaySize(
  source: { readonly width: number; readonly height: number } | null,
  bitmap: { readonly width: number; readonly height: number } | null
): { readonly width: number; readonly height: number } | null {
  let basis: { width: number; height: number } | null = null
  if (source !== null && source.width > 0 && source.height > 0) basis = { width: source.width, height: source.height }
  else if (bitmap !== null && bitmap.width > 0 && bitmap.height > 0) {
    const shrunk = Math.max(bitmap.width, bitmap.height) >= PREVIEW_FETCH_SIZE
    basis = shrunk ? { width: bitmap.width / 2, height: bitmap.height / 2 } : { width: bitmap.width, height: bitmap.height }
  }
  if (basis === null) return null
  const scale = Math.min(1, PREVIEW_MAX_CSS / basis.width, PREVIEW_MAX_CSS / basis.height)
  return { width: Math.max(1, Math.round(basis.width * scale)), height: Math.max(1, Math.round(basis.height * scale)) }
}

/** Videos that are played in the bubble (what Chromium plays without conversion; the rest get the still frame only). */
export const PREVIEW_PLAYABLE_VIDEO_EXTENSIONS: readonly string[] = ['mp4', 'm4v', 'mov', 'webm']
/** A video with more pixels than this (4K UHD) is not played in the bubble: decoding it for a 240 px picture is not worth the load. */
export const PREVIEW_MAX_PLAY_PIXELS = 3840 * 2160
