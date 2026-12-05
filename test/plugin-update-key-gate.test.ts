/**
 * TODO 1379: a distributed build with no embedded extension signing key refuses every extension update (one gate in `PluginReleaseCatalog`).
 * No gh, no network, no model.
 */
import { describe, expect, it, vi } from 'vitest'
import { pluginAssetName, type PluginVersionTable } from '../src/shared/plugin-update.js'
import { parseReason } from '../src/shared/reason.js'
import { PluginReleaseCatalog } from '../src/main/update/plugin-versions.js'
import { PLUGIN_SIGNING_PUBLIC_KEYS, pluginUpdatesAllowed } from '../src/main/update/sums-signature.js'

const SHA = 'a'.repeat(64)
const table: PluginVersionTable = {
  format: 1,
  aios: '0.72.0',
  plugins: { 'aios.text': { version: '1.1.0', asset: pluginAssetName('aios.text', '1.1.0'), sha256: SHA } }
}
const plugin = { id: 'aios.text', version: '1.0.0', bundled: true }

async function ready(configure: (catalog: PluginReleaseCatalog) => void): Promise<PluginReleaseCatalog> {
  const catalog = new PluginReleaseCatalog(() => undefined)
  configure(catalog)
  await catalog.releaseChecked({ tag: 'v0.72.0' }, async () => table)
  return catalog
}

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (err) {
    return parseReason((err as Error).message)?.code ?? null
  }
}

describe('extension update key gate (TODO 1379)', () => {
  it('the judgement looks only at whether the key array is empty', () => {
    expect(pluginUpdatesAllowed([])).toBe(false)
    expect(pluginUpdatesAllowed(['AAAA'])).toBe(true)
    expect(pluginUpdatesAllowed(['AAAA', 'BBBB'])).toBe(true)
    // The shipped array is the default (empty today; it unlocks by itself when a key is embedded).
    expect(pluginUpdatesAllowed()).toBe(PLUGIN_SIGNING_PUBLIC_KEYS.length > 0)
  })

  it('distributed build with no key: update, update all, and the badge all refuse with the same reason', async () => {
    const catalog = await ready((c) => c.requireSigningKeys([]))
    const install = vi.fn(async () => undefined)
    expect(await codeOf(catalog.update(plugin, install))).toBe('plugin-update-no-signing-key')
    expect(await codeOf(catalog.updateAll(() => [plugin], install))).toBe('plugin-update-no-signing-key')
    expect(install).not.toHaveBeenCalled()
    expect(catalog.updateOf(plugin)).toMatchObject({ state: 'unknown', reason: 'unsigned-build' })
  })

  it('distributed build with a key: updates work as before', async () => {
    const catalog = await ready((c) => c.requireSigningKeys(['AAAA']))
    const install = vi.fn(async () => undefined)
    expect(catalog.updateOf(plugin)).toMatchObject({ state: 'available', installable: true })
    await catalog.update(plugin, install)
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('dev / shell (unsupported) keep their own answer, not the key reason', async () => {
    const catalog = new PluginReleaseCatalog(() => undefined)
    catalog.setUnsupported('dev')
    expect(await codeOf(catalog.update(plugin, async () => undefined))).toBe('update-unsupported')
    expect(catalog.updateOf(plugin)).toMatchObject({ reason: 'unsupported', updateUnsupported: 'dev' })
  })

  it('a catalog that was never marked as distributed is not gated (unit-test and unsupported forms)', async () => {
    const catalog = await ready(() => undefined)
    const install = vi.fn(async () => undefined)
    await catalog.update(plugin, install)
    expect(install).toHaveBeenCalledTimes(1)
  })
})
