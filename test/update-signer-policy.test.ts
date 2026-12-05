/**
 * TODO 1383: a running Developer ID build does not accept a self-signed update (the name `aios dev` is not a trust anchor).
 * Shells / self-signed builds keep the old behaviour. No gh, no network, no model.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseReason } from '../src/shared/reason.js'
import { releaseZipName, type InstallLayout } from '../src/main/update/layout.js'
import type { CommandRunner } from '../src/main/update/release-source.js'
import { rememberRunningSigner, withRunningSignerPolicy } from '../src/main/update/signer-change.js'
import { LEGACY_SIGNER_POLICY, isAcceptedSigner, signerOf, signerPolicyFor, stageRelease, type BundleSigner } from '../src/main/update/stage.js'

const DEVELOPER_ID = [
  'Identifier=io.github.temoto-app.temoto',
  'Authority=Developer ID Application: Someone (LVG3JZJZ3U)',
  'Authority=Developer ID Certification Authority',
  'Authority=Apple Root CA',
  'TeamIdentifier=LVG3JZJZ3U',
  ''
].join('\n')
const SELF_SIGNED = ['Identifier=io.github.temoto-app.temoto', 'Authority=aios dev', 'TeamIdentifier=not set', ''].join('\n')

const dev: BundleSigner = { kind: 'developer-id', teamId: 'LVG3JZJZ3U' }
const self: BundleSigner = { kind: 'self-signed', name: 'aios dev' }

describe('signer policy from the running build (TODO 1383)', () => {
  it('running Developer ID: self-signed is refused, Developer ID (same Team ID) is accepted', () => {
    const policy = signerPolicyFor(dev)
    expect(isAcceptedSigner(self, policy)).toBe(false)
    expect(isAcceptedSigner(dev, policy)).toBe(true)
    expect(isAcceptedSigner({ kind: 'developer-id', teamId: 'ABCDE12345' }, policy)).toBe(false)
  })

  it('running self-signed (shell, no Developer ID machine): as before', () => {
    const policy = signerPolicyFor(self)
    expect(isAcceptedSigner(self, policy)).toBe(true)
    expect(isAcceptedSigner(dev, policy)).toBe(true)
    expect(signerPolicyFor({ kind: 'adhoc' }).allowSelfSigned).toBe(true)
  })

  it('running signer unreadable: refuses self-signed (the distributed side), still accepts Developer ID', () => {
    const policy = signerPolicyFor(null)
    expect(isAcceptedSigner(self, policy)).toBe(false)
    expect(isAcceptedSigner(dev, policy)).toBe(true)
  })

  it('no policy given keeps the legacy behaviour', () => {
    expect(isAcceptedSigner(self)).toBe(true)
    expect(LEGACY_SIGNER_POLICY.allowSelfSigned).toBe(true)
  })
})

describe('stageRelease with the policy (TODO 1383)', () => {
  let dir: string
  let layout: InstallLayout
  let signer: string
  const version = '0.29.0'
  const zip = releaseZipName(version)
  const bytes = Buffer.from('pretend zip')

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'aios-signer-policy-')))
    const versionsDir = join(dir, 'root', 'versions')
    mkdirSync(versionsDir, { recursive: true })
    layout = { root: join(dir, 'root'), versionsDir, link: join(dir, 'Applications', 'Temoto.app'), repo: 'o/r', runningVersion: '0.28.0' }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const source = {
    latestTag: async () => `v${version}`,
    download: async (_tag: string, _names: readonly string[], target: string) => {
      writeFileSync(join(target, zip), bytes)
      writeFileSync(join(target, 'SHA256SUMS'), `${createHash('sha256').update(bytes).digest('hex')}  ${zip}\n`)
    }
  }
  const run: CommandRunner = async (command, args) => {
    if (command === 'ditto') {
      const out = args[3] as string
      mkdirSync(join(out, 'Temoto.app', 'Contents'), { recursive: true })
      writeFileSync(join(out, 'Temoto.app', 'Contents', 'Info.plist'), 'plist')
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'codesign' && args[0] === '--verify') return { code: 0, stdout: '', stderr: '' }
    if (command === 'codesign') return { code: 0, stdout: '', stderr: signer }
    if (command === 'plutil') return { code: 0, stdout: `${version}\n`, stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const reasonOf = async (promise: Promise<unknown>): Promise<string | null> => {
    try {
      await promise
      return null
    } catch (err) {
      return parseReason((err as Error).message)?.code ?? null
    }
  }

  it('Developer ID running + self-signed update: refused, nothing placed', async () => {
    signer = SELF_SIGNED
    const policy = signerPolicyFor(signerOf(DEVELOPER_ID))
    expect(await reasonOf(stageRelease(layout, `v${version}`, version, source, run, policy))).toBe('update-untrusted-signer')
    expect(existsSync(join(layout.versionsDir, version))).toBe(false)
  })

  it('Developer ID running + Developer ID update: placed', async () => {
    signer = DEVELOPER_ID
    const result = await stageRelease(layout, `v${version}`, version, source, run, signerPolicyFor(signerOf(DEVELOPER_ID)))
    expect(result.reused).toBe(false)
  })

  it('self-signed running + self-signed update: placed as before; the placed copy is not reused under the strict policy', async () => {
    signer = SELF_SIGNED
    expect((await stageRelease(layout, `v${version}`, version, source, run, signerPolicyFor(signerOf(SELF_SIGNED)))).reused).toBe(false)
    expect(await reasonOf(stageRelease(layout, `v${version}`, version, source, run, signerPolicyFor(null)))).toBe('update-untrusted-signer')
  })
})

describe('unreadable running signer (TODO 1383 review)', () => {
  const version = '0.29.0'
  const zip = releaseZipName(version)
  const bytes = Buffer.from('pretend zip')
  let dir: string
  let layout: InstallLayout
  let downloads: number

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'aios-signer-unreadable-')))
    const versionsDir = join(dir, 'root', 'versions')
    mkdirSync(versionsDir, { recursive: true })
    layout = { root: join(dir, 'root'), versionsDir, link: join(dir, 'Applications', 'Temoto.app'), repo: 'o/r', runningVersion: '0.28.0' }
    downloads = 0
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const source = {
    latestTag: async () => `v${version}`,
    download: async (_tag: string, _names: readonly string[], target: string) => {
      downloads += 1
      writeFileSync(join(target, zip), bytes)
      writeFileSync(join(target, 'SHA256SUMS'), `${createHash('sha256').update(bytes).digest('hex')}  ${zip}\n`)
    }
  }
  const run: CommandRunner = async (command, args) => {
    if (command === 'ditto') {
      const out = args[3] as string
      mkdirSync(join(out, 'Temoto.app', 'Contents'), { recursive: true })
      writeFileSync(join(out, 'Temoto.app', 'Contents', 'Info.plist'), 'plist')
      return { code: 0, stdout: '', stderr: '' }
    }
    if (command === 'codesign' && args[0] === '--verify') return { code: 0, stdout: '', stderr: '' }
    if (command === 'codesign') return { code: 0, stdout: '', stderr: DEVELOPER_ID }
    if (command === 'plutil') return { code: 0, stdout: `${version}\n`, stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const stage = (running: () => Promise<BundleSigner | null>): Promise<unknown> =>
    withRunningSignerPolicy(running, (policy) => stageRelease(layout, `v${version}`, version, source, run, policy))
  const codeOf = async (promise: Promise<unknown>): Promise<string | null> => {
    try {
      await promise
      return null
    } catch (err) {
      return parseReason((err as Error).message)?.code ?? null
    }
  }

  it('unreadable: skips with its own reason, fetches nothing, and keeps the placed version; the next round passes', async () => {
    await stage(async () => dev)
    const placed = join(layout.versionsDir, version, 'Temoto.app')
    expect(existsSync(placed)).toBe(true)
    downloads = 0
    expect(await codeOf(stage(async () => null))).toBe('update-running-signer-unreadable')
    expect(downloads).toBe(0)
    expect(existsSync(placed)).toBe(true)
    // Developer ID running + Developer ID update is not called untrusted because of one failed read
    expect(await codeOf(stage(async () => dev))).toBeNull()
    expect(downloads).toBe(0)
  })

  it('remembers the first successful read and does not read again; a failed read is not remembered', async () => {
    const reads: (BundleSigner | null)[] = [null, dev, self]
    let calls = 0
    const cached = rememberRunningSigner(async () => reads[calls++] ?? null)
    expect(await cached()).toBeNull()
    expect(await cached()).toEqual(dev)
    expect(await cached()).toEqual(dev)
    expect(calls).toBe(2)
  })
})
