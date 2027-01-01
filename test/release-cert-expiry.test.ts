// TODO 1201: the signing certificate's expiry warning of scripts/release.mjs (the pure part in scripts/release-config.mjs).
// The keychain is never touched: `readCertificates` is a fake that returns text shaped like `security find-certificate -a -Z -p`.
// The two PEMs are throwaway self-signed certificates made for this test (CN "Developer ID Application: Test Person (ABCDE12345)", no private key kept).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- untyped .mjs (scripts/ is outside tsconfig)
import { ALLOW_DEV_SIGNING_FLAG, CERT_WARN_DAYS, developerIdRequiredProblem, certificateExpiryStatus, checkSigningCertificate, parseCertificateList, pemNotAfter, pickSigningCertificate } from '../scripts/release-config.mjs'

type Status = { level: string; daysLeft: number | null; notAfter: string | null; message: string }
const status = (notAfter: Date | null, today: Date): Status => certificateExpiryStatus({ notAfter, today })

// notAfter 2028-01-04T15:44:10Z
const PEM_A = `-----BEGIN CERTIFICATE-----
MIIDOjCCAiKgAwIBAgIUAqnHHd1QhxVaii0GcvvA+SAO62IwDQYJKoZIhvcNAQEL
BQAwPTE7MDkGA1UEAwwyRGV2ZWxvcGVyIElEIEFwcGxpY2F0aW9uOiBUZXN0IFBl
cnNvbiAoQUJDREUxMjM0NSkwHhcNMjYxMTMwMTU0NDEwWhcNMjgwMTA0MTU0NDEw
WjA9MTswOQYDVQQDDDJEZXZlbG9wZXIgSUQgQXBwbGljYXRpb246IFRlc3QgUGVy
c29uIChBQkNERTEyMzQ1KTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEB
ANqWeUkML6ryuyDVnXxxsLZW7DNo1DvlC1cn9k9taUAlOZD4HgLuMDy2l9dUDnyK
Nq3EuNYi6askG3/vtNZatqYCtMXHYTIaJda/3CTrtxFx46Nre7vSTnGCYQAVrFlU
HpXUEqe45ws+ZxHiDffCh+SVapYknN+Nt7KbhTXkQkTRTdJX823d43wSFGzEWmy6
1RD9aFHXW/YDG9cR7GzEbokX4N60DaUNSucJvddS0UraECgPZX9krtiEhtRCfIxa
tNxuI1mzQl5skgGyHAlS2rhl2zQTjufbYePbIDpHMBSwpkIVFdh/gB9GtrNTUGd1
8x87n/iEwbm/6KdHaRmIk80CAwEAAaMyMDAwHQYDVR0OBBYEFJYMywu+ObV4VDju
GmvPfStDoqVEMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAGOA
p+fasiQ0cr6IfDoH+/6tbsyOQY3ss82vxBcxOg4sATlFNMV11i0XDzpWs4j8+SLM
q6Yw538Pr8Yb2U1Pgh6LwleRRAcDC5uAUubpFUU63tNriL5ftAeQhMjQ3T3M5m4U
m9XTvUe+pEym3kITg4GFmlJJPDh12LCdPWYfLF7Jhi/Yb+YhX84wvoZaL4PEkRKL
V4E7K1kwk6Z9nEsZrFzeRSUC7vjDFweq9x4JEFkalr4IuoX8hSuE9bbjR345ZTcE
lTp3B7Cseb6Z8jCQhcX7cF5wDYTyAMitSrnv+EwOPHJ14iUodQDgtGRqjI7jaWJB
AmtccSWq/DbhjDtk+m8=
-----END CERTIFICATE-----`
const HASH_A = 'C0E7B3BA590220A998DE3D2D0CDC02279677E115'
// notAfter 2029-05-18T15:44:10Z
const PEM_B = `-----BEGIN CERTIFICATE-----
MIIDOjCCAiKgAwIBAgIUFhGWGbAgMHrb6dUGYpGuk6ZLB9gwDQYJKoZIhvcNAQEL
BQAwPTE7MDkGA1UEAwwyRGV2ZWxvcGVyIElEIEFwcGxpY2F0aW9uOiBUZXN0IFBl
cnNvbiAoQUJDREUxMjM0NSkwHhcNMjYxMTMwMTU0NDEwWhcNMjkwNTE4MTU0NDEw
WjA9MTswOQYDVQQDDDJEZXZlbG9wZXIgSUQgQXBwbGljYXRpb246IFRlc3QgUGVy
c29uIChBQkNERTEyMzQ1KTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEB
AOjqC7igqW2D4U+HK/WY2+iW1xw7CjZjkPPYzgoueuGcPbC/mn4lfgzX/LQxoIAw
Z/zcPGpKwS36HKHBvdm9qjUm6XH4I+eSWM1idyjClXcUO4gg1rPVrfw+3YPjNYzx
Q2y//NAefRcKQLYY5sezanYAtUkGHczZNvu6jYfghuRO+QdAhiWFixrJEFALwePl
k3sU4BIXSQP1j36ORt5I8cFnyi04IZZWQFUsYPn35vUDMfgnVfWhTTONxh13skeE
USx0hg95GY/Kd5fZGomz//XZYyIWIqjzKde5osY2Zb/muZuV5qF5eohdAziDm5MZ
FKVedmREhejRCEkyr8mZaNECAwEAAaMyMDAwHQYDVR0OBBYEFKSMlhyp/Yx6QIPP
ZxnCZ9SXzyJkMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBALWs
o8A+sk4IWU+VzPFw6436hTOCKge1vu32cSU3XKQzdy3V/+wX9fet2nJq5gmzHBJz
QKSlIY+bxTa1hnbBCFmiIBj1fZvIsavJ8b5R0qV0ZEXT2CAV3UY2kfJWQ6eenxXb
SN701R3o36iuz3icaQVmUZGoZn7/OmimjdeTCVKnJHoQqMP842jzhTBaJdm3APtZ
vcUBUH7uQow/q04b3r8N1rEDStZ2ZDee/LX21jlcvbsO6jMZWlkjP7kNLvYh9/8L
k8exR7/P4H9SFrL6UCaR0yEgnI+JtNY1AjN8lyxe4RBh3kQ0TbdmUc8zAle+Izoh
6AE+les9NcYfszMkrYA=
-----END CERTIFICATE-----`
const HASH_B = '608B3C6F904D66E15694A9F66163A350CF4015B4'
const NAME = 'Developer ID Application: Test Person (ABCDE12345)'

const securityOutput = (...entries: Array<[string, string]>): string =>
  entries.map(([hash, pem]) => `SHA-1 hash: ${hash}\n${pem}\n`).join('')

const DAY = 86_400_000

describe('certificateExpiryStatus (TODO 1201)', () => {
  const today = new Date('2027-09-10T00:00:00Z')

  it('warns at exactly 90 days and at 89 days, and stays quiet at 91 days', () => {
    expect(CERT_WARN_DAYS).toBe(90)
    const at = (days: number) => status(new Date(today.getTime() + days * DAY), today)
    expect(at(90)).toMatchObject({ level: 'warn', daysLeft: 90 })
    expect(at(89)).toMatchObject({ level: 'warn', daysLeft: 89 })
    expect(at(91)).toMatchObject({ level: 'ok', daysLeft: 91 })
    expect(at(1).level).toBe('warn')
  })

  it('a certificate that expires later today still warns with 0 days left', () => {
    expect(status(new Date(today.getTime() + 3600_000), today)).toMatchObject({ level: 'warn', daysLeft: 0 })
  })

  it('is expired at the moment of expiry and after, with the days since', () => {
    expect(status(today, today).level).toBe('expired')
    const r = status(new Date(today.getTime() - 3 * DAY - 1000), today)
    expect(r).toMatchObject({ level: 'expired', daysLeft: -3, notAfter: '2027-09-06' })
    expect(r.message).toContain('expired on 2027-09-06')
    expect(r.message).toContain('docs/notes/app-shell.md')
  })

  it('the warning names the date, the days left and where to read how to recreate it', () => {
    const r = status(new Date('2027-12-09T12:00:00Z'), today)
    expect(r.level).toBe('warn')
    expect(r.message).toContain('2027-12-09')
    expect(r.message).toContain('90 day(s) left')
    expect(r.message).toContain('docs/notes/app-shell.md')
  })

  it('an unreadable expiry date is unknown, not an error', () => {
    expect(status(null, today).level).toBe('unknown')
    expect(status(new Date('not a date'), today).level).toBe('unknown')
  })
})

describe('reading a certificate list (TODO 1201)', () => {
  it('parses hash + PEM pairs and reads the expiry with node:crypto (no openssl)', () => {
    const list = parseCertificateList(securityOutput([HASH_A, PEM_A], [HASH_B.toLowerCase(), PEM_B]))
    expect(list.map((c: { hash: string }) => c.hash)).toEqual([HASH_A, HASH_B])
    expect(pemNotAfter(list[0].pem)?.toISOString()).toBe('2028-01-04T15:44:10.000Z')
    expect(pemNotAfter(list[1].pem)?.toISOString()).toBe('2029-05-18T15:44:10.000Z')
    expect(pemNotAfter('garbage')).toBeNull()
    expect(parseCertificateList('')).toEqual([])
  })

  it('picks by SHA-1 so two same-named entries are told apart, and by name falls to the one that lasts longest', () => {
    const certs = [
      { hash: HASH_A, pem: PEM_A, notAfter: pemNotAfter(PEM_A), subject: `CN=${NAME}` },
      { hash: HASH_B, pem: PEM_B, notAfter: pemNotAfter(PEM_B), subject: `CN=${NAME}` }
    ]
    expect(pickSigningCertificate(certs, HASH_A)?.hash).toBe(HASH_A)
    expect(pickSigningCertificate(certs, HASH_B.toLowerCase())?.hash).toBe(HASH_B)
    expect(pickSigningCertificate(certs, NAME)?.hash).toBe(HASH_B)
    expect(pickSigningCertificate(certs, 'No Such Name')).toBeNull()
    expect(pickSigningCertificate(certs, 'F'.repeat(40))).toBeNull()
  })
})

describe('checkSigningCertificate (TODO 1201)', () => {
  const developerId = (identity: string) => ({ identity, developerId: true, adhoc: false })
  const both = securityOutput([HASH_A, PEM_A], [HASH_B, PEM_B])

  it('warns for the certificate that is actually used (the one picked by SHA-1), not the one that lasts longer', () => {
    // 2028-01-04 is 85 days after 2027-10-11 (warn); the other one, 2029-05-18, is far away.
    const today = new Date('2027-10-11T00:00:00Z')
    const r = checkSigningCertificate({ sign: developerId(HASH_A), today, readCertificates: () => both })
    expect(r).toMatchObject({ level: 'warn', notAfter: '2028-01-04' })
    const other = checkSigningCertificate({ sign: developerId(HASH_B), today, readCertificates: () => both })
    expect(other).toMatchObject({ level: 'ok', notAfter: '2029-05-18' })
  })

  it('an expired certificate is level expired', () => {
    const r = checkSigningCertificate({ sign: developerId(HASH_A), today: new Date('2028-02-01T00:00:00Z'), readCertificates: () => both })
    expect(r.level).toBe('expired')
  })

  it('uses a name given by AIOS_SIGN_IDENTITY', () => {
    const r = checkSigningCertificate({ sign: developerId(NAME), today: new Date('2028-02-01T00:00:00Z'), readCertificates: () => both })
    expect(r).toMatchObject({ level: 'ok', notAfter: '2029-05-18' })
  })

  it('a read that fails, an empty list, or a missing certificate is a one-line unknown, never a throw', () => {
    const today = new Date('2027-10-11T00:00:00Z')
    for (const readCertificates of [() => null, () => '', () => securityOutput([HASH_B, PEM_B]), () => { throw new Error('boom') }]) {
      const r = checkSigningCertificate({ sign: developerId(HASH_A), today, readCertificates })
      expect(r.level).toBe('unknown')
      expect(r.message).toContain('not checked')
      expect(r.message).not.toContain('\n')
    }
  })

  it('ad-hoc and non-Developer-ID signing (aios dev) skip with a note and never read the keychain', () => {
    const today = new Date('2027-10-11T00:00:00Z')
    const readCertificates = () => {
      throw new Error('the keychain must not be read')
    }
    expect(checkSigningCertificate({ sign: { identity: '-', developerId: false, adhoc: true }, today, readCertificates }).level).toBe('unknown')
    const dev = checkSigningCertificate({ sign: { identity: HASH_A, developerId: false, adhoc: false }, today, readCertificates })
    expect(dev.level).toBe('unknown')
    expect(dev.message).toContain('not a Developer ID')
  })
})

describe('release.mjs wiring (TODO 1201)', () => {
  it('checks the certificate before the --dry-run exit, stops only on expired, and warns on warn', () => {
    const release = readFileSync(new URL('../scripts/release.mjs', import.meta.url), 'utf8')
    const check = release.indexOf('checkSigningCertificate({')
    const dry = release.indexOf("const dryRun = args.has('--dry-run')")
    expect(check).toBeGreaterThan(-1)
    expect(dry).toBeGreaterThan(check)
    expect(release).toContain("if (certCheck.level === 'expired') die(certCheck.message)")
    expect(release).toContain("else if (certCheck.level === 'warn') console.warn(")
  })
})

describe('a distributed build must be Developer ID signed (TODO 1365 item 14)', () => {
  const devId = { developerId: true, label: `${NAME} (${HASH_A})` }
  const aiosDev = { developerId: false, label: 'aios dev (0123456789ABCDEF0123456789ABCDEF01234567)' }
  const adhoc = { developerId: false, label: 'ad-hoc' }

  it('lets a Developer ID signature through', () => {
    expect(developerIdRequiredProblem({ sign: devId, allowDevSigning: false })).toBeNull()
  })

  it('stops on aios dev and on ad-hoc (the fall-back after the certificate expired), naming what it fell to and how to fix it', () => {
    for (const sign of [aiosDev, adhoc]) {
      const message = developerIdRequiredProblem({ sign, allowDevSigning: false }) as string
      expect(message).toContain(sign.label)
      expect(message).toContain('Developer ID Application')
      expect(message).toContain('docs/notes/app-shell.md')
      expect(message).toContain(ALLOW_DEV_SIGNING_FLAG)
    }
  })

  it('the explicit flag is the one way through', () => {
    expect(ALLOW_DEV_SIGNING_FLAG).toBe('--allow-dev-signing')
    expect(developerIdRequiredProblem({ sign: aiosDev, allowDevSigning: true })).toBeNull()
    expect(developerIdRequiredProblem({ sign: adhoc, allowDevSigning: true })).toBeNull()
  })

  it('release.mjs accepts the flag and stops before the --dry-run exit, right after the expiry check', () => {
    const release = readFileSync(new URL('../scripts/release.mjs', import.meta.url), 'utf8')
    expect(release).toContain("'--allow-dev-signing'")
    const expiry = release.indexOf("if (certCheck.level === 'expired')")
    const gate = release.indexOf('developerIdRequiredProblem({')
    const dry = release.indexOf("const dryRun = args.has('--dry-run')")
    expect(gate).toBeGreaterThan(expiry)
    expect(dry).toBeGreaterThan(gate)
    expect(release).toContain("allowDevSigning: args.has('--allow-dev-signing')")
    expect(release).toContain('if (devSigning !== null) die(devSigning)')
  })
})
