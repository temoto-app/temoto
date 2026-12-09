/**
 * The IPC for write proposals (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1). Connects `ProposalService` (independent of electron) to ipcMain.
 *
 * **This is the only way a proposal is decided.** Nothing the AI, an extension, a plugin viewer or an unattended turn can reach calls `decide`: the channel exists only on
 * the main windows' `window.aios` (preload), and the value that comes back is re-checked here (12.7) - an id, the 64-hex version hash and `execute` / `decline`. No content
 * is accepted from the window: main runs the frozen row.
 */
import { ipcMain, type WebContents } from 'electron'
import { IpcChannel, IpcEvent } from '@shared/ipc.js'
import { checkProposalDecideInput, type ProposalDecideResult, type ProposalView } from '@shared/proposal.js'
import { reasonError } from '@shared/reason.js'
import type { ProposalService } from './service.js'

export function registerProposalHandlers(service: ProposalService): void {
  ipcMain.handle(IpcChannel.proposalList, (): readonly ProposalView[] => service.list())
  ipcMain.handle(IpcChannel.proposalDecide, (_event, raw: unknown): Promise<ProposalDecideResult> => {
    const input = checkProposalDecideInput(raw)
    if (input === null) throw reasonError('invalid-value', { field: 'proposal' })
    return service.decide(input)
  })
}

/** When the list changes, to all windows. */
export function pushProposals(list: readonly ProposalView[], targets: readonly WebContents[]): void {
  for (const contents of targets) {
    if (!contents.isDestroyed()) contents.send(IpcEvent.proposalChanged, list)
  }
}
