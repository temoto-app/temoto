/**
 * The real window of the gateway's `htmlToPdf` (TODO 1523, ARCHITECTURE.md 7.6.11). electron is read when called, so tests can import the caller.
 *
 * The confinement is `confined-window.ts` (shared with the conversation export). On top of it the session's `file:` scheme is answered by main:
 * the window cannot open a file at all, it only gets what `HtmlPdfDocument.answer` read and judged. The paper, the margins and the direction are the
 * document's own (`@page`); without them it is A4, upright.
 */
import { pathToFileURL } from 'node:url'
import type { Session } from 'electron'
import { confineSession, createConfinedWindow } from './confined-window.js'
import { ANSWER_HEADERS } from './html-pdf-policy.js'
import type { DrawPdf, HtmlPdfDocument } from './html-to-pdf.js'

/** Not `persist:`: nothing is kept. */
const PARTITION = 'aios-html-pdf'

/** The one document being drawn (`HtmlToPdf` runs one at a time) and its window. No window, no request passes. */
let current: { readonly document: HtmlPdfDocument; readonly contentsId: number } | null = null
let confined: Session | null = null

function refusal(): Response {
  return new Response(null, { status: 403, headers: ANSWER_HEADERS })
}

function confinedSession(session: Session): Session {
  if (confined === session) return session
  confineSession(session, (details) => current !== null && details.webContentsId === current.contentsId && current.document.allows(details.url, details.resourceType))
  session.protocol.handle('file', async (request) => {
    const answer = request.method === 'GET' ? ((await current?.document.answer(request.url)) ?? null) : null
    if (answer === null) return refusal()
    return new Response(Buffer.from(answer.body), { headers: { ...ANSWER_HEADERS, 'content-type': answer.contentType } })
  })
  confined = session
  return session
}

export const drawPdfInWindow: DrawPdf = async (document, signal) => {
  const { BrowserWindow, session } = await import('electron')
  if (signal.aborted) throw new Error('aborted')
  const window = createConfinedWindow(BrowserWindow, confinedSession(session.fromPartition(PARTITION)))
  const contents = window.webContents
  const mine = { document, contentsId: contents.id }
  current = mine
  const close = (): void => {
    if (current === mine) current = null
    if (window.isDestroyed()) return
    // An endless layout does not listen to a close: end its process first.
    if (signal.aborted) contents.forcefullyCrashRenderer()
    window.destroy()
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    contents.on('console-message', (event) => document.noteConsole(event.message))
    const gone = new Promise<never>((_resolve, reject) => {
      contents.once('render-process-gone', (_event, details) => reject(new Error(`renderer gone: ${details.reason}`)))
    })
    const drawn = window
      .loadURL(pathToFileURL(document.path).href)
      .then(() => contents.printToPDF({ pageSize: 'A4', preferCSSPageSize: true, printBackground: true }))
    drawn.catch(() => undefined)
    return await Promise.race([drawn, gone])
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}
