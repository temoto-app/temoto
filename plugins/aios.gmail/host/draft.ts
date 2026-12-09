/**
 * The reply draft of `aios.gmail` (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1). **This code does not run in main** (constraint 8): it reaches Gmail only through `api.net.fetch`
 * (Broker; the host is `gmail.googleapis.com`, the token is attached by the Broker).
 *
 * What it does and does not do:
 *  - `previewReplyDraft` is **read-only**: it reads the thread's headers (`threads.get`, format `metadata`) and decides *from the mail itself* who the reply goes to, the subject and
 *    the threading headers. **The AI never supplies a recipient**: its arguments are the thread id and the text. The result is what the person sees and the material to execute with.
 *  - `executeReplyDraft` is called only after a person approved the frozen proposal. It builds the MIME from the **frozen** material and text and creates a **draft**
 *    (`users.drafts.create`). A draft is not sent: it reaches nobody until the person sends it from Gmail. Nothing is sent from here, ever.
 *
 * Failures are thrown as `Error('proposal:<code>')` (`not-signed-in` / `rate-limited` / `transient` / `not-found` / `no-target` / `rejected` / `error`).
 */
import type { PluginApi } from '@shared/plugin.js'
import { Budget, GMAIL_API, NotSignedIn, RateLimited, Transient, getJson, isMessageId, postJson } from './gmail.js'

export interface ReplyMaterial {
  /** The one address the reply goes to (bare, no display name). */
  readonly to: string
  readonly subject: string
  /** The `Message-ID` of the mail being answered (`<...>`), or '' when it has none. */
  readonly inReplyTo: string
  readonly references: string
  readonly threadId: string
}

export interface ReplyPreview {
  readonly heading: string
  readonly fields: readonly { readonly label: string; readonly value: string }[]
  readonly material: ReplyMaterial
}

interface ThreadMessage {
  readonly id?: string
  readonly labelIds?: readonly string[]
  readonly payload?: { readonly headers?: readonly { readonly name?: string; readonly value?: string }[] }
}

interface ThreadResponse {
  readonly messages?: readonly ThreadMessage[]
}

const MAX_SUBJECT = 300
const MAX_REFERENCES = 1_000
const MESSAGE_ID_RE = /^<[^<>\s]{1,200}>$/
const ADDRESS_RE = /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}$/
// eslint-disable-next-line no-control-regex -- the point is to catch control characters
const CONTROL_RE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]')

export function proposalError(code: string): Error {
  return new Error(`proposal:${code}`)
}

function headerOf(message: ThreadMessage, name: string): string {
  const lower = name.toLowerCase()
  const hit = (message.payload?.headers ?? []).find((header) => header.name?.toLowerCase() === lower)
  return (hit?.value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * The one bare address of a `From` / `Reply-To` value, or null. `Name <a@b.com>` and `a@b.com` pass; anything with two addresses, a group, or a control character does not
 * (a reply goes to exactly one address, and a header that cannot be read plainly is refused rather than guessed).
 */
export function parseMailbox(value: string): string | null {
  if (value === '' || value.length > 400 || CONTROL_RE.test(value)) return null
  const open = value.indexOf('<')
  if (open === -1) {
    if (/[,;:<>()"\s]/.test(value)) return null
    return ADDRESS_RE.test(value) ? value : null
  }
  if (value.indexOf('<', open + 1) !== -1) return null
  const close = value.indexOf('>', open)
  if (close === -1 || value.slice(close + 1).trim() !== '') return null
  const address = value.slice(open + 1, close).trim()
  return ADDRESS_RE.test(address) ? address : null
}

/** `Re: <subject>` (not doubled), on one line, bounded. */
export function replySubject(original: string): string {
  const clean = original.replace(new RegExp(CONTROL_RE.source, 'g'), ' ').replace(/\s+/g, ' ').trim()
  const base = /^re:/i.test(clean) ? clean : `Re: ${clean === '' ? '(no subject)' : clean}`
  return base.length > MAX_SUBJECT ? base.slice(0, MAX_SUBJECT) : base
}

/**
 * From a thread's headers: the message being answered is the **latest one that is not mine** (not `SENT` / `DRAFT`); the reply goes to its `Reply-To` (else `From`).
 * Null when there is no such message or no readable single address.
 */
export function replyPreviewOf(threadId: string, thread: ThreadResponse): ReplyPreview | null {
  const messages = thread.messages ?? []
  let target: ThreadMessage | undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i]
    if (candidate === undefined) continue
    const labels = candidate.labelIds ?? []
    if (labels.includes('SENT') || labels.includes('DRAFT')) continue
    target = candidate
    break
  }
  if (target === undefined) return null
  const replyTo = headerOf(target, 'reply-to')
  const from = headerOf(target, 'from')
  const to = parseMailbox(replyTo !== '' ? replyTo : from)
  if (to === null) return null
  const originalSubject = headerOf(target, 'subject')
  const subject = replySubject(originalSubject)
  const messageId = headerOf(target, 'message-id')
  const inReplyTo = MESSAGE_ID_RE.test(messageId) ? messageId : ''
  const priorRefs = headerOf(target, 'references')
  const refs = [priorRefs, inReplyTo].filter((part) => part !== '').join(' ')
  // References that are too long or not plain are dropped (the threading still works through In-Reply-To and the thread id).
  const references = refs.length <= MAX_REFERENCES && !CONTROL_RE.test(refs) ? refs : inReplyTo
  return {
    heading: originalSubject === '' ? '(no subject)' : originalSubject.slice(0, 200),
    fields: [
      { label: 'To', value: to },
      { label: 'Subject', value: subject },
      { label: 'In reply to', value: from.slice(0, 200) }
    ],
    material: { to, subject, inReplyTo, references, threadId }
  }
}

/** Whether `value` is a material this code would have produced (the frozen value is checked again before it is used). */
export function isReplyMaterial(value: unknown): value is ReplyMaterial {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const { to, subject, inReplyTo, references, threadId } = record
  if (typeof to !== 'string' || !ADDRESS_RE.test(to)) return false
  if (typeof subject !== 'string' || subject === '' || subject.length > MAX_SUBJECT || CONTROL_RE.test(subject)) return false
  if (typeof inReplyTo !== 'string' || (inReplyTo !== '' && !MESSAGE_ID_RE.test(inReplyTo))) return false
  if (typeof references !== 'string' || references.length > MAX_REFERENCES || CONTROL_RE.test(references)) return false
  return typeof threadId === 'string' && isMessageId(threadId)
}

const encoder = new TextEncoder()

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/** An RFC 2047 encoded-word header value (plain ASCII stays as is). Each word holds at most 42 UTF-8 bytes. */
function encodeHeaderValue(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text
  const words: string[] = []
  let chunk = ''
  for (const ch of text) {
    if (encoder.encode(chunk + ch).length > 42) {
      words.push(`=?UTF-8?B?${bytesToBase64(encoder.encode(chunk))}?=`)
      chunk = ''
    }
    chunk += ch
  }
  if (chunk !== '') words.push(`=?UTF-8?B?${bytesToBase64(encoder.encode(chunk))}?=`)
  return words.join('\r\n ')
}

/** The RFC 5322 message of the draft: the frozen headers and the frozen text, base64 body. Deterministic: the same input is the same bytes. */
export function buildDraftMime(material: ReplyMaterial, body: string): string {
  const lines = [`To: ${material.to}`, `Subject: ${encodeHeaderValue(material.subject)}`]
  if (material.inReplyTo !== '') lines.push(`In-Reply-To: ${material.inReplyTo}`)
  if (material.references !== '') lines.push(`References: ${material.references}`)
  lines.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64')
  const encoded = bytesToBase64(encoder.encode(body.replace(/\r\n?|\n/g, '\r\n')))
  const wrapped = encoded.match(/.{1,76}/g)?.join('\r\n') ?? ''
  return `${lines.join('\r\n')}\r\n\r\n${wrapped}\r\n`
}

/** base64url without padding (the Gmail API's `raw`). */
export function rawOfMime(mime: string): string {
  return bytesToBase64(encoder.encode(mime)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function toProposalError(err: unknown): Error {
  if (err instanceof Error && err.message.startsWith('proposal:')) return err
  if (err instanceof RateLimited) return proposalError('rate-limited')
  if (err instanceof NotSignedIn) return proposalError('not-signed-in')
  if (err instanceof Transient) return proposalError('transient')
  if (err instanceof Error && err.message === 'gmail 404') return proposalError('not-found')
  if (err instanceof Error && /^gmail 4\d\d$/.test(err.message)) return proposalError('rejected')
  return proposalError('error')
}

function threadUrl(threadId: string): string {
  const url = new URL(`${GMAIL_API}/threads/${threadId}`)
  url.searchParams.set('format', 'metadata')
  for (const name of ['From', 'Reply-To', 'Subject', 'Message-ID', 'References']) url.searchParams.append('metadataHeaders', name)
  return url.toString()
}

/** Read-only: who the reply goes to, from the mail itself. Throws `proposal:*`. */
export async function previewReplyDraft(api: PluginApi, args: Record<string, unknown>): Promise<ReplyPreview> {
  const threadId = args['threadId']
  if (typeof threadId !== 'string' || !isMessageId(threadId)) throw proposalError('rejected')
  let thread: ThreadResponse
  try {
    thread = await getJson<ThreadResponse>(api, new Budget(2), threadUrl(threadId))
  } catch (err) {
    throw toProposalError(err)
  }
  const preview = replyPreviewOf(threadId, thread)
  if (preview === null) throw proposalError('no-target')
  return preview
}

/** Creates the **draft** from frozen values. Throws `proposal:*`. Returns nothing the model could read. */
export async function executeReplyDraft(api: PluginApi, args: Record<string, unknown>, material: unknown): Promise<{ readonly created: true }> {
  const body = args['body']
  if (!isReplyMaterial(material) || typeof body !== 'string' || body.trim() === '') throw proposalError('rejected')
  const raw = rawOfMime(buildDraftMime(material, body))
  try {
    await postJson(api, new Budget(2), `${GMAIL_API}/drafts`, { message: { raw, threadId: material.threadId } })
  } catch (err) {
    throw toProposalError(err)
  }
  return { created: true }
}
