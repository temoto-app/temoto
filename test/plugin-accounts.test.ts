/**
 * TODO 952 stage 1 (wave 56 bundle A): the "Accounts" in the extension details (`PluginAccounts`), and `CredentialStore.putClient` / `clientOf`, which seal the OAuth client.
 * Google is not called (instead of a browser, it returns to loopback itself, and the token endpoint is a fake fetch).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { accountDigest, CredentialStore, oauthClientEntryName, type AccountSwap, type SecretSealer } from '../src/main/capability/credentials.js'
import {
  CALENDAR_READONLY_CREDENTIAL,
  GMAIL_MODIFY_CREDENTIAL,
  GMAIL_MODIFY_SCOPE,
  GOOGLE_PROVIDER,
  googleAccountOf,
  type AccountFetchFn
} from '../src/main/capability/google-credentials.js'
import type { FetchFn } from '../src/main/capability/google-oauth.js'
import { PluginAccounts, type PluginAccountsDeps } from '../src/main/plugin/accounts.js'
import { parseManifest } from '../src/main/plugin/manifest.js'
import type { PluginManifest } from '../src/shared/plugin.js'

const sealer: SecretSealer = {
  available: () => true,
  seal: (v) => Buffer.from(`sealed:${v.split('').reverse().join('')}`),
  open: (b) => b.toString().replace(/^sealed:/, '').split('').reverse().join('')
}

const CLIENT_JSON = JSON.stringify({
  installed: { client_id: 'the-client-id', client_secret: 'the-client-secret' }
})

const manifest: PluginManifest = parseManifest({
  id: 'aios.gmail',
  name: 'Gmail',
  version: '1.0.0',
  capabilities: { credentials: { oauth: [GMAIL_MODIFY_CREDENTIAL, 'other:thing'] } }
})

const ok = (json: unknown): { status: number; text(): Promise<string> } => ({
  status: 200,
  text: async () => JSON.stringify(json)
})

let dir: string
let store: CredentialStore
let events: string[]
let chooser: () => Promise<string | null>
let fetchFn: FetchFn
/** The address Google answers for the token, or null for a refusal. */
let address: string | null
let swaps: AccountSwap[]
let left: (string | null)[]
let asked: string[]
const accountFetchFn: AccountFetchFn = async (url, init) => {
  asked.push(`${url} ${init.headers['authorization']} ${init.redirect}`)
  return address === null ? { status: 403, text: async () => '{}' } : ok({ emailAddress: address, id: address })
}

/** Instead of a browser, returns by itself to the redirect_uri of the URL it was given. */
const browser = async (authUrl: string): Promise<void> => {
  const u = new URL(authUrl)
  events.push(`open:${u.searchParams.get('scope')}`)
  const back = new URL(u.searchParams.get('redirect_uri')!)
  back.searchParams.set('code', 'the-code')
  back.searchParams.set('state', u.searchParams.get('state')!)
  await fetch(back).catch(() => undefined)
}

const make = (overrides: Partial<PluginAccountsDeps> = {}): PluginAccounts =>
  new PluginAccounts({
    credentials: store,
    manifestOf: (id) => (id === 'aios.gmail' ? manifest : null),
    isBundled: (id) => id === 'aios.gmail',
    fetchFn: (url, init) => fetchFn(url, init),
    accountFetchFn,
    openUrl: browser,
    chooseClientFile: () => chooser(),
    onSignedIn: (id, swap) => {
      events.push(`signedIn:${id}`)
      swaps.push(swap)
    },
    onSignedOut: (id, account) => {
      events.push(`signedOut:${id}`)
      left.push(account)
    },
    onChanged: (id) => events.push(`changed:${id}`),
    ...overrides
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aios-acct-'))
  store = new CredentialStore(dir, sealer)
  events = []
  swaps = []
  left = []
  asked = []
  address = 'me@example.com'
  chooser = async () => CLIENT_JSON
  fetchFn = async () => ok({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: GMAIL_MODIFY_SCOPE })
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('client rows of CredentialStore', () => {
  it('sealed when saved and leaves no plaintext; invisible from the plugin entries (status / headerFor)', async () => {
    await store.putClient(GOOGLE_PROVIDER, {
      clientId: 'cid',
      clientSecret: 'csecret',
      authUri: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUri: 'https://oauth2.googleapis.com/token'
    })
    expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).not.toContain('csecret')
    expect((await new CredentialStore(dir, sealer).clientOf(GOOGLE_PROVIDER))?.clientSecret).toBe('csecret')
    const name = oauthClientEntryName(GOOGLE_PROVIDER)
    expect(store.status(name).present).toBe(false)
    expect(await store.headerFor(name)).toBeNull()
    expect(await store.headerForAsync(name)).toBeNull()
    expect(await store.clientOf('other')).toBeNull()
  })
})

describe('PluginAccounts', () => {
  it('shows fields only for declarations in the table (unknown names and plugins without a declaration are not shown)', () => {
    const accounts = make()
    expect(accounts.status('aios.gmail')).toEqual([
      {
        credential: GMAIL_MODIFY_CREDENTIAL,
        provider: 'google',
        clientConfigured: false,
        signedIn: false,
        needsReauth: false,
        signingIn: false
      }
    ])
    expect(accounts.status('aios.other')).toEqual([])
  })

  it('loading the client: revoked, broken JSON and a plugin without a declaration are not saved', async () => {
    const accounts = make()
    chooser = async () => null
    expect(await accounts.importClient('aios.gmail')).toMatchObject({ ok: false, error: 'cancelled' })
    chooser = async () => JSON.stringify({ web: { client_id: 'x', client_secret: 'y' } })
    expect(await accounts.importClient('aios.gmail')).toMatchObject({ ok: false, error: 'bad-client-config' })
    expect(await accounts.importClient('aios.other')).toMatchObject({ ok: false, error: 'unavailable' })
    expect(await store.clientOf(GOOGLE_PROVIDER)).toBeNull()
    chooser = async () => CLIENT_JSON
    const result = await accounts.importClient('aios.gmail')
    expect(result).toMatchObject({ ok: true })
    expect(result.accounts[0]?.clientConfigured).toBe(true)
    expect((await store.clientOf(GOOGLE_PROVIDER))?.clientId).toBe('the-client-id')
  })

  it('login: refuses when there is no client; otherwise takes consent with gmail.modify and starts the task', async () => {
    const accounts = make()
    expect(await accounts.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)).toMatchObject({ ok: false, error: 'no-client' })
    expect(await accounts.signIn('aios.gmail', 'google:gmail.send')).toMatchObject({ ok: false, error: 'unavailable' })
    await accounts.importClient('aios.gmail')
    const result = await accounts.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
    expect(result).toMatchObject({ ok: true })
    expect(result.accounts[0]).toMatchObject({ signedIn: true, signingIn: false })
    expect(events).toContain(`open:${GMAIL_MODIFY_SCOPE}`)
    expect(events).toContain('signedIn:aios.gmail')
    // The token is stored so that it attaches only to the destination host.
    expect(await store.headerFor(GMAIL_MODIFY_CREDENTIAL)).toMatchObject({ host: 'gmail.googleapis.com', value: 'Bearer at' })
  })

  it('does not save when the scope was removed in consent', async () => {
    const accounts = make()
    await accounts.importClient('aios.gmail')
    fetchFn = async () => ok({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: 'openid' })
    expect(await accounts.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)).toMatchObject({ ok: false, error: 'access-denied' })
    expect(store.status(GMAIL_MODIFY_CREDENTIAL).present).toBe(false)
    expect(events).not.toContain('signedIn:aios.gmail')
  })

  it('logout: asks Google to revoke (even if that fails), erases the local copy and discards the continuation position', async () => {
    const accounts = make()
    await accounts.importClient('aios.gmail')
    await accounts.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
    const sent: string[] = []
    fetchFn = async (url) => {
      sent.push(url)
      throw new Error('offline')
    }
    const result = await accounts.signOut('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
    expect(result).toMatchObject({ ok: true })
    expect(result.accounts[0]?.signedIn).toBe(false)
    expect(sent).toEqual(['https://oauth2.googleapis.com/revoke'])
    expect(events).toContain('signedOut:aios.gmail')
    // The client remains (used when entering it again).
    expect(await store.clientOf(GOOGLE_PROVIDER)).not.toBeNull()
  })

  it('wave 108 fix Y3: a logout whose local erase cannot be written (quitting) returns a failure instead of rejecting', async () => {
    const accounts = make()
    await accounts.importClient('aios.gmail')
    await accounts.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
    fetchFn = async () => ok({})
    await store.stop()
    const result = await accounts.signOut('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
    expect(result).toMatchObject({ ok: false, error: 'error' })
    // Nothing was erased, so the continuation position is kept and no "signed out" is announced.
    expect(events).not.toContain('signedOut:aios.gmail')
  })

  it('refresh: the refresher registered at launch re-fetches using the client', async () => {
    const accounts = make()
    accounts.registerRefreshers()
    await accounts.importClient('aios.gmail')
    await store.putOAuth(GMAIL_MODIFY_CREDENTIAL, {
      host: 'gmail.googleapis.com',
      accessToken: 'old',
      refreshToken: 'rt',
      expiresAt: 0,
      scope: GMAIL_MODIFY_SCOPE
    })
    let body = ''
    fetchFn = async (_url, init) => {
      body = init.body
      return ok({ access_token: 'fresh', expires_in: 3600, scope: GMAIL_MODIFY_SCOPE })
    }
    expect((await store.headerForAsync(GMAIL_MODIFY_CREDENTIAL))?.value).toBe('Bearer fresh')
    expect(new URLSearchParams(body).get('client_id')).toBe('the-client-id')
  })
})

describe('TODO 1492: whose the credential is', () => {
  const ME = accountDigest(GMAIL_MODIFY_CREDENTIAL, 'me@example.com')
  const YOU = accountDigest(GMAIL_MODIFY_CREDENTIAL, 'you@example.com')
  const signIn = async (accounts: PluginAccounts, as: string | null): Promise<AccountSwap | undefined> => {
    address = as
    expect(await accounts.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)).toMatchObject({ ok: true })
    return swaps.at(-1)
  }

  it('signing in again: the same account, another one, and one of the two unknown (only a proven match counts as the same)', async () => {
    const accounts = make()
    await accounts.importClient('aios.gmail')
    expect(await signIn(accounts, 'me@example.com')).toEqual({ replaced: 'none', previous: null, account: ME })
    expect(await signIn(accounts, 'Me@example.com')).toEqual({ replaced: 'same', previous: ME, account: ME })
    expect(await signIn(accounts, 'you@example.com')).toEqual({ replaced: 'other', previous: ME, account: YOU })
    expect(await signIn(accounts, null)).toEqual({ replaced: 'other', previous: YOU, account: null })
    expect(await signIn(accounts, null)).toEqual({ replaced: 'other', previous: null, account: null })
    expect(await signIn(accounts, 'me@example.com')).toEqual({ replaced: 'other', previous: null, account: ME })
    await accounts.signOut('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
    expect(left).toEqual([ME])
    expect(await signIn(accounts, 'me@example.com')).toEqual({ replaced: 'none', previous: null, account: ME })
    expect(asked[0]).toBe('https://gmail.googleapis.com/gmail/v1/users/me/profile Bearer at error')
    // Only a digest is in the file, and the state for the screen says nothing of it.
    expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).not.toContain('example.com')
    expect(JSON.stringify(accounts.status('aios.gmail'))).not.toContain(ME)
  })

  it('an expired sign-in keeps its account, so signing in again to the same one is the same (also after a relaunch)', async () => {
    const accounts = make()
    accounts.registerRefreshers()
    await accounts.importClient('aios.gmail')
    await signIn(accounts, 'me@example.com')
    fetchFn = async () => ({ status: 400, text: async () => JSON.stringify({ error: 'invalid_grant' }) })
    expect(await store.headerForAsync(GMAIL_MODIFY_CREDENTIAL, () => Date.now() + 2 * 3_600_000)).toBeNull()
    expect(store.needsReauth(GMAIL_MODIFY_CREDENTIAL)).toBe(true)
    store = new CredentialStore(dir, sealer)
    fetchFn = async () => ok({ access_token: 'at2', refresh_token: 'rt2', expires_in: 3600, scope: GMAIL_MODIFY_SCOPE })
    expect(await signIn(make(), 'me@example.com')).toMatchObject({ replaced: 'same' })
  })

  it('a credential from before this learns its account at a refresh, once; a refresh keeps it', async () => {
    const accounts = make()
    accounts.registerRefreshers()
    await accounts.importClient('aios.gmail')
    await store.putOAuth(GMAIL_MODIFY_CREDENTIAL, { host: 'gmail.googleapis.com', accessToken: 'old', refreshToken: 'rt', expiresAt: 0, scope: GMAIL_MODIFY_SCOPE })
    const later = (hours: number) => () => Date.now() + hours * 3_600_000
    address = null
    expect((await store.headerForAsync(GMAIL_MODIFY_CREDENTIAL))?.value).toBe('Bearer at')
    address = 'me@example.com'
    await store.headerForAsync(GMAIL_MODIFY_CREDENTIAL, later(2))
    await store.headerForAsync(GMAIL_MODIFY_CREDENTIAL, later(4))
    expect(asked).toHaveLength(2)
    expect(await signIn(accounts, 'me@example.com')).toMatchObject({ replaced: 'same', previous: ME })
  })

  it('Cancel while Google is being asked saves nothing: the account before stays signed in', async () => {
    const accounts = make()
    await accounts.importClient('aios.gmail')
    await signIn(accounts, 'me@example.com')
    const file = readFileSync(join(dir, 'credentials.json'), 'utf8')
    const slow: PluginAccounts = make({
      accountFetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          slow.cancelSignIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)
        })
    })
    expect(await slow.signIn('aios.gmail', GMAIL_MODIFY_CREDENTIAL)).toMatchObject({ ok: false, error: 'cancelled' })
    expect(swaps).toHaveLength(1)
    expect(readFileSync(join(dir, 'credentials.json'), 'utf8')).toBe(file)
  })

  it('the question never fails a sign-in: a broken answer, an error and an unexpected shape are "unknown"', async () => {
    const answers: AccountFetchFn[] = [
      async () => ({ status: 200, text: async () => '<html>' }),
      async () => ({ status: 200, text: async () => 'null' }),
      async () => ok({ emailAddress: 7 }),
      async () => {
        throw new Error('offline')
      }
    ]
    for (const answer of answers) expect(await googleAccountOf(GMAIL_MODIFY_CREDENTIAL, 't', answer)).toBeNull()
    expect(await googleAccountOf(CALENDAR_READONLY_CREDENTIAL, 't', accountFetchFn)).toBe('me@example.com')
    expect(asked.at(-1)).toContain('https://www.googleapis.com/calendar/v3/calendars/primary ')
    expect(await googleAccountOf('other:name', 't', accountFetchFn)).toBeNull()
  })
})
