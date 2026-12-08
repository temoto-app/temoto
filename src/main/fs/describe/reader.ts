/**
 * Ranged reading for the header parsers (TODO 1393, ARCHITECTURE 5.3.1). A parser never sees a file handle: it gets a
 * `RangeReader`, and the budget wrapper bounds **how much** and **how many times** it can read, whatever the file claims
 * about its own sizes (a lying length field must not make us read the whole file).
 */
import type { FileHandle } from 'node:fs/promises'

export interface RangeReader {
  readonly size: number
  /** Reads up to `length` bytes at `offset`. Shorter (or empty) at the end of the file. */
  read(offset: number, length: number): Promise<Buffer>
}

/** Total bytes one file may cost. The head of a video's `moov` is the biggest legitimate read. */
export const MAX_TOTAL_BYTES = 12 * 1024 * 1024
/** One read. */
export const MAX_SINGLE_READ = 8 * 1024 * 1024
/** Number of reads. A box / chunk walk hops with small reads. */
export const MAX_READS = 96

export class BudgetError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'BudgetError'
  }
}

export function withBudget(inner: RangeReader, limits: { totalBytes?: number; reads?: number; single?: number } = {}): RangeReader {
  let bytes = 0
  let reads = 0
  const totalLimit = limits.totalBytes ?? MAX_TOTAL_BYTES
  const readLimit = limits.reads ?? MAX_READS
  const singleLimit = limits.single ?? MAX_SINGLE_READ
  return {
    size: inner.size,
    async read(offset, length) {
      if (!Number.isFinite(offset) || !Number.isFinite(length) || offset < 0 || length < 0) throw new BudgetError('bad-range')
      if (offset >= inner.size || length === 0) return Buffer.alloc(0)
      const want = Math.min(length, inner.size - offset)
      if (want > singleLimit) throw new BudgetError('single-read')
      reads += 1
      bytes += want
      if (reads > readLimit) throw new BudgetError('reads')
      if (bytes > totalLimit) throw new BudgetError('bytes')
      return inner.read(offset, want)
    }
  }
}

/** An in-memory reader (tests and the spike). */
export function bufferReader(buf: Buffer): RangeReader {
  return {
    size: buf.length,
    read: (offset, length) => Promise.resolve(buf.subarray(Math.min(offset, buf.length), Math.min(offset + length, buf.length)))
  }
}

/** A reader over an open handle (the caller owns closing it). `size` comes from the `fstat` of the same handle. */
export function handleReader(handle: FileHandle, size: number): RangeReader {
  return {
    size,
    async read(offset, length) {
      const buf = Buffer.alloc(length)
      let filled = 0
      while (filled < length) {
        const { bytesRead } = await handle.read(buf, filled, length - filled, offset + filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      return filled === length ? buf : buf.subarray(0, filled)
    }
  }
}
