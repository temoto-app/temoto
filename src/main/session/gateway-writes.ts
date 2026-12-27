/**
 * The gateway's own tools that write a file the AI names (TODO 1523, ARCHITECTURE.md 7.6.11): `htmlToPdf` only. The approval inbox judges such a
 * call as **what the backend itself would have to ask for to do the same**: its file write of the output (`AgentAdapter.fileWriteCall`), and besides
 * (`also`) its read of the input and its request for a folder outside the working one, where it has those. The rules, the tools passed without asking,
 * the grant tables, strict mode and the marks are then one and the same table for both. Neutral: the names and arguments are the Adapter's.
 */
import { dirname } from 'node:path'
import type { JsonValue } from '@shared/agent.js'
import { GATEWAY_TOOL_PREFIX, type GrantSubject } from '@shared/thread.js'
import { pathToUri, uriToPath } from '../../common/uri.js'
import type { ResolvedGrantPath } from '../approval/grants.js'
import type { CompanionCall } from '../approval/broker.js'
import { isUnderFolder } from '../export/html-pdf-policy.js'
import type { FsAccess } from '../fs/access.js'
import type { AgentAdapter } from './types.js'
import { resolveToolPath } from './viewer-tools.js'

/** The gateway request kind and tool name. */
export const HTML_TO_PDF_TOOL = 'htmlToPdf'

const isHtmlToPdf = (toolName: string): boolean => toolName === `${GATEWAY_TOOL_PREFIX}${HTML_TO_PDF_TOOL}`

function pathArgument(input: unknown, key: string): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const value = (input as Record<string, unknown>)[key]
  if (typeof value !== 'string' || value.trim() === '') return null
  const raw = value.trim()
  if (!raw.startsWith('file:')) return raw
  try {
    return uriToPath(raw)
  } catch {
    return null
  }
}

/** The path a gateway tool would write (a relative one as it is, a `file:` URI as a path). null = not such a tool, or no readable path. */
export function gatewayWriteTarget(toolName: string, input: unknown): string | null {
  return isHtmlToPdf(toolName) ? pathArgument(input, 'output') : null
}

/** A tool call as the approval judges it. */
export interface JudgedCall {
  readonly toolName: string
  readonly input: JsonValue
}

/** The backend's file write a gateway call is judged as. null = judge the call as itself (not such a tool, or the backend names no write). */
export function judgedAsWrite(adapter: AgentAdapter | undefined, toolName: string, input: unknown): JudgedCall | null {
  const target = gatewayWriteTarget(toolName, input)
  return target === null ? null : (adapter?.fileWriteCall?.(target) ?? null)
}

/** The conversation, as far as the judgement of a path needs it. */
export interface GatewayWritePlace {
  readonly cwd: string
  /** The folders beside `cwd` this conversation may read without asking (what is passed to a backend that takes such folders). */
  readonly referenceDirs: () => readonly string[]
  readonly fs: Pick<FsAccess, 'assertAllowed'>
  /** `resolvedGrantPath`: absolute, links followed; null when it cannot be resolved. */
  readonly resolve: (path: string, cwd: string) => ResolvedGrantPath | null
}

export interface GatewayWriteJudgement {
  /** The write of the output. */
  readonly write: JudgedCall
  /** What else the call does, for the Broker's `alsoJudged`. */
  readonly also: readonly CompanionCall[]
  /** The kind of secret the input file is (TODO 1043). null = none. */
  readonly secretRead: string | null
}

/**
 * Everything one gateway write is judged as. null = judge the call as itself.
 *
 * - The read is asked about where the backend would ask: outside the working folder and the reference folders. Inside them the backend reads without
 *   a request, so there is nothing to be the same as. A secret counts as outside wherever it is.
 * - Paths are compared after following links. A path `FsAccess` refuses is not touched and counts as outside (the tool refuses it afterwards anyway).
 */
export function judgeGatewayWrite(adapter: AgentAdapter | undefined, toolName: string, input: unknown, place: GatewayWritePlace): GatewayWriteJudgement | null {
  const write = judgedAsWrite(adapter, toolName, input)
  if (adapter === undefined || write === null) return null
  const real = (path: string, access: 'read' | 'write'): ResolvedGrantPath | null => {
    try {
      place.fs.assertAllowed(pathToUri(path), false, access)
    } catch {
      return null
    }
    return place.resolve(path, place.cwd)
  }
  const roots = (dirs: readonly string[]): readonly string[] => dirs.map((dir) => real(dir, 'read')?.path ?? dir)
  const inside = (path: string | null, folders: readonly string[]): boolean =>
    path !== null && folders.some((folder) => path === folder || isUnderFolder(path, folder))
  const cwd = roots([place.cwd])
  const also: CompanionCall[] = []
  const outside = new Set<string>()
  let secretRead: string | null = null

  const source = resolveToolPath(pathArgument(input, 'path'), place.cwd)
  // An unreadable `path` reads nothing: the tool refuses it.
  if (source !== null) {
    const path = real(source, 'read')?.path ?? null
    for (const spelling of [source, path]) {
      const call: JudgedCall | null = spelling === null || secretRead !== null ? null : (adapter.fileReadCall?.(spelling) ?? null)
      if (call !== null) secretRead = adapter.secretReadAction?.(call.toolName, call.input) ?? null
    }
    const readable = inside(path, cwd) || (adapter.supports('extra-dirs') && inside(path, roots(place.referenceDirs())))
    const read = adapter.fileReadCall?.(path ?? source) ?? null
    if (read !== null && (!readable || secretRead !== null)) {
      const grantSubjectOf = (): GrantSubject | null => adapter.grantSubjectOf?.(read.toolName, read.input, (raw) => real(raw, 'read')) ?? null
      also.push({ ...read, grantSubjectOf })
    }
    if (!inside(path, cwd)) outside.add(dirname(path ?? source))
  }
  const target = resolveToolPath(pathArgument(input, 'output'), place.cwd)
  if (target !== null) {
    const path = real(target, 'write')?.path ?? null
    if (!inside(path, cwd)) outside.add(dirname(path ?? target))
  }
  for (const folder of outside) {
    const call = adapter.outsideFolderCall?.(folder) ?? null
    if (call !== null) also.push(call)
  }
  return { write, also, secretRead }
}
