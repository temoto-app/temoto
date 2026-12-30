/**
 * One message from the Gmail API `messages.get?format=full` -> a document to put in the index (TODO 952 stage 2).
 *
 * **This code does not run in main** (constraint 8). It takes strings and returns strings, with no I/O.
 * main keeps exactly one canonical copy of the body in `plugin_documents` (the encrypted DB) (constraints 9 / 11). This code decides which string becomes the canonical copy.
 *
 * Shape of the document (the stage 3 viewer is assumed to read it too):
 *   source   = `aios.gmail` (TODO 920: only the namespace of its own id)
 *   sourceId = message id
 *   uri      = `gmail://<threadId>/<messageId>`
 *   title    = subject (`(no subject)` if none)
 *   body     = a few header lines (Subject / From / To / Cc / Date / Labels / Attachments) + a blank line + the body text
 *   updatedAt = `internalDate` (the time it was received)
 * Between alternatives the body prefers text/plain; where it is missing or blank, text/html is converted to text. Different parts are joined in order
 * (an HTML copy of a text/plain part beside it is dropped). Attachments are not stored (only their names go in the headers).
 */
import type { PluginDocumentInput } from '@shared/plugin.js'

export const GMAIL_SOURCE = 'aios.gmail'
/** Upper limit of the body text (characters). Keeps a long notification mail from making the index and tokenization heavy. */
export const MAX_TEXT_CHARS = 60_000
/** How much of one HTML part is converted (characters; the rest is dropped). Far above ordinary mail, so that markup-heavy newsletters keep their text. */
export const MAX_HTML_CHARS = 2_000_000
/** Labels that are not ingested (the canonical copy of drafts is aios, 1027; spam and trash are dropped from the index). */
export const SKIPPED_LABELS: readonly string[] = ['DRAFT', 'SPAM', 'TRASH']

export interface GmailHeader {
  readonly name?: string
  readonly value?: string
}

export interface GmailPart {
  readonly partId?: string
  readonly mimeType?: string
  readonly filename?: string
  readonly headers?: readonly GmailHeader[]
  readonly body?: { readonly size?: number; readonly data?: string; readonly attachmentId?: string }
  readonly parts?: readonly GmailPart[]
}

export interface GmailMessage {
  readonly id?: string
  readonly threadId?: string
  readonly labelIds?: readonly string[]
  readonly snippet?: string
  readonly internalDate?: string
  readonly payload?: GmailPart
}

export function messageUri(threadId: string, messageId: string): string {
  return `gmail://${encodeURIComponent(threadId)}/${encodeURIComponent(messageId)}`
}

/** Whether a label that is not ingested is present. */
export function isSkipped(labelIds: readonly string[] | undefined): boolean {
  return (labelIds ?? []).some((label) => SKIPPED_LABELS.includes(label))
}

function headerOf(headers: readonly GmailHeader[] | undefined, name: string): string {
  const lower = name.toLowerCase()
  const hit = (headers ?? []).find((header) => header.name?.toLowerCase() === lower)
  return (hit?.value ?? '').replace(/\s+/g, ' ').trim()
}

/** base64url -> bytes. Empty if broken. */
export function decodeBase64Url(data: string): Uint8Array {
  try {
    const base64 = data.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return new Uint8Array(0)
  }
}

function charsetOf(part: GmailPart): string {
  const contentType = headerOf(part.headers, 'content-type')
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)
  return match?.[1]?.toLowerCase() ?? 'utf-8'
}

/** Read a part's body according to its charset. An unknown charset is read as UTF-8. */
export function decodePart(part: GmailPart): string {
  const data = part.body?.data
  if (data === undefined || data === '') return ''
  const bytes = decodeBase64Url(data)
  let decoder: TextDecoder
  try {
    decoder = new TextDecoder(charsetOf(part))
  } catch {
    decoder = new TextDecoder('utf-8')
  }
  return decoder.decode(bytes)
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  yen: '¥'
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[name.toLowerCase()] ?? whole
  })
}

/**
 * Replace each span that starts at a match of `opener` and ends at the next `>`, leftmost first, scanning the input once.
 * (`/<[^>]+>/g` reads to the end from every unclosed `<`, which takes quadratic time.) `bare` allows the `>` right after the opener.
 */
function replaceToClose(text: string, opener: RegExp, replacement: string, bare: boolean): string {
  const out: string[] = []
  let copied = 0
  opener.lastIndex = 0
  for (let match = opener.exec(text); match !== null; match = opener.exec(text)) {
    const after = match.index + match[0].length
    const close = text.indexOf('>', after)
    // No `>` from here on: no later opener can be closed either.
    if (close === -1) break
    if (!bare && close === after) continue
    out.push(text.slice(copied, match.index), replacement)
    copied = close + 1
    opener.lastIndex = copied
  }
  out.push(text.slice(copied))
  return out.join('')
}

function removeComments(text: string): string {
  const out: string[] = []
  let copied = 0
  for (let start = text.indexOf('<!--'); start !== -1; start = text.indexOf('<!--', copied)) {
    const end = text.indexOf('-->', start + 4)
    if (end === -1) break
    out.push(text.slice(copied, start), ' ')
    copied = end + 3
  }
  out.push(text.slice(copied))
  return out.join('')
}

/** Remove head / style / script / title with their contents. A name with no closer ahead is not searched for again. */
function removeBlocks(text: string): string {
  const opener = /<(head|style|script|title)\b/gi
  const unclosed = new Set<string>()
  const out: string[] = []
  let copied = 0
  for (let match = opener.exec(text); match !== null; match = opener.exec(text)) {
    const name = (match[1] ?? '').toLowerCase()
    if (unclosed.has(name)) continue
    const closer = new RegExp(`</${name}\\s*>`, 'gi')
    closer.lastIndex = match.index + match[0].length
    if (closer.exec(text) === null) {
      unclosed.add(name)
      continue
    }
    out.push(text.slice(copied, match.index), ' ')
    copied = closer.lastIndex
    opener.lastIndex = copied
  }
  out.push(text.slice(copied))
  return out.join('')
}

/** Comments and tags out, line breaks in. Every step takes time proportional to the input. */
export function stripMarkup(html: string): string {
  const lines = removeBlocks(removeComments(html)).replace(/<br\s*\/?>/gi, '\n')
  const items = replaceToClose(lines, /<li\b/gi, '\n- ', true).replace(
    /<\/(p|div|tr|li|h[1-6]|blockquote|table|ul|ol|section|article|header|footer)\s*>/gi,
    '\n'
  )
  return replaceToClose(items, /</g, ' ', false)
}

/** Convert an HTML mail to text (for the index and snippets; for display, the stage 3 viewer handles the HTML canonical copy separately). */
export function htmlToText(html: string): string {
  return normalizeText(decodeEntities(stripMarkup(html.slice(0, MAX_HTML_CHARS))))
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function isAttachment(part: GmailPart): boolean {
  return (part.filename ?? '') !== '' || part.body?.attachmentId !== undefined
}

/** Length of the pieces of HTML text looked up in the plain text (letters and digits). */
const COPY_CHUNK = 8
/** The share of those pieces the plain text must have for the HTML to count as its copy. */
const COPY_SHARE = 0.9

/** What two renderings of the same text share: letters and digits, without addresses, spacing, bullets or emphasis marks. */
function comparable(text: string, limit: number): string {
  return text
    .slice(0, limit)
    .replace(/https?:\/\/[!-~]*/gi, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * How much text one message may spend on looking for copies (characters, both sides counted). A mail is somebody else's input: without
 * this, many small HTML parts or deep nesting would each walk the plain text again. Past it the pieces are kept uncompared.
 */
const COPY_BUDGET_CHARS = MAX_TEXT_CHARS * 16

/** What is left of `COPY_BUDGET_CHARS` for the message being read. */
interface CopyBudget {
  left: number
}

/** Every `COPY_CHUNK` long piece of `plain`, so that each HTML piece is looked up in time proportional to its own length. */
function piecesOf(plain: string): Set<string> {
  const pieces = new Set<string>()
  for (let at = 0; at + COPY_CHUNK <= plain.length; at += 1) pieces.add(plain.slice(at, at + COPY_CHUNK))
  return pieces
}

/**
 * Whether (nearly) all of `html` is already in `plain`, both `comparable`. One direction only: an excerpt or a footer in text/plain
 * does not cover the HTML beside it.
 */
function isCoveredBy(html: string, plain: string, pieces: Set<string>, budget: CopyBudget): boolean {
  if (html.length === 0) return false
  if (html.length <= COPY_CHUNK) {
    // The one lookup that walks the plain text: charge it.
    budget.left -= plain.length
    return plain.includes(html)
  }
  let total = 0
  let found = 0
  const seen = new Set<string>()
  for (let at = 0; at < html.length; at += COPY_CHUNK) {
    const piece = html.slice(Math.min(at, html.length - COPY_CHUNK), at + COPY_CHUNK)
    if (seen.has(piece)) continue
    seen.add(piece)
    total += 1
    if (pieces.has(piece)) found += 1
  }
  return found >= total * COPY_SHARE
}

/** Drop the HTML pieces that only repeat the text/plain beside them. Only as much text as the document can keep is compared. */
function withoutCopies(segments: Segment[], budget: CopyBudget): Segment[] {
  if (budget.left <= 0) return segments
  if (!segments.some((segment) => segment.plain) || !segments.some((segment) => !segment.plain)) return segments
  // Charged for what is read, not for what `comparable` leaves of it: punctuation or addresses alone leave nothing and still cost the walk.
  const window = MAX_TEXT_CHARS * 4
  const plainParts: string[] = []
  let taken = 0
  for (const segment of segments) {
    if (!segment.plain) continue
    budget.left -= 1
    if (taken >= window) continue
    const text = segment.read().slice(0, window - taken)
    taken += text.length + 1
    plainParts.push(text)
  }
  budget.left -= taken
  // A wider window than the HTML's: written out addresses and the like make the plain text the longer one.
  const plain = comparable(plainParts.join('\n'), window)
  const pieces = piecesOf(plain)
  return segments.filter((segment) => {
    if (segment.plain || budget.left <= 0) return true
    const text = segment.read()
    budget.left -= Math.min(text.length, MAX_TEXT_CHARS) + 1
    return !isCoveredBy(comparable(text, MAX_TEXT_CHARS), plain, pieces, budget)
  })
}

/** One readable piece of the body. `read` converts lazily: HTML that loses to a text/plain alternative is never converted. */
interface Segment {
  readonly plain: boolean
  readonly read: () => string
}

/**
 * The readable pieces of one MIME part in order, and the attachment names (collected into `attachments`).
 * In `multipart/alternative` the children say the same thing, so only the text/plain ones are used, unless they are all blank.
 * Every other container (mixed, related, …) holds different things, so its children are all kept — except an HTML copy of the text/plain
 * beside it (`withoutCopies`): some senders put the two there without an alternative around them.
 */
function segmentsOf(part: GmailPart, attachments: string[], budget: CopyBudget): Segment[] {
  const type = (part.mimeType ?? '').toLowerCase()
  const own: Segment[] = []
  if (isAttachment(part)) {
    if ((part.filename ?? '') !== '') attachments.push(part.filename ?? '')
  } else if (type === 'text/plain') {
    const text = normalizeText(decodePart(part))
    if (text !== '') own.push({ plain: true, read: () => text })
  } else if (type === 'text/html') {
    let converted: string | null = null
    own.push({ plain: false, read: () => (converted ??= htmlToText(decodePart(part))) })
  }
  const groups = (part.parts ?? []).map((child) => segmentsOf(child, attachments, budget)).filter((group) => group.length > 0)
  if (type !== 'multipart/alternative') return withoutCopies([...own, ...groups.flat()], budget)
  const plainGroups = groups.filter((group) => group.every((segment) => segment.plain))
  return [...own, ...(plainGroups.length > 0 ? plainGroups : groups).flat()]
}

/** The body text and the attachment names. text/plain wins over text/html only between alternatives, and only when it has text. */
export function bodyText(payload: GmailPart | undefined): { readonly text: string; readonly attachments: readonly string[] } {
  const attachments: string[] = []
  const segments = payload === undefined ? [] : segmentsOf(payload, attachments, { left: COPY_BUDGET_CHARS })
  const text = segments
    .map((segment) => segment.read())
    .filter((piece) => piece !== '')
    .join('\n\n')
  return { text, attachments }
}

/** Turn one message into a document. Null if it is not ingested (draft, spam, trash, or no id). */
export function messageToDocument(message: GmailMessage): PluginDocumentInput | null {
  const id = message.id
  const threadId = message.threadId ?? id
  if (id === undefined || id === '' || threadId === undefined || isSkipped(message.labelIds)) return null
  const headers = message.payload?.headers
  const subject = headerOf(headers, 'subject')
  const { text, attachments } = bodyText(message.payload)
  const lines = [
    `Subject: ${subject}`,
    `From: ${headerOf(headers, 'from')}`,
    `To: ${headerOf(headers, 'to')}`
  ]
  const cc = headerOf(headers, 'cc')
  if (cc !== '') lines.push(`Cc: ${cc}`)
  lines.push(`Date: ${headerOf(headers, 'date')}`)
  const labels = (message.labelIds ?? []).filter((label) => label !== '')
  if (labels.length > 0) lines.push(`Labels: ${labels.join(', ')}`)
  if (attachments.length > 0) lines.push(`Attachments: ${attachments.join(', ')}`)
  const fallback = text === '' ? normalizeText(decodeEntities(message.snippet ?? '')) : text
  const clipped = fallback.length > MAX_TEXT_CHARS ? `${fallback.slice(0, MAX_TEXT_CHARS)}\n…` : fallback
  const internal = Number(message.internalDate)
  return {
    source: GMAIL_SOURCE,
    sourceId: id,
    title: (subject === '' ? '(no subject)' : subject).slice(0, 1000),
    uri: messageUri(threadId, id),
    body: `${lines.join('\n')}\n\n${clipped}`,
    ...(Number.isSafeInteger(internal) && internal > 0 ? { updatedAt: internal } : {})
  }
}
