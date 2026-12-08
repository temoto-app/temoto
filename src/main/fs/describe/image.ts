/**
 * Image header parsers (TODO 1393). Each returns the dimensions and what the header states about the pixels,
 * or null when the header is not what its magic claims. Nothing is guessed.
 */
import type { ColorModel, ImageDetail } from '../../../shared/file-detail.js'
import type { RangeReader } from './reader.js'

const MAX_DIM = 1_000_000

function dims(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= MAX_DIM && height <= MAX_DIM
}

export async function parsePng(r: RangeReader): Promise<ImageDetail | null> {
  const head = await r.read(0, 128)
  // Walk the first chunks: Apple's optimized PNGs put a `CgBI` chunk before `IHDR`.
  let pos = 8
  for (let i = 0; i < 4 && pos + 8 <= head.length; i++) {
    const len = head.readUInt32BE(pos)
    const type = head.toString('latin1', pos + 4, pos + 8)
    if (type === 'IHDR') {
      if (len < 13 || pos + 8 + 13 > head.length) return null
      const width = head.readUInt32BE(pos + 8)
      const height = head.readUInt32BE(pos + 12)
      if (!dims(width, height)) return null
      const bitDepth = head[pos + 16] ?? 0
      const colorType = head[pos + 17] ?? -1
      const model: Record<number, ColorModel> = { 0: 'gray', 2: 'rgb', 3: 'indexed', 4: 'gray-alpha', 6: 'rgba' }
      const colorModel = model[colorType]
      return { width, height, ...(bitDepth > 0 ? { bitDepth } : {}), ...(colorModel === undefined ? {} : { colorModel }) }
    }
    pos += 12 + len
  }
  return null
}

/** EXIF orientation from a TIFF block (IFD0 only), or undefined. Bounds-checked against `tiff`. */
function exifOrientation(tiff: Buffer): number | undefined {
  if (tiff.length < 8) return undefined
  const le = tiff.toString('latin1', 0, 2) === 'II'
  if (!le && tiff.toString('latin1', 0, 2) !== 'MM') return undefined
  const u16 = (o: number): number => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
  const u32 = (o: number): number => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
  const ifd = u32(4)
  if (ifd + 2 > tiff.length) return undefined
  const n = Math.min(u16(ifd), 256)
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12
    if (e + 12 > tiff.length) return undefined
    if (u16(e) === 0x0112 && u16(e + 2) === 3) {
      const v = u16(e + 8)
      return v >= 1 && v <= 8 ? v : undefined
    }
  }
  return undefined
}

const JPEG_HEAD = 256 * 1024

export async function parseJpeg(r: RangeReader): Promise<ImageDetail | null> {
  const buf = await r.read(0, JPEG_HEAD)
  let pos = 2
  let orientation: number | undefined
  for (let guard = 0; guard < 512 && pos + 4 <= buf.length; guard++) {
    if (buf[pos] !== 0xff) return null
    let marker = buf[pos + 1] ?? 0
    while (marker === 0xff && pos + 2 < buf.length) {
      pos += 1
      marker = buf[pos + 1] ?? 0
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return null
    const len = buf.readUInt16BE(pos + 2)
    if (len < 2) return null
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (pos + 4 + 6 > buf.length) return null
      const precision = buf[pos + 4] ?? 0
      const height = buf.readUInt16BE(pos + 5)
      const width = buf.readUInt16BE(pos + 7)
      const comps = buf[pos + 9] ?? 0
      if (!dims(width, height)) return null
      const colorModel: ColorModel | undefined = comps === 1 ? 'gray' : comps === 3 ? 'ycbcr' : comps === 4 ? 'cmyk' : undefined
      return {
        width,
        height,
        ...(precision > 0 ? { bitDepth: precision } : {}),
        ...(colorModel === undefined ? {} : { colorModel }),
        ...(orientation !== undefined && orientation > 1 ? { orientation } : {})
      }
    }
    if (marker === 0xe1 && orientation === undefined && pos + 4 + 6 <= buf.length && buf.toString('latin1', pos + 4, pos + 10) === 'Exif\0\0') {
      orientation = exifOrientation(buf.subarray(pos + 10, Math.min(pos + 2 + len, buf.length)))
    }
    pos += 2 + len
  }
  return null
}

export async function parseGif(r: RangeReader): Promise<ImageDetail | null> {
  const head = await r.read(0, 16)
  if (head.length < 10) return null
  const width = head.readUInt16LE(6)
  const height = head.readUInt16LE(8)
  return dims(width, height) ? { width, height } : null
}

export async function parseWebp(r: RangeReader): Promise<ImageDetail | null> {
  const h = await r.read(0, 40)
  if (h.length < 30) return null
  const type = h.toString('latin1', 12, 16)
  if (type === 'VP8X') {
    const width = 1 + h.readUIntLE(24, 3)
    const height = 1 + h.readUIntLE(27, 3)
    return dims(width, height) ? { width, height } : null
  }
  if (type === 'VP8L') {
    if (h[20] !== 0x2f) return null
    const bits = h.readUInt32LE(21)
    const width = 1 + (bits & 0x3fff)
    const height = 1 + ((bits >>> 14) & 0x3fff)
    return dims(width, height) ? { width, height } : null
  }
  if (type === 'VP8 ') {
    if (h[23] !== 0x9d || h[24] !== 0x01 || h[25] !== 0x2a) return null
    const width = h.readUInt16LE(26) & 0x3fff
    const height = h.readUInt16LE(28) & 0x3fff
    return dims(width, height) ? { width, height } : null
  }
  return null
}

export async function parseBmp(r: RangeReader): Promise<ImageDetail | null> {
  const h = await r.read(0, 32)
  if (h.length < 30) return null
  const dib = h.readUInt32LE(14)
  let width: number
  let height: number
  let bpp: number
  if (dib === 12) {
    width = h.readUInt16LE(18)
    height = h.readUInt16LE(20)
    bpp = h.readUInt16LE(24)
  } else if (dib >= 40 && dib <= 124) {
    width = h.readInt32LE(18)
    height = Math.abs(h.readInt32LE(22))
    bpp = h.readUInt16LE(28)
  } else {
    return null
  }
  if (!dims(width, height)) return null
  return { width, height, ...(bpp > 0 && bpp <= 64 ? { bitDepth: bpp } : {}) }
}

/** The DIB header sizes a BMP can have; used by the sniffer so a stray "BM" is not taken for a bitmap. */
export function looksLikeBmp(head: Buffer): boolean {
  if (head.length < 18 || head[0] !== 0x42 || head[1] !== 0x4d) return false
  return [12, 40, 52, 56, 64, 108, 124].includes(head.readUInt32LE(14))
}

const TIFF_PHOTOMETRIC: Record<number, ColorModel> = { 0: 'gray', 1: 'gray', 2: 'rgb', 3: 'indexed', 5: 'cmyk', 6: 'ycbcr' }

export async function parseTiff(r: RangeReader): Promise<ImageDetail | null> {
  const h = await r.read(0, 8)
  if (h.length < 8) return null
  const le = h.toString('latin1', 0, 2) === 'II'
  if (!le && h.toString('latin1', 0, 2) !== 'MM') return null
  const u16 = (b: Buffer, o: number): number => (le ? b.readUInt16LE(o) : b.readUInt16BE(o))
  const u32 = (b: Buffer, o: number): number => (le ? b.readUInt32LE(o) : b.readUInt32BE(o))
  if (u16(h, 2) !== 42) return null
  const ifdOffset = u32(h, 4)
  if (ifdOffset < 8 || ifdOffset >= r.size) return null
  const countBuf = await r.read(ifdOffset, 2)
  if (countBuf.length < 2) return null
  const n = Math.min(u16(countBuf, 0), 128)
  const ifd = await r.read(ifdOffset + 2, n * 12)
  let width = 0
  let height = 0
  let bits: number | undefined
  let photometric: number | undefined
  let orientation: number | undefined
  for (let i = 0; i + 12 <= ifd.length; i += 12) {
    const tag = u16(ifd, i)
    const type = u16(ifd, i + 2)
    const count = u32(ifd, i + 4)
    const value = type === 3 ? u16(ifd, i + 8) : type === 4 ? u32(ifd, i + 8) : -1
    if (tag === 256) width = value
    else if (tag === 257) height = value
    else if (tag === 258 && type === 3) {
      if (count === 1 || count === 2) bits = value
      else if (count <= 8) {
        const arr = await r.read(u32(ifd, i + 8), 2)
        if (arr.length === 2) bits = u16(arr, 0)
      }
    } else if (tag === 262) photometric = value
    else if (tag === 274 && value >= 1 && value <= 8) orientation = value
  }
  if (!dims(width, height)) return null
  const colorModel = photometric === undefined ? undefined : TIFF_PHOTOMETRIC[photometric]
  return {
    width,
    height,
    ...(bits !== undefined && bits > 0 ? { bitDepth: bits } : {}),
    ...(colorModel === undefined ? {} : { colorModel }),
    ...(orientation !== undefined && orientation > 1 ? { orientation } : {})
  }
}

export interface BoxHeader {
  readonly type: string
  readonly start: number
  readonly body: number
  readonly end: number
}

/**
 * A per-describe work budget shared by every nested loop of one parse, so that a hostile file cannot multiply the loops
 * (boxes x table entries x tracks). It counts units of work, not time, so the bound is the same on a loaded machine.
 */
export class Work {
  boxesLeft: number
  entriesLeft: number
  constructor(maxBoxes = MAX_BOXES, maxEntries = MAX_ENTRIES) {
    this.boxesLeft = maxBoxes
    this.entriesLeft = maxEntries
  }
  /** Takes up to `want` table entries from the pool and returns how many were granted. */
  takeEntries(want: number): number {
    const n = Math.max(0, Math.min(want, this.entriesLeft))
    this.entriesLeft -= n
    return n
  }
}

/** Box headers visited in one describe (all parents and children together, failed tracks included). */
export const MAX_BOXES = 20000
/** Table entries (stts, ipma) scanned in one describe. */
export const MAX_ENTRIES = 262144

/**
 * ISO BMFF box header at `pos` of `buf`, or null. The end is clamped to `limit` (the parent's end; the buffer's end by
 * default), so a child can never claim bytes that belong to a sibling or to a later box.
 */
export function boxAt(buf: Buffer, pos: number, limit: number = buf.length): BoxHeader | null {
  const lim = Math.min(limit, buf.length)
  if (pos < 0 || pos + 8 > lim) return null
  let size = buf.readUInt32BE(pos)
  let header = 8
  if (size === 1) {
    if (pos + 16 > lim) return null
    const big = buf.readBigUInt64BE(pos + 8)
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null
    size = Number(big)
    header = 16
  } else if (size === 0) {
    size = lim - pos
  }
  if (size < header) return null
  return { type: buf.toString('latin1', pos + 4, pos + 8), start: pos, body: pos + header, end: Math.min(pos + size, lim) }
}

export function* boxes(buf: Buffer, from: number, to: number, work?: Work): Generator<BoxHeader> {
  let pos = from
  for (let guard = 0; guard < 4096 && pos + 8 <= to; guard++) {
    if (work !== undefined && work.boxesLeft-- <= 0) return
    const b = boxAt(buf, pos, to)
    if (b === null || b.end <= pos) return
    yield b
    pos = b.end
  }
}

/**
 * Walks the top-level boxes of the file with small reads and calls `visit` with each header (and the true size, since the
 * clamped `end` of a header-only buffer is not it). `visit` returns true to stop.
 */
export async function walkTopLevel(
  r: RangeReader,
  visit: (type: string, offset: number, size: number, headerLen: number) => boolean | Promise<boolean>,
  maxBoxes = 48
): Promise<void> {
  let pos = 0
  for (let i = 0; i < maxBoxes && pos + 8 <= r.size; i++) {
    const hdr = await r.read(pos, 16)
    if (hdr.length < 8) return
    let size = hdr.readUInt32BE(0)
    let headerLen = 8
    if (size === 1) {
      if (hdr.length < 16) return
      const big = hdr.readBigUInt64BE(8)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return
      size = Number(big)
      headerLen = 16
    } else if (size === 0) {
      size = r.size - pos
    }
    if (size < headerLen) return
    if (await visit(hdr.toString('latin1', 4, 8), pos, size, headerLen)) return
    pos += size
  }
}

const HEIC_META_MAX = 4 * 1024 * 1024

/** HEIF / HEIC: the primary item's `ispe` (and `irot`), found through `pitm` + `ipma`, not the first `ispe` (that is often a thumbnail). */
export async function parseHeic(r: RangeReader): Promise<ImageDetail | null> {
  let result: ImageDetail | null = null
  await walkTopLevel(r, async (type, offset, size) => {
    if (type !== 'meta') return false
    if (size > HEIC_META_MAX || size < 12) return true
    const meta = await r.read(offset, size)
    const b = boxAt(meta, 0)
    if (b === null) return true
    result = heicFromMeta(meta, b.body + 4)
    return true
  })
  return result
}

const MAX_PROPS = 1024

export function heicFromMeta(meta: Buffer, childrenStart: number, work: Work = new Work()): ImageDetail | null {
  let primary: number | null = null
  const props: Array<{ type: string; body: Buffer }> = []
  const assoc = new Map<number, number[]>()
  for (const b of boxes(meta, childrenStart, meta.length, work)) {
    if (b.type === 'pitm' && b.end - b.body >= 6) {
      primary = meta[b.body] === 0 ? meta.readUInt16BE(b.body + 4) : b.end - b.body >= 8 ? meta.readUInt32BE(b.body + 4) : null
    } else if (b.type === 'iprp') {
      for (const c of boxes(meta, b.body, b.end, work)) {
        if (c.type === 'ipco') {
          for (const p of boxes(meta, c.body, c.end, work)) {
            if (props.length >= MAX_PROPS) break
            props.push({ type: p.type, body: meta.subarray(p.body, p.end) })
          }
        } else if (c.type === 'ipma' && c.end - c.body >= 8) {
          const version = meta[c.body] ?? 0
          const wide = ((meta[c.body + 3] ?? 0) & 1) === 1
          let q = c.body + 8
          const count = work.takeEntries(Math.min(meta.readUInt32BE(c.body + 4), Math.floor((c.end - q) / 3)))
          for (let i = 0; i < count && q + 3 <= c.end; i++) {
            const id = version < 1 ? meta.readUInt16BE(q) : meta.readUInt32BE(q)
            q += version < 1 ? 2 : 4
            const n = meta[q] ?? 0
            q += 1
            const list: number[] = []
            for (let j = 0; j < n && q < c.end && work.entriesLeft > 0; j++) {
              work.entriesLeft--
              if (wide) {
                list.push(meta.readUInt16BE(q) & 0x7fff)
                q += 2
              } else {
                list.push((meta[q] ?? 0) & 0x7f)
                q += 1
              }
            }
            assoc.set(id, list)
          }
        }
      }
    }
  }
  const indices = primary !== null ? assoc.get(primary) : undefined
  const chosen = indices === undefined ? props : indices.map((i) => props[i - 1]).filter((p): p is { type: string; body: Buffer } => p !== undefined)
  const ispe = chosen.find((p) => p.type === 'ispe')
  if (ispe === undefined || ispe.body.length < 12) return null
  const width = ispe.body.readUInt32BE(4)
  const height = ispe.body.readUInt32BE(8)
  if (!dims(width, height)) return null
  const irot = chosen.find((p) => p.type === 'irot')
  const turns = irot === undefined || irot.body.length < 1 ? 0 : (irot.body[0] ?? 0) & 3
  // irot is anticlockwise quarter turns; EXIF orientation 8 = 90 deg anticlockwise to display, 3 = 180, 6 = 90 deg clockwise.
  const orientation = turns === 1 ? 8 : turns === 2 ? 3 : turns === 3 ? 6 : undefined
  return { width, height, ...(orientation === undefined ? {} : { orientation }) }
}

export async function parseSvg(r: RangeReader): Promise<ImageDetail | null> {
  const text = (await r.read(0, 8192)).toString('utf8')
  const tag = /<svg\b([^>]*)>/i.exec(text)
  if (tag === null) return null
  const attrs = tag[1] ?? ''
  const attr = (name: string): string | null => {
    const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(attrs)
    return m === null ? null : (m[2] ?? m[3] ?? null)
  }
  const num = (v: string | null): number | null => {
    if (v === null) return null
    const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*(px)?\s*$/i.exec(v)
    return m === null ? null : Number(m[1])
  }
  let width = num(attr('width'))
  let height = num(attr('height'))
  const vb = attr('viewBox')
  if ((width === null || height === null) && vb !== null) {
    const parts = vb.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n))) {
      width ??= parts[2] ?? null
      height ??= parts[3] ?? null
    }
  }
  if (width === null || height === null) return null
  const w = Math.round(width)
  const h = Math.round(height)
  return dims(w, h) ? { width: w, height: h } : null
}
