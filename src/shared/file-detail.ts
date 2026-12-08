/**
 * The detail of one file shown in the Files tree's hover bubble (TODO 1393, ARCHITECTURE 5.3.1).
 *
 * main reads only the header with the built-in parsers (`src/main/fs/describe/`) and returns this **structure**.
 * Turning it into text (44.1 kHz, stereo, 29.97 fps, 1920x1080, EN / JA) is a pure function in the renderer
 * (`src/renderer/src/file-detail-format.ts`). **A field that could not be read is absent** - nothing is guessed.
 */

/** The kind ids. The renderer looks up the label by the id (`fileDetail.kind.<id>`). */
export const FILE_KIND_IDS = [
  'png',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'tiff',
  'heic',
  'svg',
  'wav',
  'mp3',
  'flac',
  'ogg',
  'm4a',
  'aiff',
  'aac',
  'mp4',
  'mov',
  'mkv',
  'webm',
  'avi',
  'pdf',
  'zip',
  'gzip',
  'text',
  'unknown'
] as const
export type FileKindId = (typeof FILE_KIND_IDS)[number]

export type ColorModel = 'gray' | 'gray-alpha' | 'rgb' | 'rgba' | 'indexed' | 'ycbcr' | 'cmyk'

export interface ImageDetail {
  readonly width: number
  readonly height: number
  /** Bits per channel (PNG / JPEG / TIFF), or per pixel for BMP. */
  readonly bitDepth?: number
  readonly colorModel?: ColorModel
  /** EXIF orientation 1..8 (only when it is not 1). */
  readonly orientation?: number
}

export interface AudioDetail {
  /** A codec id (`pcm`, `pcm-float`, `mp3`, `flac`, `vorbis`, `opus`, `aac`, `alac`, ...) or a sanitized raw tag. */
  readonly codec: string
  readonly sampleRate?: number
  readonly channels?: number
  /** Only for lossless / PCM (lossy codecs have no bit depth). */
  readonly bitDepth?: number
  readonly durationMs?: number
  /** Bits per second. */
  readonly bitrate?: number
}

export interface VideoDetail {
  readonly codec: string
  readonly width: number
  readonly height: number
  readonly fps?: number
  /** Clockwise degrees the picture is rotated for display (90 / 180 / 270). Absent when 0 or unknown. */
  readonly rotation?: number
  readonly durationMs?: number
  /** Whole-file average bits per second (size / duration). */
  readonly bitrate?: number
  readonly audioTracks: number
  /** The first audio track. */
  readonly audio?: { readonly codec: string; readonly sampleRate?: number; readonly channels?: number }
}

export interface FileDetail {
  readonly kind: FileKindId
  readonly image?: ImageDetail
  readonly audio?: AudioDetail
  readonly video?: VideoDetail
}

/** What `fs.describe` returns. `skipped` = nothing to show beyond the name (volume / excluded / not materialized / not a regular file). */
export type FileDescribeResult =
  | { readonly status: 'skipped' }
  | {
      readonly status: 'ok'
      readonly sizeBytes: number
      readonly mtimeMs: number
      readonly birthtimeMs: number | null
      /** null = the header could not be read (broken, timed out, unsupported). Size and dates are still shown. */
      readonly detail: FileDetail | null
    }
