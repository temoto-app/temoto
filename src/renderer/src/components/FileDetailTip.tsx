/**
 * The hover bubble of a Files tree row (TODO 1393, ARCHITECTURE 5.3.1): the full name, then size / dates / kind and, for images,
 * audio and video, what the file's header says (main reads it; the renderer only formats it - `file-detail-format.ts`).
 *
 * Two parts so that search results and the like can use the body later:
 * - `FileDetailBody` fetches and renders for one `uri`. It is mounted by the `Tooltip` only after the 500 ms wait, and the request is
 *   abandoned when the bubble goes away (the result is dropped; main has no cancel and a bounded queue).
 * - `FileRowTip` wraps a tree row in the shared `Tooltip` (`active` = the keyboard cursor rests on it).
 *
 * No error is ever shown: a file that could not be described shows its name (and size / dates when main read them).
 */
import { useEffect, useRef, useState, type HTMLAttributes, type ReactElement } from 'react'
import type { FileDescribeResult, FileDetail } from '@shared/file-detail.js'
import { PREVIEW_MAX_PLAY_PIXELS, previewDisplaySize, type FilePreview } from '@shared/file-preview.js'
import { buildDetailView } from '../file-detail-format.js'
import { filesDragActive } from '../files-drag.js'
import { useT } from '../i18n/index.js'
import { useLocale } from '../localeStore.js'
import { Tooltip } from './Tooltip.js'

/** How long the pointer (or the keyboard cursor) must rest on a row before the detail is fetched and shown. */
export const FILE_DETAIL_DELAY_MS = 500
/** A scroll this recent (anywhere) keeps the bubble from opening: the pointer is only passing over rows. */
const SCROLL_QUIET_MS = 300

let lastScrollAt = 0
if (typeof window !== 'undefined') {
  window.addEventListener('scroll', () => (lastScrollAt = Date.now()), true)
}

/** True within `SCROLL_QUIET_MS` after any scroll (a clock that went backwards counts as long ago). */
function scrolledRecently(): boolean {
  const elapsed = Date.now() - lastScrollAt
  return elapsed >= 0 && elapsed < SCROLL_QUIET_MS
}

/** Where the renderer does not even ask main (external volumes). main decides again; this only saves the round trip. */
export function skipsDetailFetch(uri: string, isDirectory: boolean): boolean {
  return isDirectory || uri.startsWith('file:///Volumes/')
}

/** The picture's size as it is shown (EXIF orientation 5..8 and a 90 / 270 rotation swap the axes). null when the header gave none. */
export function sourceSizeOf(detail: FileDetail | null): { width: number; height: number } | null {
  if (detail === null) return null
  if (detail.image !== undefined) {
    const { width, height, orientation } = detail.image
    return orientation !== undefined && orientation >= 5 ? { width: height, height: width } : { width, height }
  }
  if (detail.video !== undefined) {
    const { width, height, rotation } = detail.video
    return rotation === 90 || rotation === 270 ? { width: height, height: width } : { width, height }
  }
  return null
}

/**
 * The preview of one file (TODO 1414). The frame is reserved at once when the header gave the size (so the bubble does not jump when the
 * picture arrives); a failure shows nothing. A video plays muted and looping only while this is mounted: unmounting pauses it and drops
 * its source (nothing keeps reading in the background).
 */
export function FilePreviewView(props: { readonly uri: string; readonly detail: FileDetail | null }): ReactElement | null {
  const { uri, detail } = props
  const [preview, setPreview] = useState<FilePreview | null>(null)
  // The request has finished (with or without a result): a null result must remove the reserved frame, not leave it empty.
  const [settled, setSettled] = useState(false)
  const [videoFailed, setVideoFailed] = useState(false)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  useEffect(() => {
    let live = true
    void Promise.resolve(window.aios.fs?.preview?.(uri))
      .then((r) => {
        if (!live) return
        if (r !== undefined && r !== null) setPreview(r)
        setSettled(true)
      })
      .catch(() => {
        if (live) setSettled(true)
      })
    return () => {
      live = false
    }
  }, [uri])
  // Stop the video when the bubble goes away (the element is removed too, but pause + dropping the source ends the read at once).
  useEffect(() => {
    const element = videoRef.current
    return () => {
      if (element === null) return
      element.pause()
      element.removeAttribute('src')
      element.load()
    }
  }, [preview])
  const source = sourceSizeOf(detail)
  const size = previewDisplaySize(source, preview?.image ?? null)
  if (size === null) return null
  const pixels = source === null ? Number.POSITIVE_INFINITY : source.width * source.height
  const playUrl = preview !== null && !videoFailed && pixels <= PREVIEW_MAX_PLAY_PIXELS ? preview.videoUrl : null
  // Nothing to show (the request failed or came back empty, or the video failed with no still frame): no frame at all.
  if (settled && playUrl === null && preview?.image == null) return null
  return (
    <div className="file-detail-preview" style={{ width: size.width, height: size.height }} data-testid="file-detail-preview">
      {playUrl !== null ? (
        <video
          ref={videoRef}
          className="file-detail-preview-media"
          src={playUrl}
          poster={preview?.image?.dataUrl}
          muted
          loop
          autoPlay
          playsInline
          preload="metadata"
          onError={() => setVideoFailed(true)}
        />
      ) : preview?.image != null ? (
        <img className="file-detail-preview-media" src={preview.image.dataUrl} alt="" draggable={false} />
      ) : null}
    </div>
  )
}

export function FileDetailBody(props: { readonly uri: string; readonly name: string; readonly fetchDetail: boolean }): ReactElement {
  const { uri, name, fetchDetail } = props
  const t = useT()
  const locale = useLocale((state) => state.resolved)
  const [result, setResult] = useState<FileDescribeResult | null>(null)
  useEffect(() => {
    if (!fetchDetail) return
    let live = true
    // `?.`: a test double of `window.aios.fs` without `describe` must not take the tree down (a bubble is only a nicety).
    void Promise.resolve(window.aios.fs?.describe?.(uri))
      .then((r) => {
        if (live && r !== undefined) setResult(r)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [uri, fetchDetail])
  const view = result !== null && result.status === 'ok' ? buildDetailView(result, t, locale) : null
  const detail = result !== null && result.status === 'ok' ? result.detail : null
  const wantsPreview = detail !== null && (detail.image !== undefined || detail.video !== undefined)
  return (
    <div className="file-detail">
      <div className="file-detail-name">{name}</div>
      {wantsPreview ? <FilePreviewView uri={uri} detail={detail} /> : null}
      {view === null ? null : (
        <>
          {view.kind === null ? null : <div className="file-detail-kind tooltip-dim">{view.kind}</div>}
          <dl className="file-detail-rows">
            {view.rows.map((row) => (
              <div key={row.label} className="file-detail-row">
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  )
}

export function FileRowTip(props: {
  readonly uri: string
  readonly name: string
  readonly isDirectory: boolean
  /** The keyboard cursor rests on this row and the tree has focus. */
  readonly keyboardActive: boolean
  readonly children: ReactElement<HTMLAttributes<HTMLElement>>
}): ReactElement {
  const { uri, name, isDirectory, keyboardActive, children } = props
  return (
    <Tooltip
      className="file-detail-tip"
      delay={FILE_DETAIL_DELAY_MS}
      placement="right"
      active={keyboardActive}
      hideOnScroll
      when={() => !filesDragActive() && !scrolledRecently()}
      content={() => <FileDetailBody uri={uri} name={name} fetchDetail={!skipsDetailFetch(uri, isDirectory)} />}
    >
      {children}
    </Tooltip>
  )
}
