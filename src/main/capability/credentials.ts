/**
 * The credentials capability (ARCHITECTURE.md 7.7 / 8.2).
 *
 * **Token values are never handed to plugins.** All a plugin can hold is the credential's
 * *name* (such as `google:gmail`); when it attaches that name to `net.fetch`,
 * the Broker adds the header at send time. The value never leaves this module.
 *
 * Storage matches the Phase 1 decision (8.2): no `keytar`; it is sealed with Electron's
 * `safeStorage` and placed in `<userData>/credentials.json` (0600).
 * This avoids adding native dependencies, and it is a separate file from the DB key (`db.key`).
 *
 * Constraint 2: only **the plugins'** credentials go in here.
 * The backend CLI's credentials directory is never touched
 * (only the Adapter and compat/ know where it is; constraint 6).
 *
 * TODO 1344: sealing and unsealing are asynchronous (the app passes `Keychain`, which uses `safeStorage`'s asynchronous entry points).
 * Every change of the file goes through one queue (`mutate`): it seals first and applies the change to the map only after the seal,
 * so a slow seal can never put an older value over a newer one, and a removal made meanwhile is never undone. A keychain that cannot
 * be used now (`SecretUnavailableError`) never deletes, rewrites or flags a stored value. After `stop()` nothing is written.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, renameSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { errorFields, log } from '../../common/logger.js'
import { SECRET_STORAGE_UNAVAILABLE, SecretUnavailableError } from '../keychain/keychain.js'
import { basicAccountOf } from './basic-credentials.js'
import { OAuthError } from './google-oauth.js'

/**
 * The seal / unseal entry point. Replaceable for tests and for environments where `safeStorage` is unavailable.
 * `seal` / `open` may be synchronous (test fakes) or asynchronous (the app's `Keychain`). `open` throws `SecretUnavailableError` when
 * the keychain cannot be used now (the value may be fine), and anything else when the value does not unseal.
 */
export interface SecretSealer {
  /** A cheap check that asks no keychain: false = do not try to seal. */
  available(): boolean
  seal(value: string): Buffer | Promise<Buffer>
  open(sealed: Buffer): string | Promise<string>
}

interface StoredCredential {
  /** Header name to attach. Defaults to Authorization. */
  readonly header: string
  /** The **fully assembled** value such as `Bearer <token>`, sealed (base64). */
  readonly sealed: string
  /** Attached only when this matches the host exactly (7.7). */
  readonly host: string
  readonly updatedAt: number
  /**
   * OAuth credentials only (TODO 817). `sealed` is the access token (`Bearer …`); this is the refresh token.
   * **The refresh token never leaves main**: it appears in neither `status()` nor `headerFor()`.
   */
  readonly refreshSealed?: string
  /** Expiry of the access token (epoch ms). */
  readonly expiresAt?: number
  readonly scope?: string
  /** The refresh token no longer works (7-day expiry, password change, revocation). Unusable until the user signs in again. */
  readonly reauth?: boolean
  /**
   * TODO 952 stage 1: a row sealing an OAuth **client** (ID / secret). `sealed` is the client's JSON.
   * Not used for headers: to `status` / `headerFor` / `headerForAsync` it looks like "absent" (there is no path out to a plugin).
   */
  readonly kind?: 'client'
  /** TODO 1492: whose credential it is (`accountDigest`, never the address itself). Absent when it could not be learned, and on rows from before this. */
  readonly account?: string
}

/**
 * TODO 1492: what a sign-in did to the row of that name. `none`: there was no row. `same`: the same account again (an expired sign-in renewed).
 * `other`: another account, **or one of the two is unknown** - only a proven match keeps what was collected for the account before.
 */
export interface AccountSwap {
  readonly replaced: 'none' | 'same' | 'other'
  /** The account of the row that was replaced (null: unknown, or there was no row). */
  readonly previous: string | null
  /** The account now signed in (null: unknown). */
  readonly account: string | null
}

/** The stored form of an account's address: comparable, and not readable as it is. The same address under two credential names differs. */
export function accountDigest(name: string, address: string): string {
  return createHash('sha256').update(`${name}\0${address.trim().toLowerCase()}`, 'utf8').digest('hex')
}

/** An OAuth client kept sealed (TODO 952 stage 1). The same shape as `OAuthClient` in `google-oauth.ts`. */
export interface StoredOAuthClient {
  readonly clientId: string
  readonly clientSecret: string
  readonly authUri: string
  readonly tokenUri: string
}

/** Name of a client's row (`client:<provider>`). It does not overlap with plugin credential names (`google:gmail.modify`). */
export function oauthClientEntryName(provider: string): string {
  return `client:${provider}`
}

/** refresh token -> a new access token. Throwing `invalid-grant` means "sign in again"; other failures are treated as temporary. */
export type TokenRefresher = (
  refreshToken: string,
  /** TODO 1492: the row does not say whose it is (it is from before that was kept, or the question failed): answer `account` if it can be learned. */
  accountUnknown: boolean
) => Promise<{
  accessToken: string
  refreshToken: string | null
  expiresAt: number
  scope: string
  account?: string | null
}>

/** The input of `putOAuth`. */
export interface OAuthInput {
  readonly host: string
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAt: number
  readonly scope: string
  readonly header?: string
  /** TODO 1492: the address of the account, if known. Only its digest is stored. */
  readonly account?: string | null
  /** Called in the same step as the save. */
  readonly onSaved?: (swap: AccountSwap) => void
}

/** A write was refused because the stored file cannot be read now: writing would lose the rows in it (TODO 1467). */
export const CREDENTIALS_FILE_UNREADABLE = 'credentials file unreadable'

/**
 * While the file is unreadable, a read-only entry point reads it again at most this often (TODO 1476): status is asked on many paths,
 * and a failure that lasts must not turn every one of them into a disk read.
 */
const REREAD_AFTER_MS = 5_000

/** Refresh starts this long before expiry (so it does not expire in the middle of a send). */
const REFRESH_SKEW_MS = 60_000

export class CredentialStore {
  private readonly file: string
  private entries = new Map<string, StoredCredential>()
  /**
   * What the last read of the file found (TODO 1467). `ok` includes "no file yet". `unreadable`: it is there but the read failed (permissions, an
   * I/O error) - its rows may be fine, so nothing may be written over it. `corrupt`: it was read but is not a table of rows.
   */
  private fileState: 'ok' | 'unreadable' | 'corrupt' = 'ok'
  /** When the file was last read (`now()`), for `rereadIfUnreadable`. */
  private readAt = 0
  private readonly refreshers = new Map<string, TokenRefresher>()
  /** Never run two refreshes of the same credential at once (avoids fighting over the refresh token and wasted round trips). */
  private readonly refreshing = new Map<string, Promise<string | null>>()
  /** The tail of the write queue (never rejects). */
  private writes: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(
    userDataDir: string,
    private readonly sealer: SecretSealer,
    private readonly now: () => number = Date.now
  ) {
    this.file = join(userDataDir, 'credentials.json')
    this.load()
  }

  /** Reads the file. Never writes or moves it: a damaged file stays where it is until the first write (`setAsideCorrupt`). */
  private load(): void {
    const wasUnreadable = this.fileState === 'unreadable'
    this.readAt = this.now()
    this.entries = new Map()
    this.fileState = 'ok'
    let text: string
    try {
      text = readFileSync(this.file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      this.fileState = 'unreadable'
      // Once per failure, not once per re-read.
      if (!wasUnreadable) log.error('credentials.file.unreadable', { code: code ?? 'error' })
      return
    }
    try {
      const raw: unknown = JSON.parse(text)
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not a table')
      this.entries = new Map(Object.entries(raw as Record<string, StoredCredential>))
    } catch {
      // The parser's message quotes the text, so it is not logged.
      this.fileState = 'corrupt'
      log.error('credentials.file.corrupt', { bytes: Buffer.byteLength(text) })
    }
  }

  /**
   * TODO 1476: the read-only entry points call this first. A read that failed for a moment at launch would otherwise make them answer
   * "absent" until some change reads the file again. Nothing is written here.
   */
  private rereadIfUnreadable(): void {
    if (this.fileState !== 'unreadable') return
    // A clock set back would otherwise hold the next read off for as long as it was moved.
    const elapsed = this.now() - this.readAt
    if (elapsed < 0 || elapsed >= REREAD_AFTER_MS) this.load()
  }

  /** Moves a damaged file out of the way, unchanged. An earlier one set aside is never replaced. Throws if it cannot (then nothing is written). */
  private setAsideCorrupt(): void {
    const first = `${this.file}.corrupt`
    const target = existsSync(first) ? `${first}-${Date.now()}` : first
    try {
      renameSync(this.file, target)
    } catch (err) {
      // Someone removed it meanwhile: nothing left to keep.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // The change is refused, so it must not be visible in memory either (every row came from this change: the file gave none).
        this.entries = new Map()
        throw err
      }
    }
    this.fileState = 'ok'
    log.warn('credentials.file.set-aside', { file: target })
  }

  /** Replaced atomically (0600), so a crash never leaves a half-written file. Never after `stop()`. */
  private save(): void {
    if (this.stopped) return
    if (this.fileState === 'corrupt') this.setAsideCorrupt()
    const out: Record<string, StoredCredential> = {}
    for (const [name, value] of this.entries) out[name] = value
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
  }

  /**
   * Runs one change of the file after the ones before it. `change` seals what it needs and then applies everything to the map in one
   * synchronous step (no `await` between reading the map and saving it), so no change is lost or reordered.
   */
  private mutate<T>(change: () => Promise<T>): Promise<T> {
    const run = this.writes.then(async () => {
      if (this.stopped) throw new SecretUnavailableError('abandoned')
      // TODO 1467: a file that could not be read at launch is read again now (the failure may have passed). While it cannot be read, no
      // change is made: saving the empty table would drop every other extension's row.
      if (this.fileState !== 'ok') this.load()
      if (this.fileState === 'unreadable') throw new Error(CREDENTIALS_FILE_UNREADABLE)
      return change()
    })
    this.writes = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /**
   * Puts (null = removes) a row and saves. If the save fails the row is as it was: whoever asked is told of a failure, so the memory must not already hold
   * the new account - the next sign-in would find it there, and the end of the one before would never be told (TODO 1492).
   */
  private saveRow(name: string, next: StoredCredential | null): void {
    const before = this.entries.get(name)
    if (next === null) this.entries.delete(name)
    else this.entries.set(name, next)
    try {
      this.save()
    } catch (err) {
      if (before === undefined) this.entries.delete(name)
      else this.entries.set(name, before)
      throw err
    }
  }

  /** Seals, or throws `SECRET_STORAGE_UNAVAILABLE` (never stores a token in plaintext - the same decision as 8.2). */
  private async sealToBase64(value: string): Promise<string> {
    if (!this.sealer.available()) throw new Error(SECRET_STORAGE_UNAVAILABLE)
    const sealed = await this.sealer.seal(value)
    // A quit that began while sealing: nothing more is written.
    if (this.stopped) throw new SecretUnavailableError('abandoned')
    return sealed.toString('base64')
  }

  private async openBase64(sealed: string): Promise<string> {
    return this.sealer.open(Buffer.from(sealed, 'base64'))
  }

  /** Saves a credential. **Only main calls this** (main also runs the OAuth flow). */
  put(
    name: string,
    input: { value: string; host: string; header?: string; account?: string | null; onSaved?: (swap: AccountSwap) => void }
  ): Promise<void> {
    return this.mutate(async () => {
      const replaced = this.entries.has(name)
      // Read only for a caller that asks: it may have to unseal the row. Nothing else changes the account meanwhile (changes are queued).
      const previous = input.onSaved === undefined ? null : await this.accountOfRow(name)
      const sealed = await this.sealToBase64(input.value)
      const account = digestOrNull(name, input.account)
      this.saveRow(name, {
        header: input.header ?? 'authorization',
        sealed,
        host: input.host,
        updatedAt: Date.now(),
        ...(account === null ? {} : { account })
      })
      log.info('credentials.stored', { name, host: input.host })
      input.onSaved?.(swapOf(replaced, previous, account))
    })
  }

  /**
   * TODO 1492: whose the stored row is, or null. A fixed token saved before the account was kept still has the address inside its sealed value;
   * an OAuth row from before does not.
   */
  private async accountOfRow(name: string): Promise<string | null> {
    const entry = this.entries.get(name)
    if (entry === undefined || entry.kind === 'client') return null
    if (entry.account !== undefined) return entry.account
    if (entry.refreshSealed !== undefined) return null
    try {
      return digestOrNull(name, basicAccountOf(await this.openBase64(entry.sealed)))
    } catch (err) {
      this.warnUnseal(name, err)
      return null
    }
  }

  /**
   * Saves OAuth tokens (TODO 817). **Only main calls this** (when the login flow finishes).
   * If `refreshToken` is null (such as in a refresh response), the current refresh token is kept. Signing in again clears `reauth`.
   */
  async putOAuth(name: string, input: OAuthInput): Promise<void> {
    await this.writeOAuth(name, input, null)
  }

  /**
   * The body of `putOAuth`. With `expected`, the write happens only if the row is still `expected` once sealed (a refresh must not put
   * its result over a sign-in or a removal that happened meanwhile). Returns whether it wrote.
   */
  private writeOAuth(name: string, input: OAuthInput, expected: StoredCredential | null): Promise<boolean> {
    return this.mutate(async () => {
      // Wave 108 fix Y2: a refresh whose row was removed or replaced while it waited in the queue withdraws quietly - before anything
      // else is checked (a removed row has no refresh token, which would otherwise throw). Checked again after sealing, below.
      if (expected !== null && this.entries.get(name) !== expected) return false
      if (input.refreshToken === null && this.entries.get(name)?.refreshSealed === undefined) {
        throw new Error('oauth credential needs a refresh token')
      }
      const newRefresh = input.refreshToken !== null ? await this.sealToBase64(input.refreshToken) : null
      const access = await this.sealToBase64(`Bearer ${input.accessToken}`)
      // Read the row only now (after the seals): this step and the save below run without a break.
      const previous = this.entries.get(name)
      if (expected !== null && previous !== expected) return false
      const refreshSealed = newRefresh ?? previous?.refreshSealed
      // A refresh (`expected`) goes on with the same account; a sign-in says whose it is, or that it does not know.
      const account = digestOrNull(name, input.account) ?? (expected === null ? null : (previous?.account ?? null))
      if (refreshSealed === undefined) throw new Error('oauth credential needs a refresh token')
      const next: StoredCredential = {
        header: input.header ?? 'authorization',
        sealed: access,
        host: input.host,
        updatedAt: Date.now(),
        refreshSealed,
        expiresAt: input.expiresAt,
        scope: input.scope,
        ...(account === null ? {} : { account })
      }
      if (expected === null) this.saveRow(name, next)
      else {
        // A refresh keeps its result in memory even if it cannot be saved: it is the same account, and Google may have replaced the refresh token.
        this.entries.set(name, next)
        this.save()
      }
      log.info('credentials.stored', { name, host: input.host, oauth: true })
      input.onSaved?.(swapOf(previous !== undefined, previous?.account ?? null, account))
      return true
    })
  }

  /**
   * Seals and saves an OAuth client (TODO 952 stage 1). **Only main calls this** (when it reads the JSON chosen in the extension's details).
   * The value is not logged.
   */
  putClient(provider: string, client: StoredOAuthClient): Promise<void> {
    const json = JSON.stringify({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      authUri: client.authUri,
      tokenUri: client.tokenUri
    })
    return this.mutate(async () => {
      const sealed = await this.sealToBase64(json)
      this.entries.set(oauthClientEntryName(provider), {
        header: '',
        sealed,
        host: '',
        updatedAt: Date.now(),
        kind: 'client'
      })
      this.save()
      log.info('credentials.client.stored', { provider })
    })
  }

  /** Whether a client row is stored (TODO 1344: asks no keychain; whether it unseals is known only when it is used). */
  hasClient(provider: string): boolean {
    this.rereadIfUnreadable()
    return this.entries.get(oauthClientEntryName(provider))?.kind === 'client'
  }

  /** The sealed client (TODO 952 stage 1). **Used only by main's OAuth flow and refresh.** Absent or unreadable -> null. */
  async clientOf(provider: string): Promise<StoredOAuthClient | null> {
    this.rereadIfUnreadable()
    const entry = this.entries.get(oauthClientEntryName(provider))
    if (entry === undefined || entry.kind !== 'client') return null
    let text: string
    try {
      text = await this.openBase64(entry.sealed)
    } catch (err) {
      this.warnUnseal(oauthClientEntryName(provider), err)
      return null
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const { clientId, clientSecret, authUri, tokenUri } = parsed
      if (
        typeof clientId !== 'string' ||
        typeof clientSecret !== 'string' ||
        typeof authUri !== 'string' ||
        typeof tokenUri !== 'string'
      ) {
        return null
      }
      return { clientId, clientSecret, authUri, tokenUri }
    } catch {
      log.warn('credentials.unseal.failed', { name: oauthClientEntryName(provider) })
      return null
    }
  }

  /** Registers how to refresh this name (once at startup). */
  setRefresher(name: string, refresher: TokenRefresher): void {
    this.refreshers.set(name, refresher)
  }

  /**
   * Returns the refresh token for revocation (sign-out). **Called only from `signOutGoogle` in `google-credentials.ts`.**
   * There is no path to a plugin (the Broker does not call it).
   */
  async refreshTokenOf(name: string): Promise<string | null> {
    const sealed = this.credentialEntry(name)?.refreshSealed
    if (sealed === undefined) return null
    try {
      return await this.openBase64(sealed)
    } catch (err) {
      this.warnUnseal(name, err)
      return null
    }
  }

  /** Whether signing in again is needed. **Only main looks at this** (to a plugin it just looks like `status().present` is false). */
  needsReauth(name: string): boolean {
    return this.credentialEntry(name)?.reauth === true
  }

  /** The credential row used for headers. A client row (TODO 952 stage 1) is treated as absent. */
  private credentialEntry(name: string): StoredCredential | undefined {
    this.rereadIfUnreadable()
    const entry = this.entries.get(name)
    return entry?.kind === 'client' ? undefined : entry
  }

  /** Removes a row. Queued behind any write in progress, so a put that was still sealing cannot bring it back. */
  remove(name: string, onRemoved?: (account: string | null) => void): Promise<void> {
    return this.mutate(async () => {
      const account = onRemoved === undefined ? null : await this.accountOfRow(name)
      // A quit that began while unsealing: the row stays in the file, so it must not be reported as removed.
      if (this.stopped) throw new SecretUnavailableError('abandoned')
      if (this.entries.has(name)) this.saveRow(name, null)
      onRemoved?.(account)
    })
  }

  /** Information that may be returned to a plugin. **It does not include the value.** */
  status(name: string): { present: boolean; host: string | null; updatedAt: number | null } {
    const entry = this.credentialEntry(name)
    if (entry === undefined) return { present: false, host: null, updatedAt: null }
    // One that needs a new sign-in looks the same as "absent" (it cannot be used). The reason is held by main's `needsReauth`.
    if (entry.reauth === true) return { present: false, host: entry.host, updatedAt: entry.updatedAt }
    return { present: true, host: entry.host, updatedAt: entry.updatedAt }
  }

  /**
   * Builds the header at send time. **Call only from inside the Broker.**
   * There is no path for the return value to reach a plugin (`network.ts` uses it only for sending).
   */
  async headerFor(name: string): Promise<{ host: string; header: string; value: string } | null> {
    const entry = this.credentialEntry(name)
    if (entry === undefined) return null
    try {
      return {
        host: entry.host,
        header: entry.header,
        value: await this.openBase64(entry.sealed)
      }
    } catch (err) {
      this.warnUnseal(name, err)
      return null
    }
  }

  /**
   * The OAuth version of `headerFor`: **refreshes first if expiry is near**, then returns the header (the Broker's send uses this one).
   *  - No refresh needed / a static credential -> just `headerFor`.
   *  - `invalid-grant` -> set `reauth` and return null (the send stops with `no-credential`). The saved value is not deleted.
   *  - Any other failure (network, a keychain that cannot be used now, and so on) -> throw. **`reauth` is not set** (a temporary
   *    failure does not ask for a new sign-in). However, if the access token has not expired yet, it keeps being used.
   */
  async headerForAsync(name: string, now: () => number = Date.now): Promise<{ host: string; header: string; value: string } | null> {
    const entry = this.credentialEntry(name)
    if (entry === undefined || entry.reauth === true) return null
    const stillValid = entry.refreshSealed === undefined || entry.expiresAt === undefined || entry.expiresAt - now() > REFRESH_SKEW_MS
    if (stillValid) return this.headerFor(name)

    let pending = this.refreshing.get(name)
    if (pending === undefined) {
      pending = this.refresh(name, entry, now).finally(() => this.refreshing.delete(name))
      this.refreshing.set(name, pending)
    }
    try {
      await pending
    } catch (err) {
      // If there is an access token that has not expired yet, carry on with it (the SKEW before expiry is a margin, not a limit).
      if (entry.expiresAt !== undefined && entry.expiresAt > now()) return this.headerFor(name)
      throw err
    }
    return this.entries.get(name)?.reauth === true ? null : this.headerFor(name)
  }

  private async refresh(name: string, entry: StoredCredential, now: () => number): Promise<string | null> {
    const refresher = this.refreshers.get(name)
    if (refresher === undefined || entry.refreshSealed === undefined) {
      throw new Error('credential-refresh-unavailable')
    }
    let refreshToken: string
    try {
      refreshToken = await this.openBase64(entry.refreshSealed)
    } catch (err) {
      this.warnUnseal(name, err)
      // TODO 1344: a keychain that cannot be used now (refused, quitting) says nothing about the token: no new sign-in is asked and
      // nothing is written. Only a token the keychain cannot unseal (another key, damage) needs the user to sign in again.
      if (err instanceof SecretUnavailableError) throw new Error('credential-refresh-unavailable')
      this.markReauth(name, entry)
      return null
    }
    try {
      const next = await refresher(refreshToken, entry.account === undefined)
      // If a remove / re-sign-in happened during the refresh, do not overwrite with the stale result.
      if (this.entries.get(name) !== entry) return null
      // The same check again once sealed (`writeOAuth`): a sign-in or removal queued while sealing wins.
      const wrote = await this.writeOAuth(name, { host: entry.host, header: entry.header, ...next }, entry)
      if (wrote) log.info('credentials.refreshed', { name, expiresInSec: Math.round((next.expiresAt - now()) / 1000) })
      return null
    } catch (err) {
      if (err instanceof OAuthError && err.code === 'invalid-grant') {
        this.markReauth(name, entry)
        log.warn('credentials.reauth-required', { name })
        return null
      }
      if (err instanceof SecretUnavailableError || (err instanceof Error && err.message === SECRET_STORAGE_UNAVAILABLE)) {
        log.warn('credentials.refresh.unsaved', { name })
        throw new Error('credential-refresh-unavailable')
      }
      log.warn('credentials.refresh.failed', { name, code: err instanceof OAuthError ? err.code : 'error' })
      throw new Error('credential-refresh-failed')
    }
  }

  /** Flags `reauth` on the row the refresh started from - not on a row that a new sign-in wrote meanwhile. */
  private markReauth(name: string, expected: StoredCredential): void {
    const entry = this.entries.get(name)
    if (entry === undefined || entry !== expected) return
    this.entries.set(name, { ...entry, reauth: true })
    // TODO 1346 item 8: the flag holds in memory either way. A save that fails (an fs error) must not break the refresh path that is
    // asking for a new sign-in; the file is left as it is (not deleted or rebuilt) and the next launch asks Google again.
    try {
      this.save()
    } catch (err) {
      log.warn('credentials.reauth.unsaved', { name, ...errorFields(err) })
    }
  }

  private warnUnseal(name: string, err: unknown): void {
    if (err instanceof SecretUnavailableError) log.warn('credentials.unseal.unavailable', { name, reason: err.miss })
    else log.warn('credentials.unseal.failed', { name })
  }

  names(): readonly string[] {
    return [...this.entries.keys()]
  }

  /**
   * Shutdown (`before-quit`). From now on nothing is written: a seal that finishes later is dropped (nothing half-done - the map and
   * the file change together only after a seal), and new changes are refused. Returns at once; it never waits for a keychain dialog.
   */
  stop(): Promise<void> {
    this.stopped = true
    return Promise.resolve()
  }
}

function digestOrNull(name: string, address: string | null | undefined): string | null {
  return address === undefined || address === null || address.trim() === '' ? null : accountDigest(name, address)
}

function swapOf(replaced: boolean, previous: string | null, account: string | null): AccountSwap {
  if (!replaced) return { replaced: 'none', previous: null, account }
  return { replaced: previous !== null && previous === account ? 'same' : 'other', previous, account }
}
