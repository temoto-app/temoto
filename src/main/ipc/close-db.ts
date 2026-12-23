/**
 * TODO 1493 (12.9): no request from a renderer reaches the DB after it is closed.
 *
 * The windows are still alive while `before-quit` runs, so a renderer can send a write (the viewer history, a preference, ...) after `db.close()`.
 * Handlers are registered in many modules, so the gate is here, at the one place the DB is closed: every channel is answered by a no-op from
 * then on. It runs synchronously with the close, so no message is handled in between. A handler that was already running and is awaiting is not
 * covered (it has to look again after its await).
 */
export interface SilenceableIpc {
  removeHandler(channel: string): void
  handle(channel: string, listener: () => undefined): void
  removeAllListeners(channel: string): unknown
}

export function closeDbAndSilenceIpc(ipc: SilenceableIpc, channels: readonly string[], db: { close(): unknown } | null): void {
  for (const channel of channels) {
    // Removed rather than left without a handler: an `invoke` on a channel with no handler rejects and electron logs an error.
    ipc.removeHandler(channel)
    ipc.handle(channel, () => undefined)
    ipc.removeAllListeners(channel)
  }
  db?.close()
}
