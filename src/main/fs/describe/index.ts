/**
 * The header parsers behind the Files tree's hover bubble (TODO 1393, ARCHITECTURE 5.3.1).
 *
 * `describeFromReader` sniffs the kind from the first bytes (a small magic table of our own), runs the one parser for it,
 * and returns a structure. **It never throws**: a broken / truncated / lying file gives the kind alone. No external command
 * is run and no process is started; everything is `RangeReader.read` on bounded ranges.
 */
import type { AudioDetail, FileDetail, FileKindId, VideoDetail } from '../../../shared/file-detail.js'
import { id3v2End, looksLikeAdts, looksLikeMpegAudio, parseAdts, parseAiff, parseFlac, parseMp3, parseOgg, parseWav } from './audio.js'
import { parseAvi } from './avi.js'
import { looksLikeBmp, parseBmp, parseGif, parseHeic, parseJpeg, parsePng, parseSvg, parseTiff, parseWebp } from './image.js'
import { parseMkv } from './mkv.js'
import { parseMp4 } from './mp4.js'
import { withBudget, type RangeReader } from './reader.js'

export { bufferReader, handleReader, withBudget, MAX_READS, MAX_TOTAL_BYTES, type RangeReader } from './reader.js'

const SNIFF_BYTES = 4096

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'])
const MP4_BRANDS = /^(isom|iso[2-9a-z]|mp4[12]|avc1|dash|M4V[ HP]|mmp4|f4v |3gp[4-9a-z]|3g2[a-z])$/
const MP4_EXTS = new Set(['mp4', 'm4v', 'mov', '3gp', '3g2', 'f4v'])
const TIFF_EXTS = new Set(['tif', 'tiff'])

function isUtf8Text(head: Buffer): boolean {
  if (head.length === 0) return false
  if (head.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head.length === SNIFF_BYTES ? head.subarray(0, head.length - 3) : head)
    return true
  } catch {
    return false
  }
}

/** The kind from the first bytes (and, only where the magic is ambiguous, the extension). */
export function sniffKind(head: Buffer, ext: string): FileKindId {
  const s = (a: number, b: number): string => head.toString('latin1', a, b)
  if (head.length >= 8 && head[0] === 0x89 && s(1, 4) === 'PNG') return 'png'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg'
  if (s(0, 4) === 'GIF8') return 'gif'
  if (s(0, 4) === 'RIFF' && head.length >= 12) {
    const t = s(8, 12)
    if (t === 'WEBP') return 'webp'
    if (t === 'WAVE') return 'wav'
    if (t === 'AVI ') return 'avi'
  }
  if (s(0, 4) === 'fLaC') return 'flac'
  if (s(0, 4) === 'OggS') return 'ogg'
  if (s(0, 4) === 'FORM' && (s(8, 12) === 'AIFF' || s(8, 12) === 'AIFC')) return 'aiff'
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'mkv'
  if (head.length >= 12 && s(4, 8) === 'ftyp') {
    const brand = s(8, 12)
    if (HEIC_BRANDS.has(brand)) return 'heic'
    if (brand === 'M4A ' || brand === 'M4B ') return 'm4a'
    if (brand === 'qt  ') return 'mov'
    if (brand === 'avif' || brand === 'avis') return 'unknown'
    if (MP4_BRANDS.test(brand) || MP4_EXTS.has(ext)) return ext === 'mov' ? 'mov' : 'mp4'
    // `avif` / `avis` and every other ISO BMFF brand we do not know (an AVIF still picture is not a movie): the kind alone.
    return 'unknown'
  }
  if (looksLikeBmp(head)) return 'bmp'
  // Plenty of camera RAW formats are TIFF containers whose first IFD is a thumbnail: only a real .tif is read as TIFF.
  if ((s(0, 4) === 'II*\0' || s(0, 4) === 'MM\0*') && TIFF_EXTS.has(ext) && s(8, 10) !== 'CR') return 'tiff'
  if (s(0, 3) === 'ID3' || (head.length >= 4 && looksLikeMpegAudio(head))) return 'mp3'
  if (looksLikeAdts(head)) return 'aac'
  if (s(0, 4) === '%PDF') return 'pdf'
  if (s(0, 4) === 'PK\x03\x04') return 'zip'
  if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip'
  if (/<svg\b/i.test(head.toString('utf8', 0, SNIFF_BYTES)) && isUtf8Text(head)) return 'svg'
  if (isUtf8Text(head)) return 'text'
  return 'unknown'
}

const withAudio = (kind: FileKindId, audio: AudioDetail | null): FileDetail => (audio === null ? { kind } : { kind, audio })
const bitrateOf = (size: number, durationMs: number | undefined): number | undefined =>
  durationMs === undefined || durationMs <= 0 ? undefined : Math.round((size * 8 * 1000) / durationMs)

const inRange = (v: number | undefined, lo: number, hi: number, integer = false): v is number =>
  v !== undefined && Number.isFinite(v) && v >= lo && v <= hi && (!integer || Number.isInteger(v))

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

function cleanAudio<T extends AudioDetail>(a: T): T {
  const o: Mutable<T> = { ...a }
  if (!inRange(o.sampleRate, 1, 768_000, true)) delete o.sampleRate
  if (!inRange(o.channels, 1, 64, true)) delete o.channels
  if (!inRange(o.bitDepth, 1, 64, true)) delete o.bitDepth
  if (!inRange(o.durationMs, 1, 1e10)) delete o.durationMs
  if (!inRange(o.bitrate, 1, 1e11)) delete o.bitrate
  return o
}

/**
 * The one place every number of a result passes before it leaves the parsers: a field that is not finite or not plausible
 * (an AIFF 80-bit rate of Infinity, a 0 x 4 billion picture, a negative duration) is dropped, never shown. Parsers may
 * still check their own fields; this is the net under all of them.
 */
export function sanitizeDetail(d: FileDetail): FileDetail {
  const out: Mutable<FileDetail> = { kind: d.kind }
  if (d.image !== undefined && inRange(d.image.width, 1, 1_000_000, true) && inRange(d.image.height, 1, 1_000_000, true)) {
    const i: Mutable<typeof d.image> = { ...d.image }
    if (!inRange(i.bitDepth, 1, 128, true)) delete i.bitDepth
    if (!inRange(i.orientation, 1, 8, true)) delete i.orientation
    out.image = i
  }
  if (d.audio !== undefined) out.audio = cleanAudio(d.audio)
  if (d.video !== undefined && inRange(d.video.width, 1, 1_000_000, true) && inRange(d.video.height, 1, 1_000_000, true)) {
    const v: Mutable<typeof d.video> = { ...d.video }
    if (!inRange(v.fps, 0.001, 1000)) delete v.fps
    if (v.rotation !== 90 && v.rotation !== 180 && v.rotation !== 270) delete v.rotation
    if (!inRange(v.durationMs, 1, 1e10)) delete v.durationMs
    if (!inRange(v.bitrate, 1, 1e11)) delete v.bitrate
    if (!inRange(v.audioTracks, 0, 1000, true)) v.audioTracks = 0
    if (v.audio !== undefined) {
      const a: Mutable<NonNullable<typeof v.audio>> = { ...v.audio }
      if (!inRange(a.sampleRate, 1, 768_000, true)) delete a.sampleRate
      if (!inRange(a.channels, 1, 64, true)) delete a.channels
      v.audio = a
    }
    out.video = v
  }
  return out
}

/** Never throws. `ext` is the lowercase extension without the dot. */
export async function describeFromReader(raw: RangeReader, ext: string): Promise<FileDetail> {
  return sanitizeDetail(await describeRaw(raw, ext))
}

async function describeRaw(raw: RangeReader, ext: string): Promise<FileDetail> {
  const r = withBudget(raw)
  let kind: FileKindId = 'unknown'
  try {
    const head = await r.read(0, SNIFF_BYTES)
    kind = sniffKind(head, ext)
    const image = (d: Awaited<ReturnType<typeof parsePng>>): FileDetail => (d === null ? { kind } : { kind, image: d })
    switch (kind) {
      case 'png':
        return image(await parsePng(r))
      case 'jpeg':
        return image(await parseJpeg(r))
      case 'gif':
        return image(await parseGif(r))
      case 'webp':
        return image(await parseWebp(r))
      case 'bmp':
        return image(await parseBmp(r))
      case 'tiff':
        return image(await parseTiff(r))
      case 'heic':
        return image(await parseHeic(r))
      case 'svg':
        return image(await parseSvg(r))
      case 'wav':
        return withAudio(kind, await parseWav(r))
      case 'mp3':
        // `ID3` at the start with no frame after it is still "an mp3" by the tag, but nothing more is said about it.
        return withAudio(kind, id3v2End(head) > 0 || looksLikeMpegAudio(head) ? await parseMp3(r) : null)
      case 'flac':
        return withAudio(kind, await parseFlac(r))
      case 'ogg':
        return withAudio(kind, await parseOgg(r))
      case 'aiff':
        return withAudio(kind, await parseAiff(r))
      case 'aac':
        return withAudio(kind, await parseAdts(r))
      case 'mp4':
      case 'mov':
      case 'm4a': {
        const m = await parseMp4(r)
        if (m === null) return { kind }
        const durationMs = m.durationMs
        const bitrate = bitrateOf(r.size, durationMs)
        if (m.video === null) {
          if (m.audio === null) return { kind }
          return { kind: kind === 'mov' ? 'mov' : 'm4a', audio: { ...m.audio, ...(durationMs === undefined ? {} : { durationMs }), ...(bitrate === undefined ? {} : { bitrate }) } }
        }
        const video: VideoDetail = {
          ...m.video,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(bitrate === undefined ? {} : { bitrate }),
          audioTracks: m.audioTracks,
          ...(m.audio === null ? {} : { audio: { codec: m.audio.codec, ...(m.audio.sampleRate === undefined ? {} : { sampleRate: m.audio.sampleRate }), ...(m.audio.channels === undefined ? {} : { channels: m.audio.channels }) } })
        }
        return { kind: kind === 'm4a' ? 'mp4' : kind, video }
      }
      case 'mkv':
      case 'webm': {
        const m = await parseMkv(r)
        if (m === null) return { kind }
        const k: FileKindId = m.webm ? 'webm' : 'mkv'
        const v = m.tracks.find((t) => t.type === 'video' && t.width > 0 && t.height > 0)
        const audios = m.tracks.filter((t) => t.type === 'audio')
        const a = audios[0]
        const bitrate = bitrateOf(r.size, m.durationMs)
        if (v === undefined) {
          if (a === undefined) return { kind: k }
          return {
            kind: k,
            audio: {
              codec: a.codec,
              ...(a.sampleRate === undefined ? {} : { sampleRate: a.sampleRate }),
              ...(a.channels === undefined ? {} : { channels: a.channels }),
              ...(a.bits === undefined || a.bits === 0 ? {} : { bitDepth: a.bits }),
              ...(m.durationMs === undefined ? {} : { durationMs: m.durationMs }),
              ...(bitrate === undefined ? {} : { bitrate })
            }
          }
        }
        return {
          kind: k,
          video: {
            codec: v.codec,
            width: v.width,
            height: v.height,
            ...(v.fps === undefined ? {} : { fps: v.fps }),
            ...(m.durationMs === undefined ? {} : { durationMs: m.durationMs }),
            ...(bitrate === undefined ? {} : { bitrate }),
            audioTracks: audios.length,
            ...(a === undefined ? {} : { audio: { codec: a.codec, ...(a.sampleRate === undefined ? {} : { sampleRate: a.sampleRate }), ...(a.channels === undefined ? {} : { channels: a.channels }) } })
          }
        }
      }
      case 'avi': {
        const m = await parseAvi(r)
        if (m === null) return { kind }
        const bitrate = bitrateOf(r.size, m.durationMs)
        return {
          kind,
          video: {
            codec: m.videoCodec ?? 'unknown',
            width: m.width,
            height: m.height,
            ...(m.fps === undefined ? {} : { fps: m.fps }),
            ...(m.durationMs === undefined ? {} : { durationMs: m.durationMs }),
            ...(bitrate === undefined ? {} : { bitrate }),
            audioTracks: m.audioTracks,
            ...(m.audio === null ? {} : { audio: m.audio })
          }
        }
      }
      default:
        return { kind }
    }
  } catch {
    // Budget exceeded, a read error, a parser bug on a hostile file: the kind alone (and size / dates from the caller).
    return { kind }
  }
}
