/**
 * TODO 1573: what the scheduler asks the conversations about a "send later" (TODO 989, ARCHITECTURE.md 6.2.4). Implemented by `SessionManager.laterThreads`.
 */
import type { LaterOrigin, StoredLaterAction } from './store.js'

/** The message of a reservation. */
export type LaterMessage = Pick<StoredLaterAction, 'text' | 'attachments'>

/** A reservation whose conversation is gone. */
export interface LostLater {
  /** The conversation as it was, or null for a reservation made before that was recorded. */
  readonly origin: LaterOrigin | null
  readonly message: LaterMessage
}

export interface LaterThreads {
  /** Whether nothing is left of the conversation. False for one in the deleted list: restoring it brings its reservations back. */
  isGone(threadId: string): boolean
  /** What to remember of the conversation with a new reservation. */
  originOf(threadId: string): LaterOrigin | null
  /**
   * Make a new conversation with the same settings and folder (without a folder if that cannot be done), then, in one transaction, call `adopt` with its
   * id and mark it unread with the line that the message was not sent. If `adopt` says false, no conversation is left. Nothing is sent. Throws
   * `RunNotStartedError` during shutdown.
   */
  recover(lost: LostLater, adopt: (threadId: string) => boolean): Promise<void>
  /** The reservations of the conversation changed: the first one left (it names a conversation without a title), or null when none is. */
  setTitle(threadId: string, message: LaterMessage | null): void
}
