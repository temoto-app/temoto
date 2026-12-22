/**
 * A save that stopped partway and whose previous contents could not be written back (`damaged`, TODO 1465) must never pass silently: the
 * draft is then possibly the only good copy. The URI is marked in the store (the conflict band and the pane word their warning by it, and a
 * write that succeeds or a discarded draft clears it), and unless the pane is showing that file, the band at the top of the window names it.
 */
import { formatReason } from '@shared/reason.js'
import { uriBasename } from '@shared/uri.js'
import { useStore } from './store.js'
import { useThreads } from './threadStore.js'

export function reportDamagedSave(uri: string, shownInPane: boolean): void {
  useStore.getState().noteDamaged(uri)
  if (!shownInPane) useThreads.setState({ error: formatReason('viewer-save-damaged', { name: uriBasename(uri) }) })
}
