/**
 * Matroska / WebM header parser (TODO 1393). Reads the first 256 KB and walks the EBML elements: `Info` (duration) and
 * `Tracks` (codec / size / rate / channels). It stops at the first `Cluster`; if `Tracks` is not in the head, nothing is
 * reported for the tracks (no scanning for it).
 */
import { rawTag } from './audio.js'
import type { RangeReader } from './reader.js'

const MKV_HEAD = 256 * 1024
const MAX_DEPTH = 6

const ID = {
  ebml: 0x1a45dfa3,
  docType: 0x4282,
  segment: 0x18538067,
  info: 0x1549a966,
  timecodeScale: 0x2ad7b1,
  duration: 0x4489,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackType: 0x83,
  codecId: 0x86,
  defaultDuration: 0x23e383,
  video: 0xe0,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
  audio: 0xe1,
  samplingFrequency: 0xb5,
  channels: 0x9f,
  bitDepth: 0x6264,
  cluster: 0x1f43b675
} as const

export interface MkvTrackInfo {
  readonly type: 'video' | 'audio'
  readonly codec: string
  readonly width: number
  readonly height: number
  readonly fps: number | undefined
  readonly channels: number | undefined
  readonly sampleRate: number | undefined
  readonly bits: number | undefined
}

export interface MkvResult {
  readonly webm: boolean
  readonly durationMs: number | undefined
  readonly tracks: readonly MkvTrackInfo[]
}

interface El {
  readonly id: number
  readonly body: number
  /** end of the element; for an unknown size = the end of the buffer. */
  readonly end: number
  readonly truncated: boolean
}

function readEl(b: Buffer, pos: number, limit: number): El | null {
  if (pos >= limit) return null
  const first = b[pos] ?? 0
  if (first === 0) return null
  const idLen = Math.clz32(first) - 24 + 1
  if (idLen > 4 || pos + idLen >= limit) return null
  let id = 0
  for (let i = 0; i < idLen; i++) id = id * 256 + (b[pos + i] ?? 0)
  const sFirst = b[pos + idLen] ?? 0
  if (sFirst === 0) return null
  const sLen = Math.clz32(sFirst) - 24 + 1
  if (sPosOver(pos + idLen + sLen, limit)) return null
  let size = sFirst & (0xff >> sLen)
  let allOnes = size === 0xff >> sLen
  for (let i = 1; i < sLen; i++) {
    const x = b[pos + idLen + i] ?? 0
    size = size * 256 + x
    if (x !== 0xff) allOnes = false
  }
  const body = pos + idLen + sLen
  if (allOnes) return { id, body, end: limit, truncated: true }
  const end = body + size
  return { id, body, end: Math.min(end, limit), truncated: end > limit }
}
const sPosOver = (p: number, limit: number): boolean => p > limit

function uint(b: Buffer, el: El): number {
  let v = 0
  for (let i = el.body; i < el.end && i < el.body + 7; i++) v = v * 256 + (b[i] ?? 0)
  return v
}
function float(b: Buffer, el: El): number | undefined {
  const n = el.end - el.body
  if (n === 4) return b.readFloatBE(el.body)
  if (n === 8) return b.readDoubleBE(el.body)
  return undefined
}

const VIDEO_CODECS: Record<string, string> = {
  'V_MPEG4/ISO/AVC': 'h264',
  'V_MPEGH/ISO/HEVC': 'hevc',
  V_VP8: 'vp8',
  V_VP9: 'vp9',
  V_AV1: 'av1',
  'V_MPEG4/ISO/ASP': 'mpeg4',
  'V_MPEG4/ISO/SP': 'mpeg4',
  V_MPEG2: 'mpeg2',
  V_MJPEG: 'mjpeg',
  V_PRORES: 'prores'
}

function codecName(codecId: string): string {
  const v = VIDEO_CODECS[codecId]
  if (v !== undefined) return v
  if (codecId.startsWith('A_AAC')) return 'aac'
  if (codecId === 'A_OPUS') return 'opus'
  if (codecId === 'A_VORBIS') return 'vorbis'
  if (codecId === 'A_FLAC') return 'flac'
  if (codecId === 'A_AC3') return 'ac3'
  if (codecId === 'A_EAC3') return 'eac3'
  if (codecId.startsWith('A_DTS')) return 'dts'
  if (codecId.startsWith('A_MPEG/L3')) return 'mp3'
  if (codecId.startsWith('A_PCM/FLOAT')) return 'pcm-float'
  if (codecId.startsWith('A_PCM')) return 'pcm'
  return rawTag(codecId)
}

export async function parseMkv(r: RangeReader): Promise<MkvResult | null> {
  const b = await r.read(0, MKV_HEAD)
  const head = readEl(b, 0, b.length)
  if (head === null || head.id !== ID.ebml) return null
  let webm = false
  for (let p = head.body; p < head.end; ) {
    const e = readEl(b, p, head.end)
    if (e === null) break
    if (e.id === ID.docType) webm = b.toString('latin1', e.body, e.end) === 'webm'
    p = e.end
  }
  let pos = head.end
  const seg = readEl(b, pos, b.length)
  if (seg === null || seg.id !== ID.segment) return null
  pos = seg.body
  let timecodeScale = 1_000_000
  let durationRaw: number | undefined
  const tracks: MkvTrackInfo[] = []
  for (let guard = 0; guard < 256; guard++) {
    const e = readEl(b, pos, b.length)
    if (e === null || e.id === ID.cluster) break
    if (e.id === ID.info && !e.truncated) {
      for (let p = e.body; p < e.end; ) {
        const c = readEl(b, p, e.end)
        if (c === null) break
        if (c.id === ID.timecodeScale) timecodeScale = uint(b, c) || timecodeScale
        else if (c.id === ID.duration) durationRaw = float(b, c)
        p = c.end
      }
    } else if (e.id === ID.tracks && !e.truncated) {
      for (let p = e.body; p < e.end; ) {
        const c = readEl(b, p, e.end)
        if (c === null) break
        if (c.id === ID.trackEntry) {
          const t = parseTrackEntry(b, c)
          if (t !== null && tracks.length < 64) tracks.push(t)
        }
        p = c.end
      }
    }
    if (e.truncated) break
    pos = e.end
  }
  const durationMs = durationRaw !== undefined && durationRaw > 0 ? Math.round((durationRaw * timecodeScale) / 1e6) : undefined
  return { webm, durationMs: durationMs !== undefined && durationMs < 1e10 ? durationMs : undefined, tracks }
}

function parseTrackEntry(b: Buffer, entry: El): MkvTrackInfo | null {
  let type = 0
  let codecId = ''
  let defaultDuration = 0
  let width = 0
  let height = 0
  let channels: number | undefined
  let rate: number | undefined
  let bits: number | undefined
  for (let p = entry.body, depth = 0; p < entry.end && depth < MAX_DEPTH * 64; depth++) {
    const c = readEl(b, p, entry.end)
    if (c === null) break
    if (c.id === ID.trackType) type = uint(b, c)
    else if (c.id === ID.codecId) codecId = b.toString('latin1', c.body, c.end)
    else if (c.id === ID.defaultDuration) defaultDuration = uint(b, c)
    else if (c.id === ID.video) {
      for (let q = c.body; q < c.end; ) {
        const v = readEl(b, q, c.end)
        if (v === null) break
        if (v.id === ID.pixelWidth) width = uint(b, v)
        else if (v.id === ID.pixelHeight) height = uint(b, v)
        q = v.end
      }
    } else if (c.id === ID.audio) {
      for (let q = c.body; q < c.end; ) {
        const v = readEl(b, q, c.end)
        if (v === null) break
        if (v.id === ID.samplingFrequency) rate = float(b, v)
        else if (v.id === ID.channels) channels = uint(b, v)
        else if (v.id === ID.bitDepth) bits = uint(b, v)
        q = v.end
      }
    }
    p = c.end
  }
  if (type !== 1 && type !== 2) return null
  const fps = defaultDuration > 0 ? Math.round((1e9 / defaultDuration) * 1000) / 1000 : undefined
  return {
    type: type === 1 ? 'video' : 'audio',
    codec: codecName(codecId),
    width,
    height,
    fps: fps !== undefined && fps < 1000 ? fps : undefined,
    channels,
    sampleRate: rate !== undefined && rate > 0 ? Math.round(rate) : undefined,
    bits
  }
}
