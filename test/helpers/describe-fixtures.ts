/**
 * Tiny synthetic files for the header parsers (TODO 1393). Nothing here is a real recording: only the structures the
 * parsers read are present, and the payload is zero-filled. Used by `test/file-describe.test.ts` and the spike
 * `spikes/42-file-describe/`.
 */

export const u16 = (n: number, le = true): Buffer => {
  const b = Buffer.alloc(2)
  if (le) b.writeUInt16LE(n)
  else b.writeUInt16BE(n)
  return b
}
export const u32 = (n: number, le = true): Buffer => {
  const b = Buffer.alloc(4)
  if (le) b.writeUInt32LE(n >>> 0)
  else b.writeUInt32BE(n >>> 0)
  return b
}
const ascii = (s: string): Buffer => Buffer.from(s, 'latin1')
const cat = (...parts: Buffer[]): Buffer => Buffer.concat(parts)

// ---------------------------------------------------------------- RIFF (wav / avi / webp)

function riffChunk(id: string, body: Buffer): Buffer {
  return cat(ascii(id), u32(body.length), body, body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0))
}

export function wav(opts: {
  rate: number
  channels: number
  bits: number
  seconds: number
  float?: boolean
  /** Declares this many bytes in the `data` chunk header instead of the real size (a lying file). */
  declaredDataSize?: number
  /** A big LIST chunk before `data`. */
  listBytes?: number
}): Buffer {
  const blockAlign = (opts.channels * opts.bits) / 8
  const dataSize = Math.round(opts.seconds * opts.rate) * blockAlign
  const fmt = cat(
    u16(opts.float === true ? 3 : 1),
    u16(opts.channels),
    u32(opts.rate),
    u32(opts.rate * blockAlign),
    u16(blockAlign),
    u16(opts.bits)
  )
  const list = opts.listBytes === undefined ? Buffer.alloc(0) : riffChunk('LIST', Buffer.alloc(opts.listBytes))
  const data = cat(ascii('data'), u32(opts.declaredDataSize ?? dataSize), Buffer.alloc(dataSize))
  const body = cat(ascii('WAVE'), riffChunk('fmt ', fmt), list, data)
  return cat(ascii('RIFF'), u32(body.length), body)
}

export function avi(opts: {
  width: number
  height: number
  fps: number
  frames: number
  vcodec: string
  audio?: { tag: number; channels: number; rate: number; bits: number }
}): Buffer {
  const usPerFrame = Math.round(1_000_000 / opts.fps)
  const avih = Buffer.alloc(56)
  avih.writeUInt32LE(usPerFrame, 0)
  avih.writeUInt32LE(opts.frames, 16)
  avih.writeUInt32LE(opts.audio === undefined ? 1 : 2, 24)
  avih.writeUInt32LE(opts.width, 32)
  avih.writeUInt32LE(opts.height, 36)
  const strh = (type: string, handler: string, scale: number, rate: number, length: number): Buffer => {
    const b = Buffer.alloc(56)
    ascii(type).copy(b, 0)
    ascii(handler).copy(b, 4)
    b.writeUInt32LE(scale, 20)
    b.writeUInt32LE(rate, 24)
    b.writeUInt32LE(length, 32)
    return b
  }
  const bih = Buffer.alloc(40)
  bih.writeUInt32LE(40, 0)
  bih.writeInt32LE(opts.width, 4)
  bih.writeInt32LE(opts.height, 8)
  bih.writeUInt16LE(1, 12)
  bih.writeUInt16LE(24, 14)
  ascii(opts.vcodec).copy(bih, 16)
  const strls: Buffer[] = [
    riffChunk(
      'LIST',
      cat(
        ascii('strl'),
        riffChunk('strh', strh('vids', opts.vcodec, 1000, Math.round(opts.fps * 1000), opts.frames)),
        riffChunk('strf', bih)
      )
    )
  ]
  if (opts.audio !== undefined) {
    const a = opts.audio
    const wf = cat(u16(a.tag), u16(a.channels), u32(a.rate), u32((a.rate * a.channels * a.bits) / 8), u16((a.channels * a.bits) / 8), u16(a.bits))
    strls.push(
      riffChunk('LIST', cat(ascii('strl'), riffChunk('strh', strh('auds', '\0\0\0\0', 1, a.rate, a.rate)), riffChunk('strf', wf)))
    )
  }
  const hdrl = riffChunk('LIST', cat(ascii('hdrl'), riffChunk('avih', avih), ...strls))
  const movi = riffChunk('LIST', cat(ascii('movi'), Buffer.alloc(64)))
  const body = cat(ascii('AVI '), hdrl, movi)
  return cat(ascii('RIFF'), u32(body.length), body)
}

export function webp(kind: 'VP8X' | 'VP8L' | 'VP8', width: number, height: number): Buffer {
  let chunk: Buffer
  if (kind === 'VP8X') {
    const b = Buffer.alloc(10)
    b.writeUIntLE(width - 1, 4, 3)
    b.writeUIntLE(height - 1, 7, 3)
    chunk = riffChunk('VP8X', b)
  } else if (kind === 'VP8L') {
    const b = Buffer.alloc(5)
    b[0] = 0x2f
    const bits = (width - 1) | ((height - 1) << 14)
    b.writeUInt32LE(bits >>> 0, 1)
    chunk = riffChunk('VP8L', cat(b, Buffer.alloc(8)))
  } else {
    const b = Buffer.alloc(10)
    b[3] = 0x9d
    b[4] = 0x01
    b[5] = 0x2a
    b.writeUInt16LE(width, 6)
    b.writeUInt16LE(height, 8)
    chunk = riffChunk('VP8 ', cat(b, Buffer.alloc(8)))
  }
  const body = cat(ascii('WEBP'), chunk)
  return cat(ascii('RIFF'), u32(body.length), body)
}

// ---------------------------------------------------------------- images

export function png(width: number, height: number, bitDepth = 8, colorType = 6): Buffer {
  const ihdr = cat(u32(width, false), u32(height, false), Buffer.from([bitDepth, colorType, 0, 0, 0]))
  const chunk = (type: string, data: Buffer): Buffer => cat(u32(data.length, false), ascii(type), data, u32(0, false))
  return cat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.alloc(8)), chunk('IEND', Buffer.alloc(0)))
}

export function jpeg(opts: { width: number; height: number; components?: number; precision?: number; orientation?: number; progressive?: boolean }): Buffer {
  const segs: Buffer[] = [Buffer.from([0xff, 0xd8])]
  // JFIF APP0 first, as most files have it.
  segs.push(Buffer.from([0xff, 0xe0, 0x00, 0x10]), ascii('JFIF\0'), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0]))
  if (opts.orientation !== undefined) {
    const tiff = cat(ascii('MM'), u16(42, false), u32(8, false), u16(1, false), u16(0x0112, false), u16(3, false), u32(1, false), u16(opts.orientation, false), u16(0, false), u32(0, false))
    const payload = cat(ascii('Exif\0\0'), tiff)
    segs.push(Buffer.from([0xff, 0xe1]), u16(payload.length + 2, false), payload)
  }
  // A comment segment so the SOF is not at a fixed offset.
  segs.push(Buffer.from([0xff, 0xfe]), u16(2 + 5, false), ascii('hello'))
  const comps = opts.components ?? 3
  const sof = cat(Buffer.from([opts.precision ?? 8]), u16(opts.height, false), u16(opts.width, false), Buffer.from([comps]), ...Array.from({ length: comps }, (_, i) => Buffer.from([i + 1, 0x11, 0])))
  segs.push(Buffer.from([0xff, opts.progressive === true ? 0xc2 : 0xc0]), u16(sof.length + 2, false), sof)
  segs.push(Buffer.from([0xff, 0xda, 0x00, 0x02, 0x00, 0x00, 0xff, 0xd9]))
  return cat(...segs)
}

export function gif(width: number, height: number): Buffer {
  return cat(ascii('GIF89a'), u16(width), u16(height), Buffer.from([0x00, 0, 0]), Buffer.from([0x3b]))
}

export function bmp(width: number, height: number, bpp = 24): Buffer {
  const b = Buffer.alloc(54)
  ascii('BM').copy(b, 0)
  b.writeUInt32LE(54, 10)
  b.writeUInt32LE(40, 14)
  b.writeInt32LE(width, 18)
  b.writeInt32LE(height, 22)
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(bpp, 28)
  return b
}

export function tiff(opts: { width: number; height: number; bits?: number; samples?: number; orientation?: number; bigEndian?: boolean }): Buffer {
  const le = opts.bigEndian !== true
  const w16 = (n: number): Buffer => u16(n, le)
  const w32 = (n: number): Buffer => u32(n, le)
  const entries: Array<[number, number, number]> = [
    [0x0100, 4, opts.width],
    [0x0101, 4, opts.height],
    [0x0102, 3, opts.bits ?? 8],
    [0x0115, 3, opts.samples ?? 3]
  ]
  if (opts.orientation !== undefined) entries.push([0x0112, 3, opts.orientation])
  const ifd = cat(w16(entries.length), ...entries.map(([tag, type, v]) => cat(w16(tag), w16(type), w32(1), type === 3 ? cat(w16(v), w16(0)) : w32(v))), w32(0))
  return cat(ascii(le ? 'II' : 'MM'), w16(42), w32(8), ifd, Buffer.alloc(16))
}

export function svg(attrs: string): Buffer {
  return ascii(`<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><rect width="1" height="1"/></svg>\n`)
}

// ---------------------------------------------------------------- ISO BMFF (mp4 / mov / m4a / heic)

export function box(type: string, ...children: Buffer[]): Buffer {
  const body = cat(...children)
  return cat(u32(8 + body.length, false), ascii(type), body)
}
const fullBox = (type: string, version: number, flags: number, ...children: Buffer[]): Buffer =>
  box(type, Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...children)

const MATRIX: Record<number, number[]> = {
  0: [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000],
  90: [0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000],
  180: [-0x10000, 0, 0, 0, -0x10000, 0, 0, 0, 0x40000000],
  270: [0, -0x10000, 0, 0x10000, 0, 0, 0, 0, 0x40000000]
}

export interface Mp4Track {
  type: 'vide' | 'soun'
  timescale: number
  /** In timescale units. */
  duration: number
  codec: string
  width?: number
  height?: number
  rotation?: 0 | 90 | 180 | 270
  /** vide: number of samples (= frames); the stts has one entry covering all of them. */
  samples?: number
  sampleDelta?: number
  channels?: number
  rate?: number
  bits?: number
  /** mp4a only: the esds objectTypeIndication (0x40 = AAC). */
  esds?: number
}

function mp4Track(t: Mp4Track, id: number): Buffer {
  const tkhd = fullBox(
    'tkhd',
    0,
    3,
    u32(0, false),
    u32(0, false),
    u32(id, false),
    u32(0, false),
    u32(0, false),
    Buffer.alloc(8),
    u16(0, false),
    u16(0, false),
    u16(0, false),
    u16(0, false),
    ...MATRIX[t.rotation ?? 0]!.map((n) => u32(n, false)),
    u32(((t.width ?? 0) << 16) >>> 0, false),
    u32(((t.height ?? 0) << 16) >>> 0, false)
  )
  const mdhd = fullBox('mdhd', 0, 0, u32(0, false), u32(0, false), u32(t.timescale, false), u32(t.duration, false), u16(0x55c4, false), u16(0, false))
  const hdlr = fullBox('hdlr', 0, 0, u32(0, false), ascii(t.type), Buffer.alloc(12), ascii('h\0'))
  let entry: Buffer
  if (t.type === 'vide') {
    entry = cat(Buffer.alloc(6), u16(1, false), Buffer.alloc(16), u16(t.width ?? 0, false), u16(t.height ?? 0, false), u32(0x480000, false), u32(0x480000, false), u32(0, false), u16(1, false), Buffer.alloc(32), u16(0x18, false), u16(0xffff, false))
  } else {
    entry = cat(Buffer.alloc(6), u16(1, false), Buffer.alloc(8), u16(t.channels ?? 2, false), u16(t.bits ?? 16, false), u16(0, false), u16(0, false), u32(((t.rate ?? 44100) << 16) >>> 0, false))
  }
  const esds =
    t.esds === undefined
      ? Buffer.alloc(0)
      : fullBox('esds', 0, 0, Buffer.from([0x03, 0x12, 0, 1, 0]), Buffer.from([0x04, 0x0d, t.esds, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
  const stsd = fullBox('stsd', 0, 0, u32(1, false), box(t.codec, entry, esds))
  const stts = fullBox('stts', 0, 0, u32(1, false), u32(t.samples ?? Math.floor(t.duration / (t.sampleDelta ?? 1)), false), u32(t.sampleDelta ?? 1, false))
  const stbl = box('stbl', stsd, stts, fullBox('stsz', 0, 0, u32(0, false), u32(0, false)))
  return box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', stbl)))
}

export function mp4(opts: {
  brand?: string
  movieTimescale?: number
  /** In movie timescale units. */
  movieDuration?: number
  tracks: Mp4Track[]
  /** Put `mdat` (zero-filled) before `moov`, as non-faststart files do. */
  mdatBytes?: number
  moovFirst?: boolean
}): Buffer {
  const ts = opts.movieTimescale ?? 1000
  const mvhd = fullBox('mvhd', 0, 0, u32(0, false), u32(0, false), u32(ts, false), u32(opts.movieDuration ?? 0, false), Buffer.alloc(80))
  const moov = box('moov', mvhd, ...opts.tracks.map((t, i) => mp4Track(t, i + 1)))
  const ftyp = box('ftyp', ascii(opts.brand ?? 'isom'), u32(0, false), ascii(opts.brand ?? 'isom'))
  const mdat = box('mdat', Buffer.alloc(opts.mdatBytes ?? 0))
  return opts.moovFirst === true ? cat(ftyp, moov, mdat) : cat(ftyp, mdat, moov)
}

export function heic(width: number, height: number, rotationQuarterTurns?: number, withThumbnail = false): Buffer {
  const ispe = fullBox('ispe', 0, 0, u32(width, false), u32(height, false))
  const props: Buffer[] = []
  if (withThumbnail) props.push(fullBox('ispe', 0, 0, u32(160, false), u32(120, false)))
  props.push(ispe)
  if (rotationQuarterTurns !== undefined) props.push(box('irot', Buffer.from([rotationQuarterTurns])))
  const extra: Buffer[] = []
  if (withThumbnail) {
    // The primary item (id 1) owns property 2 (the full ispe) and 3 (irot); the thumbnail's ispe is property 1.
    const assoc = rotationQuarterTurns === undefined ? [2] : [2, 3]
    extra.push(fullBox('pitm', 0, 0, u16(1, false)))
    extra.push(fullBox('ipma', 0, 0, u32(1, false), u16(1, false), Buffer.from([assoc.length, ...assoc])))
  }
  const ipma = extra.length > 1 ? [extra[1]!] : []
  const iprp = box('iprp', box('ipco', ...props), ...ipma)
  const meta = fullBox('meta', 0, 0, fullBox('hdlr', 0, 0, u32(0, false), ascii('pict'), Buffer.alloc(12), ascii('\0')), ...(extra.length > 0 ? [extra[0]!] : []), iprp)
  return cat(box('ftyp', ascii('heic'), u32(0, false), ascii('mif1'), ascii('heic')), meta, box('mdat', Buffer.alloc(16)))
}

// ---------------------------------------------------------------- audio

const ID3 = (size: number): Buffer =>
  cat(ascii('ID3'), Buffer.from([3, 0, 0]), Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]), Buffer.alloc(size))

/** MPEG1 Layer III, 44.1 kHz, 128 kbps, stereo frames. With `xing`, the first frame carries a Xing header (`frames`). */
export function mp3(opts: { frames: number; xing?: boolean; id3Bytes?: number; vbrHeader?: 'Xing' | 'Info' }): Buffer {
  const frameLen = 417
  const header = Buffer.from([0xff, 0xfb, 0x90, 0x00]) // MPEG1 L3, 128k, 44100, no pad, stereo
  const frames: Buffer[] = []
  for (let i = 0; i < opts.frames; i++) {
    const f = Buffer.alloc(frameLen)
    header.copy(f, 0)
    if (i === 0 && opts.xing === true) {
      ascii(opts.vbrHeader ?? 'Xing').copy(f, 4 + 32)
      f.writeUInt32BE(1, 4 + 32 + 4) // flags: frames present
      f.writeUInt32BE(opts.frames, 4 + 32 + 8)
    }
    frames.push(f)
  }
  return cat(opts.id3Bytes === undefined ? Buffer.alloc(0) : ID3(opts.id3Bytes), ...frames)
}

export function flac(opts: { rate: number; channels: number; bits: number; totalSamples: number }): Buffer {
  const si = Buffer.alloc(34)
  si.writeUInt16BE(4096, 0)
  si.writeUInt16BE(4096, 2)
  // 20 bits rate, 3 bits (channels-1), 5 bits (bits-1), 36 bits total samples
  const hi = BigInt(opts.rate) << 44n | BigInt(opts.channels - 1) << 41n | BigInt(opts.bits - 1) << 36n | BigInt(opts.totalSamples)
  si.writeBigUInt64BE(hi, 10)
  return cat(ascii('fLaC'), Buffer.from([0x80, 0, 0, 34]), si, Buffer.alloc(64))
}

function oggPage(serial: number, seq: number, granule: bigint, flags: number, packet: Buffer): Buffer {
  const header = Buffer.alloc(27)
  ascii('OggS').copy(header, 0)
  header[5] = flags
  header.writeBigUInt64LE(granule, 6)
  header.writeUInt32LE(serial, 14)
  header.writeUInt32LE(seq, 18)
  const segs: number[] = []
  let left = packet.length
  while (left >= 255) {
    segs.push(255)
    left -= 255
  }
  segs.push(left)
  header[26] = segs.length
  return cat(header, Buffer.from(segs), packet)
}

export function oggVorbis(opts: { rate: number; channels: number; bitrate: number; totalSamples: bigint }): Buffer {
  const id = cat(Buffer.from([1]), ascii('vorbis'), u32(0), Buffer.from([opts.channels]), u32(opts.rate), u32(0), u32(opts.bitrate), u32(0), Buffer.from([0xb8, 1]))
  return cat(oggPage(7, 0, 0n, 2, id), oggPage(7, 1, 0n, 0, Buffer.alloc(40)), oggPage(7, 2, opts.totalSamples, 4, Buffer.alloc(30)))
}

export function oggOpus(opts: { channels: number; preSkip: number; totalSamples: bigint }): Buffer {
  const head = cat(ascii('OpusHead'), Buffer.from([1, opts.channels]), u16(opts.preSkip), u32(44100), u16(0), Buffer.from([0]))
  return cat(oggPage(9, 0, 0n, 2, head), oggPage(9, 1, 0n, 0, cat(ascii('OpusTags'), Buffer.alloc(16))), oggPage(9, 2, opts.totalSamples, 4, Buffer.alloc(30)))
}

/** The 80-bit extended float AIFF uses for the sample rate. */
function extended80(value: number): Buffer {
  const b = Buffer.alloc(10)
  const exp = 16383 + Math.floor(Math.log2(value))
  const mant = BigInt(Math.round(value * 2 ** (63 - Math.floor(Math.log2(value)))))
  b.writeUInt16BE(exp, 0)
  b.writeBigUInt64BE(mant, 2)
  return b
}

export function aiff(opts: { rate: number; channels: number; bits: number; frames: number }): Buffer {
  const comm = cat(u16(opts.channels, false), u32(opts.frames, false), u16(opts.bits, false), extended80(opts.rate))
  const chunk = (id: string, body: Buffer): Buffer => cat(ascii(id), u32(body.length, false), body, body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0))
  const body = cat(ascii('AIFF'), chunk('COMM', comm), chunk('SSND', Buffer.alloc(8 + opts.frames * opts.channels * (opts.bits / 8))))
  return cat(ascii('FORM'), u32(body.length, false), body)
}

/** ADTS AAC: MPEG-4 AAC LC, the given sampling index and channel config, a few empty frames. */
export function adts(opts: { samplingIndex: number; channelConfig: number }): Buffer {
  const frameLen = 32
  const h = Buffer.alloc(7)
  h[0] = 0xff
  h[1] = 0xf1
  h[2] = (1 << 6) | (opts.samplingIndex << 2) | (opts.channelConfig >> 2)
  h[3] = ((opts.channelConfig & 3) << 6) | (frameLen >> 11)
  h[4] = (frameLen >> 3) & 0xff
  h[5] = ((frameLen & 7) << 5) | 0x1f
  h[6] = 0xfc
  return cat(h, Buffer.alloc(frameLen - 7), h, Buffer.alloc(frameLen - 7))
}

// ---------------------------------------------------------------- Matroska / WebM

function vint(n: number): Buffer {
  for (let len = 1; len <= 8; len++) {
    if (n < 2 ** (7 * len) - 1) {
      const b = Buffer.alloc(len)
      let v = n
      for (let i = len - 1; i >= 0; i--) {
        b[i] = v % 256
        v = Math.floor(v / 256)
      }
      b[0] = (b[0] ?? 0) | (1 << (8 - len))
      return b
    }
  }
  throw new Error('too big')
}
const idBytes = (id: number): Buffer => {
  const out: number[] = []
  let v = id
  while (v > 0) {
    out.unshift(v & 255)
    v = Math.floor(v / 256)
  }
  return Buffer.from(out)
}
const el = (id: number, body: Buffer): Buffer => cat(idBytes(id), vint(body.length), body)
const uintEl = (id: number, n: number): Buffer => {
  const bytes: number[] = []
  let v = n
  do {
    bytes.unshift(v & 255)
    v = Math.floor(v / 256)
  } while (v > 0)
  return el(id, Buffer.from(bytes))
}
const f64El = (id: number, n: number): Buffer => {
  const b = Buffer.alloc(8)
  b.writeDoubleBE(n)
  return el(id, b)
}
const strEl = (id: number, s: string): Buffer => el(id, ascii(s))

export interface MkvTrack {
  type: 'video' | 'audio'
  codecId: string
  width?: number
  height?: number
  /** Nanoseconds per frame. */
  defaultDuration?: number
  channels?: number
  rate?: number
  bits?: number
}

export function mkv(opts: { doctype?: 'matroska' | 'webm'; durationMs?: number; tracks: MkvTrack[]; unknownSegmentSize?: boolean; clusterBytes?: number }): Buffer {
  const header = el(0x1a45dfa3, cat(strEl(0x4282, opts.doctype ?? 'matroska'), uintEl(0x4287, 4)))
  const info = el(0x1549a966, cat(uintEl(0x2ad7b1, 1_000_000), f64El(0x4489, opts.durationMs ?? 0)))
  const entries = opts.tracks.map((t, i) => {
    const parts: Buffer[] = [uintEl(0xd7, i + 1), uintEl(0x83, t.type === 'video' ? 1 : 2), strEl(0x86, t.codecId)]
    if (t.defaultDuration !== undefined) parts.push(uintEl(0x23e383, t.defaultDuration))
    if (t.type === 'video') parts.push(el(0xe0, cat(uintEl(0xb0, t.width ?? 0), uintEl(0xba, t.height ?? 0))))
    else parts.push(el(0xe1, cat(f64El(0xb5, t.rate ?? 48000), uintEl(0x9f, t.channels ?? 2), ...(t.bits === undefined ? [] : [uintEl(0x6264, t.bits)]))))
    return el(0xae, cat(...parts))
  })
  const tracks = el(0x1654ae6b, cat(...entries))
  const cluster = el(0x1f43b675, cat(uintEl(0xe7, 0), Buffer.alloc(opts.clusterBytes ?? 16)))
  const segBody = cat(info, tracks, cluster)
  const segSize = opts.unknownSegmentSize === true ? Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]) : vint(segBody.length)
  return cat(header, idBytes(0x18538067), segSize, segBody)
}

/** A box header that claims `size` bytes whatever `payload` really is (the lie a hostile file tells). */
export function lyingBox(type: string, size: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  return cat(u32(size, false), ascii(type), payload)
}

/**
 * The moov of TODO 1393's first review finding: `count` `trak` boxes with no `hdlr` (so none of them parses), each holding
 * a `mdia > minf > stbl > stts` chain whose sizes claim ~7 MB and whose entry count is 0xffffffff, in a moov padded to ~7 MB.
 * Returned without the `moov` header (what `parseMoov` takes).
 */
export function hostileMoovBody(count: number): Buffer {
  const traks: Buffer[] = []
  for (let i = 0; i < count; i++) {
    const entries = cat(u32(0, false), u32(0xffffffff, false))
    const stts = lyingBox('stts', 0x00700000, entries)
    const stbl = lyingBox('stbl', 0x00700000, stts)
    const minf = lyingBox('minf', 0x00700000, stbl)
    const mdia = lyingBox('mdia', 0x00700000, minf)
    traks.push(lyingBox('trak', 8 + mdia.length, mdia))
  }
  return cat(...traks, Buffer.alloc(7 * 1024 * 1024 - count * 48))
}

/**
 * The HEIC `meta` of the second finding: `count` `iprp` boxes each holding an `ipco` that claims 3 MB, then 4096 tiny boxes.
 * Returned as the children of `meta` (after its 4 version / flags bytes), so `heicFromMeta(buf, 4)` takes it.
 */
export function hostileHeicMeta(count: number): Buffer {
  const iprps: Buffer[] = []
  for (let i = 0; i < count; i++) iprps.push(lyingBox('iprp', 16, lyingBox('ipco', 0x00300000)))
  const tail: Buffer[] = []
  for (let i = 0; i < 4096; i++) tail.push(lyingBox('free', 8))
  return cat(Buffer.alloc(4), ...iprps, ...tail)
}
