/**
 * The waiting write proposals (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1). One subscription per window (`initProposals`); main sends the whole list on every change.
 * The window only ever sends back an id, the version hash it saw and the choice: what is executed is main's frozen row.
 */
import { create } from 'zustand'
import type { ProposalDecideResult, ProposalDecision, ProposalView } from '@shared/proposal.js'

interface ProposalState {
  readonly list: readonly ProposalView[]
  setList(list: readonly ProposalView[]): void
  decide(view: ProposalView, decision: ProposalDecision): Promise<ProposalDecideResult>
}

export const useProposals = create<ProposalState>((set) => ({
  list: [],
  setList: (list) => set({ list }),
  decide: async (view, decision) => {
    const result = await window.aios.proposals.decide({ id: view.id, hash: view.hash, decision })
    // The list is refreshed from main whatever the result (a refused decision usually means the row changed).
    void window.aios.proposals.list().then((list) => set({ list }))
    return result
  }
}))

let started = false

/** Subscribes once per window and loads the first list. */
export function initProposals(): void {
  if (started) return
  started = true
  if (!window.aios?.proposals) return
  window.aios.proposals.onChanged((list) => useProposals.getState().setList(list))
  void window.aios.proposals.list().then((list) => useProposals.getState().setList(list))
}

/** The number of proposals of a conversation that wait on a person (the list row's count). */
export function proposalCountOf(list: readonly ProposalView[], threadId: string): number {
  return list.filter((view) => view.threadId === threadId && (view.state === 'pending' || view.state === 'failed' || view.state === 'unknown')).length
}
