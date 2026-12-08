/**
 * ISO BMFF / QuickTime (mp4 / m4v / mov / m4a) header parser (TODO 1393). Reads the `moov` box only (found by hopping over the
 * top-level boxes with small reads, so a `moov` at the end of a multi-GB file costs one extra read, not a scan) and never
 * the sample tables beyond `stts` (which is already run-length encoded).
 */
import type { AudioDetail, VideoDetail } from '../../../shared/file-detail.js'
import { rawTag } from './audio.js'
import { Work, boxAt, boxes, walkTopLevel } from './image.js'
import type { RangeReader } from './reader.js'

/** The largest `moov` we read. Beyond it the file still gets its kind, size and dates. */
export const MOOV_MAX_BYTES = 8 * 1024 * 1024
const MAX_TRACKS = 64
const MAX_STTS_ENTRIES = 262_144

const VIDEO_CODECS: Record<string, string> = {
  avc1: 'h264',
  avc3: 'h264',
  hvc1: 'hevc',
  hev1: 'hevc',
  dvh1: 'hevc',
  dvhe: 'hevc',
  av01: 'av1',
  vp09: 'vp9',
  vp08: 'vp8',
  mp4v: 'mpeg4',
  jpeg: 'mjpeg',
  mjpg: 'mjpeg',
  apch: 'prores',
  apcn: 'prores',
  apcs: 'prores',
  apco: 'prores',
  ap4h: 'prores',
  ap4x: 'prores'
}
const AUDIO_CODECS: Record<string, string> = {
  alac: 'alac',
  'ac-3': 'ac3',
  'ec-3': 'eac3',
  sowt: 'pcm',
  twos: 'pcm',
  in24: 'pcm',
  in32: 'pcm',
  lpcm: 'pcm',
  fl32: 'pcm-float',
  fl64: 'pcm-float',
  Opus: 'opus',
  fLaC: 'flac'
}

interface Track {
  readonly handler: string
  readonly width: number
  readonly height: number
  readonly rotation: number | undefined
  readonly timescale: number
  readonly duration: number
  readonly sampleCount: number
  readonly sttsDuration: number
  readonly codec: string
  readonly channels: number | undefined
  readonly sampleRate: number | undefined
  readonly bits: number | undefined
}

export interface Mp4Result {
  readonly durationMs: number | undefined
  readonly video: Omit<VideoDetail, 'bitrate' | 'durationMs' | 'audioTracks' | 'audio'> | null
  readonly audioTracks: number
  readonly audio: (AudioDetail & { readonly codec: string }) | null
  readonly hasVideoTrack: boolean
}

/** Reads and parses `moov`. Returns null when there is none (or it is too big / compressed). */
export async function parseMp4(r: RangeReader): Promise<Mp4Result | null> {
  let moov: Buffer | null = null
  await walkTopLevel(r, async (type, offset, size, headerLen) => {
    if (type !== 'moov') return false
    if (size > MOOV_MAX_BYTES || size < headerLen + 8) return true
    moov = (await r.read(offset + headerLen, size - headerLen)).subarray(0)
    return true
  })
  if (moov === null) return null
  return parseMoov(moov)
}

export function parseMoov(moov: Buffer, work: Work = new Work()): Mp4Result | null {
  let movieTimescale = 0
  let movieDuration = 0
  const tracks: Track[] = []
  let tried = 0
  for (const b of boxes(moov, 0, moov.length, work)) {
    if (b.type === 'mvhd' && b.end - b.body >= 24) {
      const v1 = moov[b.body] === 1
      movieTimescale = moov.readUInt32BE(b.body + (v1 ? 20 : 12))
      movieDuration = v1 ? Number(moov.readBigUInt64BE(b.body + 24)) : moov.readUInt32BE(b.body + 16)
    } else if (b.type === 'trak' && tried < MAX_TRACKS) {
      // Count attempts, not successes: a file full of tracks that fail to parse must not get more tries.
      tried++
      const t = parseTrak(moov, b.body, b.end, work)
      if (t !== null) tracks.push(t)
    } else if (b.type === 'cmov') {
      return null
    }
  }
  if (tracks.length === 0) return null
  const videoTrack = tracks.find((t) => t.handler === 'vide' && t.width > 0 && t.height > 0)
  const audioTracks = tracks.filter((t) => t.handler === 'soun')
  const a = audioTracks[0]
  const fromMovie = movieTimescale > 0 && movieDuration > 0 && movieDuration < 2 ** 52 ? (movieDuration / movieTimescale) * 1000 : undefined
  const mediaOf = (t: Track | undefined): number | undefined => (t !== undefined && t.timescale > 0 && t.duration > 0 ? (t.duration / t.timescale) * 1000 : undefined)
  const dur = fromMovie ?? mediaOf(videoTrack) ?? mediaOf(a)
  const durationMs = dur !== undefined && dur > 0 && dur < 1e10 ? Math.round(dur) : undefined
  let video: Mp4Result['video'] = null
  if (videoTrack !== undefined) {
    const fps = videoTrack.sttsDuration > 0 && videoTrack.sampleCount > 0 ? Math.round(((videoTrack.sampleCount * videoTrack.timescale) / videoTrack.sttsDuration) * 1000) / 1000 : undefined
    video = {
      codec: videoTrack.codec,
      width: videoTrack.width,
      height: videoTrack.height,
      ...(fps !== undefined && fps > 0 && fps < 1000 ? { fps } : {}),
      ...(videoTrack.rotation !== undefined && videoTrack.rotation !== 0 ? { rotation: videoTrack.rotation } : {})
    }
  }
  const lossless = a !== undefined && (a.codec === 'alac' || a.codec === 'pcm' || a.codec === 'pcm-float')
  return {
    durationMs,
    video,
    audioTracks: audioTracks.length,
    audio:
      a === undefined
        ? null
        : {
            codec: a.codec,
            ...(a.sampleRate !== undefined && a.sampleRate > 0 ? { sampleRate: a.sampleRate } : {}),
            ...(a.channels !== undefined && a.channels > 0 ? { channels: a.channels } : {}),
            ...(lossless && a.bits !== undefined && a.bits > 0 ? { bitDepth: a.bits } : {})
          },
    hasVideoTrack: videoTrack !== undefined
  }
}

/** The rotation (clockwise degrees to display) from a 3x3 matrix, only for the exact quarter turns. */
export function rotationFromMatrix(a: number, b: number, c: number, d: number): number | undefined {
  const one = 0x10000
  if (a === one && d === one && b === 0 && c === 0) return 0
  if (a === 0 && d === 0 && b === one && c === -one) return 90
  if (a === -one && d === -one && b === 0 && c === 0) return 180
  if (a === 0 && d === 0 && b === -one && c === one) return 270
  return undefined
}

function parseTrak(buf: Buffer, from: number, to: number, work: Work): Track | null {
  let width = 0
  let height = 0
  let rotation: number | undefined
  let handler = ''
  let timescale = 0
  let duration = 0
  let sampleCount = 0
  let sttsDuration = 0
  let codec = ''
  let channels: number | undefined
  let sampleRate: number | undefined
  let bits: number | undefined
  for (const b of boxes(buf, from, to, work)) {
    if (b.type === 'tkhd') {
      const v1 = buf[b.body] === 1
      const m = b.body + (v1 ? 52 : 40)
      if (m + 44 <= b.end) {
        rotation = rotationFromMatrix(buf.readInt32BE(m), buf.readInt32BE(m + 4), buf.readInt32BE(m + 12), buf.readInt32BE(m + 16))
        width = buf.readUInt32BE(m + 36) / 65536
        height = buf.readUInt32BE(m + 40) / 65536
      }
    } else if (b.type === 'mdia') {
      for (const c of boxes(buf, b.body, b.end, work)) {
        if (c.type === 'mdhd' && c.end - c.body >= 24) {
          const v1 = buf[c.body] === 1
          timescale = buf.readUInt32BE(c.body + (v1 ? 20 : 12))
          duration = v1 ? Number(buf.readBigUInt64BE(c.body + 24)) : buf.readUInt32BE(c.body + 16)
        } else if (c.type === 'hdlr' && c.end - c.body >= 12) {
          handler = buf.toString('latin1', c.body + 8, c.body + 12)
        } else if (c.type === 'minf') {
          for (const d of boxes(buf, c.body, c.end, work)) {
            if (d.type !== 'stbl') continue
            for (const e of boxes(buf, d.body, d.end, work)) {
              if (e.type === 'stsd') {
                const s = parseStsd(buf, e.body, e.end, handler, work)
                codec = s.codec
                if (s.width > 0 && width === 0) width = s.width
                if (s.height > 0 && height === 0) height = s.height
                channels = s.channels
                sampleRate = s.sampleRate
                bits = s.bits
              } else if (e.type === 'stts' && e.end - e.body >= 8) {
                const want = Math.min(buf.readUInt32BE(e.body + 4), Math.floor((e.end - e.body - 8) / 8))
                // A partial sum would give a wrong frame rate, so a table over the cap or the shared budget gives none.
                const n = want <= MAX_STTS_ENTRIES ? work.takeEntries(want) : 0
                if (n < want) continue
                for (let i = 0; i < n; i++) {
                  const count = buf.readUInt32BE(e.body + 8 + i * 8)
                  const delta = buf.readUInt32BE(e.body + 12 + i * 8)
                  sampleCount += count
                  sttsDuration += count * delta
                }
              }
            }
          }
        }
      }
    }
  }
  if (handler === '') return null
  return { handler, width: Math.round(width), height: Math.round(height), rotation, timescale, duration, sampleCount, sttsDuration, codec, channels, sampleRate, bits }
}

function parseStsd(
  buf: Buffer,
  from: number,
  to: number,
  handler: string,
  work: Work
): { codec: string; width: number; height: number; channels?: number; sampleRate?: number; bits?: number } {
  const none = { codec: '', width: 0, height: 0 }
  if (from + 8 + 8 > to) return none
  const entry = boxAt(buf, from + 8, to)
  if (entry === null) return none
  const fourcc = entry.type
  const b = entry.body
  if (handler === 'vide') {
    const codec = VIDEO_CODECS[fourcc] ?? rawTag(fourcc)
    if (b + 28 > entry.end) return { ...none, codec }
    return { codec, width: buf.readUInt16BE(b + 24), height: buf.readUInt16BE(b + 26) }
  }
  if (handler === 'soun') {
    let codec = AUDIO_CODECS[fourcc] ?? (fourcc === 'mp4a' ? 'mp4a' : rawTag(fourcc))
    if (fourcc === 'mp4a') codec = aacOrOther(buf, b + 28, entry.end, work)
    // Sound description version 0 / 1 only; version 2 has a different layout and we would have to guess.
    if (b + 28 > entry.end || buf.readUInt16BE(b + 8) > 1) return { ...none, codec }
    const rate = buf.readUInt32BE(b + 24) / 65536
    return {
      ...none,
      codec,
      channels: buf.readUInt16BE(b + 16),
      bits: buf.readUInt16BE(b + 18),
      ...(rate > 0 ? { sampleRate: Math.round(rate) } : {})
    }
  }
  return { ...none, codec: rawTag(fourcc) }
}

/** `mp4a` carries AAC, MP3 and others; the object type in `esds` tells which. */
function aacOrOther(buf: Buffer, from: number, to: number, work: Work): string {
  for (const b of boxes(buf, from, to, work)) {
    if (b.type !== 'esds') continue
    // version/flags (4), then ES_Descriptor (0x03) -> DecoderConfigDescriptor (0x04) -> objectTypeIndication.
    let p = b.body + 4
    for (let i = 0; i < 2 && p < b.end; i++) {
      const tag = buf[p] ?? 0
      p += 1
      let len = 0
      for (let k = 0; k < 4 && p < b.end; k++) {
        const x = buf[p] ?? 0
        p += 1
        len = (len << 7) | (x & 0x7f)
        if ((x & 0x80) === 0) break
      }
      if (tag === 0x03) p += 3
      else if (tag === 0x04) {
        const oti = buf[p] ?? 0
        if (oti === 0x40 || (oti >= 0x66 && oti <= 0x68)) return 'aac'
        if (oti === 0x69 || oti === 0x6b) return 'mp3'
        return `oti-${oti.toString(16)}`
      } else {
        void len
        return 'mp4a'
      }
    }
  }
  return 'mp4a'
}
