/**
 * Turns an HTML file into a PDF file for the gateway's `htmlToPdf` (TODO 1523, ARCHITECTURE.md 7.6.11). The part independent of electron: the
 * checks of both paths, the files the document may read, the limits, the queue and the write. The window is `html-pdf-window.ts` (tests pass a fake).
 *
 * - Both paths are judged by `FsAccess.assertAllowed` **before anything touches them** (a stopped volume, a folder macOS asks about).
 * - What the document reads is judged per file on the real path (`HtmlPdfAssets`) and read here through the checked descriptor, so there is no gap
 *   between the judgement and the read, and the window has no way to a file of its own.
 * - The PDF goes to a new file beside the target and is renamed over it. A link at the target is refused, never followed.
 * - One conversion runs at a time, with a deadline; a cancel, the deadline and the quit all abort it, and the window goes with it.
 * The log has paths and counts, never addresses or text.
 */
import { randomUUID } from 'node:crypto'
import { close, constants, fsync, lstatSync, read as readFd, realpathSync, unlinkSync, write as writeFd } from 'node:fs'
import { access as accessPath, chmod, lstat, rename } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { ExclusionRules } from '../../common/exclusions.js'
import { openChecked, resolvePath, type PathAccess, type ResolvedPath } from '../../common/fs-policy.js'
import { log, errorFields } from '../../common/logger.js'
import { openNoFollowSync } from '../../common/os/open-flags.js'
import { pathToUri } from '../../common/uri.js'
import {
  assetContentType,
  assetKindOf,
  blockedUrlOf,
  decodeHtml,
  isHtmlPath,
  isPdfPath,
  isUnderFolder,
  judgeRequest,
  neutralizeHtml,
  type JudgedDocument
} from './html-pdf-policy.js'

const readAsync = promisify(readFd)
const writeAsync = promisify(writeFd)
const fsyncAsync = promisify(fsync)
const closeAsync = promisify(close)

export const HTML_PDF_LIMITS = {
  htmlBytes: 20 * 1024 * 1024,
  assetBytes: 25 * 1024 * 1024,
  assetsTotalBytes: 100 * 1024 * 1024,
  assetCount: 500,
  pdfBytes: 200 * 1024 * 1024,
  /** From the start of the drawing, not of the wait. */
  timeoutMs: 60_000,
  /** Calls waiting behind the running one. */
  waiting: 8
} as const

export type HtmlPdfLimits = { readonly [K in keyof typeof HTML_PDF_LIMITS]: number }

export type HtmlPdfFailure =
  | 'input-not-html'
  | 'input-not-allowed'
  | 'input-not-found'
  | 'input-not-file'
  | 'input-too-large'
  | 'input-not-text'
  | 'output-not-pdf'
  | 'output-not-allowed'
  | 'output-no-folder'
  | 'output-not-file'
  | 'output-link'
  | 'output-not-writable'
  | 'output-too-large'
  | 'busy'
  | 'timeout'
  | 'cancelled'
  | 'draw-failed'
  | 'write-failed'

export class HtmlPdfError extends Error {
  constructor(readonly code: HtmlPdfFailure) {
    super(code)
    this.name = 'HtmlPdfError'
  }
}

/** What `FsAccess` gives here. */
export interface HtmlPdfAccess {
  assertAllowed(uri: string, asDirectory: boolean, access?: PathAccess): string
  readonly exclusionRules: ExclusionRules
}

export interface AssetAnswer {
  readonly body: Uint8Array
  readonly contentType: string
}

/** One document being drawn, as the window sees it. */
export interface HtmlPdfDocument {
  /** The real path of the HTML file: the address the window loads. */
  readonly path: string
  /** The request filter. */
  allows(url: string, resourceType: string): boolean
  /** The answer to a request the filter let through. null = refused. */
  answer(url: string): Promise<AssetAnswer | null>
  /** Notes an address the policy header blocked, from the console message about it. */
  noteConsole(message: string): void
}

export type DrawPdf = (document: HtmlPdfDocument, signal: AbortSignal) => Promise<Uint8Array>

/** How many addresses that were not loaded are named in the answer, and how much of each. */
const NAMED_REFUSALS = 10
const REFUSAL_LENGTH = 200

/** The document and the files it may read (the third step of `html-pdf-policy.ts`). */
export class HtmlPdfAssets implements HtmlPdfDocument {
  private readonly judged: JudgedDocument
  private readonly folder: string
  private documentAsked = false
  private documentServed = false
  private count = 0
  private total = 0
  private readonly refused = new Set<string>()

  constructor(
    private readonly access: HtmlPdfAccess,
    /** The real path of the HTML file, and the folder as the AI named it. */
    readonly path: string,
    namedFolder: string,
    private readonly html: string,
    private readonly limits: HtmlPdfLimits
  ) {
    this.folder = dirname(path)
    this.judged = { path, folders: [this.folder, namedFolder] }
  }

  allows(url: string, resourceType: string): boolean {
    const verdict = judgeRequest(url, resourceType, this.judged)
    if (verdict.kind === 'document') {
      if (this.documentAsked) return false
      this.documentAsked = true
      return true
    }
    if (verdict.kind === 'refused') this.note(url)
    return verdict.kind !== 'refused'
  }

  async answer(url: string): Promise<AssetAnswer | null> {
    if (judgeRequest(url, 'mainFrame', this.judged).kind === 'document') {
      if (!this.documentAsked || this.documentServed) return null
      this.documentServed = true
      return { body: Buffer.from(this.html, 'utf8'), contentType: 'text/html; charset=utf-8' }
    }
    const answer = await this.readAsset(url).catch(() => null)
    if (answer === null) this.note(url)
    return answer
  }

  noteConsole(message: string): void {
    const url = blockedUrlOf(message)
    if (url !== null) this.note(url)
  }

  get notLoaded(): { readonly count: number; readonly named: readonly string[] } {
    return { count: this.refused.size, named: [...this.refused].slice(0, NAMED_REFUSALS) }
  }

  private note(url: string): void {
    // A page cannot grow this without end: the count stops too.
    if (this.refused.size < 1000) this.refused.add(url.length > REFUSAL_LENGTH ? `${url.slice(0, REFUSAL_LENGTH)}…` : url)
  }

  private async readAsset(url: string): Promise<AssetAnswer | null> {
    // The protocol handler does not see the resource type; the extension names the kind, and `judgeRequest` has matched the two already.
    const verdict = (['image', 'stylesheet', 'font'] as const).map((kind) => judgeRequest(url, kind, this.judged)).find((v) => v.kind === 'asset')
    if (verdict === undefined || verdict.kind !== 'asset') return null
    const kind = assetKindOf(verdict.path)
    if (kind === null || this.count >= this.limits.assetCount) return null
    this.count += 1
    // The folder as named may be reached through a link (`/tmp`): from here on only the real one counts.
    const named = this.judged.folders.find((folder) => isUnderFolder(verdict.path, folder)) ?? this.folder
    const path = join(this.folder, verdict.path.slice(named.length))
    this.access.assertAllowed(pathToUri(path), false, 'read')
    const resolved = resolvePath(path, { rules: this.access.exclusionRules, roots: [this.folder] }, false, 'read')
    // A link inside the folder may not turn one kind into another (`logo.png` -> `.env`).
    if (!resolved.exists || resolved.isDirectory || assetKindOf(resolved.canonical) !== kind) return null
    const budget = Math.min(this.limits.assetBytes, this.limits.assetsTotalBytes - this.total)
    const body = await readChecked(resolved, budget)
    if (body === null || this.total + body.byteLength > this.limits.assetsTotalBytes) return null
    this.total += body.byteLength
    const contentType = assetContentType(kind, body)
    return contentType === null ? null : { body, contentType }
  }
}

/** Reads a judged file through the descriptor that was compared with it. null if it is larger than `maxBytes`. */
async function readChecked(resolved: ResolvedPath, maxBytes: number): Promise<Uint8Array | null> {
  const fd = openChecked(resolved, constants.O_RDONLY)
  try {
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const chunk = Buffer.allocUnsafe(1024 * 1024)
      const { bytesRead } = await readAsync(fd, chunk, 0, chunk.byteLength, total)
      if (bytesRead === 0) return Buffer.concat(chunks, total)
      total += bytesRead
      if (total > maxBytes) return null
      chunks.push(chunk.subarray(0, bytesRead))
    }
  } finally {
    await closeAsync(fd)
  }
}

export interface HtmlToPdfRequest {
  /** Absolute paths, not judged yet. */
  readonly htmlPath: string
  readonly pdfPath: string
  readonly signal?: AbortSignal
  /** Asked right before the PDF takes its place: false = the call is no longer wanted, nothing is written. */
  readonly stillWanted?: () => boolean
}

export interface HtmlToPdfResult {
  readonly path: string
  readonly bytes: number
  readonly replaced: boolean
  readonly notLoaded: { readonly count: number; readonly named: readonly string[] }
  /** Kinds of elements taken out of the document. */
  readonly removed: readonly string[]
}

export interface HtmlToPdfDeps {
  readonly access: HtmlPdfAccess
  readonly draw: DrawPdf
  readonly limits?: Partial<HtmlPdfLimits>
}

interface Target {
  readonly canonical: string
  readonly exists: boolean
  /** The mode of the file that is replaced. null = a new file, whose mode is the umask's business. */
  readonly mode: number | null
}

export class HtmlToPdf {
  private readonly limits: HtmlPdfLimits
  private tail: Promise<void> = Promise.resolve()
  private pending = 0
  private readonly quit = new AbortController()

  constructor(private readonly deps: HtmlToPdfDeps) {
    this.limits = { ...HTML_PDF_LIMITS, ...deps.limits }
  }

  /** Throws `HtmlPdfError`. */
  async convert(request: HtmlToPdfRequest): Promise<HtmlToPdfResult> {
    const signal = request.signal === undefined ? this.quit.signal : AbortSignal.any([this.quit.signal, request.signal])
    if (signal.aborted) throw new HtmlPdfError('cancelled')
    this.judgePaths(request)
    if (this.pending > this.limits.waiting) throw new HtmlPdfError('busy')
    this.pending += 1
    const before = this.tail
    let release = (): void => undefined
    this.tail = new Promise<void>((resolve) => (release = resolve))
    const started = Date.now()
    try {
      await before
      const result = await this.run(request, signal)
      log.info('html-pdf.saved', { path: result.path, bytes: result.bytes, notLoaded: result.notLoaded.count, ms: Date.now() - started })
      return result
    } catch (err) {
      const failure = err instanceof HtmlPdfError ? err : new HtmlPdfError('draw-failed')
      log.warn('html-pdf.failed', { path: request.pdfPath, reason: failure.code, ...(err === failure ? {} : errorFields(err)) })
      throw failure
    } finally {
      this.pending -= 1
      release()
    }
  }

  /** Whether a PDF is being made or waits for its turn (the idle restart for an update waits for it, TODO 1416). */
  get busy(): boolean {
    return this.pending > 0
  }

  /** The quit: aborts what runs and what waits, and resolves when nothing is left (no window, no half-written file). */
  async stop(): Promise<void> {
    this.quit.abort()
    await this.tail
  }

  /** By string and by the one gate, before either path is touched. */
  private judgePaths({ htmlPath, pdfPath }: HtmlToPdfRequest): void {
    if (!isHtmlPath(htmlPath)) throw new HtmlPdfError('input-not-html')
    if (!isPdfPath(pdfPath)) throw new HtmlPdfError('output-not-pdf')
    try {
      this.deps.access.assertAllowed(pathToUri(htmlPath), false, 'read')
    } catch {
      throw new HtmlPdfError('input-not-allowed')
    }
    this.judgeOutput(pdfPath)
  }

  private judgeOutput(pdfPath: string): void {
    try {
      this.deps.access.assertAllowed(pathToUri(pdfPath), false, 'write')
    } catch {
      throw new HtmlPdfError('output-not-allowed')
    }
  }

  private async run(request: HtmlToPdfRequest, signal: AbortSignal): Promise<HtmlToPdfResult> {
    if (signal.aborted) throw new HtmlPdfError('cancelled')
    // The wait may have been long: the gate again, then the disk.
    this.judgePaths(request)
    const target = await this.inspectTarget(request.pdfPath)
    const { assets, removed } = await this.readDocument(request.htmlPath)
    const pdf = await this.draw(assets, signal)
    if (pdf.byteLength > this.limits.pdfBytes) throw new HtmlPdfError('output-too-large')
    await this.commit(request, target, pdf, signal)
    return { path: request.pdfPath, bytes: pdf.byteLength, replaced: target.exists, notLoaded: assets.notLoaded, removed }
  }

  private async readDocument(htmlPath: string): Promise<{ readonly assets: HtmlPdfAssets; readonly removed: readonly string[] }> {
    let resolved: ResolvedPath
    try {
      resolved = resolvePath(htmlPath, { rules: this.deps.access.exclusionRules }, false, 'read')
    } catch {
      throw new HtmlPdfError('input-not-allowed')
    }
    if (!resolved.exists) throw new HtmlPdfError('input-not-found')
    if (resolved.isDirectory) throw new HtmlPdfError('input-not-file')
    // `report.html` may be a link to a file that is not HTML.
    if (!isHtmlPath(resolved.canonical)) throw new HtmlPdfError('input-not-html')
    let data: Uint8Array | null
    try {
      data = await readChecked(resolved, this.limits.htmlBytes)
    } catch {
      throw new HtmlPdfError('input-not-file')
    }
    if (data === null) throw new HtmlPdfError('input-too-large')
    const text = decodeHtml(data)
    if (text === null) throw new HtmlPdfError('input-not-text')
    const { html, removed } = neutralizeHtml(text)
    // The folder as named counts only if it is the same folder (`/tmp/x`); behind a link to the file itself it is another one.
    const folder = dirname(resolved.canonical)
    const named = realpathSync.native(dirname(htmlPath)) === folder ? dirname(htmlPath) : folder
    return { assets: new HtmlPdfAssets(this.deps.access, resolved.canonical, named, html, this.limits), removed }
  }

  /** The drawing with its deadline. Settles on the abort even if the window never answers. */
  private async draw(assets: HtmlPdfAssets, signal: AbortSignal): Promise<Uint8Array> {
    // An abort during the reads: its event is over, so the race below would not see it.
    if (signal.aborted) throw new HtmlPdfError('cancelled')
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), this.limits.timeoutMs)
    const either = AbortSignal.any([signal, deadline.signal])
    let onAbort = (): void => undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new HtmlPdfError(signal.aborted ? 'cancelled' : 'timeout'))
      either.addEventListener('abort', onAbort, { once: true })
    })
    const drawing = this.deps.draw(assets, either)
    // The loser of the race may still reject later.
    drawing.catch(() => undefined)
    aborted.catch(() => undefined)
    try {
      return await Promise.race([drawing, aborted])
    } finally {
      clearTimeout(timer)
      either.removeEventListener('abort', onAbort)
    }
  }

  /** Whether the PDF can be put there. A missing folder is not made. */
  private async inspectTarget(pdfPath: string): Promise<Target> {
    let resolved: ResolvedPath
    try {
      if ((await lstat(pdfPath).catch(() => null))?.isSymbolicLink() === true) throw new HtmlPdfError('output-link')
      resolved = resolvePath(pdfPath, { rules: this.deps.access.exclusionRules }, false, 'write')
    } catch (err) {
      throw err instanceof HtmlPdfError ? err : new HtmlPdfError('output-not-allowed')
    }
    const parent = dirname(resolved.canonical)
    if ((await lstat(parent).catch(() => null))?.isDirectory() !== true) throw new HtmlPdfError('output-no-folder')
    if (!resolved.exists) {
      if (!(await writable(parent))) throw new HtmlPdfError('output-not-writable')
      return { canonical: resolved.canonical, exists: false, mode: null }
    }
    const stats = await lstat(resolved.canonical)
    if (stats.isSymbolicLink()) throw new HtmlPdfError('output-link')
    if (!stats.isFile()) throw new HtmlPdfError('output-not-file')
    // A rename would replace a read-only file without asking; an ordinary write would not.
    if (!(await writable(resolved.canonical)) || !(await writable(parent))) throw new HtmlPdfError('output-not-writable')
    return { canonical: resolved.canonical, exists: true, mode: stats.mode & 0o777 }
  }

  /** A new file beside the target, then a rename. Everything about the target is judged again: the drawing took time. */
  private async commit(request: HtmlToPdfRequest, first: Target, pdf: Uint8Array, signal: AbortSignal): Promise<void> {
    this.judgeOutput(request.pdfPath)
    const target = await this.inspectTarget(request.pdfPath)
    if (target.canonical !== first.canonical) throw new HtmlPdfError('output-not-allowed')
    const parent = dirname(target.canonical)
    const temp = join(parent, `.${randomUUID()}.pdf.tmp`)
    let made = false
    try {
      const folder = lstatSync(parent, { bigint: true })
      const fd = openNoFollowSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, { mode: target.mode === null ? 0o666 : 0o600 })
      made = true
      try {
        let written = 0
        while (written < pdf.byteLength) {
          const { bytesWritten } = await writeAsync(fd, pdf, written, pdf.byteLength - written, written)
          if (bytesWritten <= 0) throw new Error('short write')
          written += bytesWritten
        }
        await fsyncAsync(fd)
      } finally {
        await closeAsync(fd)
      }
      if (target.mode !== null) await chmod(temp, target.mode)
      const now = lstatSync(parent, { bigint: true })
      if (now.dev !== folder.dev || now.ino !== folder.ino || realpathSync.native(parent) !== parent) throw new HtmlPdfError('output-not-allowed')
      if ((await this.inspectTarget(request.pdfPath)).canonical !== target.canonical) throw new HtmlPdfError('output-not-allowed')
      if (signal.aborted || request.stillWanted?.() === false) throw new HtmlPdfError('cancelled')
      await rename(temp, target.canonical)
      made = false
    } catch (err) {
      if (err instanceof HtmlPdfError) throw err
      log.warn('html-pdf.write-failed', { path: request.pdfPath, ...errorFields(err) })
      throw new HtmlPdfError('write-failed')
    } finally {
      if (made) {
        try {
          unlinkSync(temp)
        } catch (err) {
          log.warn('html-pdf.temp-cleanup-failed', { path: basename(temp), ...errorFields(err) })
        }
      }
    }
  }
}

async function writable(path: string): Promise<boolean> {
  return accessPath(path, constants.W_OK).then(
    () => true,
    () => false
  )
}
