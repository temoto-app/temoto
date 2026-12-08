import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bufferReader, describeFromReader, sanitizeDetail, sniffKind, type RangeReader } from '../src/main/fs/describe/index.js'
import { MAX_BOXES, MAX_ENTRIES, Work, boxes, heicFromMeta } from '../src/main/fs/describe/image.js'
import { parseMoov } from '../src/main/fs/describe/mp4.js'
import * as fx from './helpers/describe-fixtures.js'

const run = (buf: Buffer, ext = ''): ReturnType<typeof describeFromReader> => describeFromReader(bufferReader(buf), ext)

/** A reader that records how much is read, over a (possibly huge, mostly zero) virtual file. */
function sparse(size: number, pieces: Array<[number, Buffer]>): RangeReader & { bytes: number; reads: number } {
  const self = {
    size,
    bytes: 0,
    reads: 0,
    read(offset: number, length: number): Promise<Buffer> {
      self.reads += 1
      const end = Math.min(offset + length, size)
      const out = Buffer.alloc(Math.max(0, end - offset))
      self.bytes += out.length
      for (const [at, buf] of pieces) {
        const from = Math.max(at, offset)
        const to = Math.min(at + buf.length, end)
        if (to > from) buf.copy(out, from - offset, from - at, to - at)
      }
      return Promise.resolve(out)
    }
  }
  return self
}

describe('file describe: images', () => {
  it('reads png dimensions, bit depth and color model', async () => {
    const d = await run(fx.png(1920, 1080, 8, 6))
    expect(d).toEqual({ kind: 'png', image: { width: 1920, height: 1080, bitDepth: 8, colorModel: 'rgba' } })
    expect((await run(fx.png(10, 20, 16, 0))).image).toMatchObject({ bitDepth: 16, colorModel: 'gray' })
  })

  it('reads jpeg dimensions behind JFIF, EXIF and comment segments, with the orientation', async () => {
    const d = await run(fx.jpeg({ width: 4032, height: 3024, orientation: 6 }))
    expect(d).toEqual({ kind: 'jpeg', image: { width: 4032, height: 3024, bitDepth: 8, colorModel: 'ycbcr', orientation: 6 } })
    expect((await run(fx.jpeg({ width: 5, height: 6, progressive: true, components: 1 }))).image).toMatchObject({ width: 5, height: 6, colorModel: 'gray' })
    expect((await run(fx.jpeg({ width: 5, height: 6, orientation: 1 }))).image).not.toHaveProperty('orientation')
  })

  it('reads gif, bmp, webp (three flavours), tiff (both byte orders) and svg', async () => {
    expect((await run(fx.gif(320, 200))).image).toEqual({ width: 320, height: 200 })
    expect((await run(fx.bmp(640, 480, 24))).image).toEqual({ width: 640, height: 480, bitDepth: 24 })
    for (const kind of ['VP8X', 'VP8L', 'VP8'] as const) {
      expect(await run(fx.webp(kind, 800, 600))).toEqual({ kind: 'webp', image: { width: 800, height: 600 } })
    }
    expect((await run(fx.tiff({ width: 100, height: 50, bits: 8, samples: 3, orientation: 3 }), 'tif')).image).toMatchObject({ width: 100, height: 50, bitDepth: 8, orientation: 3 })
    expect((await run(fx.tiff({ width: 7, height: 9, bigEndian: true }), 'tiff')).image).toMatchObject({ width: 7, height: 9 })
    expect(await run(fx.svg('width="120" height="80px"'))).toEqual({ kind: 'svg', image: { width: 120, height: 80 } })
    expect((await run(fx.svg('viewBox="0 0 24 16"'))).image).toEqual({ width: 24, height: 16 })
    expect((await run(fx.svg('width="100%" height="100%"'))).image).toBeUndefined()
  })

  it('does not read a camera RAW (a TIFF container with a thumbnail first IFD) as a TIFF', async () => {
    expect((await run(fx.tiff({ width: 160, height: 120 }), 'dng')).kind).toBe('unknown')
  })

  it('picks the primary item of a heic, not the first (thumbnail) ispe, and maps irot to an orientation', async () => {
    expect(await run(fx.heic(4032, 3024, 3, true))).toEqual({ kind: 'heic', image: { width: 4032, height: 3024, orientation: 6 } })
    expect((await run(fx.heic(640, 480))).image).toEqual({ width: 640, height: 480 })
  })
})

describe('file describe: audio', () => {
  it('reads wav: rate, channels, bit depth, duration, bit rate', async () => {
    const d = await run(fx.wav({ rate: 44100, channels: 2, bits: 16, seconds: 1.5 }))
    expect(d.kind).toBe('wav')
    expect(d.audio).toEqual({ codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16, durationMs: 1500, bitrate: 1411200 })
    expect((await run(fx.wav({ rate: 48000, channels: 1, bits: 32, seconds: 0.5, float: true }))).audio).toMatchObject({ codec: 'pcm-float', bitDepth: 32, durationMs: 500 })
  })

  it('walks past a big LIST chunk in a wav and ignores a data size that lies', async () => {
    const big = await run(fx.wav({ rate: 8000, channels: 1, bits: 16, seconds: 1, listBytes: 20000 }))
    expect(big.audio?.durationMs).toBe(1000)
    const lying = await run(fx.wav({ rate: 8000, channels: 1, bits: 16, seconds: 1, declaredDataSize: 0x7fffffff }))
    expect(lying.audio?.durationMs).toBe(1000)
  })

  it('reads mp3 frames and takes the duration from a Xing / Info header only', async () => {
    const withXing = await run(fx.mp3({ frames: 4, xing: true, id3Bytes: 300 }).subarray(0))
    expect(withXing.kind).toBe('mp3')
    expect(withXing.audio).toMatchObject({ codec: 'mp3', sampleRate: 44100, channels: 2 })
    // The Xing header says 4 frames of 1152 samples, but declared frames come from the fixture: 4 -> 104 ms.
    expect(withXing.audio?.durationMs).toBe(104)
    const info = await run(fx.mp3({ frames: 3, xing: true, vbrHeader: 'Info' }))
    expect(info.audio).toMatchObject({ durationMs: 78, bitrate: 128000 })
    const bare = await run(fx.mp3({ frames: 5 }))
    expect(bare.audio).toMatchObject({ codec: 'mp3', sampleRate: 44100, bitrate: 128000 })
    expect(bare.audio?.durationMs).toBeUndefined()
  })

  it('reads flac STREAMINFO', async () => {
    const d = await run(fx.flac({ rate: 96000, channels: 2, bits: 24, totalSamples: 96000 * 3 }))
    expect(d.audio).toMatchObject({ codec: 'flac', sampleRate: 96000, channels: 2, bitDepth: 24, durationMs: 3000 })
  })

  it('reads ogg vorbis and opus, taking the duration from the last page', async () => {
    const v = await run(fx.oggVorbis({ rate: 44100, channels: 2, bitrate: 160000, totalSamples: 44100n * 2n }))
    expect(v.audio).toEqual({ codec: 'vorbis', sampleRate: 44100, channels: 2, durationMs: 2000, bitrate: 160000 })
    const o = await run(fx.oggOpus({ channels: 2, preSkip: 312, totalSamples: 48000n * 4n + 312n }))
    expect(o.audio).toMatchObject({ codec: 'opus', sampleRate: 48000, channels: 2, durationMs: 4000 })
  })

  it('reads aiff (80-bit sample rate) and adts aac', async () => {
    const a = await run(fx.aiff({ rate: 44100, channels: 2, bits: 16, frames: 44100 }))
    expect(a.audio).toMatchObject({ codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16, durationMs: 1000 })
    const aac = await run(fx.adts({ samplingIndex: 4, channelConfig: 2 }))
    expect(aac).toEqual({ kind: 'aac', audio: { codec: 'aac', sampleRate: 44100, channels: 2 } })
  })
})

describe('file describe: video', () => {
  it('reads mp4: resolution, codec, fps from stts, duration, rotation, audio track', async () => {
    const buf = fx.mp4({
      movieTimescale: 1000,
      movieDuration: 10000,
      mdatBytes: 1000,
      tracks: [
        { type: 'vide', timescale: 30000, duration: 300300, codec: 'avc1', width: 1920, height: 1080, rotation: 90, samples: 300, sampleDelta: 1001 },
        { type: 'soun', timescale: 48000, duration: 480000, codec: 'mp4a', channels: 2, rate: 48000, bits: 16, esds: 0x40 }
      ]
    })
    const d = await run(buf, 'mp4')
    expect(d.kind).toBe('mp4')
    expect(d.video).toMatchObject({ codec: 'h264', width: 1920, height: 1080, fps: 29.97, rotation: 90, durationMs: 10000, audioTracks: 1, audio: { codec: 'aac', sampleRate: 48000, channels: 2 } })
    expect(d.video?.bitrate).toBe(Math.round((buf.length * 8 * 1000) / 10000))
  })

  it('reads a mov and leaves rotation out when it is 0', async () => {
    const d = await run(
      fx.mp4({ brand: 'qt  ', moovFirst: true, movieTimescale: 600, movieDuration: 1200, tracks: [{ type: 'vide', timescale: 600, duration: 1200, codec: 'hvc1', width: 3840, height: 2160, samples: 48, sampleDelta: 25 }] }),
      'mov'
    )
    expect(d.kind).toBe('mov')
    expect(d.video).toMatchObject({ codec: 'hevc', width: 3840, height: 2160, fps: 24, durationMs: 2000, audioTracks: 0 })
    expect(d.video).not.toHaveProperty('rotation')
  })

  it('reads m4a as audio: rate, channels, lossless bit depth, duration', async () => {
    const aac = await run(fx.mp4({ brand: 'M4A ', movieTimescale: 44100, movieDuration: 441000, tracks: [{ type: 'soun', timescale: 44100, duration: 441000, codec: 'mp4a', channels: 2, rate: 44100, bits: 16, esds: 0x40 }] }))
    expect(aac.kind).toBe('m4a')
    expect(aac.audio).toMatchObject({ codec: 'aac', sampleRate: 44100, channels: 2, durationMs: 10000 })
    expect(aac.audio).not.toHaveProperty('bitDepth')
    const alac = await run(fx.mp4({ brand: 'M4A ', movieTimescale: 44100, movieDuration: 44100, tracks: [{ type: 'soun', timescale: 44100, duration: 44100, codec: 'alac', channels: 2, rate: 44100, bits: 24 }] }))
    expect(alac.audio).toMatchObject({ codec: 'alac', bitDepth: 24 })
  })

  it('reads mkv / webm: tracks, fps from DefaultDuration, duration from Info', async () => {
    const m = await run(
      fx.mkv({ durationMs: 12345, tracks: [{ type: 'video', codecId: 'V_MPEG4/ISO/AVC', width: 1280, height: 720, defaultDuration: 41708333 }, { type: 'audio', codecId: 'A_AAC', channels: 6, rate: 48000 }, { type: 'audio', codecId: 'A_OPUS', channels: 2, rate: 48000 }] })
    )
    expect(m.kind).toBe('mkv')
    expect(m.video).toMatchObject({ codec: 'h264', width: 1280, height: 720, fps: 23.976, durationMs: 12345, audioTracks: 2, audio: { codec: 'aac', sampleRate: 48000, channels: 6 } })
    const w = await run(fx.mkv({ doctype: 'webm', unknownSegmentSize: true, durationMs: 1000, tracks: [{ type: 'video', codecId: 'V_VP9', width: 640, height: 360 }] }))
    expect(w.kind).toBe('webm')
    expect(w.video).toMatchObject({ codec: 'vp9', width: 640, height: 360, durationMs: 1000 })
    expect(w.video).not.toHaveProperty('fps')
  })

  it('reads avi: resolution, fps from the stream header, codec, duration, audio', async () => {
    const d = await run(fx.avi({ width: 720, height: 480, fps: 29.97, frames: 300, vcodec: 'XVID', audio: { tag: 0x55, channels: 2, rate: 44100, bits: 0 } }))
    expect(d.kind).toBe('avi')
    expect(d.video).toMatchObject({ codec: 'mpeg4', width: 720, height: 480, fps: 29.97, durationMs: 10010, audioTracks: 1, audio: { codec: 'mp3', sampleRate: 44100, channels: 2 } })
  })
})

describe('file describe: kinds without a detail', () => {
  it('names pdf, zip, gzip, text and unknown, and only those', async () => {
    expect(sniffKind(Buffer.from('%PDF-1.7\n'), 'pdf')).toBe('pdf')
    expect(sniffKind(Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), 'zip')).toBe('zip')
    expect(sniffKind(Buffer.from([0x1f, 0x8b, 8, 0]), 'gz')).toBe('gzip')
    expect(sniffKind(Buffer.from('hello, world\n'), 'txt')).toBe('text')
    expect(sniffKind(Buffer.from([0, 1, 2, 3, 0xfe, 0xfd]), 'bin')).toBe('unknown')
    expect(await run(Buffer.from('plain'))).toEqual({ kind: 'text' })
    expect(await run(Buffer.alloc(0))).toEqual({ kind: 'unknown' })
  })
})

describe('file describe: broken and hostile files', () => {
  const fixtures: Array<[string, Buffer, string]> = [
    ['png', fx.png(10, 10), 'png'],
    ['jpeg', fx.jpeg({ width: 10, height: 10, orientation: 6 }), 'jpg'],
    ['gif', fx.gif(10, 10), 'gif'],
    ['webp', fx.webp('VP8X', 10, 10), 'webp'],
    ['bmp', fx.bmp(10, 10), 'bmp'],
    ['tiff', fx.tiff({ width: 10, height: 10 }), 'tif'],
    ['svg', fx.svg('width="1" height="1"'), 'svg'],
    ['heic', fx.heic(10, 10, 1, true), 'heic'],
    ['wav', fx.wav({ rate: 8000, channels: 1, bits: 16, seconds: 0.1 }), 'wav'],
    ['mp3', fx.mp3({ frames: 3, xing: true, id3Bytes: 40 }), 'mp3'],
    ['flac', fx.flac({ rate: 44100, channels: 2, bits: 16, totalSamples: 44100 }), 'flac'],
    ['ogg', fx.oggVorbis({ rate: 44100, channels: 2, bitrate: 1, totalSamples: 10n }), 'ogg'],
    ['aiff', fx.aiff({ rate: 44100, channels: 1, bits: 16, frames: 10 }), 'aiff'],
    ['aac', fx.adts({ samplingIndex: 3, channelConfig: 1 }), 'aac'],
    ['mp4', fx.mp4({ moovFirst: true, movieDuration: 1000, tracks: [{ type: 'vide', timescale: 1000, duration: 1000, codec: 'avc1', width: 2, height: 2, samples: 25, sampleDelta: 40 }] }), 'mp4'],
    ['mkv', fx.mkv({ durationMs: 10, tracks: [{ type: 'video', codecId: 'V_VP8', width: 2, height: 2 }] }), 'mkv'],
    ['avi', fx.avi({ width: 2, height: 2, fps: 25, frames: 5, vcodec: 'MJPG' }), 'avi']
  ]

  it.each(fixtures)('never throws on any prefix of a %s and never reads more than the file', async (_name, buf, ext) => {
    for (let n = 0; n <= buf.length; n += Math.max(1, Math.floor(buf.length / 150))) {
      await expect(run(buf.subarray(0, n), ext)).resolves.toBeDefined()
    }
    await expect(run(buf, ext)).resolves.toBeDefined()
  })

  it.each(fixtures)('survives random bytes after the magic of a %s', async (_name, buf, ext) => {
    let seed = 12345
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed & 255
    }
    for (let round = 0; round < 25; round++) {
      const copy = Buffer.from(buf)
      for (let i = 8; i < copy.length; i++) if (rnd() < 40) copy[i] = rnd()
      await expect(run(copy, ext)).resolves.toBeDefined()
    }
  })

  it('does not read a multi-GB file whose moov is at the end: it hops, and reads only the moov', async () => {
    const moov = fx.mp4({ moovFirst: true, movieTimescale: 1000, movieDuration: 5000, tracks: [{ type: 'vide', timescale: 1000, duration: 5000, codec: 'avc1', width: 1280, height: 720, samples: 125, sampleDelta: 40 }] })
    const moovOnly = moov.subarray(moov.readUInt32BE(0)) // drop ftyp
    const ftyp = moov.subarray(0, moov.readUInt32BE(0))
    const size = 5 * 1024 ** 3
    const mdat = Buffer.alloc(8)
    mdat.writeUInt32BE(1, 0)
    mdat.write('mdat', 4, 'latin1')
    const big = Buffer.alloc(8)
    big.writeBigUInt64BE(BigInt(size - ftyp.length - moovOnly.length))
    const r = sparse(size, [
      [0, ftyp],
      [ftyp.length, Buffer.concat([mdat, big])],
      [size - moovOnly.length, moovOnly]
    ])
    const d = await describeFromReader(r, 'mp4')
    expect(d.video).toMatchObject({ width: 1280, height: 720, fps: 25, durationMs: 5000 })
    expect(r.bytes).toBeLessThan(64 * 1024)
  })

  it('refuses a moov that claims to be bigger than the cap, without reading it', async () => {
    const ftyp = fx.box('ftyp', Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isom'))
    const moovHeader = Buffer.alloc(8)
    moovHeader.writeUInt32BE(0x7ffffff0, 0)
    moovHeader.write('moov', 4, 'latin1')
    const r = sparse(0x80000000, [
      [0, ftyp],
      [ftyp.length, moovHeader]
    ])
    expect(await describeFromReader(r, 'mp4')).toEqual({ kind: 'mp4' })
    expect(r.bytes).toBeLessThan(64 * 1024)
  })

  it('stops at the read budget on a file that is an endless chain of small boxes', async () => {
    const box = fx.box('free', Buffer.alloc(8))
    const chain = Buffer.concat([fx.box('ftyp', Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isom')), ...Array.from({ length: 4000 }, () => box)])
    const r = sparse(chain.length, [[0, chain]])
    expect(await describeFromReader(r, 'mp4')).toEqual({ kind: 'mp4' })
    expect(r.reads).toBeLessThan(120)
  })

  it('takes a lying length / size field for what it is: no over-read, no absurd duration', async () => {
    // flac claiming 2^36 samples at 1 Hz would be 2000 years; ms() drops it.
    const f = await run(fx.flac({ rate: 1, channels: 1, bits: 8, totalSamples: 2 ** 36 - 1 }))
    expect(f.audio?.durationMs).toBeUndefined()
    // png with a zero dimension, jpeg with a zero dimension: no detail
    expect((await run(fx.png(0, 5))).image).toBeUndefined()
    expect((await run(fx.jpeg({ width: 0, height: 5 }))).image).toBeUndefined()
  })

  const bigSttsFile = (entries: number): Buffer => {
    const sttsBody = Buffer.alloc(8 + entries * 8)
    sttsBody.writeUInt32BE(entries, 4)
    for (let i = 0; i < entries; i++) {
      sttsBody.writeUInt32BE(1, 8 + i * 8)
      sttsBody.writeUInt32BE(1000, 12 + i * 8)
    }
    const base = fx.mp4({ moovFirst: true, movieTimescale: 1000, movieDuration: 1000, tracks: [{ type: 'vide', timescale: 30000, duration: 1000, codec: 'avc1', width: 4, height: 4, samples: 1, sampleDelta: 1 }] })
    // Replace the small stts with the big one by rebuilding the stbl around it.
    const marker = Buffer.from('stts', 'latin1')
    const at = base.indexOf(marker) - 4
    const oldLen = base.readUInt32BE(at)
    const bigStts = Buffer.concat([Buffer.alloc(4), Buffer.from('stts', 'latin1'), sttsBody])
    bigStts.writeUInt32BE(bigStts.length, 0)
    const patched = Buffer.concat([base.subarray(0, at), bigStts, base.subarray(at + oldLen)])
    // Fix the enclosing box sizes (stbl, minf, mdia, trak, moov).
    for (const type of ['stbl', 'minf', 'mdia', 'trak', 'moov']) {
      const o = patched.indexOf(Buffer.from(type, 'latin1')) - 4
      patched.writeUInt32BE(patched.readUInt32BE(o) + (bigStts.length - oldLen), o)
    }
    return patched
  }

  it('reads the frame rate from a large stts under the entry cap (200k entries)', async () => {
    const d = await run(bigSttsFile(200_000), 'mp4')
    expect(d.video).toMatchObject({ width: 4, height: 4, fps: 30 })
  })

  it('gives no frame rate for an stts over the entry cap, rather than a rate from part of the table', async () => {
    const d = await run(bigSttsFile(300_000), 'mp4')
    expect(d.video).toMatchObject({ width: 4, height: 4 })
    expect(d.video?.fps).toBeUndefined()
  })
})

describe('file describe: no external command', () => {
  it('the parsers, the service and the format code start no process and name no external tool', () => {
    const root = join(import.meta.dirname, '..')
    const files = [
      ...readdirSync(join(root, 'src/main/fs/describe')).map((f) => join(root, 'src/main/fs/describe', f)),
      join(root, 'src/main/fs/describe.ts'),
      join(root, 'src/shared/file-detail.ts'),
      join(root, 'src/renderer/src/file-detail-format.ts'),
      join(root, 'src/renderer/src/components/FileDetailTip.tsx')
    ]
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/ffprobe|child_process|\bspawn\b|execFile|execSync|\bfork\(|utilityProcess|file\(1\)/)
    }
  })
})

describe('adversarial box trees are bounded by counted work (TODO 1393 review)', () => {
  it('a moov of 4000 tracks that never parse tries at most 64 of them and scans no lying table', () => {
    const count = 4000
    const body = fx.hostileMoovBody(count)
    const work = new Work()
    expect(parseMoov(body, work)).toBeNull()
    const boxesSpent = MAX_BOXES - work.boxesLeft
    // One visit per top-level trak, plus a handful of nested boxes for each of the 64 tracks that were tried.
    expect(boxesSpent).toBeLessThanOrEqual(count + 64 * 5)
    // The lying `stts` count (0xffffffff, a 7 MB box) is clamped to its real parent, so almost no entries are taken.
    expect(MAX_ENTRIES - work.entriesLeft).toBeLessThanOrEqual(64)
  })

  it('a moov that exhausts the shared budget stops walking instead of finishing the lie', () => {
    const work = new Work(10, 10)
    expect(parseMoov(fx.hostileMoovBody(200), work)).toBeNull()
    expect(work.boxesLeft).toBeLessThanOrEqual(0)
  })

  it('a HEIC meta of 4000 lying iprp boxes costs a bounded number of box visits and no entries', () => {
    const meta = fx.hostileHeicMeta(4000)
    const work = new Work()
    expect(heicFromMeta(meta, 4, work)).toBeNull()
    expect(MAX_BOXES - work.boxesLeft).toBeLessThanOrEqual(MAX_BOXES)
    // Children of a lying `ipco` are cut at its `iprp` parent (16 bytes), so each iprp yields no property at all.
    expect(MAX_ENTRIES - work.entriesLeft).toBe(0)
  })

  it('a child box never extends past its parent', () => {
    const parent = fx.lyingBox('ipco', 24, Buffer.concat([fx.lyingBox('ispe', 0x00300000), Buffer.alloc(8)]))
    const [child] = [...boxes(parent, 8, 20)]
    expect(child?.end).toBe(20)
  })

  it('the end-to-end describe of both hostile files gives the kind alone', async () => {
    const ftyp = fx.lyingBox('ftyp', 16, Buffer.from('isom\0\0\0\0', 'latin1'))
    const moov = fx.lyingBox('moov', 8 + 7 * 1024 * 1024, fx.hostileMoovBody(4000))
    expect(await run(Buffer.concat([ftyp, moov]), 'mp4')).toEqual({ kind: 'mp4' })
    const metaBody = fx.hostileHeicMeta(4000)
    const meta = fx.lyingBox('meta', 8 + metaBody.length, metaBody)
    const heicFtyp = fx.lyingBox('ftyp', 16, Buffer.from('heic\0\0\0\0', 'latin1'))
    expect(await run(Buffer.concat([heicFtyp, meta]), 'heic')).toEqual({ kind: 'heic' })
  })

  it('an ipma that claims 4 billion entries takes only what its bytes can hold', () => {
    const ipma = fx.lyingBox('ipma', 8 + 8, Buffer.concat([Buffer.alloc(4), Buffer.from([0xff, 0xff, 0xff, 0xff])]))
    const iprp = fx.lyingBox('iprp', 8 + ipma.length, ipma)
    const meta = Buffer.concat([Buffer.alloc(4), iprp])
    const work = new Work()
    expect(heicFromMeta(meta, 4, work)).toBeNull()
    expect(MAX_ENTRIES - work.entriesLeft).toBe(0)
  })
})

describe('AVIF and unknown ISO BMFF brands are not movies, numbers are plausible (TODO 1393 review)', () => {
  it('an avif file is the kind alone, not an mp4 with a video', async () => {
    const f = Buffer.concat([fx.lyingBox('ftyp', 16, Buffer.from('avif\0\0\0\0', 'latin1')), fx.lyingBox('meta', 12, Buffer.alloc(4))])
    expect(sniffKind(f, 'avif')).toBe('unknown')
    expect(await run(f, 'avif')).toEqual({ kind: 'unknown' })
  })

  it('an unknown brand is a movie only when the extension says so', () => {
    const f = fx.lyingBox('ftyp', 16, Buffer.from('zzzz\0\0\0\0', 'latin1'))
    expect(sniffKind(f, 'bin')).toBe('unknown')
    expect(sniffKind(f, 'mp4')).toBe('mp4')
    expect(sniffKind(fx.lyingBox('ftyp', 16, Buffer.from('isom\0\0\0\0', 'latin1')), '')).toBe('mp4')
  })

  it('sanitizeDetail drops every non-finite or implausible number and keeps the rest', () => {
    const d = sanitizeDetail({
      kind: 'aiff',
      audio: { codec: 'pcm', sampleRate: Infinity, channels: 2, bitDepth: 16, durationMs: Number.NaN, bitrate: -5 }
    })
    expect(d.audio).toEqual({ codec: 'pcm', channels: 2, bitDepth: 16 })
    expect(sanitizeDetail({ kind: 'png', image: { width: 0, height: 5 } }).image).toBeUndefined()
    expect(sanitizeDetail({ kind: 'mp4', video: { codec: 'h264', width: 10, height: 10, fps: Infinity, rotation: 45, audioTracks: 1 } }).video).toEqual({ codec: 'h264', width: 10, height: 10, audioTracks: 1 })
  })

  it('an AIFF whose 80-bit rate is infinite gives no rate and no duration', async () => {
    const f = Buffer.from(fx.aiff({ rate: 44100, channels: 2, bits: 16, frames: 100 }))
    const at = f.indexOf('COMM', 0, 'latin1') + 8 + 8
    f.writeUInt16BE(0x7ffe, at) // a huge exponent
    f.writeBigUInt64BE(0x8000000000000000n, at + 2)
    const r = await run(f, 'aif')
    expect(r.audio?.sampleRate).toBeUndefined()
    expect(r.audio?.durationMs).toBeUndefined()
    expect(JSON.stringify(r)).not.toContain('Infinity')
  })
})
