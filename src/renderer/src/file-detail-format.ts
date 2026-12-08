/**
 * Turns the structure main returns for the Files tree's hover bubble (`FileDescribeResult`) into label / value rows
 * (TODO 1393, ARCHITECTURE 5.3.1). Pure functions; the language comes in through `t` and `locale`.
 *
 * A field main did not read is absent from the structure and therefore absent here: nothing is filled in.
 */
import type { AudioDetail, FileDescribeResult, FileDetail, ImageDetail, VideoDetail } from '@shared/file-detail.js'
import type { Locale } from '@shared/locale.js'
import type { Translate } from './i18n/index.js'
import { formatBytes } from './thread/timeline.js'

export interface DetailRow {
  readonly label: string
  readonly value: string
}

export interface DetailView {
  /** The kind line (`PNG image`), or null when the header could not be read at all. */
  readonly kind: string | null
  readonly rows: readonly DetailRow[]
}

const trimNumber = (n: number, digits: number): string => String(Number(n.toFixed(digits)))

/** 44100 -> `44.1 kHz`, 48000 -> `48 kHz`, 22050 -> `22.05 kHz`, 8000 -> `8 kHz`. */
export function formatSampleRate(hz: number): string {
  return hz >= 1000 ? `${trimNumber(hz / 1000, 3)} kHz` : `${hz} Hz`
}

/** 29.97 -> `29.97 fps`, 30 -> `30 fps`, 23.976 -> `23.976 fps`. */
export function formatFps(fps: number): string {
  return `${trimNumber(fps, 3)} fps`
}

/** 1920, 1080 -> `1920 × 1080`. */
export function formatResolution(width: number, height: number): string {
  return `${width} × ${height}`
}

/** Bits per second: under 1 Mbps in whole kbps (`1411 kbps`), above in Mbps with one decimal (`5.2 Mbps`). */
export function formatBitrate(bps: number): string {
  return bps >= 1_000_000 ? `${trimNumber(bps / 1_000_000, 1)} Mbps` : `${Math.max(1, Math.round(bps / 1000))} kbps`
}

/** `m:ss`, `h:mm:ss`, and one decimal under 10 seconds (`0:01.5`). */
export function formatDuration(ms: number): string {
  if (ms < 10_000) {
    const tenths = Math.round(ms / 100)
    return `0:${String(Math.floor(tenths / 10)).padStart(2, '0')}.${tenths % 10}`
  }
  const total = Math.round(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

const CODEC_NAMES: Readonly<Record<string, string>> = {
  h264: 'H.264',
  hevc: 'H.265 (HEVC)',
  av1: 'AV1',
  vp8: 'VP8',
  vp9: 'VP9',
  mpeg4: 'MPEG-4',
  mpeg2: 'MPEG-2',
  mjpeg: 'Motion JPEG',
  prores: 'ProRes',
  wmv: 'WMV',
  wma: 'WMA',
  rgb: 'Uncompressed',
  pcm: 'PCM',
  'pcm-float': 'PCM (float)',
  mp1: 'MP1',
  mp2: 'MP2',
  mp3: 'MP3',
  aac: 'AAC',
  alac: 'ALAC',
  flac: 'FLAC',
  vorbis: 'Vorbis',
  opus: 'Opus',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  dts: 'DTS',
  alaw: 'A-law',
  ulaw: 'µ-law'
}

/** The display name of a codec id; an unknown id is shown as it is, `unknown` / `mp4a` (no `esds`) are not shown. */
export function codecName(id: string): string | null {
  if (id === 'unknown' || id === '' || id === 'mp4a') return null
  return CODEC_NAMES[id] ?? id
}

function channelsText(n: number, t: Translate): string {
  if (n === 1) return t('fileDetail.mono')
  if (n === 2) return t('fileDetail.stereo')
  return t('fileDetail.channels.n', { n })
}

function orientationText(orientation: number, t: Translate): string {
  if (orientation === 6) return t('fileDetail.orientation.cw90')
  if (orientation === 3) return t('fileDetail.orientation.r180')
  if (orientation === 8) return t('fileDetail.orientation.ccw90')
  return t('fileDetail.orientation.exif', { n: orientation })
}

function imageRows(image: ImageDetail, t: Translate): DetailRow[] {
  const rows: DetailRow[] = [{ label: t('fileDetail.dimensions'), value: formatResolution(image.width, image.height) }]
  const color = [image.bitDepth === undefined ? null : t('fileDetail.bits', { n: image.bitDepth }), image.colorModel === undefined ? null : t(`fileDetail.colorModel.${image.colorModel}`)].filter(
    (s): s is string => s !== null
  )
  if (color.length > 0) rows.push({ label: t('fileDetail.color'), value: color.join(' · ') })
  if (image.orientation !== undefined) rows.push({ label: t('fileDetail.orientation'), value: orientationText(image.orientation, t) })
  return rows
}

function audioSummary(a: { codec: string; sampleRate?: number; channels?: number; bitDepth?: number }, t: Translate): string {
  return [
    codecName(a.codec),
    a.sampleRate === undefined ? null : formatSampleRate(a.sampleRate),
    a.channels === undefined ? null : channelsText(a.channels, t),
    a.bitDepth === undefined ? null : t('fileDetail.bits', { n: a.bitDepth })
  ]
    .filter((s): s is string => s !== null)
    .join(' · ')
}

function audioRows(a: AudioDetail, t: Translate): DetailRow[] {
  const rows: DetailRow[] = []
  const codec = codecName(a.codec)
  if (codec !== null) rows.push({ label: t('fileDetail.codec'), value: codec })
  if (a.sampleRate !== undefined) rows.push({ label: t('fileDetail.sampleRate'), value: formatSampleRate(a.sampleRate) })
  if (a.channels !== undefined) rows.push({ label: t('fileDetail.channelsLabel'), value: channelsText(a.channels, t) })
  if (a.bitDepth !== undefined) rows.push({ label: t('fileDetail.bitDepth'), value: t('fileDetail.bits', { n: a.bitDepth }) })
  if (a.durationMs !== undefined) rows.push({ label: t('fileDetail.length'), value: formatDuration(a.durationMs) })
  if (a.bitrate !== undefined) rows.push({ label: t('fileDetail.bitrate'), value: formatBitrate(a.bitrate) })
  return rows
}

function videoRows(v: VideoDetail, t: Translate): DetailRow[] {
  const rows: DetailRow[] = [{ label: t('fileDetail.dimensions'), value: formatResolution(v.width, v.height) }]
  const codec = codecName(v.codec)
  if (codec !== null) rows.push({ label: t('fileDetail.codec'), value: codec })
  if (v.fps !== undefined) rows.push({ label: t('fileDetail.frameRate'), value: formatFps(v.fps) })
  if (v.rotation !== undefined) rows.push({ label: t('fileDetail.rotation'), value: t('fileDetail.rotation.cw', { deg: v.rotation }) })
  if (v.durationMs !== undefined) rows.push({ label: t('fileDetail.length'), value: formatDuration(v.durationMs) })
  if (v.bitrate !== undefined) rows.push({ label: t('fileDetail.bitrate'), value: formatBitrate(v.bitrate) })
  if (v.audio !== undefined) {
    const text = audioSummary(v.audio, t)
    const more = v.audioTracks > 1 ? ` ${t('fileDetail.moreTracks', { n: v.audioTracks - 1 })}` : ''
    if (text !== '' || more !== '') rows.push({ label: t('fileDetail.audio'), value: `${text}${more}`.trim() })
  } else if (v.audioTracks === 0) {
    rows.push({ label: t('fileDetail.audio'), value: t('fileDetail.noAudio') })
  }
  return rows
}

function dateText(ms: number, locale: Locale): string {
  return new Date(ms).toLocaleString(locale === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'medium' })
}

function sizeText(bytes: number, locale: Locale, t: Translate): string {
  if (bytes < 1024) return formatBytes(bytes)
  return `${formatBytes(bytes)} (${t('fileDetail.bytesExact', { n: bytes.toLocaleString(locale === 'ja' ? 'ja-JP' : 'en-US') })})`
}

export function detailKindLabel(detail: FileDetail | null, t: Translate): string | null {
  return detail === null ? null : t(`fileDetail.kind.${detail.kind}`)
}

/** The rows for an `ok` result. `skipped` has no rows (the bubble shows only the name). */
export function buildDetailView(result: Extract<FileDescribeResult, { status: 'ok' }>, t: Translate, locale: Locale): DetailView {
  const rows: DetailRow[] = [{ label: t('fileDetail.size'), value: sizeText(result.sizeBytes, locale, t) }]
  rows.push({ label: t('fileDetail.modified'), value: dateText(result.mtimeMs, locale) })
  if (result.birthtimeMs !== null) rows.push({ label: t('fileDetail.created'), value: dateText(result.birthtimeMs, locale) })
  const d = result.detail
  if (d !== null) {
    if (d.image !== undefined) rows.push(...imageRows(d.image, t))
    if (d.audio !== undefined) rows.push(...audioRows(d.audio, t))
    if (d.video !== undefined) rows.push(...videoRows(d.video, t))
  }
  return { kind: detailKindLabel(d, t), rows }
}
