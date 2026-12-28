/**
 * TODO 1535: why an automatic download (the app itself, 8.5; the agent CLI, 4.6.6) waits for another connection. Only automatic ones: a button the user
 * presses always downloads. The renderer's dictionary turns it into a sentence (`update.network.<hold>` / `agentUpdate.network.<hold>`).
 */
export type NetworkHold =
  /** Cellular, or tethering through a phone (macOS calls the connection "expensive") */
  | 'expensive'
  /** Low Data Mode is on for this connection */
  | 'constrained'
