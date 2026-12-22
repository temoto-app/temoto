/**
 * TODO 1467: `credentials.json` that cannot be read or parsed, and a `db.key` whose creation stops half way. Fake sealers and a temporary folder only
 * (the real keychain and the real userData are never touched). `node:fs` is the real one with two switches that make a call fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fail = vi.hoisted(() => ({
  /** readFileSync of a path ending with this throws EIO. */
  read: null as string | null,
  /** How many times `credentials.json` was read. */
  reads: 0,
  /** The next writeFileSync writes half of the data and throws ENOSPC. */
  halfWrite: false,
  /** renameSync from / to a path ending with this throws EPERM. */
  rename: null as string | null,
  /** Order of the calls that matter for durability. */
  calls: [] as string[]
}))

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const failure = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: test`), { code })
  return {
    ...fs,
    readFileSync: (path: never, ...rest: never[]) => {
      if (String(path).endsWith('credentials.json')) fail.reads += 1
      if (fail.read !== null && String(path).endsWith(fail.read)) throw failure('EIO')
      return fs.readFileSync(path, ...rest)
    },
    writeFileSync: (path: never, data: string | Buffer, ...rest: never[]) => {
      fail.calls.push('write')
      if (!fail.halfWrite) return fs.writeFileSync(path, data, ...rest)
      fail.halfWrite = false
      const all = Buffer.from(data as string)
      fs.writeFileSync(path, all.subarray(0, all.length / 2), ...rest)
      throw failure('ENOSPC')
    },
    fsyncSync: (fd: number) => {
      fail.calls.push('fsync')
      fs.fsyncSync(fd)
    },
    renameSync: (from: string, to: string) => {
      fail.calls.push('rename')
      if (fail.rename !== null && (from.endsWith(fail.rename) || to.endsWith(fail.rename))) throw failure('EPERM')
      fs.renameSync(from, to)
    }
  }
})
vi.mock('electron', () => ({ safeStorage: {} }))

const { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = await import('node:fs')
const { CredentialStore } = await import('../src/main/capability/credentials.js')
const { databaseKeyLoader, getOrCreateDatabaseKey } = await import('../src/main/db/key.js')
type SecretSealer = import('../src/main/capability/credentials.js').SecretSealer
type KeySealer = import('../src/main/db/key.js').KeySealer

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aios-key-files-'))
  Object.assign(fail, { read: null, halfWrite: false, rename: null })
  fail.calls.length = 0
})
afterEach(() => {
  Object.assign(fail, { read: null, halfWrite: false, rename: null })
  rmSync(dir, { recursive: true, force: true })
})

describe('credentials.json', () => {
  const sealer: SecretSealer = { available: () => true, seal: (v) => Buffer.from(`sealed:${v}`), open: (b) => b.toString().replace(/^sealed:/, '') }
  const file = (): string => join(dir, 'credentials.json')
  const input = (value: string): { value: string; host: string } => ({ value, host: 'api.example.com' })
  const twoStored = async (): Promise<string> => {
    const store = new CredentialStore(dir, sealer)
    await store.put('a', input('Bearer a'))
    await store.put('b', input('Bearer b'))
    return readFileSync(file(), 'utf8')
  }

  it('a read that fails for a moment: a write is refused and the file stays; once readable, a write keeps the other rows', async () => {
    const before = await twoStored()
    fail.read = 'credentials.json'
    const store = new CredentialStore(dir, sealer)
    await expect(store.put('c', input('Bearer c'))).rejects.toThrow('credentials file unreadable')
    await expect(store.remove('a')).rejects.toThrow('credentials file unreadable')
    fail.read = null
    expect(readFileSync(file(), 'utf8')).toBe(before)
    await store.put('c', input('Bearer c'))
    expect([...store.names()].sort()).toEqual(['a', 'b', 'c'])
    expect((await new CredentialStore(dir, sealer).headerFor('a'))?.value).toBe('Bearer a')
    expect(readdirSync(dir)).toEqual(['credentials.json'])
  })

  it.each([
    ['cut short', (text: string) => text.slice(0, text.length / 2)],
    ['empty', () => ''],
    ['not a table', () => '[]'],
    ['null', () => 'null']
  ])('a file that does not parse (%s) is set aside unchanged before the first write', async (_name, damage) => {
    const damaged = damage(await twoStored())
    writeFileSync(file(), damaged, { mode: 0o600 })
    const store = new CredentialStore(dir, sealer)
    expect(store.names()).toEqual([])
    // Reading alone moves nothing.
    expect(readFileSync(file(), 'utf8')).toBe(damaged)
    await store.put('c', input('Bearer c'))
    expect(readFileSync(`${file()}.corrupt`, 'utf8')).toBe(damaged)
    expect(statSync(`${file()}.corrupt`).mode & 0o777).toBe(0o600)
    expect(Object.keys(JSON.parse(readFileSync(file(), 'utf8')) as object)).toEqual(['c'])
    // Later writes are ordinary ones.
    await store.put('d', input('Bearer d'))
    expect(readdirSync(dir).sort()).toEqual(['credentials.json', 'credentials.json.corrupt'])
  })

  it('a second damaged file does not replace the first one set aside', async () => {
    writeFileSync(file(), '{first')
    await new CredentialStore(dir, sealer).put('a', input('x'))
    writeFileSync(file(), '{second')
    await new CredentialStore(dir, sealer).put('a', input('x'))
    const aside = readdirSync(dir).filter((name) => name.startsWith('credentials.json.corrupt'))
    expect(aside.map((name) => readFileSync(join(dir, name), 'utf8')).sort()).toEqual(['{first', '{second'])
  })

  it('when the damaged file cannot be set aside, the write is refused and the file stays', async () => {
    writeFileSync(file(), '{damaged')
    fail.rename = '.corrupt'
    const store = new CredentialStore(dir, sealer)
    await expect(store.put('a', input('x'))).rejects.toThrow('EPERM')
    expect(readFileSync(file(), 'utf8')).toBe('{damaged')
    expect(store.names()).toEqual([])
  })

  it('TODO 1476: after a read that failed for a moment, the read-only entry points read again (no write needed)', async () => {
    const written = new CredentialStore(dir, sealer)
    await written.put('a', input('Bearer a'))
    await written.putClient('google', { clientId: 'id', clientSecret: 's', authUri: 'https://a.example', tokenUri: 'https://t.example' })
    let now = 1_000_000
    const opened = (): InstanceType<typeof CredentialStore> => {
      fail.read = 'credentials.json'
      const store = new CredentialStore(dir, sealer, () => now)
      fail.read = null
      now += 60_000
      return store
    }
    expect(opened().hasClient('google')).toBe(true)
    expect(opened().status('a').present).toBe(true)
    expect((await opened().headerFor('a'))?.value).toBe('Bearer a')
    expect((await opened().headerForAsync('a'))?.value).toBe('Bearer a')
    expect((await opened().clientOf('google'))?.clientId).toBe('id')
  })

  it('TODO 1476: while the file stays unreadable, repeated reads do not go to the disk each time', async () => {
    await twoStored()
    let now = 1_000_000
    fail.read = 'credentials.json'
    const store = new CredentialStore(dir, sealer, () => now)
    fail.reads = 0
    for (let i = 0; i < 50; i += 1) expect(store.status('a').present).toBe(false)
    expect(fail.reads).toBe(0)
    now += 60_000
    for (let i = 0; i < 50; i += 1) expect(store.status('a').present).toBe(false)
    expect(fail.reads).toBe(1)
    fail.read = null
    now += 60_000
    expect(store.status('a').present).toBe(true)
    fail.reads = 0
    expect(store.status('b').present).toBe(true)
    expect(fail.reads).toBe(0)
  })

  it('TODO 1476: a clock set back does not hold the next read off', async () => {
    await twoStored()
    let now = 1_000_000
    fail.read = 'credentials.json'
    const store = new CredentialStore(dir, sealer, () => now)
    fail.read = null
    now -= 86_400_000
    expect(store.status('a').present).toBe(true)
  })

  it('no file at all is an ordinary first start', async () => {
    const store = new CredentialStore(dir, sealer)
    await store.remove('nothing')
    expect(readdirSync(dir)).toEqual([])
    await store.put('a', input('x'))
    expect(readdirSync(dir)).toEqual(['credentials.json'])
  })
})

describe('db.key', () => {
  const sealer: KeySealer = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`sealed:${plain}`),
    // Like the real one, a value that was cut short does not unseal.
    decryptString: (sealed) => {
      const match = /^sealed:([0-9a-f]{64})$/.exec(sealed.toString())
      if (match === null) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
      return match[1] as string
    }
  }
  const keyFile = (): string => join(dir, 'db.key')
  const dbFile = (): string => join(dir, 'aios.db')

  it('a write that stops half way leaves no db.key, and the next launch makes one', async () => {
    fail.halfWrite = true
    expect(() => getOrCreateDatabaseKey(dir, dbFile(), sealer)).toThrow('ENOSPC')
    expect(readdirSync(dir)).toEqual([])
    const next = await databaseKeyLoader(sealer)(dir, dbFile())
    expect(next.mode).toBe('encrypted')
    expect(getOrCreateDatabaseKey(dir, dbFile(), sealer).key).toBe(next.key)
  })

  it('a half-written temporary file of a killed launch is not read as the key and does not stop the next one', () => {
    writeFileSync(`${keyFile()}.tmp`, 'sealed:0123', { mode: 0o644 })
    const got = getOrCreateDatabaseKey(dir, dbFile(), sealer)
    expect(got.mode).toBe('encrypted')
    expect(readFileSync(keyFile(), 'utf8')).toBe(`sealed:${got.key}`)
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['db.key'])
  })

  it('the contents are on disk (fsync) before the name appears (rename)', () => {
    getOrCreateDatabaseKey(dir, dbFile(), sealer)
    expect(fail.calls.slice(0, 3)).toEqual(['write', 'fsync', 'rename'])
  })

  it('a rename that fails leaves no key and no temporary file', () => {
    fail.rename = 'db.key'
    expect(() => getOrCreateDatabaseKey(dir, dbFile(), sealer)).toThrow('EPERM')
    expect(readdirSync(dir)).toEqual([])
  })

  it('a db.key that does not unseal is still never replaced, with or without a DB', () => {
    writeFileSync(keyFile(), 'sealed:0123')
    expect(getOrCreateDatabaseKey(dir, dbFile(), sealer).reason).toBe('db-key-undecryptable')
    expect(readFileSync(keyFile(), 'utf8')).toBe('sealed:0123')
    expect(existsSync(dbFile())).toBe(false)
  })
})
