/**
 * The one way the renderer asks main to reveal something in Finder (TODO 1500): a refusal is shown in the band, so no button
 * or menu item fails silently. `test/reveal-in-finder.test.ts` checks that nothing else calls `editor.reveal`.
 */
import { formatReason } from '@shared/reason.js'
import { uriBasename } from '@shared/uri.js'
import { notify } from './markdown-link.js'

export async function revealInFinder(uri: string, asDirectory = false): Promise<void> {
  try {
    const result = await window.aios.editor.reveal(uri, asDirectory)
    if (!result.ok) notify(result.reason)
  } catch {
    notify(formatReason('reveal-failed', { name: uriBasename(uri) }))
  }
}
