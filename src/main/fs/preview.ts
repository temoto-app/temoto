/**
 * FilePreviewer - the preview of the Files tree's hover bubble (TODO 1414, ARCHITECTURE 5.3.1).
 *
 * The renderer sends a URI; main re-validates it like `FileDescriber` does (`assertAllowed`, the places that are never touched - external
 * volumes and cloud provider folders -, a regular file that is not an unmaterialized placeholder) and only then asks for a **shrunken** picture
 * (`ThumbnailCache` with a 480 px loader: the original never leaves main) and, for a playable video, a muted-playback URL from the Broker.
 *
 * Bounded work: one picture at a time, one request waiting (a newer one replaces it: latest wins), a time limit per request, and a cap on abandoned jobs.
 * Nothing is persisted beyond `ThumbnailCache`'s memory cache. **Never throws; every failure is null (no error is shown).**
 */
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PREVIEW_PLAYABLE_VIDEO_EXTENSIONS, type FilePreview, type FilePreviewImage } from '@shared/file-preview.js'
import { RECENT_EXTENSIONS } from '@shared/recent-files.js'
import { log } from '../../common/logger.js'
import { CLOUD_STORAGE_REL } from '../../common/os/macos-paths.js'
import { isSameOrUnderPath, pathToUri } from '../../common/uri.js'
import { pngDimensions, type ThumbnailCache } from '../recent/thumbnail.js'
import type { FsAccess } from './access.js'
import { safeRealPath } from './safe-real-path.js'

export const PREVIEW_TIMEOUT_MS = 3000
/** After a time-out the slot still waits this long for the abandoned picture job, so a slow job does not overlap the next one. */
export const PREVIEW_GRACE_MS = 2000
/** While this many abandoned picture jobs are still unsettled (stuck QuickLook / mount), new requests are refused: a hung job cannot pile up. */
export const PREVIEW_MAX_ABANDONED = 2

type Gate = Pick<FsAccess, 'assertAllowed' | 'volumesPath'>

export interface FilePreviewOptions {
  readonly home?: string
  readonly timeoutMs?: number
  readonly graceMs?: number
  /** The `aios-res://` URL for a playable video (the Broker checks the extension, exclusion rules and realpath). null if refused. */
  readonly videoUrl: (uri: string) => string | null
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

interface Waiting {
  readonly path: string
  readonly ext: string
  readonly isVideo: boolean
  readonly resolve: (value: FilePreview | null) => void
}

export class FilePreviewer {
  private readonly home: string
  private readonly timeoutMs: number
  private readonly graceMs: number
  private running = false
  /** The one request waiting for the running one. A newer request replaces it (latest wins): the pointer has moved on. */
  private waiting: Waiting | null = null
  private readonly abandoned = new Set<Promise<unknown>>()

  constructor(
    private readonly gate: Gate,
    private readonly thumbnails: Pick<ThumbnailCache, 'thumbnailFor'>,
    private readonly options: FilePreviewOptions
  ) {
    this.home = options.home ?? homedir()
    this.timeoutMs = options.timeoutMs ?? PREVIEW_TIMEOUT_MS
    this.graceMs = options.graceMs ?? PREVIEW_GRACE_MS
  }

  private forbiddenPlace(path: string): boolean {
    return isSameOrUnderPath(path, this.gate.volumesPath) || isSameOrUnderPath(path, join(this.home, CLOUD_STORAGE_REL))
  }

  /** Never throws. null = no preview. */
  async preview(uri: unknown): Promise<FilePreview | null> {
    if (typeof uri !== 'string') return null
    let path: string
    try {
      path = this.gate.assertAllowed(uri, false, 'read')
    } catch {
      return null
    }
    if (this.forbiddenPlace(path)) return null
    const ext = extOf(basename(path))
    const isImage = RECENT_EXTENSIONS.image.includes(ext)
    const isVideo = RECENT_EXTENSIONS.video.includes(ext)
    if (!isImage && !isVideo) return null
    if (this.abandoned.size >= PREVIEW_MAX_ABANDONED) return null
    return new Promise<FilePreview | null>((resolve) => {
      // One at a time. A request that was still waiting is dropped (null at once): only the latest one is worth running.
      this.waiting?.resolve(null)
      this.waiting = { path, ext, isVideo, resolve }
      if (!this.running) void this.drain()
    })
  }

  private async drain(): Promise<void> {
    this.running = true
    try {
      for (let next = this.waiting; next !== null; next = this.waiting) {
        this.waiting = null
        let value: FilePreview | null = null
        try {
          value = await this.build(next.path, next.ext, next.isVideo)
        } catch {
          value = null
        }
        next.resolve(value)
      }
    } finally {
      this.running = false
    }
  }

  /** The place checks: a regular file (not a link, FIFO or unmaterialized placeholder) whose parent folders do not lead to a forbidden place. */
  private async vet(path: string): Promise<boolean> {
    try {
      const st = await lstat(path)
      if (!st.isFile() || (st.size > 0 && st.blocks === 0)) return false
      return (await safeRealPath(dirname(path), (p) => this.forbiddenPlace(p))) !== null
    } catch {
      return false
    }
  }

  private async build(path: string, ext: string, isVideo: boolean): Promise<FilePreview | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.timeoutMs)
    })
    try {
      // Every await that may touch the file system races the same deadline (a stalled mount must not hold the queue).
      const vetted = await Promise.race([this.vet(path), deadline])
      if (vetted !== true) {
        if (vetted === 'timeout') log.info('preview.timeout', { path, stage: 'stat' })
        return null
      }
      const uri = pathToUri(path)
      const job = this.thumbnails.thumbnailFor(uri).catch(() => null)
      const data = await Promise.race([job, deadline])
      let image: FilePreviewImage | null = null
      if (data === 'timeout') {
        log.info('preview.timeout', { path, stage: 'thumbnail' })
        // The job cannot be cancelled. Wait for it a little (so jobs do not overlap), and count it while it is unsettled.
        this.abandoned.add(job)
        void job.finally(() => this.abandoned.delete(job))
        await Promise.race([job, new Promise((resolve) => setTimeout(resolve, this.graceMs))])
      } else if (data !== null) {
        image = imageOf(data)
      }
      // A playable video is offered even when its frame is late or missing: the bubble then plays it without a poster.
      const videoUrl = isVideo && PREVIEW_PLAYABLE_VIDEO_EXTENSIONS.includes(ext) ? this.options.videoUrl(uri) : null
      if (image === null && videoUrl === null) return null
      return { image, videoUrl }
    } catch (err) {
      log.debug('preview.failed', { path, code: (err as NodeJS.ErrnoException).code ?? 'unknown' })
      return null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/** The data URL with its pixel size read from the PNG header (a picture whose header cannot be read is dropped). */
function imageOf(dataUrl: string): FilePreviewImage | null {
  const prefix = 'data:image/png;base64,'
  if (!dataUrl.startsWith(prefix)) return null
  const head = Buffer.from(dataUrl.slice(prefix.length, prefix.length + 64), 'base64')
  const dims = pngDimensions(head)
  return dims === null ? null : { dataUrl, width: dims.width, height: dims.height }
}
