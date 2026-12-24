// @vitest-environment jsdom
/**
 * TODO 1500: every "reveal in Finder" in the renderer goes through `revealInFinder`, which shows why nothing happened.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { revealInFinder } from '../src/renderer/src/reveal-in-finder.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { formatReason, parseReason } from '../src/shared/reason.js'

const reveal = vi.fn()

beforeEach(() => {
  reveal.mockReset()
  ;(window as unknown as { aios: unknown }).aios = { editor: { reveal } }
  useThreads.setState({ error: null })
})

describe('TODO 1500: revealInFinder', () => {
  it('shows nothing when the OS was asked', async () => {
    reveal.mockResolvedValue({ ok: true })
    await revealInFinder('file:///a/b.md')
    expect(reveal).toHaveBeenCalledWith('file:///a/b.md', false)
    expect(useThreads.getState().error).toBeNull()
  })

  it('puts the reason of a refusal in the band', async () => {
    const reason = formatReason('reveal-missing', { name: 'b.md' })
    reveal.mockResolvedValue({ ok: false, reason })
    await revealInFinder('file:///a/b.md')
    expect(useThreads.getState().error).toBe(reason)
  })

  it('says it failed when the IPC itself rejects', async () => {
    reveal.mockRejectedValue(new Error('gone'))
    await revealInFinder('file:///a/b.md', true)
    expect(parseReason(useThreads.getState().error ?? '')?.code).toBe('reveal-failed')
  })

  it('no other renderer file calls editor.reveal directly', () => {
    const root = 'src/renderer/src'
    const callers = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => /editor\s*\.\s*reveal\s*\(/.test(readFileSync(join(root, file), 'utf8')))
    expect(callers).toEqual(['reveal-in-finder.ts'])
  })
})
