// @vitest-environment jsdom
/**
 * TODO 547 (wave 27 bundle B): exceptions for the certificates of internal https (self-signed and internal CA), per host.
 *
 * - `WebCertificateTrust` (main, no electron): a certificate that Chromium refused is remembered as a candidate to ask about. The renderer's 'trust this host's certificate'
 *   saves its fingerprint, and from then on that fingerprint is accepted. If the fingerprint changes, it asks again. Revocation and the like are not made exceptions.
 *   The renderer passes the URL and the fingerprint its band was made from; main trusts only when that is the certificate it saw last (TODO 1469).
 * - the key `web.trustedCertificates` in `app_settings` (owner main) and the check of the saved value
 * - only the session for Web display takes effect: the single `certificate-error` place in `web/extras.ts` decides only for the webContents of the page's session.
 *   `setCertificateVerifyProc` is not used (598-2: it caches the proc's results; a check of the source)
 * - renderer (jsdom): the error band has 'trust this host's certificate' and 'open in browser'; pressing the first trusts the host and re-reads
 *
 * The real certificate and the real session are not used (the check on a real machine is done by the owner on a Mac on the internal network). The model is not called either.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import Database from 'better-sqlite3-multiple-ciphers'
import {
  CERT_ACCEPT,
  CERT_USE_CHROMIUM,
  WebCertificateTrust,
  certErrorCodeOf,
  fingerprintOfPem
} from '../src/main/web/certificates.js'
import {
  MAX_TRUSTED_CERTIFICATES,
  UNTRUSTABLE_CERTIFICATE,
  isCertificateError,
  sanitizeTrustedCertificates,
  shortFingerprint,
  type TrustedCertificate,
  type WebCertificateStatus
} from '../src/shared/web-certs.js'
import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { WEB_TRUSTED_CERTIFICATES } from '../src/common/settings-keys.js'
import { EMPTY_WEB_TABS } from '../src/shared/web-tabs.js'
import type { WebViewEvent } from '../src/shared/web-view.js'

const pem = (bytes: number[]): string =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(bytes).toString('base64')}\n-----END CERTIFICATE-----\n`
const PEM_A = pem([1, 2, 3, 4])
const PEM_B = pem([5, 6, 7, 8])
const sha = (bytes: number[]): string => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const A = sha([1, 2, 3, 4])
const B = sha([5, 6, 7, 8])

describe('WebCertificateTrust (TODO 547)', () => {
  let saved: (readonly TrustedCertificate[])[]
  let changed: number
  const make = (initial: readonly TrustedCertificate[] = []): WebCertificateTrust =>
    new WebCertificateTrust({
      read: () => initial,
      write: (list) => saved.push(list),
      now: () => 1_700_000_000_000,
      changed: () => changed++
    })

  beforeEach(() => {
    saved = []
    changed = 0
  })

  it("the fingerprint is the SHA-256 (lowercase hex) of the PEM's DER; null if unreadable", () => {
    expect(fingerprintOfPem(PEM_A)).toBe(sha([1, 2, 3, 4]))
    expect(fingerprintOfPem('nope')).toBeNull()
    expect(fingerprintOfPem(42)).toBeNull()
  })

  it('does not interfere with certificates Chromium accepted (-3)', () => {
    expect(make().verify({ hostname: 'example.com', errorCode: 0, certificatePem: PEM_A })).toBe(CERT_USE_CHROMIUM)
  })

  it('refuses -202, remembers it as a candidate, and after trusting accepts that fingerprint', () => {
    const trust = make()
    const check = { hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_A }
    expect(trust.status('https://vm-soft04/redmine/')).toEqual(UNTRUSTABLE_CERTIFICATE)
    expect(trust.verify(check)).toBe(CERT_USE_CHROMIUM)
    expect(trust.status('https://vm-soft04/redmine/issues/1')).toEqual({ trustable: true, changed: false, fingerprint: A })
    expect(trust.trust('https://vm-soft04/redmine/issues/1', A)).toBe(true)
    expect(saved.at(-1)).toEqual([{ host: 'vm-soft04', fingerprint: sha([1, 2, 3, 4]), addedAt: 1_700_000_000_000 }])
    expect(changed).toBe(1)
    expect(trust.verify(check)).toBe(CERT_ACCEPT)
    // The candidates are used up (pressing again adds nothing)
    expect(trust.trust('https://vm-soft04/', A)).toBe(false)
  })

  it('when the fingerprint changes, does not accept and asks again (changed)', () => {
    const trust = make([{ host: 'vm-soft04', fingerprint: sha([1, 2, 3, 4]), addedAt: 1 }])
    expect(trust.verify({ hostname: 'VM-SOFT04', errorCode: -202, certificatePem: PEM_A })).toBe(CERT_ACCEPT)
    expect(trust.verify({ hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_B })).toBe(CERT_USE_CHROMIUM)
    expect(trust.status('https://vm-soft04/')).toEqual({ trustable: true, changed: true, fingerprint: B })
    expect(trust.trust('https://vm-soft04/', B)).toBe(true)
    expect(saved.at(-1)?.map((entry) => entry.fingerprint)).toEqual([sha([5, 6, 7, 8])])
  })

  it('TODO 1469: another certificate refused after the band was made is not trusted by the press; its own band asks again', () => {
    const trust = make()
    trust.verify({ hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_A })
    const shown = trust.status('https://vm-soft04/')
    trust.verify({ hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_B })
    expect(trust.trust('https://vm-soft04/', shown.fingerprint)).toBe(false)
    expect(saved).toEqual([])
    expect(changed).toBe(0)
    // The candidate stays: what the next band shows can be trusted.
    expect(trust.status('https://vm-soft04/')).toEqual({ trustable: true, changed: false, fingerprint: B })
    expect(trust.trust('https://vm-soft04/', B)).toBe(true)
    expect(saved.at(-1)?.map((entry) => entry.fingerprint)).toEqual([B])
  })

  it('TODO 1469: a missing or malformed fingerprint from the renderer trusts nothing', () => {
    const trust = make()
    trust.verify({ hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_A })
    for (const value of [undefined, null, '', 42, A.slice(1), `${A}0`, A.toUpperCase(), [A], { toString: () => A }]) {
      expect(trust.trust('https://vm-soft04/', value), String(value)).toBe(false)
    }
    expect(saved).toEqual([])
    expect(trust.trust('https://vm-soft04/', A)).toBe(true)
  })

  it('revocation (-206) and the like are not made exceptions; cannot be trusted for http or a URL of another host', () => {
    const trust = make()
    expect(trust.verify({ hostname: 'revoked.example', errorCode: -206, certificatePem: PEM_A })).toBe(CERT_USE_CHROMIUM)
    expect(trust.status('https://revoked.example/')).toEqual(UNTRUSTABLE_CERTIFICATE)
    trust.verify({ hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_A })
    expect(trust.trust('http://vm-soft04/', A)).toBe(false)
    expect(trust.trust('https://other/', A)).toBe(false)
    expect(trust.trust('javascript:alert(1)', A)).toBe(false)
    expect(saved).toEqual([])
  })

  it('revoke: disappears from the list and is not accepted afterwards', () => {
    const trust = make([{ host: 'vm-soft04', fingerprint: sha([1, 2, 3, 4]), addedAt: 1 }])
    expect(trust.revoke('nobody')).toHaveLength(1)
    expect(changed).toBe(0)
    expect(trust.revoke('vm-soft04')).toEqual([])
    expect(changed).toBe(1)
    expect(trust.verify({ hostname: 'vm-soft04', errorCode: -202, certificatePem: PEM_A })).toBe(CERT_USE_CHROMIUM)
  })

  it('validating saved values, key round trip, label', () => {
    expect(isCertificateError(-202)).toBe(true)
    expect(isCertificateError(-102)).toBe(false)
    expect(sanitizeTrustedCertificates('x')).toEqual([])
    const good = { host: 'A.example', fingerprint: 'AB'.repeat(32), addedAt: 5 }
    expect(sanitizeTrustedCertificates([good, { host: 'bad host', fingerprint: 'ab'.repeat(32), addedAt: 1 }])).toEqual([
      { host: 'a.example', fingerprint: 'ab'.repeat(32), addedAt: 5 }
    ])
    const many = Array.from({ length: MAX_TRUSTED_CERTIFICATES + 3 }, (_, i) => ({
      host: `h${i}`,
      fingerprint: 'cd'.repeat(32),
      addedAt: i
    }))
    const kept = sanitizeTrustedCertificates(many)
    expect(kept).toHaveLength(MAX_TRUSTED_CERTIFICATES)
    expect(kept[0]?.host).toBe('h3')
    expect(shortFingerprint('ab'.repeat(32))).toBe('AB:AB:AB:AB:AB:AB:AB:AB…')

    const db = new Database(':memory:')
    runMigrations(db)
    const settings = new AppSettingsStore(db)
    expect(WEB_TRUSTED_CERTIFICATES.owner).toBe('main')
    expect(settings.readTyped(WEB_TRUSTED_CERTIFICATES)).toEqual([])
    settings.writeTyped(WEB_TRUSTED_CERTIFICATES, [{ host: 'vm-soft04', fingerprint: sha([1]), addedAt: 2 }])
    expect(settings.readTyped(WEB_TRUSTED_CERTIFICATES)).toEqual([{ host: 'vm-soft04', fingerprint: sha([1]), addedAt: 2 }])
    db.close()
  })
})

describe('the exception applies only to the Web display session (TODO 547, source check)', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name)
      return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(name) ? [full] : []
    })

  it("598-2: only web/extras.ts's certificate-error decides, and it is limited to webContents of the Web display sessions (the person's and the AI's, TODO 1388); proc is not used", () => {
    const files = walk(join(__dirname, '..', 'src'))
    // The proc's result is cached by the network service and is not discarded even when attached again (measured, Electron 44). Trust and revocation stop working.
    expect(files.filter((file) => readFileSync(file, 'utf8').includes('.setCertificateVerifyProc('))).toEqual([])
    const users = files.filter((file) => /['"]certificate-error['"]/.test(readFileSync(file, 'utf8')))
    expect(users.map((file) => file.slice(file.indexOf('src')))).toEqual([join('src', 'main', 'web', 'extras.ts')])
    const extras = readFileSync(join(__dirname, '..', 'src', 'main', 'web', 'extras.ts'), 'utf8')
    expect(extras).toContain('session.fromPartition(WEB_PARTITION)')
    // TODO 1388: the AI's own session gets the same exceptions (a host the person trusted is the same host in the AI's tab); nothing else does.
    expect(extras).toContain('session.fromPartition(AGENT_WEB_PARTITION)')
    expect(extras).not.toMatch(/session\.defaultSession/)
    // Does not touch the webContents of other sessions (goes back before preventDefault)
    const handler = extras.slice(extras.indexOf("app.on('certificate-error'"))
    const guard = 'if (contents.session !== webSession && contents.session !== agentSession) return'
    expect(handler.indexOf(guard)).toBeGreaterThan(0)
    expect(handler.indexOf(guard)).toBeLessThan(handler.indexOf('event.preventDefault()'))
  })

  it('598-2: the certificate-error name → number mapping has only the 3 that may be made exceptions', () => {
    expect(certErrorCodeOf('net::ERR_CERT_AUTHORITY_INVALID')).toBe(-202)
    expect(certErrorCodeOf('net::ERR_CERT_COMMON_NAME_INVALID')).toBe(-200)
    expect(certErrorCodeOf('net::ERR_CERT_DATE_INVALID')).toBe(-201)
    expect(certErrorCodeOf('net::ERR_CERT_REVOKED')).toBeNull()
    expect(certErrorCodeOf(undefined)).toBeNull()
  })
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('buttons in the error band (TODO 547, jsdom)', () => {
  let container: HTMLDivElement
  let root: Root
  let emit: ((event: WebViewEvent) => void) | null = null
  const calls: string[] = []
  let status: WebCertificateStatus = { trustable: true, changed: false, fingerprint: A }
  /** What main answers to a trust request. */
  let trusted = true
  let WebViewerPane: typeof import('../src/renderer/src/components/WebViewerPane.js').WebViewerPane
  let store: typeof import('../src/renderer/src/store.js')
  let web: typeof import('../src/renderer/src/webStore.js')

  const stub = (): void => {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    }
    window.focus = () => undefined
    ;(window as unknown as { aios: unknown }).aios = {
      web: {
        load: vi.fn(async (url: string) => {
          calls.push(`load:${url}`)
          return true
        }),
        setBounds: vi.fn(async () => undefined),
        setVisible: vi.fn(async () => null),
        setShortcuts: vi.fn(async () => undefined),
        reload: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        onEvent: (listener: (event: WebViewEvent) => void) => {
          emit = listener
          return () => {
            emit = null
          }
        },
        certificateStatus: vi.fn(async (url: string) => {
          calls.push(`status:${url}`)
          return status
        }),
        trustCertificate: vi.fn(async (url: string, fingerprint: string) => {
          calls.push(`trust:${url}:${fingerprint.slice(0, 8)}`)
          return trusted
        })
      },
      app: {
        onMenuCommand: () => () => {},
        openExternal: vi.fn(async (url: string) => {
          calls.push(`external:${url}`)
          return true
        })
      }
    }
  }

  beforeAll(async () => {
    stub()
    ;({ WebViewerPane } = await import('../src/renderer/src/components/WebViewerPane.js'))
    store = await import('../src/renderer/src/store.js')
    web = await import('../src/renderer/src/webStore.js')
  })

  beforeEach(async () => {
    stub()
    calls.length = 0
    status = { trustable: true, changed: false, fingerprint: A }
    trusted = true
    store.useStore.setState({ selectedUri: 'https://vm-soft04/redmine/', viewerDeferred: false, transient: null })
    web.useWeb.setState({ tabs: EMPTY_WEB_TABS, favorites: [] })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => {
      root.render(createElement(WebViewerPane, { uri: 'https://vm-soft04/redmine/', nav: null }))
    })
    calls.length = 0
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  const fail = async (code: number): Promise<void> => {
    await act(async () => {
      emit?.({ kind: 'failed', code, url: 'https://vm-soft04/redmine/issues/1' })
      await Promise.resolve()
    })
  }

  it('-202: the band has a trust button and open in browser; pressing it trusts and reloads', async () => {
    await fail(-202)
    expect(calls).toEqual(['status:https://vm-soft04/redmine/issues/1'])
    const banner = container.querySelector('.web-viewer-failed') as HTMLElement
    expect(banner.textContent).toContain('vm-soft04')
    const trust = banner.querySelector('.web-cert-trust') as HTMLButtonElement
    expect(trust).not.toBeNull()
    await act(async () => (banner.querySelector('.web-failed-external') as HTMLButtonElement).click())
    expect(calls.at(-1)).toBe('external:https://vm-soft04/redmine/issues/1')
    await act(async () => {
      trust.click()
      await Promise.resolve()
    })
    expect(calls.slice(-2)).toEqual([
      `trust:https://vm-soft04/redmine/issues/1:${A.slice(0, 8)}`,
      'load:https://vm-soft04/redmine/issues/1'
    ])
    expect(container.querySelector('.web-viewer-failed')).toBeNull()
  })

  it('TODO 1469: when main refuses (another certificate by now), the page is not loaded and the band is made again from the new one', async () => {
    await fail(-202)
    trusted = false
    status = { trustable: true, changed: false, fingerprint: B }
    calls.length = 0
    const press = async (): Promise<void> => {
      await act(async () => {
        ;(container.querySelector('.web-cert-trust') as HTMLButtonElement).click()
        for (let i = 0; i < 5; i += 1) await Promise.resolve()
      })
    }
    await press()
    const url = 'https://vm-soft04/redmine/issues/1'
    expect(calls).toEqual([`trust:${url}:${A.slice(0, 8)}`, `status:${url}`])
    // The band says so (not the text the user already answered), and the next press names the new certificate.
    const banner = container.querySelector('.web-viewer-failed') as HTMLElement
    expect(banner.textContent).toContain('has since presented a different certificate')
    trusted = true
    await press()
    expect(calls.slice(2)).toEqual([`trust:${url}:${B.slice(0, 8)}`, `load:${url}`])
    expect(container.querySelector('.web-viewer-failed')).toBeNull()
  })

  it('TODO 1469: when main no longer remembers any certificate, the button goes away', async () => {
    await fail(-202)
    trusted = false
    status = UNTRUSTABLE_CERTIFICATE
    await act(async () => {
      ;(container.querySelector('.web-cert-trust') as HTMLButtonElement).click()
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
    })
    expect(container.querySelector('.web-viewer-failed')).not.toBeNull()
    expect(container.querySelector('.web-cert-trust')).toBeNull()
  })

  it('does not ask for non-certificate errors and shows no trust button', async () => {
    await fail(-102)
    expect(calls).toEqual([])
    expect(container.querySelector('.web-cert-trust')).toBeNull()
    expect(container.querySelector('.web-failed-external')).not.toBeNull()
  })

  it('does not show the button when main does not remember a candidate (revocation etc.)', async () => {
    status = UNTRUSTABLE_CERTIFICATE
    await fail(-206)
    expect(container.querySelector('.web-cert-trust')).toBeNull()
  })
})
