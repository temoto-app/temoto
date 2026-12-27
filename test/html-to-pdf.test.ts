/**
 * `htmlToPdf` without electron (TODO 1523, ARCHITECTURE.md 7.6.11): both paths, the files the document may read, the limits, the queue, the write.
 * The window is a fake that asks for resources the way the real one does (`allows`, then `answer`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FsAccess } from '../src/main/fs/access.js'
import { HtmlPdfError, HtmlToPdf, type DrawPdf, type HtmlPdfDocument, type HtmlToPdfDeps } from '../src/main/export/html-to-pdf.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PDF = Buffer.from('%PDF-1.4 fake')

let root: string
let folder: string
let html: string
let pdf: string
let access: FsAccess

beforeEach(() => {
  root = realpathSync(makeTestDir('html-to-pdf'))
  folder = join(root, 'doc')
  mkdirSync(folder)
  html = join(folder, 'report.html')
  pdf = join(folder, 'report.pdf')
  writeFileSync(html, '<h1>BODY-TEXT</h1>')
  access = new FsAccess(root, [root])
})
afterEach(() => {
  vi.restoreAllMocks()
  removeTestDir(root)
})

const drawn: DrawPdf = async () => PDF
const make = (draw: DrawPdf = drawn, limits: HtmlToPdfDeps['limits'] = {}): HtmlToPdf => new HtmlToPdf({ access, draw, limits })
const failure = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => 'made',
    (err: unknown) => (err instanceof HtmlPdfError ? err.code : `other: ${String(err)}`)
  )
const url = (path: string): string => pathToFileURL(path).href
const load = async (doc: HtmlPdfDocument, address: string, type = 'image'): Promise<string | null> =>
  doc.allows(address, type) ? ((await doc.answer(address))?.contentType ?? null) : null
/** Loads the given addresses inside one conversion. */
async function loads(addresses: readonly (readonly [string, string])[], input = html, limits: HtmlToPdfDeps['limits'] = {}): Promise<(string | null)[]> {
  const got: (string | null)[] = []
  await make(async (doc) => {
    for (const [address, type] of addresses) got.push(await load(doc, address, type))
    return PDF
  }, limits).convert({ htmlPath: input, pdfPath: pdf })
  return got
}
const leftovers = (): string[] => readdirSync(folder).filter((name) => name.endsWith('.tmp'))

describe('writing the PDF', () => {
  it('makes a new file and says it replaced nothing', async () => {
    const made = await make().convert({ htmlPath: html, pdfPath: pdf })
    expect(made).toMatchObject({ path: pdf, bytes: PDF.byteLength, replaced: false, notLoaded: { count: 0, named: [] }, removed: [] })
    expect(readFileSync(pdf)).toEqual(PDF)
    expect(leftovers()).toEqual([])
  })

  it('replaces an existing file by a rename, keeping its mode and leaving a hard link to the old one alone', async () => {
    writeFileSync(pdf, 'old')
    chmodSync(pdf, 0o600)
    linkSync(pdf, join(root, 'other-name'))
    expect((await make().convert({ htmlPath: html, pdfPath: pdf })).replaced).toBe(true)
    expect(readFileSync(pdf)).toEqual(PDF)
    expect(statSync(pdf).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(root, 'other-name'), 'utf8')).toBe('old')
  })

  it('leaves the mode of a new file to the umask', async () => {
    const before = process.umask(0o077)
    try {
      await make().convert({ htmlPath: html, pdfPath: pdf })
      expect(statSync(pdf).mode & 0o777).toBe(0o600)
      process.umask(0o002)
      await make().convert({ htmlPath: html, pdfPath: join(folder, 'b.pdf') })
      expect(statSync(join(folder, 'b.pdf')).mode & 0o777).toBe(0o664)
    } finally {
      process.umask(before)
    }
  })

  it('refuses a link at the output, alive or dangling, and touches nothing behind it', async () => {
    const secret = join(root, 'real.pdf')
    writeFileSync(secret, 'keep')
    symlinkSync(secret, pdf)
    expect(await failure(make().convert({ htmlPath: html, pdfPath: pdf }))).toBe('output-link')
    expect(readFileSync(secret, 'utf8')).toBe('keep')
    const dangling = join(folder, 'dangling.pdf')
    symlinkSync(join(root, 'nowhere.pdf'), dangling)
    expect(await failure(make().convert({ htmlPath: html, pdfPath: dangling }))).toBe('output-not-allowed')
    expect(existsSync(join(root, 'nowhere.pdf'))).toBe(false)
  })

  it('refuses a link put at the output while the page was being drawn', async () => {
    const secret = join(root, 'real.pdf')
    writeFileSync(secret, 'keep')
    const run = make(async () => {
      symlinkSync(secret, pdf)
      return PDF
    }).convert({ htmlPath: html, pdfPath: pdf })
    expect(await failure(run)).toBe('output-link')
    expect(lstatSync(pdf).isSymbolicLink()).toBe(true)
    expect(readFileSync(secret, 'utf8')).toBe('keep')
    expect(leftovers()).toEqual([])
  })

  it('refuses when the folder became a link to another one while the page was being drawn', async () => {
    const out = join(root, 'out')
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(out)
    mkdirSync(elsewhere)
    const run = make(async () => {
      renameSync(out, join(root, 'moved'))
      symlinkSync(elsewhere, out)
      return PDF
    }).convert({ htmlPath: html, pdfPath: join(out, 'a.pdf') })
    expect(await failure(run)).toBe('output-not-allowed')
    expect(readdirSync(elsewhere)).toEqual([])
  })

  it('gives a reason for a missing folder, a folder at the output, a read-only folder and a read-only file', async () => {
    expect(await failure(make().convert({ htmlPath: html, pdfPath: join(root, 'none', 'a.pdf') }))).toBe('output-no-folder')
    expect(existsSync(join(root, 'none'))).toBe(false)
    mkdirSync(join(root, 'dir.pdf'))
    expect(await failure(make().convert({ htmlPath: html, pdfPath: join(root, 'dir.pdf') }))).toBe('output-not-file')
    const locked = join(root, 'locked')
    mkdirSync(locked, { mode: 0o555 })
    expect(await failure(make().convert({ htmlPath: html, pdfPath: join(locked, 'a.pdf') }))).toBe('output-not-writable')
    writeFileSync(pdf, 'old')
    chmodSync(pdf, 0o444)
    expect(await failure(make().convert({ htmlPath: html, pdfPath: pdf }))).toBe('output-not-writable')
    expect(readFileSync(pdf, 'utf8')).toBe('old')
  })
})

describe('the input', () => {
  it('gives a reason for each unusable input', async () => {
    const convert = (htmlPath: string, limits = {}): Promise<string> => failure(make(drawn, limits).convert({ htmlPath, pdfPath: pdf }))
    expect(await convert(join(folder, 'a.md'))).toBe('input-not-html')
    expect(await convert(join(folder, 'none.html'))).toBe('input-not-found')
    mkdirSync(join(folder, 'dir.html'))
    expect(await convert(join(folder, 'dir.html'))).toBe('input-not-file')
    writeFileSync(join(folder, 'bin.html'), Buffer.from([0, 1, 2]))
    expect(await convert(join(folder, 'bin.html'))).toBe('input-not-text')
    expect(await convert(html, { htmlBytes: 4 })).toBe('input-too-large')
    expect(existsSync(pdf)).toBe(false)
  })

  it('refuses a link whose real file is not HTML', async () => {
    writeFileSync(join(folder, 'notes.txt'), 'x')
    symlinkSync(join(folder, 'notes.txt'), join(folder, 'link.html'))
    expect(await failure(make().convert({ htmlPath: join(folder, 'link.html'), pdfPath: pdf }))).toBe('input-not-html')
  })

  it('refuses excluded places before anything is touched, for the input and the output', async () => {
    const touched: string[] = []
    const gate = {
      exclusionRules: access.exclusionRules,
      assertAllowed: (uri: string, dir: boolean, how?: 'read' | 'write'): string => {
        touched.push(`${how}:${uri}`)
        return access.assertAllowed(uri, dir, how)
      }
    }
    const draw = vi.fn(drawn)
    const service = new HtmlToPdf({ access: gate as never, draw })
    // Neither exists: a reason that depended on the disk would be "not found" / "no folder".
    expect(await failure(service.convert({ htmlPath: join(root, '.ssh', 'a.html'), pdfPath: pdf }))).toBe('input-not-allowed')
    expect(await failure(service.convert({ htmlPath: html, pdfPath: join(root, '.ssh', 'a.pdf') }))).toBe('output-not-allowed')
    expect(await failure(service.convert({ htmlPath: html, pdfPath: join(root, 'a.txt') }))).toBe('output-not-pdf')
    expect(touched).toHaveLength(3)
    expect(draw).not.toHaveBeenCalled()
  })

  it('refuses an output whose folder leads to an excluded place through a link', async () => {
    mkdirSync(join(root, '.ssh'))
    symlinkSync(join(root, '.ssh'), join(root, 'keys'))
    expect(await failure(make().convert({ htmlPath: html, pdfPath: join(root, 'keys', 'a.pdf') }))).toBe('output-not-allowed')
    expect(readdirSync(join(root, '.ssh'))).toEqual([])
  })
})

describe('what the document may read', () => {
  it('serves itself once, as UTF-8, with the links to other places taken out', async () => {
    writeFileSync(html, '<link rel=dns-prefetch href=//s.example><p>x</p>')
    const got: unknown[] = []
    const made = await make(async (doc) => {
      expect(doc.allows(url(html), 'mainFrame')).toBe(true)
      const answer = await doc.answer(url(html))
      got.push(answer?.contentType, Buffer.from(answer?.body ?? []).toString())
      // A reload (meta refresh to itself) gets nothing.
      got.push(doc.allows(url(html), 'mainFrame'), await doc.answer(url(html)))
      return PDF
    }).convert({ htmlPath: html, pdfPath: pdf })
    expect(got).toEqual(['text/html; charset=utf-8', '<meta rel=dns-prefetch href=//s.example><p>x</p>', false, null])
    expect(made.removed).toEqual(['link'])
  })

  it('reads images and stylesheets under the folder, below it too', async () => {
    mkdirSync(join(folder, '図 #1'))
    writeFileSync(join(folder, '図 #1', 'a.png'), PNG)
    writeFileSync(join(folder, 'a.css'), 'a{}')
    expect(await loads([[url(join(folder, '図 #1', 'a.png')), 'image'], [url(join(folder, 'a.css')), 'stylesheet']])).toEqual(['image/png', 'text/css'])
  })

  it('reads nothing outside the folder: a plain path, dot segments, a link to a file, a link to a folder', async () => {
    writeFileSync(join(root, 'out.png'), PNG)
    symlinkSync(join(root, 'out.png'), join(folder, 'link.png'))
    symlinkSync(root, join(folder, 'up'))
    expect(
      await loads([
        [url(join(root, 'out.png')), 'image'],
        [`${url(folder)}/../out.png`, 'image'],
        [`${url(folder)}/%2e%2e/out.png`, 'image'],
        [url(join(folder, 'link.png')), 'image'],
        [`${url(folder)}/up/out.png`, 'image']
      ])
    ).toEqual([null, null, null, null, null])
  })

  it('serves no secret under an allowed name: a link to .env inside the folder, a renamed text file', async () => {
    writeFileSync(join(folder, '.env'), 'TOKEN=1')
    symlinkSync(join(folder, '.env'), join(folder, 'env.png'))
    symlinkSync(join(folder, '.env'), join(folder, 'env.css'))
    writeFileSync(join(folder, 'text.png'), 'TOKEN=1')
    expect(
      await loads([
        [url(join(folder, 'env.png')), 'image'],
        [url(join(folder, 'env.css')), 'stylesheet'],
        [url(join(folder, 'text.png')), 'image']
      ])
    ).toEqual([null, null, null])
  })

  it('applies the exclusions under the folder too, by name and through a link', async () => {
    mkdirSync(join(root, '.ssh'))
    writeFileSync(join(root, '.ssh', 'a.png'), PNG)
    symlinkSync(join(root, '.ssh'), join(root, 'keys'))
    writeFileSync(join(root, 'top.html'), '<p>x</p>')
    writeFileSync(join(root, 'ok.png'), PNG)
    expect(
      await loads(
        [
          [url(join(root, '.ssh', 'a.png')), 'image'],
          [url(join(root, 'keys', 'a.png')), 'image'],
          [url(join(root, 'ok.png')), 'image']
        ],
        join(root, 'top.html')
      )
    ).toEqual([null, null, 'image/png'])
  })

  it('works through a folder that is itself a link, and only that folder counts', async () => {
    writeFileSync(join(folder, 'a.png'), PNG)
    symlinkSync(folder, join(root, 'alias'))
    const alias = join(root, 'alias')
    expect(await loads([[url(join(alias, 'a.png')), 'image'], [url(join(folder, 'a.png')), 'image']], join(alias, 'report.html'))).toEqual(['image/png', 'image/png'])
    // The HTML itself is a link: the folder of the link is not the folder of the document.
    const other = join(root, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'b.png'), PNG)
    symlinkSync(html, join(other, 'report.html'))
    expect(await loads([[url(join(other, 'b.png')), 'image'], [url(join(folder, 'a.png')), 'image']], join(other, 'report.html'))).toEqual([null, 'image/png'])
  })

  it('stops at the size of one file, the size of all and the number of files', async () => {
    for (const name of ['a.png', 'b.png']) writeFileSync(join(folder, name), PNG)
    const both = [[url(join(folder, 'a.png')), 'image'], [url(join(folder, 'b.png')), 'image']] as const
    expect(await loads(both, html, { assetBytes: PNG.byteLength - 1 })).toEqual([null, null])
    expect(await loads(both, html, { assetsTotalBytes: PNG.byteLength + 1 })).toEqual(['image/png', null])
    expect(await loads(both, html, { assetCount: 1 })).toEqual(['image/png', null])
  })

  it('names what was not loaded, a limited number of them, and cuts long addresses', async () => {
    const made = await make(async (doc) => {
      for (let i = 0; i < 12; i += 1) doc.allows(`http://x.example/${i}.png`, 'image')
      doc.noteConsole("Loading the image 'http://y.example/a.png' violates the following directive")
      doc.noteConsole('hello')
      return PDF
    }).convert({ htmlPath: html, pdfPath: pdf })
    expect(made.notLoaded.count).toBe(13)
    expect(made.notLoaded.named).toHaveLength(10)
    const long = await make(async (doc) => {
      doc.allows(`http://x.example/${'a'.repeat(5000)}`, 'image')
      return PDF
    }).convert({ htmlPath: html, pdfPath: pdf })
    expect(long.notLoaded.named[0]?.length).toBeLessThanOrEqual(201)
  })
})

describe('limits, cancel and quit', () => {
  /** Never answers, like a stuck window; records its signal. */
  const stuck = (signals: AbortSignal[]): DrawPdf => (_doc, signal) => {
    signals.push(signal)
    return new Promise(() => undefined)
  }

  it('gives up at the deadline and tells the window', async () => {
    const signals: AbortSignal[] = []
    expect(await failure(make(stuck(signals), { timeoutMs: 20 }).convert({ htmlPath: html, pdfPath: pdf }))).toBe('timeout')
    expect(signals[0]?.aborted).toBe(true)
    expect(existsSync(pdf)).toBe(false)
  })

  it('refuses a PDF over the limit', async () => {
    expect(await failure(make(drawn, { pdfBytes: 3 }).convert({ htmlPath: html, pdfPath: pdf }))).toBe('output-too-large')
    expect(existsSync(pdf)).toBe(false)
  })

  it('draws one at a time and refuses more than it lets wait', async () => {
    let running = 0
    let most = 0
    const service = make(async () => {
      running += 1
      most = Math.max(most, running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running -= 1
      return PDF
    }, { waiting: 2 })
    const runs = [0, 1, 2, 3].map((i) => failure(service.convert({ htmlPath: html, pdfPath: join(folder, `${i}.pdf`) })))
    expect(service.busy).toBe(true)
    expect(await Promise.all(runs)).toEqual(['made', 'made', 'made', 'busy'])
    expect(service.busy).toBe(false)
    expect(most).toBe(1)
  })

  it('stops on a cancel and goes on with the next call', async () => {
    const signals: AbortSignal[] = []
    const cancel = new AbortController()
    let first = true
    const service = make((doc, signal) => {
      if (!first) return drawn(doc, signal)
      first = false
      setTimeout(() => cancel.abort(), 5)
      return stuck(signals)(doc, signal)
    })
    const one = failure(service.convert({ htmlPath: html, pdfPath: pdf, signal: cancel.signal }))
    const two = failure(service.convert({ htmlPath: html, pdfPath: join(folder, 'b.pdf') }))
    expect(await Promise.all([one, two])).toEqual(['cancelled', 'made'])
    expect(signals[0]?.aborted).toBe(true)
    expect(existsSync(pdf)).toBe(false)
  })

  it('writes nothing when the call is no longer wanted at the end', async () => {
    expect(await failure(make().convert({ htmlPath: html, pdfPath: pdf, stillWanted: () => false }))).toBe('cancelled')
    expect(existsSync(pdf)).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('the quit aborts what runs and what waits, resolves after them, and nothing starts afterwards', async () => {
    const signals: AbortSignal[] = []
    const service = make(stuck(signals))
    const runs = [failure(service.convert({ htmlPath: html, pdfPath: pdf })), failure(service.convert({ htmlPath: html, pdfPath: pdf }))]
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    await service.stop()
    expect(await Promise.all(runs)).toEqual(['cancelled', 'cancelled'])
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(true)
    expect(await failure(service.convert({ htmlPath: html, pdfPath: pdf }))).toBe('cancelled')
    expect(readdirSync(folder)).toEqual(['report.html'])
  })

  it('a window that fails is a reason, not an exception of its own', async () => {
    const broken: DrawPdf = async () => {
      throw new Error('window gone')
    }
    expect(await failure(make(broken).convert({ htmlPath: html, pdfPath: pdf }))).toBe('draw-failed')
  })
})

describe('the log', () => {
  it('has the path and counts, never the text or the addresses', async () => {
    const lines: string[] = []
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk) => {
        lines.push(String(chunk))
        return true
      })
    }
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.join(' ')))
    await make(async (doc) => {
      doc.allows('http://x.example/?q=SECRET', 'image')
      return PDF
    }).convert({ htmlPath: html, pdfPath: pdf })
    const text = lines.join('\n')
    expect(text).toContain('html-pdf.saved')
    expect(text).toContain(pdf)
    expect(text).not.toMatch(/SECRET|x\.example|BODY-TEXT/)
  })
})
