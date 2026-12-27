import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectKeychainPrompt, keychainPromptExpected, readBundleSigner, readRunningSigner, rememberRunningSigner } from '../src/main/update/signer-change.js'
import { nextBundleOf, type InstallLayout, type LayoutFs } from '../src/main/update/layout.js'
import type { CommandRunner } from '../src/main/update/release-source.js'
import type { BundleSigner } from '../src/main/update/stage.js'

const devId: BundleSigner = { kind: 'developer-id', teamId: 'LVG3JZJZ3U' }
const selfSigned: BundleSigner = { kind: 'self-signed', name: 'aios dev' }
const adhoc: BundleSigner = { kind: 'adhoc' }

describe('keychainPromptExpected (TODO 1090)', () => {
  it('does not show it for the same signer', () => {
    expect(keychainPromptExpected(devId, { ...devId })).toBe(false)
    expect(keychainPromptExpected(selfSigned, { ...selfSigned })).toBe(false)
  })
  it('shows it when the signer changes', () => {
    expect(keychainPromptExpected(selfSigned, devId)).toBe(true)
    expect(keychainPromptExpected(devId, { kind: 'developer-id', teamId: 'OTHER00000' })).toBe(true)
    expect(keychainPromptExpected(selfSigned, { kind: 'self-signed', name: 'other' })).toBe(true)
  })
  it('is its own answer when either cannot be read', () => {
    expect(keychainPromptExpected(null, devId)).toBeNull()
    expect(keychainPromptExpected(devId, null)).toBeNull()
    expect(keychainPromptExpected(null, null)).toBeNull()
  })
  it('ad-hoc is not regarded as the same and is shown', () => {
    expect(keychainPromptExpected(adhoc, adhoc)).toBe(true)
    expect(keychainPromptExpected(devId, adhoc)).toBe(true)
    expect(keychainPromptExpected({ kind: 'other', authority: 'x', teamId: null }, { kind: 'other', authority: 'x', teamId: null })).toBe(true)
  })
})

const DEV_ID_DETAIL = [
  'Identifier=io.github.temoto-app.temoto',
  'Authority=Developer ID Application: Someone (LVG3JZJZ3U)',
  'Authority=Developer ID Certification Authority',
  'Authority=Apple Root CA',
  'TeamIdentifier=LVG3JZJZ3U'
].join('\n')
const SELF_DETAIL = ['Identifier=io.github.temoto-app.temoto', 'Authority=aios dev', 'TeamIdentifier=not set'].join('\n')

function runner(table: Record<string, { code: number; stderr: string } | 'throw'>): CommandRunner {
  return async (_command, args) => {
    const bundle = String(args[args.length - 1])
    const entry = table[bundle]
    if (entry === undefined || entry === 'throw') throw new Error('ENOENT')
    return { code: entry.code, stdout: '', stderr: entry.stderr }
  }
}

describe('readBundleSigner / detectKeychainPrompt', () => {
  it('reads the signer from the output of codesign', async () => {
    const run = runner({ '/a.app': { code: 0, stderr: DEV_ID_DETAIL } })
    expect(await readBundleSigner('/a.app', run)).toEqual(devId)
  })
  it('null when codesign fails or throws', async () => {
    const run = runner({ '/a.app': { code: 1, stderr: '' }, '/b.app': 'throw' })
    expect(await readBundleSigner('/a.app', run)).toBeNull()
    expect(await readBundleSigner('/b.app', run)).toBeNull()
  })
  it('compares the running signer with a .app', async () => {
    const run = runner({
      '/new.app': { code: 0, stderr: DEV_ID_DETAIL },
      '/new2.app': { code: 0, stderr: SELF_DETAIL }
    })
    const running = async (): Promise<BundleSigner> => selfSigned
    expect(await detectKeychainPrompt(running, '/new.app', run)).toBe(true)
    expect(await detectKeychainPrompt(running, '/new2.app', run)).toBe(false)
    expect(await detectKeychainPrompt(running, '/missing.app', run)).toBeNull()
  })
})

describe('the install location is reinstalled by hand with a newer version while the app runs (TODO 1416)', () => {
  const layout: InstallLayout = { root: '/r', versionsDir: '/r/versions', link: '/A/Temoto.app', repo: 'o/r', runningVersion: '0.28.0' }
  /** A real copy at the install location, which is also the path of the running .app. */
  function place() {
    const state = { version: '0.28.0', detail: SELF_DETAIL, reads: [] as string[], fails: 0 }
    const fs = {
      isSymlink: () => false,
      realpath: (path: string) => path,
      readText: () => `<key>CFBundleShortVersionString</key><string>${state.version}</string>`
    } as unknown as LayoutFs
    const run: CommandRunner = async (_command, args) => {
      state.reads.push(String(args.at(-1)))
      if (state.fails > 0) {
        state.fails -= 1
        throw new Error('timeout')
      }
      return { code: 0, stdout: '', stderr: state.detail }
    }
    const running = rememberRunningSigner(() => readRunningSigner(layout.link, '0.28.0', () => state.version, run))
    const prompt = () => detectKeychainPrompt(running, nextBundleOf(layout, '0.29.0', fs), run)
    const reinstall = (): void => {
      state.version = '0.29.0'
      state.detail = DEV_ID_DETAIL
    }
    return { state, running, prompt, reinstall, fs }
  }

  it('the signer read at launch is compared, so the change is seen', async () => {
    const p = place()
    await p.running()
    p.reinstall()
    expect(await p.prompt()).toBe(true)
    expect(p.state.reads).toEqual(['/A/Temoto.app', '/A/Temoto.app'])
  })

  it('if the read at launch failed, the reinstalled .app is not taken for the running one', async () => {
    const p = place()
    p.state.fails = 1
    expect(await p.running()).toBeNull()
    p.reinstall()
    expect(await p.prompt()).toBeNull()
  })

  it('src/main/update/ipc.ts reads the running signer at launch and compares with that one', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'main', 'update', 'ipc.ts'), 'utf8')
    expect(source).toContain('rememberRunningSigner(() => readRunningSigner(runningBundle(), app.getVersion(), bundleVersion, runCommand))')
    expect(source).toContain('  if (layout !== null) void runningSigner()\n')
    expect(source).toContain('detectKeychainPrompt(runningSigner, nextBundleOf(layout, version), runCommand)')
  })

  it('the next .app is the version directory until the install location holds that version or a newer one', () => {
    const p = place()
    expect(nextBundleOf(layout, '0.29.0', p.fs)).toBe('/r/versions/0.29.0/Temoto.app')
    p.reinstall()
    expect(nextBundleOf(layout, '0.29.0', p.fs)).toBe('/A/Temoto.app')
    expect(nextBundleOf(layout, '0.28.5', p.fs)).toBe('/A/Temoto.app')
    expect(nextBundleOf(layout, '0.30.0', p.fs)).toBe('/r/versions/0.30.0/Temoto.app')
  })
})
