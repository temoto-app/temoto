/**
 * Conversations held outside the app, as far as they may be taken in (TODO 1574). A named profile does not show them unless it asks to, so
 * the places that list, continue or index them get a store with nothing in it.
 *
 * An empty store and not null: with null the index never compares its rows with the list, and rows taken in while this was on would stay
 * (`removeVanishedTranscripts` drops them when the list is empty).
 *
 * What belongs to a conversation of this app (the past part it continued from, a tool result read for display) is not an import and keeps
 * using the backend's store directly.
 */
import type { TranscriptStore } from './types.js'

const NOTHING: TranscriptStore = {
  listFiles: () => Promise.resolve([]),
  readMessages: () => Promise.resolve(null),
  listSessions: () => Promise.resolve([]),
  findSession: () => Promise.resolve(null),
  describeUri: () => Promise.resolve(null),
  readHistory: () => Promise.resolve(null),
  lastResponseId: () => Promise.resolve(null),
  readMessageText: () => Promise.resolve({ text: null, stale: false, missing: true }),
  findToolResult: () => Promise.resolve(null)
}

/** The store to take conversations in from: the backend's own, or an empty one. null (a backend without transcripts) stays null. */
export function importableTranscripts(store: TranscriptStore | null, allowed: boolean): TranscriptStore | null {
  return store === null || allowed ? store : NOTHING
}
