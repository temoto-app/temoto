/**
 * AVI header parser (TODO 1393). `hdrl` is at the top of the file: read the first 128 KB and walk the RIFF lists
 * (`avih` + one `strl` per stream: `strh` + `strf`). Stops at `movi`.
 */
import { rawTag } from './audio.js'
import type { RangeReader } from './reader.js'

const AVI_HEAD = 128 * 1024

export interface AviResult {
  readonly width: number
  readonly height: number
  readonly fps: number | undefined
  readonly videoCodec: string | undefined
  readonly durationMs: number | undefined
  readonly audioTracks: number
  readonly audio: { codec: string; sampleRate?: number; channels?: number } | null
}

const VIDEO_CODECS: Record<string, string> = {
  h264: 'h264',
  x264: 'h264',
  avc1: 'h264',
  hevc: 'hevc',
  hvc1: 'hevc',
  xvid: 'mpeg4',
  divx: 'mpeg4',
  dx50: 'mpeg4',
  fmp4: 'mpeg4',
  mp4v: 'mpeg4',
  mjpg: 'mjpeg',
  wmv1: 'wmv',
  wmv2: 'wmv',
  wmv3: 'wmv',
  vp80: 'vp8',
  vp90: 'vp9'
}
const AUDIO_TAGS: Record<number, string> = { 1: 'pcm', 3: 'pcm-float', 6: 'alaw', 7: 'ulaw', 0x55: 'mp3', 0x2000: 'ac3', 0xff: 'aac', 0x1610: 'aac', 0x1600: 'aac', 0x160: 'wma', 0x161: 'wma', 0x162: 'wma' }

interface Chunk {
  readonly id: string
  readonly list: string | null
  readonly body: number
  readonly end: number
}

function* chunks(b: Buffer, from: number, to: number): Generator<Chunk> {
  let pos = from
  for (let guard = 0; guard < 512 && pos + 8 <= to; guard++) {
    const id = b.toString('latin1', pos, pos + 4)
    const size = b.readUInt32LE(pos + 4)
    const isList = id === 'LIST' || id === 'RIFF'
    const end = Math.min(pos + 8 + size, to)
    if (isList && pos + 12 <= to) yield { id, list: b.toString('latin1', pos + 8, pos + 12), body: pos + 12, end }
    else yield { id, list: null, body: pos + 8, end }
    pos = pos + 8 + size + (size & 1)
  }
}

export async function parseAvi(r: RangeReader): Promise<AviResult | null> {
  const b = await r.read(0, AVI_HEAD)
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'AVI ') return null
  let usPerFrame = 0
  let totalFrames = 0
  let width = 0
  let height = 0
  let fps: number | undefined
  let videoLength = 0
  let videoScale = 0
  let videoRate = 0
  let videoCodec: string | undefined
  let audioTracks = 0
  let audio: AviResult['audio'] = null
  let sawVideo = false
  for (const top of chunks(b, 12, b.length)) {
    if (top.id !== 'LIST') continue
    if (top.list === 'movi') break
    if (top.list !== 'hdrl') continue
    for (const c of chunks(b, top.body, top.end)) {
      if (c.id === 'avih' && c.end - c.body >= 40) {
        usPerFrame = b.readUInt32LE(c.body)
        totalFrames = b.readUInt32LE(c.body + 16)
        width = b.readUInt32LE(c.body + 32)
        height = b.readUInt32LE(c.body + 36)
      } else if (c.id === 'LIST' && c.list === 'strl') {
        let type = ''
        let handler = ''
        let scale = 0
        let rate = 0
        let length = 0
        for (const s of chunks(b, c.body, c.end)) {
          if (s.id === 'strh' && s.end - s.body >= 36) {
            type = b.toString('latin1', s.body, s.body + 4)
            handler = b.toString('latin1', s.body + 4, s.body + 8)
            scale = b.readUInt32LE(s.body + 20)
            rate = b.readUInt32LE(s.body + 24)
            length = b.readUInt32LE(s.body + 32)
          } else if (s.id === 'strf') {
            if (type === 'vids' && !sawVideo && s.end - s.body >= 20) {
              sawVideo = true
              const w = b.readInt32LE(s.body + 4)
              const h = Math.abs(b.readInt32LE(s.body + 8))
              if (w > 0 && h > 0) {
                width = w
                height = h
              }
              const fourcc = b.toString('latin1', s.body + 16, s.body + 20)
              const raw = fourcc.replace(/\0/g, '') === '' ? handler : fourcc
              videoCodec = b.readUInt32LE(s.body + 16) === 0 ? 'rgb' : (VIDEO_CODECS[raw.toLowerCase()] ?? rawTag(raw))
              videoLength = length
              videoScale = scale
              videoRate = rate
            } else if (type === 'auds' && s.end - s.body >= 16) {
              audioTracks += 1
              if (audio === null) {
                const tag = b.readUInt16LE(s.body)
                const channels = b.readUInt16LE(s.body + 2)
                const sampleRate = b.readUInt32LE(s.body + 4)
                audio = {
                  codec: AUDIO_TAGS[tag] ?? `0x${tag.toString(16).padStart(4, '0')}`,
                  ...(sampleRate > 0 ? { sampleRate } : {}),
                  ...(channels > 0 ? { channels } : {})
                }
              }
            }
          }
        }
      }
    }
  }
  if (!(width > 0 && height > 0)) return null
  let durationMs: number | undefined
  if (videoScale > 0 && videoRate > 0 && videoLength > 0) {
    fps = Math.round((videoRate / videoScale) * 1000) / 1000
    durationMs = Math.round((videoLength * videoScale * 1000) / videoRate)
  } else if (usPerFrame > 0) {
    fps = Math.round((1e6 / usPerFrame) * 1000) / 1000
    if (totalFrames > 0) durationMs = Math.round((totalFrames * usPerFrame) / 1000)
  }
  if (fps !== undefined && !(fps > 0 && fps < 1000)) fps = undefined
  if (durationMs !== undefined && !(durationMs > 0 && durationMs < 1e10)) durationMs = undefined
  return { width, height, fps, videoCodec, durationMs, audioTracks, audio }
}
