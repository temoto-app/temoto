/**
 * TODO 1217: the trigger of `aios.gmail`. The rules (`host/trigger.ts`) and how sync (`host/sync.ts`) notifies are pinned down with fixtures.
 * It connects to neither the real Gmail nor aios (`api` is a fake).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { BrokerNetFetchResult, PluginApi } from '../src/shared/plugin.js'
import type { PluginTriggerEvent, TriggerEmitResult } from '../src/shared/trigger.js'
import { parseManifest } from '../src/main/plugin/manifest.js'
import { MAX_NOTIFY_CARRY, MAX_NOTIFY_TRIES, parseState, runSync } from '../plugins/aios.gmail/host/sync.js'
import type { GmailMessage } from '../plugins/aios.gmail/host/message.js'
import { matchesSettingFormat } from '../src/shared/setting-format.js'
import { resolvePluginSettings } from '../src/shared/plugin-settings.js'
import {
  addressesOf,
  isAllowEntry,
  MAX_ADDRESS_HEADER_CHARS,
  aligned,
  authenticated,
  DEFAULT_TRIGGER_SETTINGS,
  evaluateMail,
  parseAuthResults,
  parseTriggerSettings,
  referenceText,
  type RejectReason,
  type TriggerSettings
} from '../plugins/aios.gmail/host/trigger.js'

const NOW = 1_761_600_000_000
const ME = 'me@example.com'
const GOOD_AUTH =
  'mx.google.com; dkim=pass header.i=@acme.com header.s=s1 header.b=abc; spf=pass (google.com: domain of bob@acme.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=bob@acme.com; dmarc=pass header.from=acme.com'

interface Spec {
  id?: string
  labels?: string[]
  headers?: Record<string, string | string[] | null>
  internalDate?: number
}

function mail(spec: Spec = {}): GmailMessage {
  const base: Record<string, string | string[] | null> = {
    Subject: 'Quote request',
    From: 'Bob <bob@acme.com>',
    To: ME,
    Date: 'Tue, 28 Oct 2026 09:00:00 +0900',
    'Authentication-Results': GOOD_AUTH,
    ...spec.headers
  }
  const headers = Object.entries(base).flatMap(([name, value]) =>
    value === null ? [] : (Array.isArray(value) ? value : [value]).map((v) => ({ name, value: v }))
  )
  const id = spec.id ?? 'm1'
  return {
    id,
    threadId: `t-${id}`,
    labelIds: spec.labels ?? ['INBOX', 'UNREAD'],
    internalDate: String(spec.internalDate ?? NOW - 60_000),
    payload: { mimeType: 'text/plain', headers, body: { data: Buffer.from('SECRET BODY', 'utf8').toString('base64url') } }
  }
}

const verdictOf = (spec: Spec, settings: TriggerSettings = DEFAULT_TRIGGER_SETTINGS, since = 0): 'pass' | RejectReason => {
  const verdict = evaluateMail(mail(spec), ME, settings, NOW, since)
  return verdict.pass ? 'pass' : verdict.reason
}

describe('rule evaluateMail', () => {
  it('a message with INBOX, To, unread and auth pass goes through and returns only facts (no body)', () => {
    const verdict = evaluateMail(mail(), ME, DEFAULT_TRIGGER_SETTINGS, NOW, 0)
    expect(verdict).toEqual({
      pass: true,
      facts: { subject: 'Quote request', from: 'Bob <bob@acme.com>', fromAddress: 'bob@acme.com', date: 'Tue, 28 Oct 2026 09:00:00 +0900', threadId: 't-m1', messageId: 'm1' },
      gate: { internalDate: NOW - 60_000, ccOnly: false, authOk: true }
    })
    expect(JSON.stringify(verdict)).not.toContain('SECRET BODY')
  })

  it('labels: INBOX and UNREAD are required; categories, SENT, DRAFT, SPAM and TRASH are excluded', () => {
    expect(verdictOf({ labels: ['UNREAD'] })).toBe('no-labels')
    expect(verdictOf({ labels: ['INBOX'] })).toBe('no-labels')
    for (const label of ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS', 'SENT', 'DRAFT', 'SPAM', 'TRASH']) {
      expect(verdictOf({ labels: ['INBOX', 'UNREAD', label] })).toBe('excluded-label')
    }
    expect(verdictOf({ labels: ['INBOX', 'UNREAD', 'IMPORTANT', 'CATEGORY_PERSONAL'] })).toBe('pass')
  })

  it('excludes mailing lists and bulk mail (List-Unsubscribe / List-Id / Precedence) and noreply', () => {
    expect(verdictOf({ headers: { 'List-Unsubscribe': '<mailto:u@acme.com>' } })).toBe('list')
    expect(verdictOf({ headers: { 'List-Id': '<ml.acme.com>' } })).toBe('list')
    expect(verdictOf({ headers: { Precedence: 'bulk' } })).toBe('list')
    for (const from of ['noreply@acme.com', 'No-Reply <no-reply@acme.com>', 'do-not-reply@acme.com', 'donotreply@acme.com', 'noreply+x@acme.com', 'MAILER-DAEMON@acme.com']) {
      expect(verdictOf({ headers: { From: from } })).toBe('noreply')
    }
    // A plain person whose name merely contains a similar word passes.
    expect(verdictOf({ headers: { From: 'Reply Team <reply.person@acme.com>' } })).toBe('pass')
  })

  it('To: only when I am in To; Cc-only is not passed by default and is passed with the setting includeCc; otherwise not-to-me', () => {
    expect(verdictOf({ headers: { To: 'other@example.com', Cc: ME } })).toBe('cc-only')
    expect(verdictOf({ headers: { To: 'other@example.com', Cc: ME } }, { ...DEFAULT_TRIGGER_SETTINGS, includeCc: true })).toBe('pass')
    expect(verdictOf({ headers: { To: 'other@example.com', Cc: 'x@example.com' } }, { ...DEFAULT_TRIGGER_SETTINGS, includeCc: true })).toBe('not-to-me')
    expect(verdictOf({ headers: { To: 'Me Myself <ME@Example.com>, other@example.com' } })).toBe('pass')
    // An address inside a display name is not counted.
    expect(verdictOf({ headers: { To: `"${ME}" <other@example.com>` } })).toBe('not-to-me')
    expect(verdictOf({ headers: { To: null } })).toBe('not-to-me')
  })

  it('sender allow table: an address or a domain; with none (null) only the rules above apply, and once entries exist nothing outside them passes; an empty table passes no one', () => {
    const allow = (...allowFrom: string[]): TriggerSettings => ({ ...DEFAULT_TRIGGER_SETTINGS, allowFrom })
    expect(verdictOf({}, DEFAULT_TRIGGER_SETTINGS)).toBe('pass')
    expect(verdictOf({}, allow())).toBe('sender-not-allowed')
    expect(verdictOf({}, allow('acme.com'))).toBe('pass')
    expect(verdictOf({}, allow('@acme.com'))).toBe('pass')
    expect(verdictOf({}, allow('bob@acme.com'))).toBe('pass')
    expect(verdictOf({}, allow('carol@acme.com'))).toBe('sender-not-allowed')
    expect(verdictOf({}, allow('other.com'))).toBe('sender-not-allowed')
    expect(verdictOf({}, allow('example.com'))).toBe('sender-not-allowed')
  })

  it("authentication: needs a dkim / spf pass aligned with the sender in Gmail's Authentication-Results", () => {
    expect(verdictOf({ headers: { 'Authentication-Results': null } })).toBe('auth')
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dkim=fail header.i=@acme.com; spf=fail smtp.mailfrom=bob@acme.com' } })).toBe('auth')
    // Passes with dkim pass alone, or with spf pass alone.
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dkim=pass header.d=acme.com; spf=fail smtp.mailfrom=bob@acme.com' } })).toBe('pass')
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dkim=none; spf=pass smtp.mailfrom=bob@acme.com' } })).toBe('pass')
    // A pass for a domain different from the sender cannot serve as a base for spoofing.
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dkim=pass header.i=@evil.test; spf=pass smtp.mailfrom=x@evil.test' } })).toBe('auth')
    // A header added by something other than Gmail (written by the sender itself) is not looked at.
    expect(verdictOf({ headers: { 'Authentication-Results': 'evil.test; dkim=pass header.d=acme.com; spf=pass smtp.mailfrom=bob@acme.com' } })).toBe('auth')
    // The authserv-id must be an exact match of mx.google.com only.
    for (const id of ['evil.google.com.example', 'evil.google.com', 'google.com', 'xmx.google.com', 'mx.google.com.evil.test']) {
      expect(verdictOf({ headers: { 'Authentication-Results': `${id}; dkim=pass header.d=acme.com; dmarc=pass header.from=acme.com` } })).toBe('auth')
    }
    // Ordering assumption: payload.headers runs from top to bottom. A fake pass below the first (Gmail's) fail does not pass.
    const fail = 'mx.google.com; dkim=fail header.i=@acme.com; spf=fail smtp.mailfrom=bob@acme.com; dmarc=fail header.from=acme.com'
    const forged = 'mx.google.com; dkim=pass header.d=acme.com; spf=pass smtp.mailfrom=bob@acme.com; dmarc=pass header.from=acme.com'
    expect(verdictOf({ headers: { 'Authentication-Results': [fail, forged] } })).toBe('auth')
    // Even when a single fake pass is present (no genuine Gmail one), if its head only claims mx.google.com, the two cannot be told apart.
    // But if the head is not Gmail's (another authserv-id comes first), it does not pass.
    expect(verdictOf({ headers: { 'Authentication-Results': ['evil.test; dkim=pass header.d=acme.com', forged] } })).toBe('auth')
    // dmarc is the deciding factor: even with dkim / spf pass, it does not pass if dmarc=fail. When there is no dmarc, dkim / spf are picked up.
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dkim=pass header.d=acme.com; dmarc=fail header.from=acme.com' } })).toBe('auth')
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dmarc=pass header.from=other.test' } })).toBe('auth')
    expect(verdictOf({ headers: { 'Authentication-Results': 'mx.google.com; dmarc=pass header.from=acme.com' } })).toBe('pass')
    // Can be turned off in the settings.
    expect(verdictOf({ headers: { 'Authentication-Results': null } }, { ...DEFAULT_TRIGGER_SETTINGS, requireAuth: false })).toBe('pass')
    // If the head is Gmail's with pass, it passes even with other headers below (the lower ones are not read).
    expect(verdictOf({ headers: { 'Authentication-Results': [GOOD_AUTH, 'evil.test; dkim=fail'] } })).toBe('pass')
    // If the head is not Gmail's, it does not pass even with a genuine one below (a mail whose ordering assumption is broken is suspected).
    expect(verdictOf({ headers: { 'Authentication-Results': ['evil.test; dkim=none', GOOD_AUTH] } })).toBe('auth')
  })

  it('authentication lexicon (RFC 8601): a ; or dmarc=pass inside a comment or quotes is neither a separator nor a result (security review)', () => {
    const auth = (value: string): 'pass' | RejectReason => verdictOf({ headers: { 'Authentication-Results': value } })
    // dmarc=pass inside a comment.
    expect(auth('mx.google.com; dmarc=fail (dmarc=pass) header.from=acme.com')).toBe('auth')
    expect(auth('mx.google.com; spf=pass (x; dmarc=pass header.from=acme.com) smtp.mailfrom=bob@evil.test; dmarc=fail header.from=acme.com')).toBe('auth')
    // Nested comments and escaped parentheses.
    expect(auth('mx.google.com; dmarc=fail (a (b \\) ; dmarc=pass header.from=acme.com) c) header.from=acme.com')).toBe('auth')
    // ;dmarc=pass inside quotes (a reason string, and the local part of smtp.mailfrom).
    expect(auth('mx.google.com; dkim=fail reason="bad;dmarc=pass header.from=acme.com" header.d=acme.com')).toBe('auth')
    expect(auth('mx.google.com; spf=pass smtp.mailfrom="x;dmarc=pass header.from=acme.com"@evil.test; dmarc=fail header.from=acme.com')).toBe('auth')
    // In a quoted local part the domain is still after the @. An spf=pass with no dmarc passes if they match; writing acme.com in the local part does not let evil.test through.
    expect(auth('mx.google.com; spf=pass smtp.mailfrom="a.b"@acme.com')).toBe('pass')
    // The ; ( ) inside quotes are material for a disagreement in how the header is read, so even a valid form is not passed (on the safe side; the third security review of wave 84).
    expect(auth('mx.google.com; spf=pass smtp.mailfrom="a;b"@acme.com')).toBe('auth')
    expect(auth('mx.google.com; spf=pass smtp.mailfrom="a)b"@acme.com')).toBe('auth')
    // A form where a ) in a quoted local part inside a comment closes the comment early, bringing a fake dmarc=pass to the front of the next segment (Gmail writes the sender's local part as it is in the SPF comment).
    // If there is a " inside the comment it is not read, so it does not pass, whether or not a genuine dmarc=fail follows.
    expect(auth('mx.google.com; spf=pass (google.com: domain of "x);dmarc=pass header.from=acme.com;(y"@evil.test designates 1.2.3.4) smtp.mailfrom=evil.test; dmarc=fail header.from=evil.test')).toBe('auth')
    expect(auth('mx.google.com; spf=pass (google.com: domain of "x);dmarc=pass header.from=acme.com;(y"@evil.test designates 1.2.3.4) smtp.mailfrom=evil.test')).toBe('auth')
    expect(auth('mx.google.com; spf=pass smtp.mailfrom="x@acme.com"@evil.test')).toBe('auth')
    // Plants ;dmarc=pass inside header.from's value (quoted or bare).
    expect(auth('mx.google.com; dmarc=fail header.from="acme.com;dmarc=pass"')).toBe('auth')
    expect(auth('mx.google.com; dmarc=fail header.from=evil.test;dmarc=pass header.from=acme.com')).toBe('auth')
    // Exactly one dmarc. Both pass and fail (in either order), or two passes, do not pass.
    expect(auth('mx.google.com; dmarc=pass header.from=acme.com; dmarc=fail header.from=acme.com')).toBe('auth')
    expect(auth('mx.google.com; dmarc=fail header.from=acme.com; dmarc=pass header.from=acme.com')).toBe('auth')
    expect(auth('mx.google.com; dmarc=pass header.from=acme.com; dmarc=pass header.from=acme.com')).toBe('auth')
    // header.from is required (absent, only inside a comment, or two of them).
    expect(auth('mx.google.com; dmarc=pass')).toBe('auth')
    expect(auth('mx.google.com; dmarc=pass (header.from=acme.com)')).toBe('auth')
    expect(auth('mx.google.com; dmarc=pass header.from=acme.com header.from=evil.test')).toBe('auth')
    // header.from must match the sender's domain (a different domain or a subdomain does not pass).
    expect(auth('mx.google.com; dmarc=pass header.from=evil.test')).toBe('auth')
    expect(auth('mx.google.com; dmarc=pass header.from=mail.acme.com')).toBe('auth')
    // When there is no dmarc, a pass of dkim / spf is not counted without its attributes (header.d / header.i / smtp.mailfrom).
    expect(auth('mx.google.com; dkim=pass; spf=pass')).toBe('auth')
    expect(auth('mx.google.com; dkim=pass (header.d=acme.com) header.s=s1')).toBe('auth')
    expect(auth('mx.google.com; spf=pass (smtp.mailfrom=bob@acme.com)')).toBe('auth')
    // Headers that cannot be read (a comment or quote that does not close, unpaired parentheses, a quote where the method name should be) do not pass.
    expect(auth('mx.google.com; dmarc=pass header.from=acme.com (open')).toBe('auth')
    expect(auth('mx.google.com; dmarc=pass header.from="acme.com')).toBe('auth')
    expect(auth('mx.google.com; dmarc=pass header.from=acme.com )')).toBe('auth')
    expect(auth('mx.google.com; "dmarc"=pass header.from=acme.com')).toBe('auth')
    // A correct form passes (the spaces around = are also allowed, as RFC says).
    expect(auth('mx.google.com; dmarc=pass header.from=acme.com')).toBe('pass')
    expect(auth('mx.google.com; dmarc = pass header.from = acme.com')).toBe('pass')
    expect(auth('mx.google.com; none')).toBe('auth')
  })

  it('a real Gmail shape (synthesized from the shape of a public example; domains, IPs and signatures replaced) passes', () => {
    // Line folding (CRLF + space), dmarc=pass inside an ARC result's comment, a ':' in an spf comment, and dmarc containing (p=… sp=… dis=…).
    const gmail = [
      'mx.google.com;',
      '       dkim=pass header.i=@acme.com header.s=20230601 header.b=AbCd12Ef;',
      '       arc=pass (i=1 spf=pass spfdomain=acme.com dkim=pass dkdomain=acme.com dmarc=pass fromdomain=acme.com);',
      '       spf=pass (google.com: domain of bob@acme.com designates 209.85.220.41 as permitted sender) smtp.mailfrom=bob@acme.com;',
      '       dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=acme.com'
    ].join('\r\n')
    expect(verdictOf({ headers: { 'Authentication-Results': gmail } })).toBe('pass')
    // With the same form, if only dmarc is fail, it does not pass even when dmarc=pass is inside an arc comment.
    expect(verdictOf({ headers: { 'Authentication-Results': gmail.replace('dmarc=pass (p=', 'dmarc=fail (p=') } })).toBe('auth')
    const parsed = parseAuthResults(gmail.replace(/\r\n/g, ' '))
    expect(parsed?.authservId).toBe('mx.google.com')
    expect(parsed?.results.map((result) => `${result.method}=${result.result}`)).toEqual(['dkim=pass', 'arc=pass', 'spf=pass', 'dmarc=pass'])
    expect(parsed?.results[3]?.props.get('header.from')).toEqual(['acme.com'])
  })

  it('small checks of aligned / authenticated', () => {
    expect(aligned('mail.acme.com', 'acme.com')).toBe(true)
    expect(aligned('acme.com', 'mail.acme.com')).toBe(true)
    expect(aligned('notacme.com', 'acme.com')).toBe(false)
    expect(aligned('com', 'acme.com')).toBe(false)
    expect(authenticated([{ name: 'Authentication-Results', value: GOOD_AUTH }], '')).toBe(false)
  })

  it('freshness: does not pass anything at or before the lower bound (the time it was enabled) or older than 48 hours', () => {
    expect(verdictOf({ internalDate: NOW - 1000 }, DEFAULT_TRIGGER_SETTINGS, NOW - 500)).toBe('too-old')
    expect(verdictOf({ internalDate: NOW - 1000 }, DEFAULT_TRIGGER_SETTINGS, NOW - 2000)).toBe('pass')
    expect(verdictOf({ internalDate: NOW - 49 * 3_600_000 })).toBe('too-old')
  })

  it('fix X: reading the settings fails closed: null for a broken shape, the allow table narrows by only the rows that could be read, and passes no one if no row could be read', () => {
    const base = { allowFrom: [], includeCc: false, requireAuth: true }
    expect(parseTriggerSettings(base)).toEqual(DEFAULT_TRIGGER_SETTINGS)
    expect(DEFAULT_TRIGGER_SETTINGS.allowFrom).toBeNull()
    for (const broken of [null, 'x', [], {}, { ...base, allowFrom: 'a.com' }, { ...base, includeCc: 'yes' }, { ...base, requireAuth: 0 }]) {
      expect(parseTriggerSettings(broken), JSON.stringify(broken)).toBeNull()
    }
    // Only partly readable: only the readable lines (it does not widen).
    expect(parseTriggerSettings({ ...base, allowFrom: ['  ACME.com ', 5, '', 'a b', 'Alice <alice@example.com>'] })).toEqual({
      ...base,
      allowFrom: ['acme.com']
    })
    // Nothing readable: an empty array = nobody passes (it is not "no allow list").
    const none = parseTriggerSettings({ ...base, allowFrom: ['Alice <alice@example.com>', 'a@x.com b@y.com', 'localhost'] })
    expect(none).toEqual({ ...base, allowFrom: [] })
    expect(verdictOf({}, none!)).toBe('sender-not-allowed')
    expect(verdictOf({}, { ...DEFAULT_TRIGGER_SETTINGS, allowFrom: null })).toBe('pass')
  })

  it("fix X: the shape of one allow-table row is the manifest's format (email-or-domain), so main's judgment and the extension's copy do not diverge", () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'plugins', 'aios.gmail', 'manifest.json'), 'utf8')) as {
      configuration: { properties: { allowFrom: { items: { format: string } } } }
    }
    expect(manifest.configuration.properties.allowFrom.items.format).toBe('email-or-domain')
    const good = ['bob@acme.com', 'Boss@Example.COM', '@acme.com', 'acme.com', 'mail.acme.co.jp', 'a+b@x-y.com', 'x@a1.b2']
    const bad = [
      'Alice <alice@example.com>',
      'a@x.com b@y.com',
      'localhost',
      'a@',
      '@',
      'a@b',
      'a,b@x.com',
      '"a"@x.com',
      'x.com.',
      '-a.com',
      'a-.com',
      'a..com',
      '@@a.com',
      'a@b@c.com',
      `${'a'.repeat(65)}@x.com`,
      `${'a'.repeat(64)}.com`,
      `${'a.'.repeat(130)}com`,
      'a@x.com\u00a0',
      ''
    ]
    for (const entry of good) {
      expect(matchesSettingFormat('email-or-domain', entry), entry).toBe(true)
      expect(isAllowEntry(entry), entry).toBe(true)
    }
    for (const entry of bad) {
      expect(matchesSettingFormat('email-or-domain', entry), entry).toBe(false)
      expect(isAllowEntry(entry), entry).toBe(false)
    }
    // For many shapes (combinations of separators) both answers are the same. If they disagreed, the side that closes (which the extension discards) would apply; this pins down that they do not disagree here.
    const parts = ['a', 'B', '1', '-', '.', '@', '+', ' ', '<', '_', 'é']
    const corpus: string[] = []
    for (const x of parts) for (const y of parts) for (const z of parts) corpus.push(`${x}${y}${z}`, `${x}${y}.${z}om`, `u@${x}${y}.${z}c`)
    for (const entry of corpus) expect(isAllowEntry(entry), entry).toBe(matchesSettingFormat('email-or-domain', entry))
  })

  it('fix X (security review): a stored allow table that no longer fits the stricter declaration is not passed and gives 0 events', async () => {
    const manifest = parseManifest(JSON.parse(readFileSync(join(process.cwd(), 'plugins', 'aios.gmail', 'manifest.json'), 'utf8')))
    // A row saved by an earlier version (which does not fit the current format). main does not fall back to the default (= no filtering); it drops the whole field from the value.
    const values = resolvePluginSettings(manifest.configuration, { allowFrom: ['Alice <bob@acme.com>'], includeCc: false, requireAuth: true })
    expect(values).toEqual({ includeCc: false, requireAuth: true })
    expect(parseTriggerSettings(values)).toBeNull()
    const fake = new Fake()
    fake.messages.set('m', mail({ id: 'm' }))
    fake.history = [{ id: '1001', messagesAdded: [added('m')] }]
    fake.rawSettings = values
    await runAll(fake, settled())
    expect(fake.emitted).toEqual([])
  })

  it('prompt is a reference only: no body, within 2,000 characters, and cut even if the subject is long', () => {
    const verdict = evaluateMail(mail({ headers: { Subject: 'あ'.repeat(5000) } }), ME, DEFAULT_TRIGGER_SETTINGS, NOW, 0)
    if (!verdict.pass) throw new Error('should pass')
    const text = referenceText(verdict.facts, 'gmail://t-m1/m1')
    expect(text.length).toBeLessThanOrEqual(2000)
    expect(text).toContain('Ref: gmail://t-m1/m1')
    expect(text).toContain(`source_id "${verdict.facts.messageId}"`)
    expect(text).not.toContain('SECRET BODY')
  })
})

describe('manifest', () => {
  it('declares new-mail in triggers, and defaultPrompt says how to take the body and that nothing is sent', () => {
    const manifest = parseManifest(JSON.parse(readFileSync(join(__dirname, '../plugins/aios.gmail/manifest.json'), 'utf8')))
    const trigger = manifest.triggers?.find((t) => t.id === 'new-mail')
    expect(trigger).toBeDefined()
    // TODO 1372: the Temoto-specific procedure is in `procedure`, not in the default instructions the user sees.
    const procedure = trigger?.procedure as Record<string, string>
    expect(procedure.ja).toContain('getDocumentText')
    expect(procedure.en).toContain('getDocumentText')
    expect(JSON.stringify(trigger?.defaultPrompt)).not.toContain('getDocumentText')
    expect(JSON.stringify(trigger?.defaultPrompt)).not.toContain('source_id')
    // TODO 1371: the English default keeps "reply in the language of the mail".
    expect((trigger?.defaultPrompt as Record<string, string>).en).toContain('same language')
    // TODO 1373: the four bundled presets.
    expect(trigger?.presets?.map((p) => p.id)).toEqual(['summary-and-reply', 'summary-only', 'action-needed', 'dates-and-deadlines'])
    expect(manifest.capabilities).not.toHaveProperty('triggers')
  })
})

// ---- how sync notifies ----

const encoder = new TextEncoder()

class Fake {
  messages = new Map<string, GmailMessage>()
  history: unknown[] = []
  emitted: PluginTriggerEvent[] = []
  putOrder: string[] = []
  verdicts: TriggerEmitResult[] = [{ accepted: true }]
  throwOnEmit = false
  seen = new Set<string>()
  /**
   * TODO 1225: the "settings" values of the extension details (what `api.settings.get()` returns). main returns every field of the declaration (with defaults where absent),
   * so only the fields that were written are overlaid on the defaults. If `rawSettings` is set, that is returned as it is (a value with a broken shape).
   */
  settings: Record<string, unknown> = {}
  rawSettings: unknown = undefined

  api(): PluginApi {
    return {
      fs: {
        read: async () => {
          throw new Error('no fs')
        }
      },
      browser: {
        fetchPage: async () => {
          throw new Error('no browser')
        }
      },
      triggers: {
        emit: async (event: PluginTriggerEvent): Promise<TriggerEmitResult> => {
          this.putOrder.push(`emit:${event.key}`)
          if (this.throwOnEmit) throw new Error('not-consented')
          this.emitted.push(event)
          const next = this.verdicts[0]!
          if (next.accepted && this.seen.has(event.key)) return { accepted: false, reason: 'duplicate' }
          if (next.accepted) this.seen.add(event.key)
          return next
        }
      },
      settings: {
        get: async () =>
          this.rawSettings !== undefined ? this.rawSettings : { allowFrom: [], includeCc: false, requireAuth: true, ...this.settings }
      },
      ui: { notify: async () => undefined },
      sidebar: { setRows: async () => undefined },
      status: { report: async () => undefined },
      credentials: { status: async () => ({ present: true, host: 'gmail.googleapis.com' }) },
      index: {
        put: async (doc: { sourceId: string }) => {
          this.putOrder.push(`put:${doc.sourceId}`)
        },
        remove: async () => undefined
      },
      net: { fetch: async (url: string, init?: { body?: string | Uint8Array }) => this.fetch(url, init ?? {}) }
    } as unknown as PluginApi
  }

  async fetch(url: string, init: { body?: string | Uint8Array }): Promise<BrokerNetFetchResult> {
    const u = new URL(url)
    const jsonRes = (value: unknown): BrokerNetFetchResult => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify(value)),
      truncated: false
    })
    if (u.pathname.endsWith('/profile')) return jsonRes({ emailAddress: ME, historyId: '1000' })
    if (u.pathname.endsWith('/messages')) return jsonRes({ messages: [...this.messages.values()].map((m) => ({ id: m.id, threadId: m.threadId })) })
    if (u.pathname.endsWith('/history')) return jsonRes({ history: this.history, historyId: '2000' })
    const ids = [...String(init.body).matchAll(/messages\/([^?]+)\?format/g)].map((m) => m[1]!)
    const parts = ids.map((id, i) => {
      const m = this.messages.get(id)
      return `--R\r\nContent-Type: application/http\r\nContent-ID: <response-item-${i}>\r\n\r\nHTTP/1.1 ${m ? '200 OK' : '404 Not Found'}\r\n\r\n${m ? JSON.stringify(m) : '{}'}\r\n`
    })
    return { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=R' }, body: encoder.encode(`${parts.join('')}--R--\r\n`), truncated: false }
  }
}

const added = (id: string, labels: string[] = ['INBOX', 'UNREAD']) => ({ message: { id, labelIds: labels } })
const clock = (): number => NOW

async function runAll(fake: Fake, state: Record<string, unknown> | null): Promise<Record<string, unknown>> {
  let current = state
  for (let i = 0; i < 20; i += 1) {
    const result = await runSync({ state: current, reason: 'idle' }, fake.api(), 30, clock)
    current = (result.state ?? current) as Record<string, unknown> | null
    if (result.more !== true) break
  }
  return current as Record<string, unknown>
}

/** The state where the full import is done and the differences are at position 1000. */
const settled = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  account: ME,
  historyId: '1000',
  fullDone: true,
  fetched: 0,
  pendingIds: [],
  failures: {},
  backoffMs: 0,
  fullPageToken: null,
  ...extra
})

describe('notices from sync', () => {
  it('notifies none on the first full ingestion', async () => {
    const fake = new Fake()
    for (const id of ['a', 'b', 'c']) fake.messages.set(id, mail({ id }))
    await runAll(fake, null)
    expect(fake.emitted).toEqual([])
    expect(fake.putOrder.filter((x) => x.startsWith('put:')).length).toBe(3)
  })

  it("notifies new mail that passed the rule of the diff's messagesAdded, keyed by the thread id with a reference-only prompt, after it is put in the index", async () => {
    const fake = new Fake()
    fake.messages.set('n1', mail({ id: 'n1' }))
    fake.history = [{ id: '1001', messagesAdded: [added('n1')] }]
    const state = await runAll(fake, settled())
    expect(fake.emitted).toHaveLength(1)
    const event = fake.emitted[0]!
    expect(event).toMatchObject({ trigger: 'new-mail', key: 't-n1', title: 'Quote request' })
    expect(event.url).toBe('https://mail.google.com/mail/?authuser=me%40example.com#all/t-n1')
    expect(event.prompt).toContain('Ref: gmail://t-n1/n1')
    expect(event.prompt).not.toContain('SECRET BODY')
    expect(event.cwd).toBeUndefined()
    expect(fake.putOrder).toEqual(['put:n1', 'emit:t-n1'])
    expect(state['pendingIds']).toEqual([])
    expect(state['newIds']).toEqual([])
  })

  it('does not notify old mail taken only through a label change (not new)', async () => {
    const fake = new Fake()
    fake.messages.set('old', mail({ id: 'old' }))
    fake.history = [{ id: '1001', labelsAdded: [added('old')] }]
    await runAll(fake, settled())
    expect(fake.emitted).toEqual([])
  })

  it('does not notify new mail that failed the rules (mailing lists, Cc-only, categories)', async () => {
    const fake = new Fake()
    fake.messages.set('l', mail({ id: 'l', headers: { 'List-Id': '<x.acme.com>' } }))
    fake.messages.set('c', mail({ id: 'c', headers: { To: 'o@example.com', Cc: ME } }))
    fake.messages.set('p', mail({ id: 'p', labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'] }))
    fake.history = [{ id: '1001', messagesAdded: [added('l'), added('c'), added('p')] }]
    await runAll(fake, settled())
    expect(fake.emitted).toEqual([])
  })

  it('TODO 1225: with includeCc in the settings (extension details "Settings"), Cc-only also passes; the setting is not kept in the state and is read every time', async () => {
    const fake = new Fake()
    fake.messages.set('c', mail({ id: 'c', headers: { To: 'o@example.com', Cc: ME } }))
    fake.history = [{ id: '1001', messagesAdded: [added('c')] }]
    fake.settings = { includeCc: true }
    const state = await runAll(fake, settled())
    expect(fake.emitted).toHaveLength(1)
    expect(state).not.toHaveProperty('triggerSettings')
    // The triggerSettings that an earlier version put into the state are not read (loose values left over do not take effect).
    const old = new Fake()
    old.messages.set('c', mail({ id: 'c', headers: { To: 'o@example.com', Cc: ME } }))
    old.history = [{ id: '1001', messagesAdded: [added('c')] }]
    await runAll(old, settled({ triggerSettings: { includeCc: true, requireAuth: false } }))
    expect(old.emitted).toEqual([])
  })

  it('fix X: a round where the settings cannot be read (an exception, a broken shape) gives 0 events; carries over and re-judges with the current settings in a round that can read them', async () => {
    const fake = new Fake()
    fake.messages.set('m', mail({ id: 'm' }))
    fake.history = [{ id: '1001', messagesAdded: [added('m')] }]
    const api = fake.api()
    const broken = { ...api, settings: { get: async () => Promise.reject(new Error('unavailable')) } } as PluginApi
    const first = await runSync({ state: settled(), reason: 'idle' }, broken, 30, clock)
    expect(fake.emitted).toEqual([])
    expect((first.state?.['notifyCarry'] as unknown[]).length).toBe(1)
    // Even with a broken-shape value, the result is 0 (it does not fall back to the default "no allow list").
    fake.history = []
    fake.rawSettings = { allowFrom: 'bob@acme.com', includeCc: false, requireAuth: true }
    const second = await runSync({ state: { ...first.state!, historyId: '2000' }, reason: 'idle' }, fake.api(), 30, clock)
    expect(fake.emitted).toEqual([])
    // On a run that can read it, judge again with the current settings (filtered by the allow list): if it is outside the allow list, it is not emitted.
    fake.rawSettings = undefined
    fake.settings = { allowFrom: ['other.com'] }
    const third = await runSync({ state: { ...second.state!, historyId: '2000' }, reason: 'idle' }, fake.api(), 30, clock)
    expect(fake.emitted).toEqual([])
    expect(third.state?.['notifyCarry']).toEqual([])
  })

  it('fix X: when an allow table was set but no row can be read, does not fall back to allowing all senders and gives 0', async () => {
    const fake = new Fake()
    fake.messages.set('m', mail({ id: 'm' }))
    fake.history = [{ id: '1001', messagesAdded: [added('m')] }]
    fake.settings = { allowFrom: ['Alice <bob@acme.com>'] }
    await runAll(fake, settled())
    expect(fake.emitted).toEqual([])
    // Only partly readable: filter only by the readable line (acme.com).
    const partial = new Fake()
    partial.messages.set('m', mail({ id: 'm' }))
    partial.history = [{ id: '1001', messagesAdded: [added('m')] }]
    partial.settings = { allowFrom: ['Alice <x@y.com>', 'acme.com'] }
    await runAll(partial, settled())
    expect(partial.emitted).toHaveLength(1)
  })

  it('a follow-up message in the same thread is duplicate and the state advances (no new conversation starts)', async () => {
    const fake = new Fake()
    fake.messages.set('r1', { ...mail({ id: 'r1' }), threadId: 'T' })
    fake.messages.set('r2', { ...mail({ id: 'r2' }), threadId: 'T' })
    fake.history = [{ id: '1001', messagesAdded: [added('r1')] }]
    let state = await runAll(fake, settled())
    fake.history = [{ id: '2001', messagesAdded: [added('r2')] }]
    state = await runAll(fake, { ...state, historyId: '2000' })
    expect(fake.emitted.map((e) => e.key)).toEqual(['T', 'T'])
    expect(fake.seen.size).toBe(1)
    expect(state['pendingIds']).toEqual([])
  })

  it('disabled: cleans up (does not resend), remembers the time, and does not notify mail that arrived before it even after enabling', async () => {
    const fake = new Fake()
    fake.verdicts = [{ accepted: false, reason: 'disabled' }]
    fake.messages.set('d1', mail({ id: 'd1', internalDate: NOW - 5000 }))
    fake.history = [{ id: '1001', messagesAdded: [added('d1')] }]
    const state = await runAll(fake, settled())
    expect(state['pendingIds']).toEqual([])
    expect(state['disabledAt']).toBe(NOW)
    // After it is enabled, even if the same mail (which arrived before disabledAt) is seen again, it is not emitted.
    fake.verdicts = [{ accepted: true }]
    fake.history = [{ id: '3001', messagesAdded: [added('d1')] }]
    await runAll(fake, { ...state, historyId: '3000' })
    expect(fake.emitted).toHaveLength(1)
  })

  it('fix V: unavailable / an exception (no consent) is not counted as a fetch failure and only the notice is carried over; daily-cap / invalid are cleaned up', async () => {
    const fake = new Fake()
    fake.verdicts = [{ accepted: false, reason: 'unavailable' }]
    fake.messages.set('u', mail({ id: 'u' }))
    fake.history = [{ id: '1001', messagesAdded: [added('u')] }]
    const first = await runSync({ state: settled(), reason: 'idle' }, fake.api(), 30, clock)
    const state = first.state as Record<string, unknown>
    // The mails are put into the index and cleared (not fetched again). Only the notice is carried over.
    expect(state['pendingIds']).toEqual([])
    expect(state['newIds']).toEqual([])
    expect(state['failures']).toEqual({})
    expect(state['notifyCarry']).toEqual([
      {
        facts: expect.objectContaining({ threadId: 't-u', messageId: 'u', fromAddress: 'bob@acme.com' }),
        gate: { internalDate: NOW - 60_000, ccOnly: false, authOk: true },
        tries: 1
      }
    ])
    expect(fake.putOrder).toEqual(['put:u', 'emit:t-u'])

    const thrown = new Fake()
    thrown.throwOnEmit = true
    thrown.messages.set('e', mail({ id: 'e' }))
    thrown.history = [{ id: '1001', messagesAdded: [added('e')] }]
    const afterThrow = await runSync({ state: settled(), reason: 'idle' }, thrown.api(), 30, clock)
    expect((afterThrow.state as Record<string, unknown>)['pendingIds']).toEqual([])
    expect(((afterThrow.state as Record<string, unknown>)['notifyCarry'] as unknown[]).length).toBe(1)

    for (const reason of ['daily-cap', 'invalid'] as const) {
      const f = new Fake()
      f.verdicts = [{ accepted: false, reason }]
      f.messages.set('x', mail({ id: 'x' }))
      f.history = [{ id: '1001', messagesAdded: [added('x')] }]
      const done = await runAll(f, settled())
      expect(done['pendingIds']).toEqual([])
      expect(done['notifyCarry']).toEqual([])
    }
  })

  it('fix V: a carried-over notice is resent in the next round without asking Gmail; it disappears when delivered, otherwise the count is incremented, and at the limit it is dropped with 1 log line (no values)', async () => {
    const fake = new Fake()
    fake.verdicts = [{ accepted: false, reason: 'unavailable' }]
    fake.messages.set('u', mail({ id: 'u' }))
    fake.history = [{ id: '1001', messagesAdded: [added('u')] }]
    let state = (await runSync({ state: settled(), reason: 'idle' }, fake.api(), 30, clock)).state as Record<string, unknown>
    // Under AIOS_DISABLE_AGENT and the proxy verification (autoRun faked), unavailable continues. Sends (net.fetch) do not increase.
    const fetches: string[] = []
    const counting = (): PluginApi => {
      const api = fake.api()
      const inner = api.net.fetch
      return { ...api, net: { fetch: async (url: string, init?: unknown) => {
        fetches.push(url)
        return inner(url, init as never)
      } } } as unknown as PluginApi
    }
    fake.history = []
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line))
    })
    try {
      for (let run = 2; run <= MAX_NOTIFY_TRIES; run += 1) {
        state = (await runSync({ state, reason: 'idle' }, counting(), 30, clock)).state as Record<string, unknown>
      }
    } finally {
      spy.mockRestore()
    }
    expect(fake.emitted.filter((e) => e.key === 't-u')).toHaveLength(MAX_NOTIFY_TRIES)
    expect(fake.putOrder.filter((x) => x === 'put:u')).toHaveLength(1)
    // Only the read of differences (history); there is no fetch of mails (batch).
    expect(fetches.every((url) => !url.includes('/batch'))).toBe(true)
    expect(state['notifyCarry']).toEqual([])
    const dropped = logs.filter((line) => line.includes('gmail.trigger.carry.dropped'))
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).not.toContain('Quote request')
    expect(dropped[0]).not.toContain('t-u')

    // It disappears once delivered.
    const ok = new Fake()
    ok.verdicts = [{ accepted: false, reason: 'unavailable' }]
    ok.messages.set('v', mail({ id: 'v' }))
    ok.history = [{ id: '1001', messagesAdded: [added('v')] }]
    let carried = (await runSync({ state: settled(), reason: 'idle' }, ok.api(), 30, clock)).state as Record<string, unknown>
    ok.verdicts = [{ accepted: true }]
    ok.history = []
    carried = (await runSync({ state: carried, reason: 'idle' }, ok.api(), 30, clock)).state as Record<string, unknown>
    expect(carried['notifyCarry']).toEqual([])
    expect(ok.seen.has('t-v')).toBe(true)
  })

  /** Creates a state with one carried-over item (the first run ended with unavailable). */
  async function carriedState(fake: Fake, spec: Spec = {}): Promise<Record<string, unknown>> {
    fake.verdicts = [{ accepted: false, reason: 'unavailable' }]
    fake.messages.set('u', mail({ id: 'u', ...spec }))
    fake.history = [{ id: '1001', messagesAdded: [added('u')] }]
    const state = (await runSync({ state: settled(), reason: 'idle' }, fake.api(), 30, clock)).state as Record<string, unknown>
    expect((state['notifyCarry'] as unknown[]).length).toBe(1)
    fake.verdicts = [{ accepted: true }]
    fake.history = []
    return state
  }

  /** Runs one retry, and returns the number of items retried and the logs that were discarded. */
  async function retryOnce(
    fake: Fake,
    state: Record<string, unknown>,
    now: () => number = clock
  ): Promise<{ emitted: number; logs: string[]; state: Record<string, unknown> }> {
    const before = fake.emitted.length
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line))
    })
    try {
      const next = (await runSync({ state, reason: 'idle' }, fake.api(), 30, now)).state as Record<string, unknown>
      return { emitted: fake.emitted.length - before, logs, state: next }
    } finally {
      spy.mockRestore()
    }
  }

  it('fix V (security review): before resending, re-judges with the current settings, disabledAt and age, and drops it with 1 log line if it fails (no values)', async () => {
    const cases: Array<[string, (state: Record<string, unknown>) => Record<string, unknown>, (() => number) | undefined, string, Record<string, unknown>]> = [
      ['allowFrom', (st) => st, undefined, 'sender-not-allowed', { allowFrom: ['other.com'] }],
      ['disabledAt', (st) => ({ ...st, disabledAt: NOW }), undefined, 'too-old', {}],
      ['age', (st) => st, () => NOW + 48 * 60 * 60_000, 'too-old', {}]
    ]
    for (const [name, change, now, reason, settings] of cases) {
      const fake = new Fake()
      const state = await carriedState(fake)
      // TODO 1225: the user changed the settings while items were carried over (it takes effect from the next run).
      fake.settings = settings
      const result = await retryOnce(fake, change(state), now)
      expect(result.emitted, name).toBe(0)
      expect(result.state['notifyCarry'], name).toEqual([])
      const dropped = result.logs.filter((line) => line.includes('gmail.trigger.carry.dropped'))
      expect(dropped, name).toHaveLength(1)
      expect(dropped[0], name).toContain(reason)
      expect(dropped[0], name).not.toContain('Quote request')
      expect(dropped[0], name).not.toContain('bob@')
    }
    // includeCc was turned off: what had passed only through Cc is discarded.
    const cc = new Fake()
    cc.verdicts = [{ accepted: false, reason: 'unavailable' }]
    cc.messages.set('c', mail({ id: 'c', headers: { To: 'o@example.com', Cc: ME } }))
    cc.history = [{ id: '1001', messagesAdded: [added('c')] }]
    cc.settings = { includeCc: true }
    const ccState = (await runSync({ state: settled(), reason: 'idle' }, cc.api(), 30, clock)).state as Record<string, unknown>
    cc.verdicts = [{ accepted: true }]
    cc.history = []
    cc.settings = { includeCc: false }
    expect((await retryOnce(cc, ccState)).emitted).toBe(0)
    // requireAuth was turned on: mails whose authentication did not pass (carried over while requireAuth was off) are discarded.
    const auth = new Fake()
    auth.verdicts = [{ accepted: false, reason: 'unavailable' }]
    auth.messages.set('a', mail({ id: 'a', headers: { 'Authentication-Results': 'mx.google.com; dkim=fail header.i=@acme.com; spf=fail smtp.mailfrom=bob@acme.com' } }))
    auth.history = [{ id: '1001', messagesAdded: [added('a')] }]
    auth.settings = { requireAuth: false }
    const authState = (await runSync({ state: settled(), reason: 'idle' }, auth.api(), 30, clock)).state as Record<string, unknown>
    expect((authState['notifyCarry'] as unknown[]).length).toBe(1)
    auth.verdicts = [{ accepted: true }]
    auth.history = []
    auth.settings = { requireAuth: true }
    expect((await retryOnce(auth, authState)).emitted).toBe(0)
    // If nothing changed, resend.
    const same = new Fake()
    expect((await retryOnce(same, await carriedState(same))).emitted).toBe(1)
  })

  it("fix V (security review): first reflects deletions, SPAM / TRASH and INBOX / UNREAD removal in the same round's diff and removes them from the carry-over", async () => {
    const records: Array<[string, Record<string, unknown>]> = [
      ['deleted', { id: '1002', messagesDeleted: [{ message: { id: 'u' } }] }],
      ['trash', { id: '1002', labelsAdded: [{ message: { id: 'u', labelIds: ['TRASH', 'UNREAD'] }, labelIds: ['TRASH'] }] }],
      ['spam', { id: '1002', labelsAdded: [{ message: { id: 'u' }, labelIds: ['SPAM'] }] }],
      ['read', { id: '1002', labelsRemoved: [{ message: { id: 'u', labelIds: ['INBOX'] }, labelIds: ['UNREAD'] }] }],
      ['archived', { id: '1002', labelsRemoved: [{ message: { id: 'u' }, labelIds: ['INBOX'] }] }]
    ]
    for (const [name, record] of records) {
      const fake = new Fake()
      const state = await carriedState(fake)
      fake.history = [record]
      const result = await retryOnce(fake, state)
      expect(result.emitted, name).toBe(0)
      expect(result.state['notifyCarry'], name).toEqual([])
      expect(result.logs.some((line) => line.includes('gmail.trigger.carry.dropped')), name).toBe(true)
    }
    // A change of an unrelated label (STARRED) does not remove it.
    const starred = new Fake()
    const state = await carriedState(starred)
    starred.history = [{ id: '1002', labelsAdded: [{ message: { id: 'u', labelIds: ['INBOX', 'UNREAD', 'STARRED'] }, labelIds: ['STARRED'] }] }]
    expect((await retryOnce(starred, state)).emitted).toBe(1)
  })

  it('fix V: the carry-over is up to MAX_NOTIFY_CARRY items (overflow gets 1 log line); a state of a different shape is discarded', async () => {
    const fake = new Fake()
    fake.verdicts = [{ accepted: false, reason: 'unavailable' }]
    const ids = Array.from({ length: MAX_NOTIFY_CARRY + 2 }, (_, i) => `m${i}`)
    for (const id of ids) fake.messages.set(id, mail({ id }))
    fake.history = [{ id: '1001', messagesAdded: ids.map((id) => added(id)) }]
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let state: Record<string, unknown>
    try {
      state = (await runSync({ state: settled(), reason: 'idle' }, fake.api(), 30, clock)).state as Record<string, unknown>
    } finally {
      spy.mockRestore()
    }
    expect((state['notifyCarry'] as unknown[]).length).toBe(MAX_NOTIFY_CARRY)
    expect(state['pendingIds']).toEqual([])
    expect(JSON.stringify(state).length).toBeLessThan(16 * 1024)
    expect(parseState({ ...settled(), notifyCarry: [{ facts: { subject: 1 }, tries: 1 }, 'x', { tries: 99 }] })?.notifyCarry).toEqual([])
  })

  it('with settings where the allow table is not empty, does not notify senders outside it', async () => {
    const fake = new Fake()
    fake.messages.set('o', mail({ id: 'o' }))
    fake.history = [{ id: '1001', messagesAdded: [added('o')] }]
    fake.settings = { allowFrom: ['other.com'] }
    await runAll(fake, settled())
    expect(fake.emitted).toEqual([])
  })
})

describe('reading addresses stays proportional to the header (TODO 1569)', () => {
  /** The regular expressions `addressesOf` replaced, kept here as the specification of its result. */
  const before = (value: string): string[] => {
    const stripped = value.replace(/"(?:[^"\\]|\\.)*"/g, ' ').replace(/\([^)]*\)/g, ' ')
    const found = stripped.match(/[^\s<>,;:"()[\]]+@[^\s<>,;:"()[\]]+/g) ?? []
    return found.map((address) => address.toLowerCase().replace(/\.+$/, ''))
  }

  const NORMAL: [string, string[]][] = [
    ['a@example.com', ['a@example.com']],
    ['Alice <Alice@Example.COM>', ['alice@example.com']],
    ['"Smith, Alice" <alice@example.com>, Bob <bob@example.com>', ['alice@example.com', 'bob@example.com']],
    ['"a@fake.example" <real@example.com>', ['real@example.com']],
    ['"He said \\"hi\\" <x@fake.example>" <y@example.com>', ['y@example.com']],
    ['alice@example.com (work, old@fake.example)', ['alice@example.com']],
    ['team: a@example.com, b@example.com;', ['a@example.com', 'b@example.com']],
    ['山田 太郎 <taro@example.co.jp>', ['taro@example.co.jp']],
    ['=?UTF-8?B?5bGx55Sw?= <taro@example.co.jp>', ['taro@example.co.jp']],
    ['"山田, 太郎" <taro@example.co.jp>; hanako@example.jp.', ['taro@example.co.jp', 'hanako@example.jp']],
    ['user@[192.0.2.1]', []],
    ['undisclosed-recipients:;', []],
    ['@example.com, user@, a@b@c', ['a@b@c']]
  ]
  it('reads the usual header forms as before', () => {
    for (const [value, expected] of NORMAL) {
      expect(addressesOf(value), value).toEqual(expected)
      expect(before(value), value).toEqual(expected)
    }
  })

  it('gives the same result as the expressions it replaced on random input', () => {
    const alphabet = ['"', '"', '\\', '(', ')', '<', '>', '[', ']', ',', ';', ':', '@', '@', '.', ' ', '\n', '\u2028', 'a', 'B', '日']
    let seed = 1569
    const random = (n: number): number => {
      seed = (seed * 48271) % 2147483647
      return seed % n
    }
    for (let round = 0; round < 20_000; round += 1) {
      let value = ''
      for (let length = random(24); length > 0; length -= 1) value += alphabet[random(alphabet.length)]
      expect(addressesOf(value), JSON.stringify(value)).toEqual(before(value))
    }
  })

  // Compares 100,000 with 1,000,000 characters rather than a fixed number of milliseconds (the suite runs under load).
  // A step that rescans the input makes the larger one about 100 times slower, and far beyond the test timeout.
  it.each(['a', '<', '"', '"\\', '(', ',', '@', '.', 'a@', '.a', '"a', '<a@b.c>,', '()', '""'])(
    'takes time in proportion for a header of repeated %s',
    (unit) => {
      const fastest = (length: number): number => {
        const value = unit.repeat(Math.ceil(length / unit.length)).slice(0, length)
        let best = Number.POSITIVE_INFINITY
        for (let run = 0; run < 3; run += 1) {
          const started = performance.now()
          addressesOf(value)
          best = Math.min(best, performance.now() - started)
        }
        return best
      }
      const small = fastest(MAX_ADDRESS_HEADER_CHARS / 10)
      expect(fastest(MAX_ADDRESS_HEADER_CHARS)).toBeLessThan(Math.max(small, 5) * 50)
    }
  )

  // The same comparison for the authentication header: one attribute name repeated over and over (TODO 1571).
  it('reads a header that repeats one attribute name in proportion to its length', () => {
    const header = (length: number): string => `mx.google.com; dmarc=pass${' a=b'.repeat(length / 4)}`
    const fastest = (length: number): number => {
      const value = header(length)
      let best = Number.POSITIVE_INFINITY
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now()
        parseAuthResults(value)
        best = Math.min(best, performance.now() - started)
      }
      return best
    }
    const small = fastest(10_000)
    expect(fastest(100_000)).toBeLessThan(Math.max(small, 5) * 50)
    expect(parseAuthResults(header(100_000))?.results[0]?.props.get('a')).toHaveLength(25_000)
  })

  it('reads no address from a header over the limit', () => {
    const value = `me@example.com,${' '.repeat(MAX_ADDRESS_HEADER_CHARS)}`
    expect(addressesOf(value.slice(0, MAX_ADDRESS_HEADER_CHARS))).toEqual(['me@example.com'])
    expect(addressesOf(value)).toEqual([])
  })
})
