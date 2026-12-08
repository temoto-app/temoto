/**
 * Audio header parsers (TODO 1393): wav / mp3 / flac / ogg (vorbis, opus) / aiff / aac (ADTS). The m4a family is in `mp4.ts`.
 *
 * Rules shared by all of them: read the head (and for ogg the tail) only; a duration is given only when the header states
 * it (a frame count, a total sample count, a last granule position) - never estimated from a bit rate that might be VBR.
 */
import type { AudioDetail } from '../../../shared/file-detail.js'
import type { RangeReader } from './reader.js'

const ms = (seconds: number): number | undefined => (Number.isFinite(seconds) && seconds > 0 && seconds < 1e7 ? Math.round(seconds * 1000) : undefined)
const averageBitrate = (size: number, durationMs: number | undefined): number | undefined =>
  durationMs === undefined || durationMs <= 0 ? undefined : Math.round((size * 8 * 1000) / durationMs)

/** Sanitizes an unknown tag from a file into something safe to display. */
export function rawTag(s: string): string {
  const t = s.replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 12)
  return t === '' ? 'unknown' : t
}

// ---------------------------------------------------------------- WAV

const WAV_CODECS: Record<number, string> = { 1: 'pcm', 3: 'pcm-float', 6: 'alaw', 7: 'ulaw', 0x55: 'mp3', 0x2000: 'ac3' }

export async function parseWav(r: RangeReader): Promise<AudioDetail | null> {
  let pos = 12
  let fmt: Buffer | null = null
  for (let i = 0; i < 48 && pos + 8 <= r.size; i++) {
    const h = await r.read(pos, 8)
    if (h.length < 8) break
    const id = h.toString('latin1', 0, 4)
    const size = h.readUInt32LE(4)
    if (id === 'fmt ') {
      if (size < 16) return null
      fmt = await r.read(pos + 8, Math.min(size, 40))
    } else if (id === 'data') {
      if (fmt === null || fmt.length < 16) return null
      const avail = Math.max(0, r.size - (pos + 8))
      // A streaming writer leaves 0 / 0xFFFFFFFF here; a lying one claims more than the file has. Never more than what is there.
      const dataBytes = size === 0 || size === 0xffffffff ? avail : Math.min(size, avail)
      return wavDetail(fmt, dataBytes)
    }
    pos += 8 + size + (size & 1)
  }
  return null
}

function wavDetail(fmt: Buffer, dataBytes: number): AudioDetail {
  let tag = fmt.readUInt16LE(0)
  const channels = fmt.readUInt16LE(2)
  const sampleRate = fmt.readUInt32LE(4)
  let byteRate = fmt.readUInt32LE(8)
  const blockAlign = fmt.readUInt16LE(12)
  const bits = fmt.readUInt16LE(14)
  if (tag === 0xfffe && fmt.length >= 26) tag = fmt.readUInt16LE(24)
  if (byteRate === 0 && sampleRate > 0 && blockAlign > 0) byteRate = sampleRate * blockAlign
  const codec = WAV_CODECS[tag] ?? `0x${tag.toString(16).padStart(4, '0')}`
  const durationMs = byteRate > 0 ? ms(dataBytes / byteRate) : undefined
  return {
    codec,
    ...(sampleRate > 0 ? { sampleRate } : {}),
    ...(channels > 0 ? { channels } : {}),
    ...(bits > 0 && (tag === 1 || tag === 3) ? { bitDepth: bits } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(byteRate > 0 ? { bitrate: byteRate * 8 } : {})
  }
}

// ---------------------------------------------------------------- MP3 (MPEG audio)

const BR_V1_L1 = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448]
const BR_V1_L2 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384]
const BR_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const BR_V2_L1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256]
const BR_V2_L23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const SR: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }

interface MpegFrame {
  readonly version: 1 | 2 | 3 // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5 (stored as the raw 2 bits)
  readonly versionBits: number
  readonly layer: 1 | 2 | 3
  readonly bitrateKbps: number
  readonly sampleRate: number
  readonly channels: number
  readonly length: number
  readonly crc: boolean
  readonly samplesPerFrame: number
}

/** Parses a 4-byte MPEG audio frame header, or null if it is not a valid one. */
function mpegFrame(b: Buffer, o: number): MpegFrame | null {
  if (o + 4 > b.length) return null
  const h = b.readUInt32BE(o)
  if (h >>> 21 !== 0x7ff) return null
  const versionBits = (h >>> 19) & 3
  if (versionBits === 1) return null
  const layerBits = (h >>> 17) & 3
  if (layerBits === 0) return null
  const layer = (4 - layerBits) as 1 | 2 | 3
  const brIdx = (h >>> 12) & 15
  const srIdx = (h >>> 10) & 3
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null
  const v1 = versionBits === 3
  const table = v1 ? (layer === 1 ? BR_V1_L1 : layer === 2 ? BR_V1_L2 : BR_V1_L3) : layer === 1 ? BR_V2_L1 : BR_V2_L23
  const bitrateKbps = table[brIdx] ?? 0
  const sampleRate = SR[versionBits]?.[srIdx] ?? 0
  if (bitrateKbps === 0 || sampleRate === 0) return null
  const pad = (h >>> 9) & 1
  const length = layer === 1 ? (Math.floor((12 * bitrateKbps * 1000) / sampleRate) + pad) * 4 : Math.floor(((layer === 3 && !v1 ? 72 : 144) * bitrateKbps * 1000) / sampleRate) + pad
  const channels = ((h >>> 6) & 3) === 3 ? 1 : 2
  const samplesPerFrame = layer === 1 ? 384 : layer === 2 ? 1152 : v1 ? 1152 : 576
  return { version: versionBits === 3 ? 1 : 2, versionBits, layer, bitrateKbps, sampleRate, channels, length, crc: ((h >>> 16) & 1) === 0, samplesPerFrame }
}

/** Where the audio starts after an ID3v2 tag (0 when there is none). */
export function id3v2End(head: Buffer): number {
  if (head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return 0
  const size = ((head[6] ?? 0) & 0x7f) * 0x200000 + ((head[7] ?? 0) & 0x7f) * 0x4000 + ((head[8] ?? 0) & 0x7f) * 0x80 + ((head[9] ?? 0) & 0x7f)
  return 10 + size + (((head[5] ?? 0) & 0x10) !== 0 ? 10 : 0)
}

/** Finds the first valid frame (confirmed by a second one right after it) in `buf`; returns its offset and header. */
function findMpegFrame(buf: Buffer): { offset: number; frame: MpegFrame } | null {
  for (let o = 0; o + 4 <= buf.length; o++) {
    if (buf[o] !== 0xff) continue
    const f = mpegFrame(buf, o)
    if (f === null) continue
    const next = o + f.length
    if (next + 4 > buf.length) return o + f.length <= buf.length + 4 ? { offset: o, frame: f } : null
    if (mpegFrame(buf, next) !== null) return { offset: o, frame: f }
  }
  return null
}

/** Whether `head` starts with an MPEG audio stream (after an optional ID3v2 tag the caller has already skipped). */
export function looksLikeMpegAudio(head: Buffer): boolean {
  const o = id3v2End(head)
  if (o > 0) return true
  return mpegFrame(head, 0) !== null && (head[1] ?? 0) !== 0xf1 && (head[1] ?? 0) !== 0xf9
}

export async function parseMp3(r: RangeReader): Promise<AudioDetail | null> {
  const first = await r.read(0, 10)
  const start = id3v2End(first)
  const buf = await r.read(start, 32 * 1024)
  const found = findMpegFrame(buf)
  if (found === null) return null
  const { offset, frame: f } = found
  const base = start + offset
  const codec = f.layer === 3 ? 'mp3' : f.layer === 2 ? 'mp2' : 'mp1'
  // Xing / Info (frame count) or VBRI: the only duration source we trust.
  const sideInfo = f.version === 1 ? (f.channels === 1 ? 17 : 32) : f.channels === 1 ? 9 : 17
  const x = offset + 4 + (f.crc ? 2 : 0) + sideInfo
  let frames: number | undefined
  let vbr = false
  const tag = buf.toString('latin1', x, x + 4)
  if ((tag === 'Xing' || tag === 'Info') && x + 12 <= buf.length) {
    if ((buf.readUInt32BE(x + 4) & 1) !== 0) frames = buf.readUInt32BE(x + 8)
    vbr = tag === 'Xing'
  } else if (buf.toString('latin1', offset + 4 + 32, offset + 4 + 36) === 'VBRI' && offset + 4 + 32 + 18 <= buf.length) {
    frames = buf.readUInt32BE(offset + 4 + 32 + 14)
    vbr = true
  }
  const durationMs = frames !== undefined && frames > 0 ? ms((frames * f.samplesPerFrame) / f.sampleRate) : undefined
  const bitrate = vbr ? averageBitrate(r.size - base, durationMs) : f.bitrateKbps * 1000
  return {
    codec,
    sampleRate: f.sampleRate,
    channels: f.channels,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(bitrate === undefined ? {} : { bitrate })
  }
}

// ---------------------------------------------------------------- FLAC

export async function parseFlac(r: RangeReader): Promise<AudioDetail | null> {
  const h = await r.read(0, 42)
  if (h.length < 42 || h.toString('latin1', 0, 4) !== 'fLaC' || ((h[4] ?? 0) & 0x7f) !== 0) return null
  const sampleRate = (h.readUInt16BE(18) << 4) | ((h[20] ?? 0) >> 4)
  const channels = (((h[20] ?? 0) >> 1) & 7) + 1
  const bits = ((((h[20] ?? 0) & 1) << 4) | ((h[21] ?? 0) >> 4)) + 1
  const total = ((h[21] ?? 0) & 0xf) * 2 ** 32 + h.readUInt32BE(22)
  if (sampleRate === 0) return null
  const durationMs = total > 0 ? ms(total / sampleRate) : undefined
  const bitrate = averageBitrate(r.size, durationMs)
  return { codec: 'flac', sampleRate, channels, bitDepth: bits, ...(durationMs === undefined ? {} : { durationMs }), ...(bitrate === undefined ? {} : { bitrate }) }
}

// ---------------------------------------------------------------- Ogg (Vorbis / Opus)

const OGG_TAIL = 64 * 1024

export async function parseOgg(r: RangeReader): Promise<AudioDetail | null> {
  const h = await r.read(0, 27 + 255 + 64)
  if (h.length < 28 || h.toString('latin1', 0, 4) !== 'OggS') return null
  const nseg = h[26] ?? 0
  const p = 27 + nseg
  let codec: 'vorbis' | 'opus'
  let sampleRate = 0
  let channels = 0
  let nominal = 0
  let preSkip = 0
  if (h.toString('latin1', p, p + 7) === '\x01vorbis' && p + 28 <= h.length) {
    codec = 'vorbis'
    channels = h[p + 11] ?? 0
    sampleRate = h.readUInt32LE(p + 12)
    nominal = h.readInt32LE(p + 20)
  } else if (h.toString('latin1', p, p + 8) === 'OpusHead' && p + 12 <= h.length) {
    codec = 'opus'
    channels = h[p + 9] ?? 0
    preSkip = h.readUInt16LE(p + 10)
    sampleRate = 48000
  } else {
    return null
  }
  // Duration: the granule position of the last page. Opus is always 48 kHz in granule units.
  const tailStart = Math.max(0, r.size - OGG_TAIL)
  const tail = await r.read(tailStart, OGG_TAIL)
  let durationMs: number | undefined
  let from = tail.length
  for (let i = 0; i < 16; i++) {
    const at = tail.lastIndexOf('OggS', from - 1, 'latin1')
    if (at < 0 || at + 27 > tail.length) break
    if (tail[at + 4] === 0) {
      const g = tail.readBigUInt64LE(at + 6)
      if (g !== 0xffffffffffffffffn) {
        const samples = Number(g) - preSkip
        durationMs = samples > 0 ? ms(samples / sampleRate) : undefined
        break
      }
    }
    from = at
  }
  const bitrate = codec === 'vorbis' && nominal > 0 ? nominal : averageBitrate(r.size, durationMs)
  return {
    codec,
    ...(sampleRate > 0 ? { sampleRate } : {}),
    ...(channels > 0 ? { channels } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(bitrate === undefined ? {} : { bitrate })
  }
}

// ---------------------------------------------------------------- AIFF / AIFC

const AIFC_PCM = new Set(['NONE', 'twos', 'sowt', 'in24', '42ni', 'in32', '23ni'])

export async function parseAiff(r: RangeReader): Promise<AudioDetail | null> {
  const head = await r.read(0, 12)
  if (head.length < 12) return null
  const aifc = head.toString('latin1', 8, 12) === 'AIFC'
  let pos = 12
  for (let i = 0; i < 32 && pos + 8 <= r.size; i++) {
    const h = await r.read(pos, 8)
    if (h.length < 8) break
    const id = h.toString('latin1', 0, 4)
    const size = h.readUInt32BE(4)
    if (id === 'COMM') {
      if (size < 18) return null
      const c = await r.read(pos + 8, Math.min(size, 40))
      if (c.length < 18) return null
      const channels = c.readUInt16BE(0)
      const frames = c.readUInt32BE(2)
      const bits = c.readUInt16BE(6)
      const exp = c.readUInt16BE(8) & 0x7fff
      const mant = c.readBigUInt64BE(10)
      const rawRate = exp === 0 ? 0 : Math.round(Number(mant) * 2 ** (exp - 16383 - 63))
      const sampleRate = Number.isFinite(rawRate) && rawRate > 0 && rawRate <= 768_000 ? rawRate : 0
      let codec = 'pcm'
      if (aifc && c.length >= 22) {
        const comp = c.toString('latin1', 18, 22)
        codec = AIFC_PCM.has(comp) ? 'pcm' : comp === 'fl32' || comp === 'fl64' ? 'pcm-float' : rawTag(comp)
      }
      const durationMs = sampleRate > 0 && frames > 0 ? ms(frames / sampleRate) : undefined
      return {
        codec,
        ...(sampleRate > 0 ? { sampleRate } : {}),
        ...(channels > 0 ? { channels } : {}),
        ...(bits > 0 && codec.startsWith('pcm') ? { bitDepth: bits } : {}),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(codec.startsWith('pcm') && sampleRate > 0 ? { bitrate: sampleRate * channels * bits } : {})
      }
    }
    pos += 8 + size + (size & 1)
  }
  return null
}

// ---------------------------------------------------------------- AAC (ADTS)

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]

function adtsAt(b: Buffer, o: number): { rate: number; channels: number; length: number } | null {
  if (o + 7 > b.length || b[o] !== 0xff || ((b[o + 1] ?? 0) & 0xf6) !== 0xf0) return null
  const rate = ADTS_RATES[((b[o + 2] ?? 0) >> 2) & 15]
  const cfg = (((b[o + 2] ?? 0) & 1) << 2) | ((b[o + 3] ?? 0) >> 6)
  const length = (((b[o + 3] ?? 0) & 3) << 11) | ((b[o + 4] ?? 0) << 3) | ((b[o + 5] ?? 0) >> 5)
  if (rate === undefined || length < 7) return null
  return { rate, channels: cfg === 7 ? 8 : cfg, length }
}

export function looksLikeAdts(head: Buffer): boolean {
  const f = adtsAt(head, 0)
  if (f === null) return false
  return f.length + 7 > head.length || adtsAt(head, f.length) !== null
}

/** ADTS carries no total length, so only rate and channels (from the first frame) are given. */
export async function parseAdts(r: RangeReader): Promise<AudioDetail | null> {
  const head = await r.read(0, 64)
  const f = adtsAt(head, 0)
  if (f === null) return null
  return { codec: 'aac', sampleRate: f.rate, ...(f.channels > 0 ? { channels: f.channels } : {}) }
}
