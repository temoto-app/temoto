/**
 * When the AI's `openFile` opens an HTML file in the isolated local page of the Web view, scripts running, without a press (TODO 1575, owner
 * decision 2027-01-01, ARCHITECTURE 5.2.1 "local HTML"). **Does not import electron**; `register.ts` runs it with the real file system.
 *
 * The exception is narrow: an HTML file **this conversation's AI wrote itself, under this conversation's working folder**. Everything else
 * stays in Preview (no error). Every fact comes from main: the caller passes no wish of the model or of the renderer, only what main knows
 * about the conversation. When in doubt the answer is Preview.
 */
import { sep } from 'node:path'
import type { LocalHtmlRefusal } from '@shared/local-html.js'
import { sha256Of } from '../session/written-html.js'
import { checkLocalHtmlFile, type LocalHtmlFs } from './local-html.js'

/** The viewer whose table of extensions applies (`OPEN_IN_WEB_VIEW_EXTENSIONS_BY_PLUGIN`): the same files the heading button opens. */
export const HTML_VIEWER_ID = 'aios.html'

/** Why a conversation's own pages may not run now (`SessionManager.agentPageBlock`). `gone`: no such conversation, or it cannot be told. */
export type AgentPageBlock = 'strict' | 'unattended' | 'secret-read' | 'os-sandbox' | 'gone'

/** What main knows about the conversations. Asked when a page opens **and for every request it makes while it is open** (`register.ts`). */
export interface AgentPageAuthority {
  /** Why the conversation's pages may not run at this moment, or null if they may. */
  blocked(threadId: string): AgentPageBlock | null
  /** The sha256 of what the conversation's AI wrote at this real path, or null (`WrittenHtmlTracker`). */
  written(threadId: string, realPath: string): string | null
}

/** The call (`GatewayRequests`, the `openFile` branch only). */
export interface AgentLocalHtmlRequest {
  /** The file, after the choke point of `openFile`. */
  readonly uri: string
  readonly threadId: string
  /** The folder the conversation really runs in (its worktree if it moved into one). Not the reference folders. */
  readonly cwd: string
  /** The call names a place in the file (`line` / `page` / `highlight`): only Preview / Source can show it. */
  readonly positioned: boolean
}

/** Why an HTML file stayed in Preview (logged, never shown). */
export type AgentLocalHtmlReason =
  | LocalHtmlRefusal
  | AgentPageBlock
  | 'positioned'
  | 'no-folder'
  | 'broad-folder'
  | 'outside-folder'
  | 'not-written'
  | 'no-script'

export interface AgentLocalHtmlDeps extends LocalHtmlFs, AgentPageAuthority {
  /** `isBroadFolder` with this machine's home and temp folders. */
  isBroadFolder(realDir: string): boolean
  /** The whole file, bounded and without following a final symlink (`readServed`). Throws. */
  read(realPath: string): Promise<Uint8Array>
}

export type AgentLocalHtmlDecision =
  | { readonly ok: true; readonly path: string; readonly fileUri: string }
  | { readonly ok: false; readonly reason: AgentLocalHtmlReason }

/** The decision. The file itself is read last, only when everything else holds. */
export async function decideAgentLocalHtml(deps: AgentLocalHtmlDeps, request: AgentLocalHtmlRequest): Promise<AgentLocalHtmlDecision> {
  const no = (reason: AgentLocalHtmlReason): AgentLocalHtmlDecision => ({ ok: false, reason })
  if (request.positioned) return no('positioned')
  const before = deps.blocked(request.threadId)
  if (before !== null) return no(before)
  const checked = checkLocalHtmlFile(deps, request.uri, HTML_VIEWER_ID)
  if (!checked.ok) return checked
  let folder: string
  try {
    folder = deps.realpath(request.cwd)
  } catch {
    return no('no-folder')
  }
  if (deps.isBroadFolder(folder)) return no('broad-folder')
  // Both are real paths in the spelling the disk has, so they are compared as they are (folding the case could only let more through).
  if (!checked.path.startsWith(folder + sep)) return no('outside-folder')
  const written = deps.written(request.threadId, checked.path)
  if (written === null) return no('not-written')
  let bytes: Uint8Array
  try {
    bytes = await deps.read(checked.path)
  } catch {
    return no('missing')
  }
  if (sha256Of(bytes) !== written) return no('not-written')
  if (!hasScript(bytes)) return no('no-script')
  // The conversation may have changed while the file was read.
  const after = deps.blocked(request.threadId)
  return after === null ? checked : no(after)
}

/** Whether the bytes contain `<script` in any case. An encoding that does not spell it in ASCII bytes (UTF-16) counts as none (Preview). */
export function hasScript(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1').toLowerCase().includes('<script')
}
