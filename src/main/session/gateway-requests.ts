/**
 * The gateway -> main entry point (item 97 / 7.6, TODO 578 (e)). The body of `SessionManager.handleGatewayRequest`
 * was split out here: approval requests and choice questions (`approve` / `approveCancelled`), the search tools
 * (`search` / `getDocument` / `getDocumentText` / `getChunk`, 7.6.1), the ViewerPane tools
 * (`openFile` / `closeFile` / `listOpenFiles` / `openUrl` / `openDiff` / `getOpenUrlText`, 7.6.2), and the draft conflict notice (7.6.3).
 *
 * **It does not touch electron or the DB directly**: the `SessionManager` state (live connections, the send queue,
 * approvals, the index, the ViewerPane) is touched only through `GatewayRequestHost`. In the constructor of
 * `manager.ts`, `SessionManager` just builds a bundle of closures in this shape (a thin host that does not leak
 * the `this` private fields as they are) and passes it in; the public `handleGatewayRequest` entry point is
 * unchanged. Behavior is the same as before the move.
 */
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import type { ResolvedGrantPath } from '../approval/grants.js'
import { stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import type { AiosEvent, ApprovalOutcome, JsonValue } from '@shared/agent.js'
import type { DiffPayload } from '@shared/plugin.js'
import type { FileEntry } from '@shared/types.js'
import { reasonError } from '@shared/reason.js'
import { mayOpenInWebView } from '@shared/local-html.js'
import { isWebViewerUrl, MAX_EXTERNAL_URL_LENGTH } from '@shared/open-external.js'
import {
  GATEWAY_TOOL_PREFIX,
  workingCwdUri,
  type ApprovalScheduleDetail,
  type ApprovalSiteConsentReason,
  type ApprovalSubtask,
  type GrantSubject,
  type PendingViewerDiff,
  type SessionState,
  type Thread,
  type ViewerCommand,
  type ViewerCommandOutcome
} from '@shared/thread.js'
import { log } from '../../common/logger.js'
import { pathToUri, uriToPath, foldPath } from '../../common/uri.js'
import { fallbackApprovalReply, type ApprovalCancelReason } from '../approval/reply.js'
import type { ApprovalRequestInput, ApprovalRequestMatch, ApprovalResult, ApprovalRole } from '../approval/broker.js'
import type { GatewayRequest } from '../approval/server.js'
import type { IndexClient } from '../index/client.js'
import type { FsAccess } from '../fs/access.js'
import { ASK_TOOL, isAnswerRequest, questionsOf } from '../approval/questions.js'
import { isGitRev, readFileAtRevision, type GitShowFailure } from '../git/show.js'
import { MAX_OPEN_DIFF_BYTES, decodeText, readDiffText, type DiffTextFailure } from '../git/changed-diff.js'
import { MAX_VIEWER_HIGHLIGHT, resolveToolPath } from './viewer-tools.js'
import { PendingDiffs } from './pending-diffs.js'
import {
  BUNDLE_START_LABEL,
  bundleQuestionInput,
  parseBundles,
  type BundleSpec,
  type StartBundlesResult
} from './bundles.js'
import type { AgentAdapter } from './types.js'
import { HTML_TO_PDF_TOOL, gatewayWriteTarget, judgeGatewayWrite } from './gateway-writes.js'
import { HtmlPdfError, type HtmlPdfFailure, type HtmlToPdf } from '../export/html-to-pdf.js'
import { checkPreview, type ProposeResult } from '../proposal/service.js'
import { sanitizeLine } from '@shared/proposal.js'
import type { AiReminderGate } from '../schedule/ai-reminders.js'
import type { AiScheduleDefaults, AiScheduleGate } from '../schedule/ai-schedules.js'
import { checkSettingName, isGatedSettingName, type AgentSettings } from '../agent-settings.js'
import { consentSummary, type PluginToolRelay, type ResolvedPluginTool } from '../plugin/tools.js'
import { webHostOf } from '@shared/web-view.js'
import type { ViewerShownReport, ViewerShownSelection } from '@shared/viewer-shown.js'
import { foldLine, redactLine, redactText } from '../../common/redact.js'
import type { ScreenshotFailure, ScreenshotOutcome } from './viewer-screenshot.js'
import {
  DEFAULT_PAGE_TEXT_SLICE_BYTES,
  MAX_PAGE_TEXT_SLICE_BYTES,
  MIN_PAGE_TEXT_SLICE_BYTES,
  pickWebTab,
  slicePageText,
  tidyPageText,
  uniqueWebTabs,
  type ReadableWebTab,
  type TabTextFailure,
  type TabTextOutcome
} from '../web/page-text.js'
import { isInnerAgentHostKey, isPlainHttp } from '../web/agent-hosts.js'
import { HTML_VIEWER_ID, type AgentLocalHtmlReason, type AgentLocalHtmlRequest } from '../web/agent-local-html.js'
import type { AgentSiteResult } from '../web/agent-address.js'
import type { AgentHostLevel } from '@shared/agent-browser.js'
import {
  BROWSER_ADDRESS_UNKNOWN_MESSAGE,
  BROWSER_KINDS,
  BROWSER_READ_KINDS,
  BROWSER_TEXT_KIND,
  BROWSER_UNATTENDED_MESSAGE,
  agentHostConsentSummary,
  cardUrl,
  listedAgentTab,
  runBrowserTool,
  type BrowserToolDeps,
  type GatewayAgentBrowser
} from './gateway-browser.js'
import { clipSearchQuery, MAX_SEARCH_QUERY_CHARS, MAX_SEARCH_QUERY_WORDS } from '@shared/search-limits.js'

/** The gateway's ViewerPane tools (7.6.2). Handled through a different entry point from the search tools. */
const GATEWAY_VIEWER_KINDS: ReadonlySet<string> = new Set([
  'openFile',
  'closeFile',
  'listOpenFiles',
  'openUrl',
  'openDiff',
  'getOpenUrlText',
  'getViewerScreenshot'
])

/** A failure of `git show` -> a fixed English sentence returned to the model (TODO 826). */
const GIT_SHOW_ERRORS: Readonly<Record<GitShowFailure, string>> = {
  missing: 'git is not available',
  'not-a-repo': 'the file is not in a git repository',
  'not-found': 'the file or the revision was not found in git',
  timeout: 'git took too long',
  'too-large': 'the file is too large to compare',
  'invalid-rev': 'invalid git revision',
  error: 'git failed'
}

/** A failure to read one side of `openDiff` -> a fixed English sentence. The reason of a refusal (an exclusion rule's name) is not passed to the model. */
const DIFF_TEXT_ERRORS: Readonly<Record<DiffTextFailure, string>> = {
  denied: 'this path is not allowed',
  'not-found': 'file not found',
  directory: 'this is a directory, not a file',
  'not-regular': 'not a regular file',
  'too-large': 'the file is too large to compare',
  binary: 'binary files cannot be compared'
}

/** A short name with the parent folder name (`src/a.ts`). `DiffSide.name` carries no absolute path. */
function shortName(path: string): string {
  return `${basename(dirname(path))}/${basename(path)}`
}

/** One hit of the gateway's `searchFiles` (TODO 1158). `id` is a document id that can be passed to `getDocument`, `path` is an absolute path that can be passed to `openFile`. */
interface GatewayFileHit {
  readonly id?: string
  readonly uri: string
  readonly path: string
  readonly name: string
  readonly kind: 'file' | 'directory'
  readonly size: number
  readonly modified_at: number
}

/**
 * The built-in sources the gateway's search can narrow by (item 86). Main does not trust the gateway, so this is closed by an allowlist.
 * TODO 1225: in addition, it can narrow by the index source declared by a currently enabled extension (`GatewayRequestHost.pluginIndexSources`).
 */
const GATEWAY_SEARCH_SOURCES: ReadonlySet<string> = new Set(['fs', 'conversation', 'transcript'])
/** Told to the model when its query was cut (TODO 1569): the results match the beginning only, not the whole query. */
const QUERY_CLIPPED_NOTE =
  `The query was too long: only its beginning (at most ${MAX_SEARCH_QUERY_CHARS} characters and ${MAX_SEARCH_QUERY_WORDS} words) was searched. ` +
  'Search again with fewer, more specific words.'

/**
 * The conversation's working folder (TODO 633). If it moved into a worktree, that path: derived the same way as
 * `SessionManager.workingCwdOf` / the spawn cwd (`workingCwdUri`). The CLI runs here, so a relative path the model passes is resolved here too.
 */
function workingCwdOf(thread: Thread): string {
  return uriToPath(workingCwdUri(thread))
}

/** Whether it is a safe integer with `min ≤ value ≤ max` (item 86). NaN / Infinity / fractions are false. `manager.ts` has the same definition. */
function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

/** The longest one-line summary (characters). */
const SUMMARY_MAX = 200

/** The argument a summary is made from: the first of the main keys, else the first string. Null if there is none. */
function summaryArgument(input: JsonValue): { readonly key: string; readonly value: string } | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const args = input as Record<string, JsonValue>
  for (const key of ['command', 'file_path', 'path', 'url', 'pattern', 'query', ...Object.keys(args)]) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return { key, value }
  }
  return null
}

/**
 * A one-line summary of an approval request. Picks the main values of the tool arguments. **As it is, for the approval frame only** (owner
 * decision 2026-12-26, TODO 1512): anything that is kept or shown elsewhere uses `summarizeForRecord`.
 */
export function summarize(input: JsonValue): string {
  const picked = summaryArgument(input)
  return picked === null ? '' : foldLine(picked.value).slice(0, SUMMARY_MAX)
}

/**
 * The same summary for the record (TODO 1516): masked **before** it is cut, and together with its key. The store masks what it is given, but
 * from a cut line it can no longer recognise a secret that crossed the cut, nor from a bare value that its key was `password`.
 * `redactLine` does the masking (the order is explained there).
 */
export function summarizeForRecord(input: JsonValue): string {
  const picked = summaryArgument(input)
  return picked === null ? '' : redactLine(picked.key, picked.value).slice(0, SUMMARY_MAX)
}

/** The two forms of one request's summary (TODO 1516). The frame gets `shown`; the `permission_request` event (DB, conversation) only `recorded`. */
interface RequestSummary {
  readonly shown: string
  readonly recorded: string
}

const summaryOfInput = (input: JsonValue): RequestSummary => ({ shown: summarize(input), recorded: summarizeForRecord(input) })

/** A text that is whole (not cut from arguments): masking it as it is suffices. */
const summaryOfText = (text: string): RequestSummary => ({ shown: text, recorded: redactText(text).text })

const mapSummary = (summary: RequestSummary, change: (text: string) => string): RequestSummary => ({
  shown: change(summary.shown),
  recorded: change(summary.recorded)
})

/**
 * Only the fields of one `SessionManager.live` entry that this entry point reads and writes. It is passed as a
 * **reference to the same object**, so a change here takes effect on the `SessionManager` side as it is (the same
 * as before: it touches the `Live` stored in the Map directly).
 */
export interface GatewayLiveHandle {
  state: SessionState
  planMode: boolean
  /** Whether this process was started with the OS sandbox enabled (TODO 1106). Omitted means false. */
  readonly osSandbox?: boolean
  readonly pendingApprovals: Set<string>
}

/**
 * What `GatewayRequests` borrows from `SessionManager`. **`SessionManager` does not pass `this` as it is; it builds a
 * small bundle of closures in this shape**, so as not to expose private fields. `store` / `views` / `draftConflicts` /
 * `index` / `fs` / `broker` are internal-only entry points where it is fine to pass the real objects `SessionManager`
 * keeps (by reference), so they are narrowed with `Pick`.
 */
export interface GatewayRequestHost {
  /** Whether shutdown has started (12.9). */
  isStopped(): boolean
  /** aios session ID -> thread ID. */
  threadIdForSession(sessionId: string): string | undefined
  getThread(threadId: string): Thread | null
  getAdapter(backend: string): AgentAdapter | undefined
  /** The record of the running process (undefined if none = no process is up). */
  getLive(threadId: string): GatewayLiveHandle | undefined
  /** Whether that thread's send queue is waiting for the `result` of the input written to stdin. */
  isQueueAwaitingResult(threadId: string): boolean
  hasPlanMode(threadId: string): boolean
  clearPlanMode(threadId: string): void
  /** Looks up the child that issued an approval request from its `tool_use_id` (item 93). */
  subtaskOfToolUse(threadId: string, toolUseId: string | null): ApprovalSubtask | null
  /** Batches the distribution to the renderer and the save to the DB on the same 16 ms cycle (`SessionManager.record`). */
  record(threadId: string, event: AiosEvent): void
  /** Distribution for one thread only (item 75). */
  emitThread(threadId: string): void
  requestApproval(input: ApprovalRequestInput): Promise<ApprovalResult>
  cancelApprovalRequest(threadId: string, match: ApprovalRequestMatch, reason: ApprovalCancelReason): boolean
  /** TODO 1407 (6): how many times the conversation's approvals were cancelled (interrupt, stop, removal). Omitted means never. */
  approvalCancelEpoch?(threadId: string): number
  /** The list of windows showing that thread (`webContents.id`). */
  viewsOf(threadId: string): readonly number[]
  /** One of those windows (foreground -> the window that last got focus -> the first). null if none (for `openSettings`, TODO 1060). */
  primaryViewOf(threadId: string): number | null
  /** Window -> the thread it shows, for all of them (for the "other windows" of `listOpenFiles`). */
  allViewEntries(): readonly (readonly [number, string])[]
  /** Delivers a ViewerPane instruction to a window (`webContents.id`) (omitted in some configurations, in which nothing is delivered). */
  onViewerCommand(viewId: number, command: ViewerCommand): void
  /**
   * TODO 1061 (3): what window `viewId`'s ViewerPane currently has in front (the renderer's notice). Returned only when
   * that window is showing `threadId` and the notice is for that conversation (otherwise, or if no notice has arrived yet, null = unknown). Omitted means "unknown".
   */
  viewerShown?(viewId: number, threadId: string): ViewerShownReport | null
  /** TODO 832 (1): whether the file the window is viewing now has an unsaved draft (`DraftConflictTracker.hasCurrent`). */
  hasViewerDraft(viewId: number): boolean
  /** TODO 832 (1): registers the wait for the window's reply to an "open" (`ViewerCommandReplies.expect`). Call it before sending the instruction. */
  expectViewerReplies(viewIds: readonly number[]): {
    readonly id: string
    readonly done: Promise<ReadonlyMap<number, ViewerCommandOutcome>>
  }
  /** Conflict with a window's draft (7.6.3). Returns only the windows that matched. */
  conflictingViews(viewIds: readonly number[], targetUri: string): readonly number[]
  /** The thread's ViewerPane memory (item 63). `SessionManager.setViewerState` itself. */
  setViewerState(threadId: string, uri: string | null, highlight: string | null): void
  /** Bundle conversations (TODO 633 stage 3, 7.6.6): the "how many can be created at once" setting. */
  bundleMax(): number
  /** The check before asking the user (count, usage limit, shutdown). null if it passes, the reason if refused. */
  bundlePrecheck(count: number, parent: Thread): string | null
  /** After approval: creates a conversation for each bundle and sends the instructions. */
  startBundles(parentId: string, bundles: readonly BundleSpec[]): Promise<StartBundlesResult>
  readonly index: Pick<IndexClient, 'search' | 'searchFilesForAgent' | 'getDocument' | 'getDocumentText' | 'getChunk' | 'resolveDocument'>
  readonly fs: Pick<FsAccess, 'assertAllowed'>
  /** Relay of plugin tools (TODO 847, 7.6.7). If absent, no plugin tool is exposed at all. */
  readonly pluginTools?: Pick<PluginToolRelay, 'list' | 'lookup' | 'prepare' | 'recordDenied' | 'run' | 'grantConsent' | 'previewProposal' | 'executeProposal'>
  /**
   * Approval deadline (TODO 959): for an unattended turn, the deadline fixed when the turn was started (epoch ms) - in a scheduled job's
   * conversation a little before the job's next scheduled time, in a trigger's or an unattended bundle's a fixed wait. TODO 1289
   * (code-review, wave 97 fix Y): every unattended turn (`isUnattendedTurn`), not only the first one. An attended turn, or a job with no
   * next schedule, null (= no limit on the wait). Omitted means null.
   */
  approvalDeadline?(threadId: string): number | null
  /**
   * TODO 983 (4.2.5): this conversation's approval role, from `threads.role_id` (a Teammate, stage 4) and `threads.schedule_job_id` (a job, stages 1-3).
   * A gone Teammate or job contributes no key (an old conversation with only the mark left does not look up the table). null for a conversation with neither
   * (a normal conversation, a trigger). Omitted means null.
   */
  roleOf?(threadId: string): ApprovalRole | null
  /**
   * TODO 1043: whether the thread has read a secret (a mark in the Broker's memory). If true, `openUrl` and plugin tools are also asked in the approval inbox. Omitted means false.
   */
  hasReadSecret?(threadId: string): boolean
  /** TODO 1575: a tool call is asking to run: what an edit of the AI's own HTML file is about to change is read now, before the answer. */
  noteToolCall?(threadId: string, toolName: string, toolUseId: string, input: unknown): void
  /**
   * TODO 1052: a window's (`webContents.id`) Web tabs (`WebViewHandle` in `src/main/web/register.ts`). If omitted, Web tabs are
   * not listed in `listOpenFiles`, and `getOpenUrlText` refuses.
   */
  readonly webTabs?: GatewayWebTabs
  /**
   * TODO 1052: first-time consent to reading the body of a Web tab (one per app setting, `web.tabReadConsent`). If omitted it cannot be recorded,
   * so it is asked every time.
   */
  readonly webTabReadConsent?: { granted(): boolean; grant(): void }
  /** TODO 1061 (1): the entry point that captures the ViewerPane's rendering. If omitted, `getViewerScreenshot` refuses (tests). */
  readonly viewerCapture?: GatewayViewerCapture
  /** TODO 1523: the folders beside the working one that this conversation's backend reads without asking (absolute paths). Omitted = none. */
  referenceDirsOf?(thread: Thread): readonly string[]
  /** TODO 1523 (7.6.11): turns an HTML file into a PDF. If omitted, `htmlToPdf` refuses (tests). */
  readonly htmlToPdf?: Pick<HtmlToPdf, 'convert'>
  /** TODO 1052: the wait for a tab to appear right after `openUrl`. If omitted, `setTimeout`. Tests resolve it immediately. */
  sleep?(ms: number): Promise<void>
  /**
   * TODO 1060: the entry point that reads and changes aios's own settings (`getSettings` / `setSetting`, 7.6.8). The composition root wires it
   * later, so it is received as a function. If omitted or null, both tools refuse (tests, mid-startup).
   */
  appSettings?(): AgentSettings | null
  /**
   * TODO 1265 (7.6.9): the entry that registers notification-only reminders for the AI (`addReminder` / `listReminders` / `cancelReminder`). The composition root wires it
   * later (the scheduler is created after the session manager). If omitted or null, the three tools refuse.
   */
  aiReminders?(): AiReminderGate | null
  /**
   * TODO 1497 (7.6.9): the entry that registers scheduled prompt jobs for the AI (`addSchedule` / `listSchedules`), and what such a job takes from the
   * conversation and the settings. Wired later, like `aiReminders`. If omitted or null, both tools refuse.
   */
  aiSchedules?(): AiScheduleGate | null
  aiScheduleDefaults?(thread: Thread): AiScheduleDefaults
  /**
   * TODO 1216 (6.2.6): whether that conversation is in the middle of a trigger's first (unattended) turn. While true it is **read-only**: anything outside the table of
   * read tools (`unattendedAllows`) is refused without asking (nobody would answer, so refuse and move on rather than stall on a pending approval). Omitted means false.
   */
  isUnattendedReadOnly?(threadId: string): boolean
  /**
   * Code-review (wave 96 fix Y): whether that conversation is in any unattended turn - a trigger's first turn (as above) **or a scheduled job's
   * first turn** (`SessionManager.isUnattended`). Wider than `isUnattendedReadOnly`: a scheduled turn may write files, but nobody is watching
   * it, so the reminder tools refuse it (ARCHITECTURE 7.6.9). Omitted means "same as `isUnattendedReadOnly`".
   * TODO 1289: also any later turn of a conversation started without a person (scheduled job, trigger, bundle of an unattended turn)
   * that a person did not start on the spot (`SessionManager.isUnattendedTurnNow`). `setSetting` refuses and `openUrl` asks while true.
   */
  isUnattendedTurn?(threadId: string): boolean
  /**
   * TODO 1227 (owner decision 2026-11-13): in an unattended read-only conversation, whether the rule of the trigger that started the conversation allows
   * tool `toolName` (the declared name) of the **non-bundled** extension `pluginId`. Limited to the tools of the extension that emitted the event itself
   * (`SessionManager.triggerRuleAllowsTool`). `fingerprint` is the fingerprint of the currently loaded tool declaration (fix X), and
   * the rule's permission is looked up by the pair of name and this fingerprint: a tool whose declaration changed, or that was swapped for
   * a different extension with the same id, does not pass.
   * Omitted means false (tools of non-bundled extensions do not pass in an unattended turn).
   */
  unattendedPluginToolAllowed?(threadId: string, pluginId: string, toolName: string, fingerprint: string): boolean
  /**
   * TODO 1392 stage 3a (6.2.6.1): write proposals. In an unattended trigger conversation, a side-effect tool of a bundled extension that declares `proposal` and that the
   * rule lets the conversation propose is **not run**: `propose` freezes the call for a person to approve (outside the approval inbox: the broker, its default allow-all,
   * Always allowed, role tables and full delegation never see it). `canPropose` is the no-I/O part of the judgment, used by the approval stage to let the call reach the tool stage.
   * Omitted means no proposals (such a tool is refused as before).
   */
  proposals?: {
    canPropose(threadId: string, tool: ResolvedPluginTool): boolean
    propose(threadId: string, tool: ResolvedPluginTool, args: Record<string, unknown>): Promise<ProposeResult>
  }
  /**
   * TODO 1225 (7.6.1): the extension sources `search` can narrow by with `source`. Only those that a currently enabled extension declared in the manifest's `index.write`
   * and that are in its own namespace (`indexSourceOwnedBy`). Narrowing only narrows the result (a search without narrowing already returns extension documents too).
   * Omitted means none (only the three built-in ones).
   */
  pluginIndexSources?(): readonly string[]
  /**
   * TODO 982: whether the conversation is a drill (main's mark in the DB, `threads.drill`, also for a removed row). While true, everything
   * outside the read-only allowlist (`unattendedAllows` / `UNATTENDED_GATEWAY_PASS_KINDS`, the same judgment as a trigger's read-only turn)
   * is stopped **before any permission is consulted** and recorded (`recordDrillOp`); questions still reach the person. Omitted means
   * "the thread's `drill` field".
   */
  isDrill?(threadId: string): boolean
  /**
   * TODO 982: keeps one operation a drill stopped (main builds the smallest description and what "allow from now on" would add, and
   * persists it through the store's gate). The input is the call as received; it is not kept as is. Omitted means not kept.
   */
  recordDrillOp?(threadId: string, op: DrillStop): void
}

/** TODO 982: an operation a drill stopped, as the gateway saw it. */
export interface DrillStop {
  readonly toolName: string
  readonly input: JsonValue
  readonly toolUseId: string | null
  /** Where it was stopped: the approval stage of a built-in or extension tool, or the tool stage of a gateway tool. */
  readonly stage: 'approve' | 'tool'
}

/**
 * TODO 1216: the gateway tools allowed in an unattended read-only turn (read only, do not move the screen, do not send anything out).
 * `getOpenUrlText` / `getViewerScreenshot` (logged-in pages), `openUrl` (an outbound GET), `openFile` / `openDiff` / `closeFile`
 * (they move a person's screen), `setSetting` / `openSettings` and `startBundles` are not included.
 */
export const UNATTENDED_GATEWAY_READ_TOOLS: ReadonlySet<string> = new Set([
  'search',
  'searchFiles',
  'getDocument',
  'getDocumentText',
  'getChunk',
  'listOpenFiles',
  'getSettings',
  // TODO 1497: names, times and folders of the scheduled jobs (no prompt text). Registering one (`addSchedule`) is not here.
  'listSchedules'
])

/**
 * TODO 1216 (fix X): what is allowed through at the tool stage (the kind of gateway request) in an unattended read-only turn. **An allowlist**:
 * a kind not listed here is refused at the entry point even if `approve` is skipped (even if the user's `permissions.allow` has `mcp__aios__*`).
 * `approve` / `approveCancelled` are the approval stage itself (the allowlist is consulted inside `approve`), `pluginTools` is the tool list (read only),
 * and `pluginTool` is the relay stage (`handlePluginTool`), which refuses on side effects, consent and the secret mark.
 */
const UNATTENDED_GATEWAY_PASS_KINDS: ReadonlySet<string> = new Set([
  ...UNATTENDED_GATEWAY_READ_TOOLS,
  'approve',
  'approveCancelled',
  'pluginTools',
  'pluginTool'
])

/** TODO 1216: the text returned to the model when refused in an unattended read-only turn (a fixed English sentence, handled like TODO 567). */
export const UNATTENDED_DENIED_MESSAGE =
  'This turn runs unattended and read-only (started by an aios trigger). Writing files, running shell commands, sending or posting, and tools with side effects are not allowed, and nobody can approve them now. Continue with the read-only tools and put drafts in your answer as text.'

/**
 * Code-review (wave 96 fix Y): the text returned when a scheduled job's unattended turn tries to register or cancel a reminder (7.6.9). Text the AI read
 * from outside (a web page, a mail) must not be able to plant a notification that fires later with nobody having asked for it.
 */
export const AI_REMINDER_UNATTENDED_MESSAGE =
  'Reminders cannot be set or cancelled in a turn that runs unattended (a scheduled job or a trigger). If a reminder seems useful, say so in your answer so the user can add it in Settings.'

/**
 * TODO 1289 (owner decision 2026-11-21): the text returned when an unattended turn (`isUnattendedTurn`) tries `setSetting`. Every key is
 * refused, display keys included: text read from outside must not be able to change aios (for example silence its notifications).
 */
export const SETTING_UNATTENDED_MESSAGE =
  'Settings cannot be changed in a turn that runs unattended (a scheduled job, a trigger, or a bundle started from one). If a setting should change, say so in your answer so the user can change it.'

/**
 * TODO 1497 (owner decision 2026-12-23): the text returned when an unattended turn tries `addSchedule`. Text read from outside must not be able to plant a
 * job that runs every day, and a job must not make more jobs - so it is refused, not asked.
 */
export const SCHEDULE_UNATTENDED_MESSAGE =
  'Scheduled jobs cannot be registered in a turn that runs unattended (a scheduled job, a trigger, or a bundle started from one). If one seems useful, say so in your answer so the user can add it.'

/** TODO 1497: the text returned when strict mode or the OS sandbox was turned on in the conversation while the frame for `addSchedule` waited. */
export const SCHEDULE_STRICTER_MESSAGE =
  'Strict mode or the OS sandbox was turned on in this conversation while the approval was waiting, so what the user saw no longer applies. The job was NOT registered. Call addSchedule again to ask with the current settings.'

/** TODO 1289: the approval-reason action of `openUrl` asked in an unattended turn (`ApprovalRequestInput.unattended`). */
export const UNATTENDED_OPEN_URL_ACTION = 'open-url'

/** TODO 1216: the reason code of the refusal (shown in the timeline row, `reason.<code>`). */
export const UNATTENDED_DENIED_REASON = 'approval-denied-unattended'

/**
 * TODO 1392 stage 3a: what the model is told for a write proposal (fixed English sentences, handled like TODO 567). A queued proposal is **not executed**: the model must not
 * say it was done. A refusal is plain and the same whatever the reason (the model is not told which line it hit beyond the short code).
 */
/** TODO 1407 (6): the note added to an approval whose recipient could not be read (the question is asked as before, with the arguments only). */
const PREVIEW_UNAVAILABLE_NOTE = '(recipient could not be read right now)'
/** TODO 1407 (6): the longest one-line text of a previewed approval. */
const PREVIEW_SUMMARY_MAX = 600

export const PROPOSAL_QUEUED_MESSAGE =
  'Your request was NOT executed. It was queued as a proposal for the user, who can approve or decline it later in this conversation. Do not say it was done. Carry on without waiting for the result.'
export const PROPOSAL_REFUSED_MESSAGE = 'This write could not be proposed, so it was NOT done and nothing was queued. Put the text in your answer instead.'
export const PROPOSAL_DECLINED_BEFORE_MESSAGE = 'The user declined a proposal for this item before. It was NOT proposed again and nothing was done. Do not try again.'
/** The reason code in the timeline row for a proposal that was refused before it was made. */
export const PROPOSAL_REFUSED_REASON = 'approval-denied-proposal'

/** TODO 982: the reason code of a drill's stop (the timeline row). The model gets the Adapter's text for `cancelled: drill`. */
export const DRILL_DENIED_REASON = 'approval-cancelled-drill'

/** TODO 1060: the settings tools (7.6.8). */
export const SET_SETTING_TOOL = 'setSetting'
/** TODO 1497 (7.6.9): registering a scheduled prompt job. Asked every time at the tool stage; refused in every unattended turn. */
export const ADD_SCHEDULE_TOOL = 'addSchedule'
/** TODO 1265 (7.6.9): the reminder tools. Not in the unattended allowlist, so an unattended read-only turn is refused before it reaches the handler. */
export const AI_REMINDER_KINDS: ReadonlySet<string> = new Set(['addReminder', 'listReminders', 'cancelReminder'])

/** TODO 1523: how often a running `htmlToPdf` checks that its call is still wanted. */
const HTML_TO_PDF_WATCH_MS = 500

/** TODO 1523: why no PDF was made -> a fixed English sentence returned to the model. The reason behind a refused path (the name of a rule) is not told. */
const HTML_TO_PDF_ERRORS: Readonly<Record<HtmlPdfFailure, string>> = {
  'input-not-html': 'path must be an .html or .htm file.',
  'input-not-allowed': 'The HTML file is in a place that is not allowed.',
  'input-not-found': 'The HTML file was not found.',
  'input-not-file': 'path is not a readable regular file.',
  'input-too-large': 'The HTML file is too large (at most 20 MB). Put images in separate files next to it.',
  'input-not-text': 'The HTML file is not readable text. Save it as UTF-8.',
  'output-not-pdf': 'output must end in .pdf.',
  'output-not-allowed': 'The output path is in a place that is not allowed.',
  'output-no-folder': 'The folder of the output path does not exist. Create it first.',
  'output-not-file': 'The output path exists and is not a regular file.',
  'output-link': 'The output path is a symbolic link. Give the path of the real file.',
  'output-not-writable': 'The output path cannot be written (no permission).',
  'output-too-large': 'The PDF would be too large (at most 200 MB). Nothing was written.',
  busy: 'Too many PDFs are being made right now. Try again after the others have finished.',
  timeout: 'Drawing the PDF took longer than 60 seconds and was stopped. Nothing was written. Make the document smaller or simpler.',
  cancelled: 'The call was cancelled. Nothing was written.',
  'draw-failed': 'The PDF could not be drawn. Nothing was written.',
  'write-failed': 'The PDF could not be written to the output path.'
}

/** TODO 1060 stage 2: the tool that opens that item of the settings screen (7.6.8). Does not change the value. */
export const OPEN_SETTINGS_TOOL = 'openSettings'

/**
 * TODO 1061 (1): the entry point that captures the rendering of a window's ViewerPane. `web` is the tab the Web view is currently showing (`WebViewHandle.captureTab`),
 * `pane` is the rectangle of a file viewer / temporary view (`src/main/viewer-capture.ts`).
 */
export interface GatewayViewerCapture {
  web(viewId: number, tabId: string): Promise<ScreenshotOutcome>
  pane(viewId: number): Promise<ScreenshotOutcome>
}

/** TODO 1061 (1): the reason it could not be captured -> a fixed English sentence returned to the model. */
const SCREENSHOT_ERRORS: Readonly<Record<ScreenshotFailure, string>> = {
  closed: 'The window or the view was closed before it could be captured.',
  hidden:
    'The viewer pane is covered or changing right now (a menu or dialog may be open), so it could not be captured. Try again in a moment.',
  empty: 'The viewer pane has not been drawn yet, so the capture was empty. Try again in a moment.',
  failed: 'The viewer pane could not be captured.'
}

/**
 * TODO 1052: the entry point to a window's Web tabs that gateway reads use. TODO 1329: the tab row is per conversation, so both take the
 * conversation: only its tabs are listed and read (with `viewId`'s views; `active` only while that window shows the conversation).
 */
export interface GatewayWebTabs {
  list(viewId: number, threadId: string): readonly ReadableWebTab[]
  read(viewId: number, tabId: string, threadId: string): Promise<TabTextOutcome>
  /**
   * TODO 1329 (a)(b): a ticket for the AI's `openUrl` of `url`, put on the `open` command to windows `viewIds`; only the `web.newTab` that
   * hands it back makes the AI's tab. Absent or null: the command carries none (the tab is a person's).
   */
  agentTicket?(threadId: string, url: string, viewIds: readonly number[]): string | null
  /** TODO 1329: the tab a window made for `ticket` (null if none within `ms`). */
  agentTicketTab?(ticket: string, ms: number): Promise<string | null>
  /**
   * TODO 1388 (owner decision 2026-12-11): puts the AI's `openUrl` of `url`, asked while no window shows `threadId`, in a tab waiting for
   * the person's own load. False (or absent) when it cannot: the caller then remembers nothing.
   */
  holdRequestedTab?(threadId: string, url: string): boolean
  /** TODO 1575: the isolated local page for the AI's `openFile` of an HTML file, or why it stays in Preview. Absent: always Preview. */
  openAgentLocalHtml?(request: AgentLocalHtmlRequest): Promise<{ readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: AgentLocalHtmlReason }>
  /** TODO 1575: the local page of `fileUri` in the conversation's row (null if it has none). */
  localPageUrl?(threadId: string, fileUri: string): string | null
  /** TODO 1580: the file of a local page, and whether the page is open in the conversation's own row (`SessionManager.setViewerState`). */
  localPageOf?(threadId: string, url: string): { readonly fileUri: string; readonly own: boolean } | null
  /** TODO 1388: the AI's own tabs (browser control, `gateway-browser.ts`). Absent: the `browser*` tools refuse. */
  readonly agent?: GatewayAgentBrowser
}

/**
 * TODO 1052: the maximum wait and the interval (milliseconds) when `getOpenUrlText` is given a `url` but no tab shows it. Right after `openUrl`
 * the renderer has not yet copied the URL into the tab (the `open` to the window -> `web.load` is asynchronous).
 */
export const WEB_TAB_MATCH_WAIT_MS = 3_000
const WEB_TAB_MATCH_INTERVAL_MS = 250

/** TODO 1052: the text of the first-time consent shown in the approval inbox (a fixed English sentence, like `consentSummary` of 848). */
export const WEB_TAB_READ_CONSENT_SUMMARY =
  'First use: allow the AI to read the text of web pages open in the viewer tabs and take screenshots of them (including pages you are signed in to)'

/**
 * TODO 1388 review fix 1: a tab the user took back from the AI ("Stop") and has not loaded since is neither read nor captured. TODO 1388
 * (owner decision 2026-12-11): nor is a page `openUrl` asked for while no window showed the conversation (the same waiting tab).
 */
export const RELEASED_TAB_ERROR =
  'That tab waits for the user to load it (the user took it back from you with Stop, or you asked to open it while no window showed this conversation). It is not loaded, read or captured until the user loads it; do not ask the user to load it for you.'

/** TODO 1575: added to the result of `openFile` when the file opened as an isolated local page. */
export const LOCAL_PAGE_NOTE =
  'The page is shown in the built-in web view with its scripts running (isolated from other files and from signed-in sites). After you change the file, call openFile again to show the new version.'

/** TODO 1052: the reason it could not be read -> a fixed English sentence returned to the model. */
const TAB_TEXT_ERRORS: Readonly<Record<TabTextFailure, string>> = {
  closed: 'The tab or its window was closed before the page could be read.',
  'not-web': 'That tab does not show a web page.',
  failed: 'The page failed to load in that tab. Ask the user to check the tab, or open the page again with openUrl.',
  'login-required':
    'The page needs a sign-in that cannot be done here (the viewer shows a login screen). Ask the user to sign in from the Web tab, then read it again.',
  unreadable: 'The text of the page could not be read.'
}

/**
 * TODO 1042: resolves the path of a write tool to an absolute path and a realpath, for the lingering check (`cwd` is the conversation's working folder).
 * For a file that does not exist yet: the parent directory's realpath + the name. Ones that cannot be resolved are dropped (the caller matches the original path separately).
 * **Only material for the decision**; unrelated to the read/write permission (`assertAllowed`).
 */
export function resolvedWritePaths(raw: string, cwd: string): readonly string[] {
  const absolute = resolveToolPath(raw, cwd)
  if (absolute === null) return []
  const out = [absolute]
  try {
    out.push(realpathSync.native(absolute))
  } catch {
    try {
      out.push(`${realpathSync.native(dirname(absolute))}/${basename(absolute)}`)
    } catch {
      // No parent either: match by the absolute path only.
    }
  }
  return out
}

/**
 * TODO 983: resolves the paths in the role's permission table (3. of 4.2.5). Makes them absolute and takes the realpath. For a file that does not exist yet: the parent's realpath + the name.
 * If neither can be resolved, null (it does not match by the literal path: a symlink in an ancestor could point elsewhere, so it errs on the closed side).
 */
export function resolvedGrantPath(raw: string, cwd: string): ResolvedGrantPath | null {
  const absolute = resolveToolPath(raw, cwd)
  if (absolute === null) return null
  try {
    const real = realpathSync.native(absolute)
    let directory = false
    try {
      directory = statSync(real).isDirectory()
    } catch {
      directory = false
    }
    return { path: real, directory }
  } catch {
    try {
      return { path: `${realpathSync.native(dirname(absolute))}/${basename(absolute)}`, directory: false }
    } catch {
      return null
    }
  }
}

/** Mixes the approval deadline (TODO 959) into the input of `requestApproval`. Empty if none. */
function expiryOf(host: GatewayRequestHost, threadId: string): { expiresAt?: number } {
  const expiresAt = host.approvalDeadline?.(threadId) ?? null
  return expiresAt === null ? {} : { expiresAt }
}

/**
 * Cleanup after one approval is settled (shared by three places: `approve` / the relay of plugin tools / `startBundles`, TODO 927).
 * Removes itself from the pending list and leaves `awaiting-approval` **only when none remain**. When two approvals of
 * parallel subagents are queued, going back to "running" after answering just one would make the list and the runtime stop
 * showing "awaiting approval" while the second is still in the inbox (the same condition as the `result` handling in `event-recorder.ts`).
 */
function settleApproval(host: GatewayRequestHost, threadId: string, live: GatewayLiveHandle, eventId: string): void {
  live.pendingApprovals.delete(eventId)
  if (live.state === 'awaiting-approval' && live.pendingApprovals.size === 0) {
    live.state = host.isQueueAwaitingResult(threadId) ? 'running' : 'idle'
  }
  host.emitThread(threadId)
}

/**
 * The settlement of an approval -> the `outcome` of `permission_request` (the same shape for `approve` and the relay of plugin tools, wave 45 code-review).
 * The saved form (redaction, truncation) is applied by `ThreadStore.toPersistable`.
 */
function decidedOutcome(result: ApprovalResult): ApprovalOutcome {
  return result.allowed
    ? {
        kind: 'allowed',
        by: result.by === 'rule' || result.by === 'default' ? result.by : 'user',
        // If a choice question was answered, its wording (T31 / 4.2.2). It includes the free text the user typed
        // ("Other"), so it is passed through as is here, and redaction is applied by
        // ThreadStore.toPersistable when it copies `outcome.answer` field by field (TODO 749).
        ...(result.answer === undefined ? {} : { answer: result.answer }),
        ...(result.autoPicked === true ? { autoPicked: true as const } : {}),
        // TODO 1230: the question, the options, the recommendation and the chosen position. Redaction and truncation are applied by ThreadStore.toPersistable.
        ...(result.autoPick === undefined ? {} : { autoPick: result.autoPick })
      }
    : {
        kind: 'denied',
        by: result.by === 'system' ? 'system' : 'user',
        // The user's instruction is that text; otherwise a reason code (TODO 567, the renderer draws it with `describeReason`).
        message: result.message,
        // The shape (items 182 / 183) is only for the user's refusal. aios's own withdrawal (`cancelled`) is identified by `by: 'system'`.
        ...(result.reply === undefined || result.reply.kind === 'cancelled' ? {} : { reply: result.reply.kind })
      }
}

/**
 * Holds the `tool_use_id` of a plugin tool with side effects that passed the `approve` stage until the relay stage (wave 45 code-review).
 * The backend sends `approve` -> the tool call in that order, but the tool call does not carry a `tool_use_id`. If the held mark is attached
 * to the relay stage's `permission_request`, the approval is attached to that tool's row in the timeline, and withdrawal by the `tool_use` result
 * (TODO 632) also works. When there is no mark (`approve` was skipped by the user's `permissions.allow`) it stays null: the approval appears
 * as an independent row. Old marks (the call never came) are dropped by time.
 */
const DEFERRED_TOOL_USE_TTL_MS = 60_000
const MAX_DEFERRED_TOOL_USES = 16

/**
 * TODO 1061 (3): what one window's ViewerPane has in front now (one element of `inView` in `listOpenFiles`). In addition to the path, URL and title, a file carries the PDF page and the body of the selection (cut at 4000 characters, passed through redaction, not saved).
 * `unknown` means the renderer's notice has not arrived yet (right after a reload, for example).
 */
export type InViewEntry =
  | { readonly kind: 'web'; readonly tabId: string | null; readonly url: string; readonly title: string }
  | {
      readonly kind: 'file'
      readonly path: string
      /** A temporary view of a file inside an archive (TODO 1094): `path` is the archive, and this is the path inside the archive. */
      readonly entry?: string
      /** The current page of a PDF (1-based, TODO 1061 item 2). Only when the viewer reported it. */
      readonly page?: number
      /** The current selection (text etc.). The body is passed through redaction and its length is limited. */
      readonly selection?: ViewerShownSelection
    }
  /** A temporary view of a diff (no URI). If there is a selection (item 2 of TODO 1091), the body is passed through redaction and limited in length, same as for a file. */
  | { readonly kind: 'diff'; readonly selection?: ViewerShownSelection }
  | { readonly kind: 'none' }
  /** A viewer with no path (a conversation transcript `thread://` etc.). */
  | { readonly kind: 'other' }
  | { readonly kind: 'unknown' }

export function describeInView(
  report: ViewerShownReport | null,
  tabs: readonly (ReadableWebTab & { readonly shown: boolean })[]
): InViewEntry {
  if (report === null) return { kind: 'unknown' }
  if (report.kind === 'none') return { kind: 'none' }
  if (report.kind === 'diff') {
    const selection = report.selection
    return selection === undefined
      ? { kind: 'diff' }
      : { kind: 'diff', selection: { ...selection, text: redactText(selection.text).text } }
  }
  if (report.kind === 'web') {
    const tab = tabs.find((item) => item.shown)
    if (tab !== undefined) return { kind: 'web', tabId: tab.tabId, url: tab.url, title: tab.title }
    // A blank tab / the URL is not yet copied into the badge: only the renderer's URL (a blank tab if it is not http(s)).
    const url = report.uri !== null && isWebViewerUrl(report.uri) ? report.uri : 'about:blank'
    return { kind: 'web', tabId: null, url, title: '' }
  }
  // A file viewer. Anything other than `file:` (a conversation transcript etc.) has no path, so it is described only as "not a file" (58-3).
  const uri = report.uri
  if (uri === null) return { kind: 'unknown' }
  if (!uri.startsWith('file:')) return { kind: 'other' }
  try {
    const selection = report.selection
    return {
      kind: 'file',
      path: uriToPath(uri),
      ...(report.entry === undefined ? {} : { entry: report.entry }),
      ...(report.page === undefined ? {} : { page: report.page }),
      ...(selection === undefined ? {} : { selection: { ...selection, text: redactText(selection.text).text } })
    }
  } catch {
    return { kind: 'other' }
  }
}

/** The body of the gateway -> main entry point (7.6). `SessionManager.handleGatewayRequest` uses it as a thin delegate. */
export class GatewayRequests {
  /** `${threadId}\0${toolName}` -> held `tool_use_id`s (oldest first). */
  private readonly deferredToolUses = new Map<string, { readonly toolUseId: string; readonly at: number }[]>()

  /** TODO 1338: diffs that had no window to show them, one per conversation, memory only (`pending-diffs.ts`). */
  private readonly pendingDiffs = new PendingDiffs()

  constructor(private readonly host: GatewayRequestHost) {}

  /**
   * TODO 1338 (review Y): window `viewId` asks for the diff waiting for `threadId`. The renderer asks only after its viewer restore for
   * that conversation has settled (the synchronous `select` and the asynchronous settling of a closed Web page alike), so the diff it
   * shows is not erased by the restore - no fixed delay is guessed here, and main never pushes a waiting diff on its own.
   *
   * The `threadId` comes from the renderer and is not trusted: only a window that shows that conversation now (`viewsOf`) gets it.
   * The entry stays until the window confirms it showed it (`pendingDiffShown` with the same generation): if the window moved on
   * before showing it, it is shown the next time the conversation is opened. Kept synchronous on purpose: the reply leaves before any
   * later `diff` / `open` command main sends to the same window, so an older waiting diff cannot land on top of a newer view.
   */
  pendingDiffFor(viewId: number, threadId: string): PendingViewerDiff | null {
    const { host } = this
    if (host.isStopped()) return null
    const entry = this.pendingDiffs.peek(threadId)
    if (entry === undefined) return null
    if (!host.viewsOf(threadId).includes(viewId)) return null
    log.info('gateway.viewer.diff.handed', { threadId })
    return { generation: entry.generation, diff: entry.diff }
  }

  /**
   * TODO 1338 (review Y): the window showed the waiting diff of `generation`. Removes it only if it is still that one (a newer
   * `openDiff` that replaced it in between stays). A forged confirmation can only drop a waiting diff, never show anything.
   */
  pendingDiffShown(threadId: string, generation: number): void {
    if (this.pendingDiffs.settle(threadId, generation)) log.info('gateway.viewer.diff.delivered', { threadId })
  }

  /** TODO 1338: the conversation was deleted. Its waiting diff goes with it. */
  forgetThread(threadId: string): void {
    this.pendingDiffs.discard(threadId)
  }

  /** TODO 1338: shutdown (12.9). Nothing waiting is handed out or kept. */
  dispose(): void {
    this.pendingDiffs.clear()
  }

  /** TODO 1338: a later `openFile` / `openUrl` / `closeFile` of the same conversation wins: drop the older waiting diff so it cannot appear after it. */
  private supersedePendingDiff(threadId: string): void {
    if (this.pendingDiffs.discard(threadId)) log.info('gateway.viewer.diff.dropped', { threadId, reason: 'superseded' })
  }

  /**
   * This gateway tool does not ask in the backend's permission check (`approve`); the tool stage (relay) itself queues it in the approval inbox
   * (plugin tools with side effects or needing first-time consent 847 / 848, settings changes that touch the choke point or updates 1060). Asking here would ask twice in strict mode.
   */
  private asksInToolStage(threadId: string, toolName: string, input: unknown): boolean {
    if (!toolName.startsWith(GATEWAY_TOOL_PREFIX)) return false
    const bare = toolName.slice(GATEWAY_TOOL_PREFIX.length)
    // TODO 1289: in an unattended turn the tool stage refuses `setSetting` and asks about `openUrl` itself (`handleSetSetting` /
    // `handleViewerRequest`); asking here too would ask twice, or ask about a change that is refused anyway.
    if ((bare === SET_SETTING_TOOL || bare === 'openUrl') && this.unattendedTurn(threadId)) return true
    // TODO 1388: the tool stage refuses browser control in an unattended turn without asking (`handleBrowser`).
    if (BROWSER_KINDS.has(bare) && this.unattendedTurn(threadId)) return true
    // TODO 1497: the tool stage always asks about a new scheduled job itself (or refuses it), with the whole job in the frame.
    if (bare === ADD_SCHEDULE_TOOL) return true
    if (bare === SET_SETTING_TOOL) {
      return isGatedSettingName((input as Record<string, unknown> | null | undefined)?.['name'])
    }
    const pluginTool = this.host.pluginTools?.lookup(bare) ?? null
    return pluginTool !== null && (pluginTool.sideEffect || pluginTool.pendingConsent.length > 0)
  }

  /**
   * TODO 1216: whether this tool may pass in an unattended read-only turn. Only the gateway's read tools, the extension tools allowed through
   * (`unattendedPluginToolPasses`), and the backend's built-in tools that the Adapter says are reads (those that are not an outbound operation).
   */
  private unattendedAllows(
    threadId: string,
    toolName: string,
    input: unknown,
    adapter: AgentAdapter | undefined
  ): boolean {
    if (toolName.startsWith(GATEWAY_TOOL_PREFIX)) {
      const bare = toolName.slice(GATEWAY_TOOL_PREFIX.length)
      if (UNATTENDED_GATEWAY_READ_TOOLS.has(bare)) return true
      const pluginTool = this.host.pluginTools?.lookup(bare) ?? null
      if (pluginTool === null) return false
      // TODO 1392 stage 3a: a proposable side-effect tool passes the approval stage **to reach the tool stage**, where it is turned into a proposal and never run. Never in a drill
      // (a drill stops everything outside the read-only list), and only when the rule permits (`canPropose` is the same judgment the tool stage makes).
      if (!this.drill(threadId) && this.host.proposals?.canPropose(threadId, pluginTool) === true) return true
      return this.unattendedPluginToolPasses(threadId, pluginTool)
    }
    if ((adapter?.outboundAction?.(toolName, input) ?? null) !== null) return false
    return adapter?.unattendedReadOnlyTool?.(toolName, input) === true
  }

  /**
   * TODO 1227 (owner decision 2026-11-13): whether this extension's tool may pass in an unattended read-only turn. **Both the approval stage and the tool stage
   * consult this one function** (the decision is not written in two places). What passes is a tool that needs neither a side effect (`sideEffect`) nor first-time consent (`pendingConsent`):
   *  - A bundled extension (`bundled` = a value decided by main from where it loaded it, not the manifest's self-declaration) passes.
   *  - A non-bundled one passes only when the rule of the trigger that started the conversation lets that tool of **the extension that emitted the event itself**
   *    (`unattendedPluginToolAllowed`) by the user's grant. A conversation with no rule, or a tool of another extension, does not pass.
   * This is a choke point so that a tool of an outside extension that does not set `sideEffect` (declares itself a read) cannot run in an unattended turn without the user's explicit say.
   * It is not a Broker capability stage (7.7, "do not create trust tiers"): the reach of an extension (declaration, consent, policy) is the same for bundled and outside ones,
   * and this only narrows "which tools may be called in a turn nobody is watching".
   */
  private unattendedPluginToolPasses(threadId: string, tool: ResolvedPluginTool): boolean {
    if (tool.sideEffect || tool.pendingConsent.length > 0) return false
    if (tool.bundled) return true
    // Fix X: the grant is matched at the time of use against the current declaration (the fingerprint of the loaded extension's tool). A tool with no fingerprint does not pass.
    if (tool.fingerprint === '') return false
    return this.host.unattendedPluginToolAllowed?.(threadId, tool.pluginId, tool.declaration.name, tool.fingerprint) === true
  }

  /**
   * TODO 1216: whether this is an unattended read-only turn (the conversation's mark). The process keeps the flag even after the first turn
   * ends (it is restarted on the person's next send), but tool calls that arrive in between are stopped by the flag, so the choke point looks only at the conversation's mark.
   */
  private unattended(threadId: string): boolean {
    return this.host.isUnattendedReadOnly?.(threadId) === true
  }

  /**
   * TODO 1289: whether nobody is watching the turn running now (any unattended turn, wider than `unattended`). The judgment itself lives
   * in the host (`SessionManager.isUnattendedTurnNow`); every tool that refuses or asks in such a turn reads it through here.
   * The read-only mark implies it (a host that only wires `isUnattendedReadOnly` still closes).
   */
  private unattendedTurn(threadId: string): boolean {
    return this.unattended(threadId) || this.host.isUnattendedTurn?.(threadId) === true
  }

  /**
   * TODO 1216 (fix X): in an unattended read-only turn, the response (a per-kind shape) if this kind of request is refused at the tool stage, or null if it passes.
   * Everything outside the allowlist (`UNATTENDED_GATEWAY_PASS_KINDS`) is refused: a newly added gateway tool does not pass until whoever added it puts it in the list.
   */
  private unattendedKindDenied(request: GatewayRequest): unknown {
    if (UNATTENDED_GATEWAY_PASS_KINDS.has(request.kind)) return null
    const threadId = this.host.threadIdForSession(request.sessionId)
    if (threadId === undefined) return null
    // TODO 982: a drill stops the same kinds (the same allowlist, not a separate table), records them, and tells the model to carry on.
    if (this.drill(threadId)) {
      const { toolUseId: sent, callId: _callId, ...rest } = request.payload as Record<string, JsonValue>
      const toolUseId = typeof sent === 'string' && sent !== '' ? sent : null
      this.stopForDrill(request, threadId, `${GATEWAY_TOOL_PREFIX}${request.kind}`, rest, toolUseId, 'tool')
      const error = this.drillMessage(threadId)
      if (request.kind === OPEN_SETTINGS_TOOL || request.kind === 'openUrl' || request.kind === 'openFile' || request.kind === 'openDiff') {
        return { opened: false, error }
      }
      if (request.kind === 'startBundles') return { status: 'error', error }
      return { error }
    }
    if (!this.unattended(threadId)) return null
    log.info('approval.unattended.kind-denied', { threadId, kind: request.kind })
    if (request.kind === OPEN_SETTINGS_TOOL) return { opened: false, error: UNATTENDED_DENIED_MESSAGE }
    if (request.kind === 'startBundles') return { status: 'error', error: UNATTENDED_DENIED_MESSAGE }
    return { error: UNATTENDED_DENIED_MESSAGE }
  }

  /**
   * TODO 1216: leaves an approval that was refused without asking in the timeline (two rows, the request and the settlement, the same shape as `approve`).
   */
  private recordUnattendedDenial(
    request: GatewayRequest,
    threadId: string,
    toolName: string,
    input: JsonValue,
    toolUseId: string | null,
    reason: string = UNATTENDED_DENIED_REASON
  ): void {
    const eventId = randomUUID()
    const at = Date.now()
    const pending: AiosEvent = {
      id: eventId,
      sessionId: request.sessionId,
      threadId,
      ts: at,
      actor: 'main',
      kind: 'permission_request',
      payload: {
        requestId: eventId,
        toolUseId,
        toolName,
        summary: summarizeForRecord(input),
        input,
        requestedAt: at,
        decidedAt: null,
        outcome: { kind: 'pending' }
      }
    }
    this.host.record(threadId, pending)
    this.host.record(threadId, {
      ...pending,
      payload: {
        ...pending.payload,
        decidedAt: at,
        outcome: { kind: 'denied', by: 'system', message: reason }
      }
    })
    if (reason === UNATTENDED_DENIED_REASON) log.info('approval.unattended.denied', { threadId })
  }

  /** TODO 982: whether the conversation is a drill (the DB mark; read on every request, never from memory). */
  private drill(threadId: string): boolean {
    return this.host.isDrill?.(threadId) ?? this.host.getThread(threadId)?.drill !== undefined
  }

  /**
   * TODO 982: stops one operation of a drill: the two timeline rows (asked, stopped by the system with `approval-cancelled-drill`) and the
   * drill's record. Nothing is run and nothing is queued. The log has only the thread, tool and stage (no argument values).
   */
  private stopForDrill(
    request: GatewayRequest,
    threadId: string,
    toolName: string,
    input: JsonValue,
    toolUseId: string | null,
    stage: DrillStop['stage']
  ): void {
    this.recordUnattendedDenial(request, threadId, toolName, input, toolUseId, DRILL_DENIED_REASON)
    log.info('approval.drill.stopped', { threadId, tool: toolName, stage })
    try {
      this.host.recordDrillOp?.(threadId, { toolName, input, toolUseId, stage })
    } catch (error) {
      // The stop itself stands; only the list misses a row.
      log.warn('approval.drill.record.failed', { threadId, message: error instanceof Error ? error.message : String(error) })
    }
  }

  /** TODO 982: the text returned to the model for a drill's stop (the Adapter's `cancelled: drill`, or the neutral English text). */
  private drillMessage(threadId: string): string {
    const reply = { kind: 'cancelled', reason: 'drill' } as const
    const thread = this.host.getThread(threadId)
    const adapter = thread === null ? undefined : this.host.getAdapter(thread.backend)
    const text = adapter?.approvalReply?.(reply) ?? null
    // An Adapter whose table returns the empty string (= "stop the turn") is not followed here: a drill carries on.
    return text !== null && text !== '' ? text : (fallbackApprovalReply(reply) ?? '')
  }

  /**
   * TODO 1055 (review fix): whether this is a tool that reads or captures a Web tab. The first-time consent is asked by the tool stage (`askWebTabReadConsent`), so the approve stage
   * **keeps judging the rules and the choke point as before** and only yields the asking (`toolStageAsks`). It does not return `allowed: true` early and skip the whole decision.
   * `getViewerScreenshot` only when it captures a Web tab (when it captures a file viewer the tool stage does not ask, so yielding would leave nobody asking).
   */
  private yieldsAskToToolStage(toolName: string, threadId: string): boolean {
    if (!toolName.startsWith(GATEWAY_TOOL_PREFIX)) return false
    const bare = toolName.slice(GATEWAY_TOOL_PREFIX.length)
    if (bare === 'getOpenUrlText') return true
    // TODO 1388: reading the AI's tab asks the site consent at the tool stage (the approve stage still judges rules and the choke point).
    if (BROWSER_READ_KINDS.has(bare)) return true
    if (bare !== 'getViewerScreenshot') return false
    // The same way of deciding as the window the tool stage (`getViewerScreenshot`) captures: the notice of the first window that has something in front.
    for (const viewId of this.host.viewsOf(threadId)) {
      const report = this.host.viewerShown?.(viewId, threadId) ?? null
      if (report === null || report.kind === 'none') continue
      return report.kind === 'web'
    }
    return false
  }

  private deferToolUse(threadId: string, toolName: string, toolUseId: string): void {
    const key = `${threadId}\0${toolName}`
    const now = Date.now()
    const list = (this.deferredToolUses.get(key) ?? []).filter((entry) => now - entry.at < DEFERRED_TOOL_USE_TTL_MS)
    list.push({ toolUseId, at: now })
    this.deferredToolUses.set(key, list.slice(-MAX_DEFERRED_TOOL_USES))
  }

  /**
   * `exact` is the `tool_use` id in the `_meta` that the CLI attached to the tool call (read by the gateway) (TODO 883). If present, use it and remove the
   * same held mark (so the attachment does not shift even with parallel calls). Otherwise the oldest one.
   */
  private takeDeferredToolUse(threadId: string, toolName: string, exact: string | null = null): string | null {
    const key = `${threadId}\0${toolName}`
    const now = Date.now()
    const list = (this.deferredToolUses.get(key) ?? []).filter((entry) => now - entry.at < DEFERRED_TOOL_USE_TTL_MS)
    if (exact !== null) {
      const at = list.findIndex((entry) => entry.toolUseId === exact)
      if (at >= 0) list.splice(at, 1)
      if (list.length === 0) this.deferredToolUses.delete(key)
      else this.deferredToolUses.set(key, list)
      return exact
    }
    const first = list.shift()
    if (list.length === 0) this.deferredToolUses.delete(key)
    else this.deferredToolUses.set(key, list)
    return first?.toolUseId ?? null
  }

  /**
   * The only gateway -> main entry point (7.6).
   * `sessionId` is already identified from the token, so the caller cannot be spoofed.
   */
  async handle(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    // TODO 1216 (fix X): in an unattended read-only turn the tool stage is also narrowed by the allowlist (not relying on a per-kind list of refusals).
    const unattendedDenied = this.unattendedKindDenied(request)
    if (unattendedDenied !== null) return unattendedDenied
    // The search tools (7.6.1). **The `exposure` decision is made by IndexService, not the gateway**,
    // so this only forwards and holds no state.
    if (GATEWAY_VIEWER_KINDS.has(request.kind)) return this.handleViewerRequest(request)
    if (BROWSER_KINDS.has(request.kind)) return this.handleBrowser(request)
    if (request.kind === 'approveCancelled') return this.handleApproveCancelled(request)
    if (request.kind === 'startBundles') return this.handleStartBundles(request)
    if (request.kind === 'pluginTools') return this.handlePluginTools()
    if (request.kind === 'pluginTool') return this.handlePluginTool(request)
    if (request.kind === 'getSettings') return this.handleGetSettings(request)
    if (request.kind === SET_SETTING_TOOL) return this.handleSetSetting(request)
    if (request.kind === OPEN_SETTINGS_TOOL) return this.handleOpenSettings(request)
    if (AI_REMINDER_KINDS.has(request.kind)) return this.handleReminder(request)
    if (request.kind === ADD_SCHEDULE_TOOL) return this.handleAddSchedule(request)
    if (request.kind === 'listSchedules') return this.handleListSchedules(request)
    if (request.kind === HTML_TO_PDF_TOOL) return this.handleHtmlToPdf(request)
    if (request.kind !== 'approve') return this.handleIndexRequest(request)
    // An approval request that arrives after shutdown is refused without touching the DB (item 79). The Broker also returns
    // a system refusal for the same reason, but the `getThread` before it would already touch the DB.
    // The text returned to the model is a fixed English sentence (TODO 567). We cannot look up which Adapter (= thread) it is, so the sentence is neutral.
    if (host.isStopped()) {
      return { allowed: false, message: fallbackApprovalReply({ kind: 'cancelled', reason: 'quit' }) }
    }

    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    const live = host.getLive(threadId)

    const toolName = typeof request.payload['toolName'] === 'string' ? request.payload['toolName'] : '?'
    const toolUseId =
      typeof request.payload['toolUseId'] === 'string' ? request.payload['toolUseId'] : null
    if (toolUseId !== null) host.noteToolCall?.(threadId, toolName, toolUseId, request.payload['input'])
    // TODO 982: a drill stops everything outside the read-only allowlist **before any permission is looked at** (rules, the role's table,
    // "don't ask in this conversation", the default allow-everything, full delegation - none of them is reached), records it, and tells the
    // model to carry on as if it had run. The allowlist is the trigger's read-only one (`unattendedAllows`), not a separate table. A question
    // still goes to the person (it changes nothing; the person is watching the drill).
    if (
      this.drill(threadId) &&
      !this.unattendedAllows(threadId, toolName, request.payload['input'], host.getAdapter(thread.backend)) &&
      !isAnswerRequest(questionsOf(toolName, (request.payload['input'] ?? {}) as JsonValue))
    ) {
      this.stopForDrill(request, threadId, toolName, (request.payload['input'] ?? {}) as JsonValue, toolUseId, 'approve')
      return { allowed: false, message: this.drillMessage(threadId) }
    }
    // TODO 1216: a trigger's first (unattended) turn is read-only. Anything outside the table is refused **without asking** (not queued in the approval inbox, no notification).
    // Tools that ask at the tool stage (such as extension tools with side effects) are also stopped here (before the early `allowed: true` below).
    if (
      this.unattended(threadId) &&
      !this.unattendedAllows(threadId, toolName, request.payload['input'], host.getAdapter(thread.backend))
    ) {
      this.recordUnattendedDenial(request, threadId, toolName, (request.payload['input'] ?? {}) as JsonValue, toolUseId)
      return { allowed: false, message: UNATTENDED_DENIED_MESSAGE }
    }
    // TODO 847: a plugin tool with side effects always asks in the approval inbox every time the relay (`handlePluginTool`) is called.
    // Queuing here too (the backend's permission check) would ask twice in strict mode, so pass here.
    // The relay side never passes through, whether default, rules or strict mode (`alwaysAsk`), so passing here does not miss asking.
    // The `permission_request` record is also owned by the relay stage (recording here would leave an "allowed" row before the user's answer).
    // Here only the `tool_use_id` is held (wave 45 code-review).
    // TODO 1060: a settings change that touches the choke point or updates (the gated `setSetting`) is likewise asked by the tool stage every time (`alwaysAsk`). A display-preference
    // change is handled here like an ordinary mcp__* (default is auto-allow).
    if (this.asksInToolStage(threadId, toolName, request.payload['input'])) {
      if (toolUseId !== null) this.deferToolUse(threadId, toolName, toolUseId)
      log.info('approval.tool-stage.deferred', { threadId })
      return { allowed: true, message: '' }
    }
    // The mark of one gateway call (TODO 632). Used to match the cancel notice (`approveCancelled`).
    const callId = typeof request.payload['callId'] === 'string' ? request.payload['callId'] : null
    const input = (request.payload['input'] ?? {}) as JsonValue
    // Whether this is a plan presentation (item 112) and a write that can show a diff (item 97). Both the tool name and the
    // shape of the arguments are backend-specific, so ask the Adapter (constraint 6).
    const adapter = host.getAdapter(thread.backend)
    const plan = adapter?.planProposal?.(toolName, input) ?? null
    // The summary of a plan presentation would show the body (Markdown) crushed into one long line, so make it empty and keep only the line count
    // (an observation of item 196; the timeline shows "plan (N lines)").
    // TODO 1523: `htmlToPdf` is judged as the backend's own write of the PDF (same rules, grants, strict mode and persistence check), and besides as its
    // read of the HTML and its request for a folder outside. Its line shows both files.
    const gatewayWrite = judgeGatewayWrite(adapter, toolName, input, {
      cwd: workingCwdOf(thread),
      referenceDirs: () => host.referenceDirsOf?.(thread) ?? [],
      fs: host.fs,
      resolve: resolvedGrantPath
    })
    const judged = gatewayWrite?.write ?? { toolName, input }
    const pdfTarget = gatewayWriteTarget(toolName, input)
    const target = pdfTarget === null ? null : summaryOfInput({ path: pdfTarget })
    const ownSummary = plan !== null ? summaryOfText('') : summaryOfInput(input)
    const summary: RequestSummary =
      plan !== null || target === null
        ? ownSummary
        : { shown: `${ownSummary.shown} → ${target.shown}`, recorded: `${ownSummary.recorded} → ${target.recorded}` }
    // The counting is the same "non-empty lines" as the timeline's `PlanBlock` (item 167).
    const planLines = plan === null ? undefined : plan.split('\n').filter((line) => line.trim() !== '').length
    const diffable = (adapter?.writePreview?.(toolName, input) ?? null) !== null
    // TODO 959: whether this is an outbound operation (send, post, write to a remote). The shape of the tool name is backend-specific, so ask the Adapter.
    // If it matches, the Broker never lets it pass under default, rules or strict mode, and asks in the approval inbox every time (4.2.1).
    // (The "push destination we do not ask about" of TODO 1013 stopped working in 1031 and was removed in 1048.)
    const outbound = adapter?.outboundAction?.(judged.toolName, judged.input) ?? null
    // TODO 1042: writes that would linger or defeat the choke point (shell startup files, the CLI's settings, .git/hooks, crontab ...). A relative
    // path of a write tool is resolved against the conversation's working folder, and the symlink target (realpath) is checked too.
    const persistence =
      adapter?.persistenceAction?.(judged.toolName, judged.input, (path) => resolvedWritePaths(path, workingCwdOf(thread))) ?? null
    // TODO 1043: mark it if the call reads a secret (the Broker sets the mark); if it is a way out, ask in a thread that has the mark.
    const secretRead = gatewayWrite?.secretRead ?? adapter?.secretReadAction?.(judged.toolName, judged.input) ?? null
    const egress = adapter?.egressAction?.(judged.toolName, judged.input) ?? null
    // TODO 1106: a request to "run outside the sandbox" (the AI retrying) from a process started with the OS sandbox enabled. The Broker refuses without asking.
    // What is checked is **the setting at the time this process was started** (`Live.osSandbox`): even if toggled with the ellipsis menu, the current process stays as it is until the next launch.
    const sandboxed = live?.osSandbox ?? thread.osSandbox === true
    const unsandboxed = sandboxed && adapter?.unsandboxedRequest?.(toolName, input) === true
    // Whether the user had turned Plan on (item 167). A plan that the AI presented by entering plan mode itself while it was OFF
    // is handled by the Broker like any other tool (with the default it passes automatically, and the body stays in the timeline's
    // `tool_use.payload.plan`). Decided by the toggle at the moment the request arrives.
    const planRequested = plan !== null && host.hasPlanMode(threadId)
    // TODO 983 (4.2.5): attach the permission table's role only for role conversations (a Teammate's conversation, or a scheduled job's). Built from main's
    // rows on every request (stage 4: so a conversation moved to another Teammate gets the new Teammate's table). A conversation with no role does not consult the table.
    const role = host.roleOf?.(threadId) ?? null
    // Wave 91 983 stage 3: "do not ask in this conversation" for a strict conversation with no role uses the same target (memory only). A non-strict conversation does not consult it.
    const buildGrantSubject = (): GrantSubject | null =>
      adapter?.grantSubjectOf?.(judged.toolName, judged.input, (path) => resolvedGrantPath(path, workingCwdOf(thread))) ?? null
    // The target is built only when the broker needs it (do not run realpath synchronously): stage 4 made every Teammate conversation a role
    // conversation, most of which pass by the default before the table is looked at.
    let lazySubject: { value: GrantSubject | null } | null = null
    const grantSubjectOf =
      role !== null || thread.approvalStrict
        ? (): GrantSubject | null => (lazySubject ??= { value: buildGrantSubject() }).value
        : null

    // Item 97 second half: the draft conflict notice. It has no say in whether to approve (the default is auto-allow, T40):
    // this notification does not wait for the result of the following `broker.request`.
    this.notifyDraftConflict(threadId, thread, toolName, input)

    const eventId = randomUUID()
    const requestedAt = Date.now()

    if (live !== undefined) {
      live.pendingApprovals.add(eventId)
      live.state = 'awaiting-approval'
      host.emitThread(threadId)
    }

    const pendingEvent: AiosEvent = {
      id: eventId,
      sessionId: request.sessionId,
      threadId,
      ts: requestedAt,
      actor: 'main',
      kind: 'permission_request',
      payload: {
        requestId: eventId,
        toolUseId,
        toolName,
        summary: summary.recorded,
        input,
        requestedAt,
        decidedAt: null,
        outcome: { kind: 'pending' },
        ...(planLines === undefined ? {} : { planLines })
      }
    }
    host.record(threadId, pendingEvent)

    // TODO 1073: even if it throws, do not leave the id in `pendingApprovals`, and restore `awaiting-approval` (settle in finally).
    let result: ApprovalResult
    try {
    result = await host.requestApproval({
      threadId,
      threadTitle: thread.title,
      toolName,
      summary: summary.shown,
      input,
      strict: thread.approvalStrict,
      // Not used for the decision (the cwd rule of T26 was removed in T40, 4.2.1.1). For the log and a future entry point,
      // pass **the same derivation as the cwd passed when starting the session** (the `cwd` of `spawn`; if it moved into a worktree, that one,
      // the fix of the TODO 633 code-review).
      cwd: workingCwdOf(thread),
      // Which child the request is from (item 93). Display only.
      subtask: live === undefined ? null : host.subtaskOfToolUse(threadId, toolUseId),
      plan,
      planRequested,
      diffable,
      // A clue for withdrawing when the backend stops waiting (TODO 632). Not used for the decision.
      toolUseId,
      callId,
      ...(outbound === null ? {} : { outbound }),
      ...(persistence === null ? {} : { persistence }),
      ...(secretRead === null ? {} : { secretRead }),
      ...(egress === null ? {} : { egress }),
      ...(unsandboxed ? { unsandboxed: true } : {}),
      ...(role === null ? {} : { role }),
      ...(grantSubjectOf === null ? {} : { grantSubjectOf }),
      // TODO 1055: tools that read or capture a Web tab yield only the asking to the tool stage's consent (the decision lets it pass).
      ...(this.yieldsAskToToolStage(toolName, threadId) ? { toolStageAsks: true } : {}),
      ...(gatewayWrite === null ? {} : { judgedAs: gatewayWrite.write.toolName, alsoJudged: gatewayWrite.also }),
      // An unattended turn of a scheduled job waits until the next scheduled time and is refused after that (owner decision 2026-10-24).
      ...expiryOf(host, threadId)
    })

    // Once a plan is accepted (item 112), the CLI proceeds to implementation in the same turn and leaves plan itself,
    // returning to the default mode (spike 22: the next turn's init is default). Return both the toggle and the process record to OFF.
    // For a plan the user did not ask for (item 167) the toggle was OFF to begin with, so it is not touched.
    if (plan !== null && planRequested && result.allowed) {
      host.clearPlanMode(threadId)
      const current = host.getLive(threadId)
      if (current !== undefined) current.planMode = false
      log.info('thread.planMode', { threadId, on: false, reason: 'plan-approved' })
      // If there is a `live`, the cleanup right after distributes. Otherwise distribute here.
      if (live === undefined) host.emitThread(threadId)
    }
    } catch (error) {
      // Leave the settlement row (equivalent to a refusal, the reason is an internal error). Without it the UI would keep an "approval that is neither allowed nor refused".
      host.record(threadId, {
        ...pendingEvent,
        payload: {
          ...pendingEvent.payload,
          decidedAt: Date.now(),
          outcome: { kind: 'denied', by: 'system', message: 'internal-error' }
        }
      })
      throw error
    } finally {
      if (live !== undefined) settleApproval(host, threadId, live, eventId)
    }

    host.record(threadId, {
      ...pendingEvent,
      payload: { ...pendingEvent.payload, decidedAt: Date.now(), outcome: decidedOutcome(result) }
    })

    // When the user refused, return to the model the same sentence the backend's interactive screen returns (items 182 / 183).
    // The sentence is in the compat table and the Adapter builds it. If it cannot, a neutral English sentence (TODO 567: previously the Broker's
    // fixed Japanese sentence arrived as is); for the shape that has neither (an instruction), the Broker's `message` (= the user's sentence).
    const message =
      result.reply === undefined
        ? result.message
        : (adapter?.approvalReply?.(result.reply) ?? fallbackApprovalReply(result.reply) ?? result.message)

    // `updatedInput` is attached only when returning an answer (T31 / 4.2.2). If it is present the gateway
    // returns it to the backend as is; otherwise it echoes the original arguments.
    return {
      allowed: result.allowed,
      message,
      ...(result.updatedInput === undefined ? {} : { updatedInput: result.updatedInput })
    }
  }

  /** The list of plugin tools the gateway fetches once at startup (TODO 847, 7.6.7). */
  private handlePluginTools(): unknown {
    if (this.host.isStopped()) return { tools: [] }
    return { tools: this.host.pluginTools?.list() ?? [] }
  }

  /**
   * Calls a plugin tool once (TODO 847, 7.6.7). Lookup and re-validation of the arguments -> if `sideEffect: true`, ask the user in the approval inbox
   * (**every time, regardless of the default auto-allow or strict mode**, owner decision 2026-10-15) ->
   * to plugin-host. The return value is JSON returned to the model as is (a failure is `{ error }`).
   */
  private async handlePluginTool(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const relay = host.pluginTools
    if (relay === undefined) return { error: 'plugin tools are not available' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    const prepared = relay.prepare(request.payload['name'], request.payload['arguments'])
    if (!prepared.ok) return { error: prepared.error }
    const { tool, args } = prepared
    // TODO 848: if the declared "needs first-time consent" capability (`browser` = the cookies of the logged-in Web view) has no consent yet,
    // ask once in the approval inbox before calling (even for a read tool). If it passes, record the consent and do not ask afterwards (it can be revoked in the extension view).
    const needsConsent = tool.pendingConsent.length > 0
    // TODO 1043: in a conversation that read a secret, read plugin tools are asked too (arguments can send it out: search terms, URLs).
    const secretAsk = host.hasReadSecret?.(threadId) === true

    // TODO 982: a drill stops the same calls (even if the `approve` stage was skipped) and records them.
    if (this.drill(threadId) && (secretAsk || !this.unattendedPluginToolPasses(threadId, tool))) {
      const sent = request.payload['toolUseId']
      this.stopForDrill(
        request,
        threadId,
        `${GATEWAY_TOOL_PREFIX}${tool.exposedName}`,
        args as JsonValue,
        typeof sent === 'string' && sent !== '' ? sent : null,
        'tool'
      )
      return { error: this.drillMessage(threadId) }
    }
    // TODO 1392 stage 3a: in an unattended trigger turn, a tool the rule lets the conversation propose is turned into a proposal. **It is never run here and never
    // asked in the inbox**; whatever it hits (a secret read, an event of another conversation, a cap ...) is a refusal, not a question.
    if (!this.drill(threadId) && this.unattended(threadId) && this.host.proposals?.canPropose(threadId, tool) === true) {
      return this.handleProposal(request, threadId, tool, args)
    }
    // TODO 1216: an unattended read-only turn refuses, without asking, a call that would need asking (even if the `approve` stage was skipped).
    // TODO 1227: tools of extensions that are neither bundled nor allowed by a rule are also refused (the same decision as the approval stage, `unattendedPluginToolPasses`).
    if (this.unattended(threadId) && (secretAsk || !this.unattendedPluginToolPasses(threadId, tool))) {
      const sent = request.payload['toolUseId']
      this.recordUnattendedDenial(
        request,
        threadId,
        `${GATEWAY_TOOL_PREFIX}${tool.exposedName}`,
        args as JsonValue,
        typeof sent === 'string' && sent !== '' ? sent : null
      )
      return { error: UNATTENDED_DENIED_MESSAGE }
    }
    // TODO 1407 (6): a person's conversation asks about a side-effect tool that can preview (the same declaration the unattended proposal uses) with the extension's own
    // read-only preview in the approval, so the person sees who it goes to. What is shown is built from that preview (main's own read), never from a string the AI passed.
    // No preview (offline, not signed in, timed out, a malformed answer) leaves the arguments-only question with a plain note: asked as before, never waved through or kept waiting.
    const epochBefore = host.approvalCancelEpoch?.(threadId) ?? 0
    const previewable = tool.sideEffect && tool.bundled && tool.declaration.proposal !== undefined
    const preview = previewable ? await this.previewForApproval(relay, tool, args) : null
    if (host.isStopped()) return { error: 'aios is shutting down' }
    // The preview can take a while. A stop, an interrupt or a removal clears only the approvals already standing, so look again before standing a new one:
    // the conversation must still exist, this call's session must still be the live one, and no cancellation may have happened since the call began.
    if (previewable && !this.callStillValid(request, threadId, epochBefore)) {
      return { error: 'The call was cancelled before it was approved (the turn was stopped or interrupted). The tool was NOT run.' }
    }
    if (tool.sideEffect || needsConsent || secretAsk) {
      // The name shown in the approval inbox has the same shape as the name the backend shows (`mcp__aios__<name in the gateway>`).
      const toolName = `${GATEWAY_TOOL_PREFIX}${tool.exposedName}`
      const sent = request.payload['toolUseId']
      const toolUseId = this.takeDeferredToolUse(threadId, toolName, typeof sent === 'string' && sent !== '' ? sent : null)
      // When one ask serves as both consent and side-effect approval, add a summary of the arguments to the consent text (so the contents of the call are visible).
      const argsSummary =
        preview === null
          ? tool.sideEffect && tool.declaration.proposal !== undefined && tool.bundled
            ? mapSummary(summaryOfInput(args as JsonValue), (text) => `${text} ${PREVIEW_UNAVAILABLE_NOTE}`.trim())
            : summaryOfInput(args as JsonValue)
          : preview.summary
      const summary = !needsConsent
        ? argsSummary
        : tool.sideEffect && argsSummary.shown !== ''
          ? mapSummary(argsSummary, (text) => `${consentSummary(tool)} — ${text}`)
          : summaryOfText(consentSummary(tool))
      // Leave the same `permission_request` pending / decided as the `approve` path (wave 45 code-review).
      // The approval inbox is asked once (the `approve` stage has been passed).
      const result = await this.askInInbox(request, threadId, thread, {
        toolName,
        summary,
        input: args as JsonValue,
        toolUseId,
        subtask: true,
        // Side effects and consent are asked every time (847 / 848). If it is only the secret mark, ask as a way out (the reason becomes "read a secret").
        ask: tool.sideEffect || needsConsent ? { alwaysAsk: true } : { egress: 'plugin-tool' }
      })
      if (!result.allowed) {
        relay.recordDenied(tool, result)
        // The same sentence as `approve` (items 182 / 183, TODO 567): the Adapter builds it from the refusal shape. If it cannot, a neutral English sentence.
        return { error: this.deniedMessage(thread, result, 'The user denied this tool use. The tool was NOT run.') }
      }
      if (host.isStopped()) return { error: 'aios is shutting down' }
      if (needsConsent && !relay.grantConsent(tool)) return { error: 'this tool needs a consent aios cannot record' }
    }
    // What was approved is what runs: the values frozen at the preview (the recipient the person saw), the same as a proposal. Without a preview, as before.
    if (preview !== null) return this.runApprovedPreview(relay, tool, args, preview)
    return relay.run(tool, args)
  }

  /** TODO 1407 (6): the call is still the one a standing approval may belong to (see the caller). */
  private callStillValid(request: GatewayRequest, threadId: string, epochBefore: number): boolean {
    const { host } = this
    if (host.threadIdForSession(request.sessionId) !== threadId) return false
    const thread = host.getThread(threadId)
    if (thread === null) return false
    return (host.approvalCancelEpoch?.(threadId) ?? 0) === epochBefore
  }

  /**
   * TODO 1407 (6): the extension's read-only preview of a call, as a one-line text for the approval and the material to execute with. Null when it cannot be had.
   * The text is cleaned for display (an address from a mail is outside text), and the material is validated and bounded by the same check as a proposal.
   */
  private async previewForApproval(
    relay: NonNullable<GatewayRequestHost['pluginTools']>,
    tool: ResolvedPluginTool,
    args: Record<string, unknown>
  ): Promise<{ readonly summary: RequestSummary; readonly material: unknown; readonly shown: readonly { readonly label: string; readonly value: string }[] } | null> {
    try {
      const result = await relay.previewProposal(tool, args)
      if (!result.ok) return null
      const checked = checkPreview(result.value)
      if (checked === null) return null
      // The fields main built come first, so a mail subject that imitates a `To:` cannot come before the real recipient; the mail's own heading goes last, quoted.
      const heading = sanitizeLine(checked.heading)
      const parts = [...checked.fields.map((field) => `${sanitizeLine(field.label)}: ${sanitizeLine(field.value)}`), ...(heading === '' ? [] : [`About: "${heading}"`])]
      const shown = checked.fields.map((field) => ({ label: sanitizeLine(field.label), value: sanitizeLine(field.value) }))
      const line = mapSummary(summaryOfText(parts.join(' — ')), (text) => text.slice(0, PREVIEW_SUMMARY_MAX))
      return { summary: line, material: checked.material, shown }
    } catch (err) {
      log.warn('gateway.plugin-tool.preview-failed', { tool: tool.declaration.name, message: err instanceof Error ? err.message : String(err) })
      return null
    }
  }

  /** TODO 1407 (6): runs an approved call with the frozen material. What the model is told is built from the preview main read, not from the plugin's own words. */
  private async runApprovedPreview(
    relay: NonNullable<GatewayRequestHost['pluginTools']>,
    tool: ResolvedPluginTool,
    args: Record<string, unknown>,
    preview: { readonly material: unknown; readonly shown: readonly { readonly label: string; readonly value: string }[] }
  ): Promise<unknown> {
    const result = await relay.executeProposal(tool, args, preview.material)
    if (!result.ok) {
      if (result.answerLost) return { error: 'the plugin did not answer; it may or may not have done it. Do not retry; ask the user to check.' }
      return { error: `the plugin reported an error: ${result.failure}` }
    }
    return { result: { done: true, shown: preview.shown, note: 'Done as approved, with the values the user was shown.' } }
  }

  /**
   * TODO 1392 stage 3a (6.2.6.1): an unattended call that the rule lets be proposed. The mark the approval stage held is released, the call is frozen by `ProposalService`
   * (nothing is sent anywhere), and the model is told it was queued, **not executed**. A refusal leaves the same two timeline rows as an unattended refusal
   * (`by: 'system'`) and tells the model a fixed sentence.
   */
  private async handleProposal(
    request: GatewayRequest,
    threadId: string,
    tool: ResolvedPluginTool,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const { host } = this
    const toolName = `${GATEWAY_TOOL_PREFIX}${tool.exposedName}`
    const sent = request.payload['toolUseId']
    const toolUseId = this.takeDeferredToolUse(threadId, toolName, typeof sent === 'string' && sent !== '' ? sent : null)
    const proposals = host.proposals
    if (proposals === undefined) return { error: UNATTENDED_DENIED_MESSAGE }
    let result: ProposeResult
    try {
      result = await proposals.propose(threadId, tool, args)
    } catch (err) {
      log.error('gateway.proposal.failed', { threadId, message: err instanceof Error ? err.message : String(err) })
      result = { kind: 'refused', reason: 'unavailable' }
    }
    if (result.kind === 'refused') {
      // No arguments: the AI's text is kept in a proposal row only, never in the timeline.
      this.recordUnattendedDenial(request, threadId, toolName, {}, toolUseId, PROPOSAL_REFUSED_REASON)
      return { error: result.reason === 'declined-before' ? PROPOSAL_DECLINED_BEFORE_MESSAGE : PROPOSAL_REFUSED_MESSAGE, executed: false }
    }
    return { proposed: result.id, executed: false, ...(result.kind === 'duplicate' ? { duplicate: true } : {}), message: PROPOSAL_QUEUED_MESSAGE }
  }

  /**
   * TODO 1060 (7.6.8): the list of aios's own settings (name, current value, default, allowed values, whether changing needs approval). Read only.
   * Keys with no classification in the key table (secrets, consent records, internal state) are not listed.
   */
  private handleGetSettings(request: GatewayRequest): unknown {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    if (host.threadIdForSession(request.sessionId) === undefined) throw new Error('unknown session')
    const settings = host.appSettings?.() ?? null
    if (settings === null) return { error: 'aios settings are not available right now' }
    const names = request.payload['names']
    return settings.list(Array.isArray(names) ? names : undefined)
  }

  /**
   * TODO 1060 (7.6.8): changes one of aios's own settings. The value is re-validated in main (the gateway is not trusted, item 86).
   * Keys that touch the choke point or updates (`gated`) are asked in the approval inbox **every time** (`alwaysAsk`: they never pass under the default
   * auto-allow, rules or strict mode, owner decision 2026-10-31). Display preferences (`display`) are changed without asking. The change goes through the existing setter,
   * so the notice to windows is sent the same as when changed from the settings screen.
   */
  private async handleSetSetting(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    // TODO 1216: an unattended read-only turn does not change settings.
    if (this.unattended(threadId)) return { error: UNATTENDED_DENIED_MESSAGE }
    // Take back the mark the `approve` stage held (same as plugin tools, wave 45).
    const sent = request.payload['toolUseId']
    const toolUseId = this.takeDeferredToolUse(
      threadId,
      `${GATEWAY_TOOL_PREFIX}${SET_SETTING_TOOL}`,
      typeof sent === 'string' && sent !== '' ? sent : null
    )
    // TODO 1289 (owner decision 2026-11-21): no unattended turn changes settings, whatever the key (display or gated). Reading stays.
    if (this.unattendedTurn(threadId)) {
      log.info('gateway.setting.unattended-denied', { threadId })
      return { error: SETTING_UNATTENDED_MESSAGE }
    }
    const settings = host.appSettings?.() ?? null
    if (settings === null) return { error: 'aios settings are not available right now' }
    const name = request.payload['name']
    const value = request.payload['value']
    const prepared = settings.prepare(name, value)
    if (!prepared.ok) return { error: prepared.error }
    const change = prepared.value
    if (change.unchanged) return { ok: true, changed: false, name: change.name, value: change.previous }
    if (change.access === 'gated') {
      const result = await this.askInInbox(request, threadId, thread, {
        toolName: `${GATEWAY_TOOL_PREFIX}${SET_SETTING_TOOL}`,
        summary: { shown: change.summary, recorded: change.recordedSummary },
        input: { name: change.name, value: change.value as JsonValue },
        toolUseId,
        subtask: true,
        // TODO 1175: a change to a choke point setting is asked even in full-delegation mode (`settingsGate`).
        ask: { alwaysAsk: true, settingsGate: true }
      })
      if (host.isStopped()) return { error: 'aios is shutting down' }
      if (!result.allowed) {
        return { error: this.deniedMessage(thread, result, 'The user did not allow this change. The setting was NOT changed.') }
      }
    }
    try {
      const committed = settings.commit(change)
      // Do not log values (Conventions). Only the name and the classification.
      log.info('gateway.setting.changed', { threadId, name: change.name, access: change.access })
      return { ok: true, changed: true, ...committed }
    } catch (err) {
      log.warn('gateway.setting.failed', { threadId, name: change.name })
      return { error: `the setting could not be changed: ${err instanceof Error ? err.message : 'error'}` }
    }
  }

  /**
   * TODO 1265 (7.6.9): the reminder tools. The conversation is identified from the session token (the gateway cannot name another one), the arguments are
   * re-validated by `AiReminderGate` (caps, time range, the one fixed notification-only kind), and nothing here asks the user (a notification is harmless
   * and the caps bound the volume; the list in Settings lets the user see and delete them).
   */
  private handleReminder(request: GatewayRequest): unknown {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    // TODO 1216: an unattended turn does not register anything that would fire later on its own.
    if (this.unattended(threadId)) return { error: UNATTENDED_DENIED_MESSAGE }
    // Code-review (wave 96 fix Y): neither does a scheduled job's unattended turn (7.6.9), which the read-only flag above does not cover.
    // Listing stays (it only shows this conversation's own rows and changes nothing).
    if (request.kind !== 'listReminders' && this.unattendedTurn(threadId)) {
      log.info('gateway.reminder.unattended-denied', { threadId, kind: request.kind })
      return { error: AI_REMINDER_UNATTENDED_MESSAGE }
    }
    const gate = host.aiReminders?.() ?? null
    if (gate === null) return { error: 'reminders are not available right now' }
    if (request.kind === 'listReminders') return gate.list(threadId)
    if (request.kind === 'cancelReminder') {
      const result = gate.cancel(threadId, request.payload['id'])
      log.info('gateway.reminder.cancel', { threadId, ok: 'ok' in result })
      return result
    }
    const result = gate.register(threadId, request.payload)
    log.info('gateway.reminder.add', { threadId, ok: 'ok' in result })
    return result
  }

  /**
   * TODO 1523 (7.6.11): draws an HTML file as a PDF. The approval happened at the `approve` stage, as for the backend's own file write. The paths are
   * judged in `HtmlToPdf` before they are touched. An interrupt, a stop or the removal of the conversation closes the window and writes nothing.
   */
  private async handleHtmlToPdf(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return { created: false, error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    if (host.htmlToPdf === undefined) return { created: false, error: 'making a PDF is not available right now' }
    const cwd = workingCwdOf(thread)
    const htmlPath = resolveToolPath(request.payload['path'], cwd)
    if (htmlPath === null) return { created: false, error: 'invalid path' }
    const pdfPath = resolveToolPath(request.payload['output'], cwd)
    if (pdfPath === null) return { created: false, error: 'invalid output path' }
    const epoch = host.approvalCancelEpoch?.(threadId) ?? 0
    const cancel = new AbortController()
    // No SQL here: it is asked twice a second.
    const wanted = (): boolean =>
      !host.isStopped() && host.threadIdForSession(request.sessionId) === threadId && (host.approvalCancelEpoch?.(threadId) ?? 0) === epoch
    const watch = setInterval(() => {
      if (!wanted()) cancel.abort()
    }, HTML_TO_PDF_WATCH_MS)
    try {
      const made = await host.htmlToPdf.convert({
        htmlPath,
        pdfPath,
        signal: cancel.signal,
        stillWanted: () => wanted() && host.getThread(threadId) !== null
      })
      return {
        created: true,
        path: made.path,
        bytes: made.bytes,
        replaced: made.replaced,
        ...(made.notLoaded.count === 0
          ? {}
          : {
              notLoaded: made.notLoaded.named,
              notLoadedCount: made.notLoaded.count,
              note: 'Some resources were not loaded, so they are missing from the PDF. Only images, stylesheets and fonts under the folder of the HTML file and data: URLs can be used.'
            }),
        ...(made.removed.length === 0 ? {} : { ignoredElements: made.removed }),
        next: 'Show the PDF to the user with openFile.'
      }
    } catch (err) {
      return { created: false, error: HTML_TO_PDF_ERRORS[err instanceof HtmlPdfError ? err.code : 'draw-failed'] }
    } finally {
      clearInterval(watch)
    }
  }

  /** TODO 1497 (7.6.9): lists the scheduled prompt jobs. Changes nothing and returns no prompt text, so every turn may call it. */
  private handleListSchedules(request: GatewayRequest): unknown {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    return host.aiSchedules?.()?.list(threadId) ?? { error: 'scheduled jobs are not available right now' }
  }

  /**
   * TODO 1497 (7.6.9, owner decision 2026-12-23): registers a scheduled prompt job - **only after a person allowed it, every time**. The job then runs
   * unattended again and again, so this is asked even in full delegation (an exception to "few dialogs"), and no unattended turn may even ask.
   * What the frame shows is exactly what is written (`AiScheduleGate.prepare`), and `commit` checks it again after the answer.
   */
  private async handleAddSchedule(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    const toolName = `${GATEWAY_TOOL_PREFIX}${ADD_SCHEDULE_TOOL}`
    // Taken back before any refusal, so the mark is not put on the next request's frame.
    const sent = request.payload['toolUseId']
    const toolUseId = this.takeDeferredToolUse(threadId, toolName, typeof sent === 'string' && sent !== '' ? sent : null)
    if (this.unattendedTurn(threadId)) {
      log.info('gateway.schedule.unattended-denied', { threadId })
      return { error: SCHEDULE_UNATTENDED_MESSAGE }
    }
    const gate = host.aiSchedules?.() ?? null
    const defaults = host.aiScheduleDefaults?.(thread)
    if (gate === null || defaults === undefined) return { error: 'scheduled jobs are not available right now' }
    const prepared = gate.prepare(request.payload, defaults)
    if ('error' in prepared) return prepared
    const { detail } = prepared
    const result = await this.askInInbox(request, threadId, thread, {
      toolName,
      summary: summaryOfText(`Register the scheduled job "${detail.name}"`),
      input: {
        name: detail.name,
        prompt: detail.prompt,
        schedule: detail.spec as unknown as JsonValue,
        cwd: detail.cwdUri === null ? null : uriToPath(detail.cwdUri),
        model: detail.modelId,
        thinking: detail.thinking,
        approvalStrict: detail.approvalStrict,
        osSandbox: detail.osSandbox
      },
      toolUseId,
      subtask: true,
      ask: { scheduleAdd: detail }
    })
    if (host.isStopped()) return { error: 'aios is shutting down' }
    // Only a person's answer counts (closing side: a pass by a rule or a default would be a bug in the Broker's order).
    if (!result.allowed || result.by !== 'user') {
      return { error: this.deniedMessage(thread, result, 'The user did not allow this. The job was NOT registered.') }
    }
    // The conversation may have been made stricter while the frame waited. What was shown is never changed silently, so nothing is written.
    const current = host.getThread(threadId)
    const after = current === null ? undefined : host.aiScheduleDefaults?.(current)
    if (after === undefined || (after.approvalStrict && !detail.approvalStrict) || (after.osSandbox && !detail.osSandbox)) {
      log.info('gateway.schedule.stricter-since', { threadId })
      return { error: SCHEDULE_STRICTER_MESSAGE }
    }
    const committed = gate.commit(threadId, prepared)
    log.info('gateway.schedule.add', { threadId, ok: 'ok' in committed })
    return committed
  }

  /**
   * TODO 1060 stage 2 (7.6.8): in the window showing this conversation, opens the settings screen and scrolls to and highlights the item `name`.
   * The name is checked against the same table as `getSettings` / `setSetting`, and a name not in the table is refused (the gateway is not trusted, item 86).
   * It does not change the value and only opens, so it is not queued in the approval inbox (the `approve` stage handles it under the usual default, 167). No URL scheme
   * inside aios is added (no more URL checks, owner decision 2026-10-31). The instruction to the window uses the same `onViewerCommand` as `openUrl` / `openDiff`.
   */
  private handleOpenSettings(request: GatewayRequest): unknown {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    // TODO 1216: an unattended read-only turn does not move a person's screen.
    if (this.unattended(threadId)) return { opened: false, error: UNATTENDED_DENIED_MESSAGE }
    const checked = checkSettingName(request.payload['name'])
    if (!checked.ok) return { opened: false, error: checked.error }
    const name = checked.value
    // Even if the same conversation is shown in several windows, show the settings screen in only one window (so that not both are covered).
    const view = host.primaryViewOf(threadId)
    if (view !== null) host.onViewerCommand(view, { kind: 'settings', threadId, name })
    log.info('gateway.settings.open', { threadId, name, windows: view === null ? 0 : 1 })
    return view !== null
      ? { opened: true, name, windows: 1 }
      : {
          opened: false,
          name,
          windows: 0,
          error: 'No window is showing this conversation now, so the settings screen could not be opened.'
        }
  }

  /**
   * Starts bundle conversations (TODO 633 stage 3, 7.6.6). Check -> **show the list of bundles once as a choice question** -> once approved,
   * create a conversation with a worktree for each bundle. After that nothing is asked (the child conversations use the same approval default as a normal conversation, 167).
   * The return value is JSON returned to the model as is. While waiting on the question, the calling conversation is put in "awaiting approval" (same as `approve`).
   */
  private async handleStartBundles(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return { status: 'error', error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    // TODO 1216: an unattended read-only turn does not create bundle conversations.
    if (this.unattended(threadId)) return { status: 'error', error: UNATTENDED_DENIED_MESSAGE }
    const parsed = parseBundles(request.payload['bundles'], host.bundleMax())
    if (!parsed.ok) return { status: 'error', error: parsed.error }
    // TODO 1122: if the parent's backend cannot start in a worktree, refuse before asking the user (the reason is returned to the model).
    const refused = host.bundlePrecheck(parsed.bundles.length, thread)
    if (refused !== null) return { status: 'error', error: refused }

    const callId = typeof request.payload['callId'] === 'string' ? request.payload['callId'] : null
    const asked = bundleQuestionInput(parsed.bundles)
    const live = host.getLive(threadId)
    const eventId = randomUUID()
    if (live !== undefined) {
      live.pendingApprovals.add(eventId)
      live.state = 'awaiting-approval'
      host.emitThread(threadId)
    }
    let result: ApprovalResult
    try {
      result = await host.requestApproval({
        threadId,
        threadTitle: thread.title,
        toolName: ASK_TOOL,
        summary: asked.question.split('\n')[0] ?? '',
        input: asked.input,
        strict: thread.approvalStrict,
        cwd: workingCwdOf(thread),
        subtask: null,
        toolUseId: null,
        callId,
        ...expiryOf(host, threadId)
      })
    } finally {
      if (live !== undefined) settleApproval(host, threadId, live, eventId)
    }
    const answers = (result.updatedInput as { answers?: Record<string, unknown> } | undefined)?.answers
    const picked = answers?.[asked.question]
    if (!result.allowed || picked !== BUNDLE_START_LABEL) {
      return { status: 'declined', message: 'The user did not approve starting these bundles. Do the work yourself or ask what to do instead.' }
    }
    return host.startBundles(threadId, parsed.bundles)
  }

  /**
   * The gateway reported that "the approval call was cancelled by the backend" (TODO 632, 7.6.5).
   * It comes from the backend's hard timeout (`notifications/cancelled`). Removes it from the inbox and leaves
   * "cancelled by timeout" in the timeline (`approval-cancelled-tool-timeout`). If it is already settled, does nothing:
   * an interrupt or stop has already been handled by main with `cancelThread` first.
   */
  private handleApproveCancelled(request: GatewayRequest): { cancelled: boolean } {
    const { host } = this
    if (host.isStopped()) return { cancelled: false }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) return { cancelled: false }
    const asId = (key: string): string | null =>
      typeof request.payload[key] === 'string' ? (request.payload[key] as string) : null
    const cancelled = host.cancelApprovalRequest(
      threadId,
      { callId: asId('callId'), toolUseId: asId('toolUseId') },
      'tool-timeout'
    )
    return { cancelled }
  }

  /**
   * The draft conflict notice (item 97 second half, continuation of 7.6.2). If the target path of a write tool (`Edit` / `Write` etc.,
   * only tools that `AgentAdapter.writeToolTargetPath` knows) matches the current draft of **a window showing that thread**,
   * only that window is notified.
   *
   * **It has no say in whether to approve**: by default writes are also auto-allowed (T40), and this is called without waiting for
   * the result of `broker.request`. The path does not go through `assertAllowed` (it is not a permission decision; it is material for a notice that
   * only checks for a match with the draft memory). A relative path is resolved against the conversation's working folder (if it moved into a worktree, that one:
   * the CLI runs there, TODO 633) (`resolveToolPath`, the same resolution as gateway paths).
   */
  private notifyDraftConflict(threadId: string, thread: Thread, toolName: string, input: JsonValue): void {
    const { host } = this
    const adapter = host.getAdapter(thread.backend)
    const raw = adapter?.writeToolTargetPath?.(toolName, input) ?? null
    if (raw === null) return
    const absolute = resolveToolPath(raw, workingCwdOf(thread))
    if (absolute === null) return
    const targetUri = pathToUri(absolute)
    const viewIds = host.conflictingViews(host.viewsOf(threadId), targetUri)
    for (const viewId of viewIds) {
      host.onViewerCommand(viewId, { kind: 'draftConflict', threadId, uri: targetUri, toolName })
    }
    if (viewIds.length > 0) log.info('draft.conflict.notified', { threadId, windows: viewIds.length })
  }

  /**
   * TODO 1235: makes the target of `getDocument` / `getDocumentText` a rowid. If there is an `id`, that (as before); otherwise
   * `uri` or `source` + `source_id` is resolved to one row in the index process. **The lookup goes only as far as the id; the body checks (exclusion rules,
   * realpath, exposure, redaction) take the same path as when called by rowid.** For 0 or several rows, returns the reason without reading the fs.
   * No SQL runs on main's JS thread (an RPC of `IndexClient`).
   */
  private async documentIdOf(payload: Record<string, unknown>): Promise<{ id: string } | { error: string }> {
    const text = (key: string): string => (typeof payload[key] === 'string' ? (payload[key] as string) : '')
    if (text('id') !== '') return { id: text('id') }
    const uri = text('uri')
    const source = text('source')
    const sourceId = text('source_id')
    if (uri === '' && (source === '' || sourceId === '')) {
      return { error: 'pass id, or uri, or source together with source_id' }
    }
    const found = await this.host.index.resolveDocument(
      uri !== '' ? { uri, ...(source !== '' ? { source } : {}) } : { source, sourceId },
      true
    )
    if ('id' in found) return found
    if (found.reason === 'ambiguous') return { error: 'more than one document matches; narrow it with source' }
    if (found.reason === 'source-required') {
      return { error: 'a uri alone cannot be looked up here: pass source too (or source with source_id). Only thread:// and transcript:// uris need no source' }
    }
    if (found.reason === 'unsupported') {
      return { error: 'this lookup does not apply to files (use searchFiles / Read) or to an empty query' }
    }
    return { error: 'no document matches' }
  }

  /** Forwards the gateway's search tools (7.6.1) to IndexService. */
  private async handleIndexRequest(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    const payload = request.payload
    const asString = (key: string): string =>
      typeof payload[key] === 'string' ? (payload[key] as string) : ''
    const asNumber = (key: string, fallback: number): number =>
      typeof payload[key] === 'number' && Number.isFinite(payload[key] as number)
        ? Math.trunc(payload[key] as number)
        : fallback

    switch (request.kind) {
      case 'search': {
        const scope = payload['source'] === 'conversation' ? 'conversation' : 'files'
        // The gateway's zod narrows the shape, but main does not trust the gateway (item 86).
        // Empty / absent means "do not narrow"; otherwise only the three allowlisted ones and the sources declared by currently enabled extensions (TODO 1225).
        const rawSource = payload['source']
        if (
          rawSource !== undefined &&
          rawSource !== '' &&
          (typeof rawSource !== 'string' ||
            (!GATEWAY_SEARCH_SOURCES.has(rawSource) && !(host.pluginIndexSources?.() ?? []).includes(rawSource)))
        ) {
          throw reasonError('invalid-value', { field: 'source' })
        }
        const sources = typeof rawSource === 'string' && rawSource !== '' ? [rawSource] : undefined
        // TODO 1569: a too long query is cut here (and again in the index), and the model is told.
        const term = clipSearchQuery(asString('query'))
        const result = await host.index.search(term.query, scope, {
          limit: asNumber('limit', 20),
          forAgent: true,
          ...(sources === undefined ? {} : { sources })
        })
        return {
          hits: result.hits.map((hit) => ({
            id: hit.id,
            // TODO 1562: `id` names the document, this one the matched chunk. Two separate numbers: `getChunk` takes only this.
            ...(hit.chunkId === undefined ? {} : { chunk_id: hit.chunkId }),
            uri: hit.uri,
            title: hit.title,
            source: hit.source,
            kind: hit.kind,
            updated_at: hit.updatedAt,
            score: hit.score,
            snippet: hit.snippet,
            // TODO 1253: a conversation hit also names its thread, with a link the user can press to move there
            // (`thread://<threadId>`, no event). The title is the thread's name (redacted by the index process).
            // An untitled thread has an empty title, and a thread whose name could not be read falls back to the
            // message's role label (`context`): neither is a name, so `thread_title` is left out then.
            ...(hit.source === 'conversation' && hit.threadId !== null
              ? {
                  thread_uri: `thread://${hit.threadId}`,
                  ...(hit.title.trim() !== '' && hit.title !== hit.context ? { thread_title: hit.title } : {})
                }
              : {})
          })),
          total: result.total,
          truncated: result.truncated || term.clipped,
          ...(term.clipped || result.queryClipped === true ? { note: QUERY_CLIPPED_NOTE } : {}),
          // smart case (TODO 291): a term containing capitals made it case-sensitive. The same rule as the UI.
          ...(result.caseSensitive === true ? { case_sensitive: true } : {})
        }
      }
      case 'searchFiles':
        return this.searchFiles(request, asString('query'), Math.min(Math.max(asNumber('limit', 20), 1), 50))
      case 'getDocument': {
        const target = await this.documentIdOf(payload)
        if ('error' in target) return target
        return host.index.getDocument(target.id, asNumber('limit', 8192), true)
      }
      case 'getDocumentText': {
        const target = await this.documentIdOf(payload)
        if ('error' in target) return target
        return host.index.getDocumentText(
          target.id,
          asNumber('offset', 0),
          asNumber('length', 24 * 1024),
          true
        )
      }
      case 'getChunk':
        return host.index.getChunk(asString('chunk_id'), true)
      default:
        throw new Error(`unsupported request: ${request.kind}`)
    }
  }

  /**
   * The gateway's `searchFiles` (TODO 1158, 7.6.1): gives the conversation's CLI the file name search (the same matching as ⌘P). Matches inside the conversation's
   * working folder (if it moved into a worktree, that one) are returned first as a `cwd` section. If the working folder does not pass the choke point
   * (`assertAllowed`) there is no section (the search continues: same as ⌘P's cwd). The returned rows are re-checked against the current exclusion rules (rows whose
   * rules changed after indexing are not given to the AI; the same idea as `fsVerdict` for the snippet of `search`). The body is not read.
   */
  private async searchFiles(request: GatewayRequest, query: string, limit: number): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    const thread = threadId === undefined ? null : host.getThread(threadId)
    let cwdUri: string | undefined
    if (thread !== null) {
      try {
        host.fs.assertAllowed(workingCwdUri(thread), true, 'read')
        cwdUri = workingCwdUri(thread)
      } catch {
        cwdUri = undefined
      }
    }
    const term = clipSearchQuery(query)
    const result = await host.index.searchFilesForAgent(term.query, limit, cwdUri)
    // A result cut off because the index is stopped / in the middle of a restart is not "0 hits". Returning an empty list would make the AI
    // conclude "that file does not exist", so make it a tool error and have it query again later (wave 71 review X).
    if (result.cancelled) {
      return { error: 'aios file index is unavailable right now (stopped or restarting). Retry later.', reason: 'index-unavailable' }
    }
    /**
     * The rows re-checked against the current exclusion rules, and the total minus the dropped ones. `truncated` means "there are more than the rows returned"
     * or "the scan was cut off", and does not count dropped rows as "still there" (keeps the meaning of `total` and `hits.length` aligned).
     */
    const section = (
      entries: readonly FileEntry[],
      total: number,
      truncated: boolean
    ): { hits: GatewayFileHit[]; total: number; truncated: boolean } => {
      const hits = toHits(entries)
      const counted = Math.max(hits.length, total - (entries.length - hits.length))
      return { hits, total: counted, truncated: truncated || counted > hits.length }
    }
    const toHits = (entries: readonly FileEntry[]): GatewayFileHit[] => {
      const hits: GatewayFileHit[] = []
      for (const entry of entries) {
        let path: string
        try {
          path = host.fs.assertAllowed(entry.uri, entry.isDirectory, 'read')
        } catch {
          continue
        }
        hits.push({
          // A folder has no body, so no id is attached (passing it to `getDocument` would read nothing).
          ...(entry.documentId === undefined || entry.isDirectory ? {} : { id: String(entry.documentId) }),
          uri: entry.uri,
          path,
          name: entry.name,
          kind: entry.isDirectory ? 'directory' : 'file',
          size: entry.size,
          modified_at: entry.mtimeMs
        })
      }
      return hits
    }
    const cwd = result.cwd
    const rest = section(result.entries, result.total, result.scanTruncated)
    return {
      ...(cwd === null
        ? {}
        : { in_working_folder: { path: uriToPath(cwd.uri), ...section(cwd.entries, cwd.total, cwd.scanTruncated) } }),
      hits: rest.hits,
      total: rest.total,
      truncated: rest.truncated,
      ...(term.clipped || result.queryClipped === true ? { note: QUERY_CLIPPED_NOTE } : {}),
      ...(result.caseSensitive === true ? { case_sensitive: true } : {})
    }
  }

  /**
   * The gateway's ViewerPane tools (item 97 / 7.6.2). **Values from the model are not trusted**:
   * the path goes through `assertAllowed` (12.7), and directories are refused.
   *
   * Delivery to windows is by `onViewerCommand`, and the destination is only the windows showing that thread.
   * The memory (item 63, `setViewerState`) is written first whether or not there is a window: with no window,
   * that file is shown the next time it is opened (owner decision). If there is a window, the renderer does `select` and
   * writes back the same value, so main sees no difference. If the renderer has an unsaved edit it does not obey, and
   * writes the memory back to its own display (`viewerMemory.ts`).
   *
   * The response is for the model, so it is a fixed English sentence (main does not know the display language). A failure is returned in the `error` field and
   * not thrown (so the gateway can tell it from `aios unavailable`).
   */
  private async handleViewerRequest(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    // Do not touch the DB after shutdown (item 79 / 12.9).
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    const payload = request.payload
    // A relative path is resolved against the conversation's working folder (the CLI runs in the worktree if it moved into one, the fix of the TODO 633 code-review).
    const cwd = workingCwdOf(thread)

    if (request.kind === 'listOpenFiles') return this.listOpenFiles(threadId)
    // TODO 1216: an unattended read-only turn refuses tools that move a person's screen, read a logged-in page, or GET outward
    // (even if the user's settings skip `approve`).
    if (this.unattended(threadId)) return { error: UNATTENDED_DENIED_MESSAGE }
    if (request.kind === 'openUrl') {
      // Take back the mark the `approve` stage held (it defers `openUrl` in an unattended turn) **before** any early return
      // (code-review, wave 97 fix Y): a mark left behind by a refused URL would be taken by the next `openUrl` and put its approval on
      // the wrong tool_use. Same as `handleSetSetting`. Taken on the attended path too, so a mark can never outlive its call.
      const sent = payload['toolUseId']
      const toolUseId = this.takeDeferredToolUse(threadId, `${GATEWAY_TOOL_PREFIX}openUrl`, typeof sent === 'string' && sent !== '' ? sent : null)
      // TODO 1289 (owner decision 2026-11-21): an unattended turn asks before opening, every time (text read from outside could point
      // it at `?d=<what it read>`, and the Web view carries logged-in cookies). Not refused: a person who is there can let it open.
      // Neither full delegation nor a rule passes it (`unattended` of the Broker). One ask covers the secret mark too.
      if (this.unattendedTurn(threadId)) {
        const url = typeof payload['url'] === 'string' ? payload['url'].trim() : ''
        if (!isWebViewerUrl(url)) return { opened: false, error: 'only http and https URLs can be opened' }
        const result = await this.askInInbox(request, threadId, thread, {
          toolName: `${GATEWAY_TOOL_PREFIX}openUrl`,
          summary: summaryOfInput({ url }),
          input: { url },
          toolUseId,
          subtask: true,
          ask: { unattended: UNATTENDED_OPEN_URL_ACTION }
        })
        if (host.isStopped()) return { opened: false, error: 'aios is shutting down' }
        if (!result.allowed) {
          return { opened: false, error: this.deniedMessage(thread, result, 'The user did not allow opening this URL. It was NOT opened.') }
        }
        return this.openUrl(request, threadId, thread, url, payload['newTab'] === true)
      }
      // TODO 1043: in a conversation that read a secret, ask in the approval inbox before opening (the target is a Web view with logged-in
      // cookies, so a GET of `?d=<secret>` would be a way to leak it). A conversation without the mark is not asked, as before (owner decision 2026-10-15).
      if (host.hasReadSecret?.(threadId) === true) {
        const denied = await this.askSecretEgress(request, threadId, thread, 'openUrl', { url: typeof payload['url'] === 'string' ? payload['url'] : null }, 'open-url')
        if (denied !== null) return { opened: false, error: denied }
      }
      return this.openUrl(request, threadId, thread, payload['url'], payload['newTab'] === true)
    }
    if (request.kind === 'openDiff') return this.openDiff(threadId, cwd, payload)
    if (request.kind === 'getOpenUrlText') return this.getOpenUrlText(request, threadId, thread)
    if (request.kind === 'getViewerScreenshot') return this.getViewerScreenshot(request, threadId, thread)

    if (request.kind === 'closeFile') {
      const open = thread.lastViewerUri
      if (open === null) return { closed: false, error: 'no file is open in this thread' }
      // A web page (TODO 400) is not a file: it cannot be closed by pointing at a path.
      const openIsFile = open.startsWith('file:')
      const hasPath = payload['path'] !== undefined && payload['path'] !== null && payload['path'] !== ''
      if (hasPath) {
        const path = resolveToolPath(payload['path'], cwd)
        if (path === null) return { closed: false, error: 'invalid path' }
        if (!openIsFile) {
          const what = isWebViewerUrl(open) ? 'a web page' : 'the Source Control view'
          return { closed: false, error: `${what} is open in this thread, not a file` }
        }
        if (foldPath(pathToUri(path)) !== foldPath(open)) {
          return { closed: false, error: 'that file is not the one open in this thread', open: uriToPath(open) }
        }
      }
      host.setViewerState(threadId, null, null)
      this.supersedePendingDiff(threadId)
      const views = host.viewsOf(threadId)
      // TODO 1575: the file may be on screen as its local page (its URL is not remembered, only the file).
      const pageUrl = openIsFile ? (host.webTabs?.localPageUrl?.(threadId, open) ?? null) : null
      for (const viewId of views) {
        host.onViewerCommand(viewId, { kind: 'close', threadId, uri: open, ...(pageUrl === null ? {} : { pageUrl }) })
      }
      log.info('gateway.viewer.close', { threadId, windows: views.length })
      return openIsFile
        ? { closed: true, path: uriToPath(open), windows: views.length }
        : { closed: true, url: open, windows: views.length }
    }

    // openFile
    const path = resolveToolPath(payload['path'], cwd)
    if (path === null) return { opened: false, error: 'invalid path' }
    // Line (item 273). The gateway's zod narrows it, but main does not trust the gateway (item 86):
    // absent / null means "no line"; otherwise only a safe integer of 1 or more.
    const rawLine = payload['line']
    const hasLine = rawLine !== undefined && rawLine !== null
    if (hasLine && !isIntegerIn(rawLine, 1, Number.MAX_SAFE_INTEGER)) {
      return { opened: false, error: 'line must be a positive integer' }
    }
    const line = hasLine ? (rawLine as number) : null
    // Page (item 1 of TODO 1091): the same check as the line. If there is a line the line comes first and the page is not attached.
    const rawPage = payload['page']
    const hasPage = rawPage !== undefined && rawPage !== null
    if (hasPage && !isIntegerIn(rawPage, 1, Number.MAX_SAFE_INTEGER)) {
      return { opened: false, error: 'page must be a positive integer' }
    }
    const page = hasPage && line === null ? (rawPage as number) : null
    let allowed: string
    try {
      // TODO 841: the same `'read'` as the path a user opens in the ViewerPane (`ViewerBroker.open` -> `grantOpen`) and as `openDiff`.
      // The viewer opens for reading, and saving is checked separately by `ViewerBroker.write` with `'edit'`. The read-only exceptions
      // (auto memory `.md`, item 254; the trash, TODO 520) can also be shown by the AI to the same extent the user can open them.
      allowed = host.fs.assertAllowed(pathToUri(path), false, 'read')
    } catch {
      // The reason text (such as the name of an exclusion rule) is not passed to the model.
      return { opened: false, error: 'this path is not allowed' }
    }
    try {
      const stats = await stat(allowed)
      if (stats.isDirectory()) return { opened: false, error: 'this is a directory, not a file' }
      if (!stats.isFile()) return { opened: false, error: 'not a regular file' }
    } catch {
      return { opened: false, error: 'file not found' }
    }
    // If shutdown started during stat, do not write (12.9).
    if (host.isStopped()) return { error: 'aios is shutting down' }
    const raw = payload['highlight']
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    const highlight = trimmed === '' ? null : trimmed.slice(0, MAX_VIEWER_HIGHLIGHT)
    const uri = pathToUri(allowed)
    const pageUrl = await this.agentLocalPage(threadId, uri, cwd, line !== null || page !== null || highlight !== null)
    if (host.isStopped()) return { error: 'aios is shutting down' }
    // The stored memory is the file, never the local page (its URL lives for one launch).
    // Do not leave the line in the memory (item 273, owner decision 2026-10-01). The line goes only into the instruction to the window.
    host.setViewerState(threadId, uri, highlight)
    // TODO 1580: a page already in a tab (and maybe already in front, so that no window reports a change) is what the conversation shows now.
    // One that gets its tab from the command below is remembered by the window that shows it.
    if (pageUrl !== null) host.setViewerState(threadId, pageUrl, null)
    this.supersedePendingDiff(threadId)
    const views = host.viewsOf(threadId)
    // TODO 832 (1): a window with a draft may not obey an "open" for another file (the `keep` of `planViewerCommand`).
    // Ask only that window for a reply, and put whether it actually switched in the return value. A window with no draft always obeys, so it is not waited for.
    // A local page opens in a Web tab, which leaves a draft alone (as `openUrl`).
    const asked = pageUrl !== null ? [] : views.filter((viewId) => host.hasViewerDraft(viewId))
    const replies = asked.length > 0 ? host.expectViewerReplies(asked) : null
    for (const viewId of views) {
      host.onViewerCommand(viewId, {
        kind: 'open',
        threadId,
        uri: pageUrl ?? uri,
        highlight,
        ...(line === null ? {} : { line }),
        ...(page === null ? {} : { page }),
        ...(replies !== null && asked.includes(viewId) ? { replyId: replies.id } : {})
      })
    }
    const outcomes = replies === null ? new Map<number, ViewerCommandOutcome>() : await replies.done
    // A window with no draft always obeys, so it counts as "shown". A window with a draft is counted by its reply. A window with no reply (reloading, frozen,
    // timed out) is not counted as "shown" but as "could not be confirmed" (wave 41 code-review: it used to be assumed shown, and after
    // waiting 2 seconds returned `opened: true`, the lie 832 meant to remove).
    const kept = views.filter((viewId) => outcomes.get(viewId) === 'kept').length
    const unconfirmed = asked.filter((viewId) => !outcomes.has(viewId)).length
    const shown = views.filter((viewId) => !asked.includes(viewId) || outcomes.get(viewId) === 'opened').length
    log.info('gateway.viewer.open', { threadId, windows: views.length, shown, kept, unconfirmed })
    const unconfirmedNote =
      unconfirmed > 0
        ? `${unconfirmed} window(s) with unsaved edits did not answer in time (it may be reloading or busy), ` +
          'so it could not be confirmed whether they switched to this file.'
        : null
    if (shown === 0 && unconfirmed > 0) {
      // It could not be confirmed as shown in any window. It may have been shown, so it is not an error, and opened is not set to true.
      return {
        opened: false,
        path: allowed,
        windows: 0,
        unconfirmed,
        note:
          `${unconfirmedNote}` +
          (kept > 0 ? ` ${kept} other window(s) kept a file with unsaved edits and did not switch.` : '') +
          ' Do not tell the user the file is open; ask them to check the viewer, or open the file again later.'
      }
    }
    if (shown === 0 && kept > 0) {
      // No window switched. The renderer writes the memory back to its current display (`viewerMemory.ts`).
      return {
        opened: false,
        path: allowed,
        windows: 0,
        error:
          'The viewer has unsaved edits to another file, so it was not switched to this file. ' +
          'Ask the user to save or discard those edits, then open the file again.'
      }
    }
    if (shown === 0) {
      return {
        opened: true,
        path: allowed,
        windows: 0,
        note: 'No window is showing this thread now. The file will be shown when the user opens the thread.'
      }
    }
    const notes = [
      ...(kept > 0 ? [`${kept} other window(s) kept a file with unsaved edits and did not switch.`] : []),
      ...(unconfirmedNote === null ? [] : [unconfirmedNote]),
      ...(pageUrl === null ? [] : [LOCAL_PAGE_NOTE])
    ]
    return notes.length > 0
      ? {
          opened: true,
          path: allowed,
          windows: shown,
          ...(unconfirmed > 0 ? { unconfirmed } : {}),
          note: notes.join(' ')
        }
      : { opened: true, path: allowed, windows: shown }
  }

  /**
   * TODO 1575 (5.2.1 "local HTML"): the URL of the isolated local page if this `openFile` opens an HTML file with its scripts running, or null
   * for Preview as before. Nothing in the call asks for it: main decides from what it knows. Why a file stayed in Preview is logged.
   */
  private async agentLocalPage(threadId: string, uri: string, cwd: string, positioned: boolean): Promise<string | null> {
    const { host } = this
    if (!mayOpenInWebView(HTML_VIEWER_ID, uri)) return null
    const preview = (reason: string): null => {
      log.info('gateway.viewer.htmlPreview', { threadId, path: uriToPath(uri), reason })
      return null
    }
    const open = host.webTabs?.openAgentLocalHtml
    if (open === undefined) return preview('not-allowed')
    // Nobody is looking: the file waits in the memory and opens in Preview.
    if (host.viewsOf(threadId).length === 0) return preview('no-window')
    try {
      const outcome = await open({ uri, threadId, cwd, positioned })
      return outcome.ok ? outcome.url : preview(outcome.reason)
    } catch {
      return preview('failed')
    }
  }

  /**
   * TODO 1043: in a conversation that read a secret, asks in the approval inbox about the gateway's own way out (`openUrl`). Leaves the same
   * `permission_request` pending / decided as the `approve` path (the same shape as the approval of a plugin tool). null if allowed, the sentence returned to the model if refused.
   */
  private async askSecretEgress(
    request: GatewayRequest,
    threadId: string,
    thread: Thread,
    exposedName: string,
    input: JsonValue,
    egress: string
  ): Promise<string | null> {
    const sent = request.payload['toolUseId']
    const result = await this.askInInbox(request, threadId, thread, {
      toolName: `${GATEWAY_TOOL_PREFIX}${exposedName}`,
      summary: summaryOfInput(input),
      input,
      toolUseId: typeof sent === 'string' && sent !== '' ? sent : null,
      subtask: true,
      ask: { egress }
    })
    if (this.host.isStopped()) return 'aios is shutting down'
    if (result.allowed) return null
    return this.deniedMessage(thread, result, 'The user denied this tool use. The tool was NOT run.')
  }

  /**
   * Asks in the approval inbox from the gateway's tool entry point (the relay of plugin tools, `openUrl` after the secret mark, the consent to read Web tabs; unified in review 57-8).
   * Leaves the same `permission_request` pending / decided as the `approve` path, and puts the conversation in "awaiting approval" while waiting. The saved shape is applied by
   * `toPersistable`. `callId` is the mark the gateway attached (matching the cancel notice, 7.6.5). What to do after the settlement (whether to look at `isStopped`,
   * the refusal sentence) is up to the caller.
   */
  private async askInInbox(
    request: GatewayRequest,
    threadId: string,
    thread: Thread,
    options: {
      readonly toolName: string
      readonly summary: RequestSummary
      readonly input: JsonValue
      readonly toolUseId: string | null
      /** If true, looks up the subagent mark from the tool_use (only while the conversation is running). */
      readonly subtask: boolean
      /**
       * Ask every time (`alwaysAsk`), or ask as a way out (`egress`, the reason becomes "read a secret"). `settingsGate` is a change to a choke point setting
       * (the gated one of TODO 1060), and is asked even in full-delegation mode (TODO 1175).
       */
      readonly ask:
        | { readonly alwaysAsk: true; readonly settingsGate?: true; readonly delegationAsks?: true; readonly siteConsent?: Omit<ApprovalSiteConsentReason, 'kind'> }
        | { readonly egress: string }
        // TODO 1289: a gateway tool an unattended turn wants (the action name, `UNATTENDED_OPEN_URL_ACTION`). Asked every time, never delegated.
        | { readonly unattended: string }
        // TODO 1497: a scheduled job the AI wants to register. Asked every time, never delegated.
        | { readonly scheduleAdd: ApprovalScheduleDetail }
    }
  ): Promise<ApprovalResult> {
    const { host } = this
    const { toolName, summary, input, toolUseId } = options
    const callId = typeof request.payload['callId'] === 'string' ? request.payload['callId'] : null
    const live = host.getLive(threadId)
    const eventId = randomUUID()
    const requestedAt = Date.now()
    if (live !== undefined) {
      live.pendingApprovals.add(eventId)
      live.state = 'awaiting-approval'
      host.emitThread(threadId)
    }
    const pendingEvent: AiosEvent = {
      id: eventId,
      sessionId: request.sessionId,
      threadId,
      ts: requestedAt,
      actor: 'main',
      kind: 'permission_request',
      payload: {
        requestId: eventId,
        toolUseId,
        toolName,
        summary: summary.recorded,
        input,
        requestedAt,
        decidedAt: null,
        outcome: { kind: 'pending' }
      }
    }
    host.record(threadId, pendingEvent)
    let result: ApprovalResult
    try {
      result = await host.requestApproval({
        threadId,
        threadTitle: thread.title,
        toolName,
        summary: summary.shown,
        input,
        strict: thread.approvalStrict,
        cwd: workingCwdOf(thread),
        subtask: options.subtask && live !== undefined ? host.subtaskOfToolUse(threadId, toolUseId) : null,
        toolUseId,
        callId,
        ...options.ask,
        // TODO 959: the unattended turn of a scheduled job lasts until the next scheduled time.
        ...expiryOf(host, threadId)
      })
    } finally {
      if (live !== undefined) settleApproval(host, threadId, live, eventId)
    }
    host.record(threadId, {
      ...pendingEvent,
      payload: { ...pendingEvent.payload, decidedAt: Date.now(), outcome: decidedOutcome(result) }
    })
    return result
  }

  /** The sentence returned to the model from a refused approval (the same as `approve`: items 182 / 183, TODO 567). `fallback` if it cannot be built. */
  private deniedMessage(thread: Thread, result: ApprovalResult, fallback: string): string {
    const adapter = this.host.getAdapter(thread.backend)
    const message =
      result.reply === undefined
        ? result.message
        : (adapter?.approvalReply?.(result.reply) ?? fallbackApprovalReply(result.reply) ?? result.message)
    return message === '' ? fallback : message
  }

  /**
   * The gateway's `openUrl` (TODO 822, 7.6.2). Opens an http(s) URL in a tab of the ViewerPane's Web view (`src/main/web/`).
   * **No approval is needed** (owner decision 2026-10-15: it only opens; the default favors automation over confirmation). The URL is checked by `isWebViewerUrl`
   * (the one decision shared with renderer link clicks, `web.load` and memory writes), and anything other than http(s) or containing credentials is refused.
   * The memory (item 63) goes through `setViewerState` (a URL that reveals a secret is not remembered there). To the window it delivers the same `open`
   * instruction as `openFile`, and the renderer looks at the URL and routes it to a Web tab (`viewerMemory.ts`).
   */
  private async openUrl(request: GatewayRequest, threadId: string, thread: Thread, raw: unknown, newTab = false): Promise<unknown> {
    const { host } = this
    const url = typeof raw === 'string' ? raw.trim() : ''
    if (!isWebViewerUrl(url)) return { opened: false, error: 'only http and https URLs can be opened' }
    // TODO 1388 (owner decision 2026-12-11): an address inside the network needs its consent before the AI's tab requests it.
    if (host.viewsOf(threadId).length > 0) {
      const refused = await this.openUrlInnerGate(request, threadId, thread, url)
      if (refused !== null) return refused
    }
    this.supersedePendingDiff(threadId)
    // Read after the gate's card: the window may have gone (or switched away) while the person answered.
    const views = host.viewsOf(threadId)
    if (views.length === 0) return this.holdRequestedUrl(threadId, url, newTab)
    // With a window, its own display writes the memory when it shows the page (`viewerMemory.ts`). Main does not write it here (TODO
    // 1388, owner decision 2026-12-11): a command the window drops - it switched to another conversation meanwhile - would leave the URL
    // in the memory with no tab, and the restore would later load it in the person's session while nobody had looked.
    // TODO 1329 (a)(b): one ticket for every window of this call: the first window's new tab is the AI's, a second window brings it forward.
    const ticket = host.webTabs?.agentTicket?.(threadId, url, views) ?? null
    // TODO 1388: `newTab` opens a new AI tab even when a tab of the page is open (only an AI tab can be operated with `browser*`).
    const agent = ticket === null ? {} : { agent: newTab ? { ticket, newTab: true } : { ticket } }
    for (const viewId of views) host.onViewerCommand(viewId, { kind: 'open', threadId, uri: url, highlight: null, ...agent })
    log.info('gateway.viewer.openUrl', { threadId, windows: views.length, newTab })
    // TODO 1388: with `newTab`, wait (up to 3 s) for the window to make the tab, and return its id for the `browser*` tools.
    const tabId = newTab && ticket !== null && views.length > 0 ? ((await host.webTabs?.agentTicketTab?.(ticket, WEB_TAB_MATCH_WAIT_MS)) ?? null) : null
    return { opened: true, url, windows: views.length, ...(tabId === null ? {} : { tabId }) }
  }

  /**
   * TODO 1388 (owner decision 2026-12-11): `openUrl` while no window shows the conversation (main's own fact: `viewsOf` at the time the
   * page would be sent). Nobody is looking, so nothing loads - not now and not by itself when the person comes back: the URL waits in a
   * tab of the conversation's row that only the person's own load opens (`holdRequestedTab`; the same refusals as a tab taken back from
   * the AI - no automatic load, no read or capture by the AI, listed with the same filter). The memory points at it so the person sees
   * it, with "Load", on coming back. If the tab cannot be placed nothing is remembered (a remembered URL without its tab would be
   * loaded by the restore).
   */
  private holdRequestedUrl(threadId: string, url: string, newTab: boolean): Record<string, unknown> {
    const { host } = this
    const held = host.webTabs?.holdRequestedTab?.(threadId, url) ?? false
    log.info('gateway.viewer.openUrl', { threadId, windows: 0, newTab, held })
    if (!held) {
      return {
        opened: false,
        url,
        windows: 0,
        error: 'No window is showing this conversation now, and the page could not be kept for the user (the tab row may be full). Nothing was opened or remembered.'
      }
    }
    host.setViewerState(threadId, url, null)
    return {
      opened: false,
      waiting: true,
      url,
      windows: 0,
      note:
        'No window is showing this conversation now, so the page was not loaded. It waits in a tab of this conversation, and the user sees it with a Load button when they open the conversation; until they load it you cannot read, capture or operate it.'
    }
  }

  /**
   * The gateway's `openDiff` (TODO 826, 7.6.2). Shows a diff **side by side** in the ViewerPane's `aios.diff` (a temporary view, 7.4.6).
   * With no window showing the conversation the diff waits in memory only (`PendingDiffs`, TODO 1338) and is handed to
   * a window that opens it, when that window asks for it after its viewer restore has settled (`pendingDiffFor`, review Y).
   * The right (after the change) is `path`; the left (before the change) is either `base` (another file) or `rev` (a git rev, default `HEAD`), exactly one.
   *
   * **Values from the model are not trusted**: both files go `resolveToolPath` -> `assertAllowed` (12.7) -> `stat`, and only regular
   * files pass. The rev is checked by `isGitRev`. Main reads the contents and passes them directly to the window (the `diff` of `ViewerCommand`): the plugin reads nothing
   * (constraint 8) and nothing is saved anywhere (constraints 9 / 10). A temporary view has no memory (item 63), so unlike `openFile` it cannot be written
   * to the memory; with no window it is held in main's memory instead (TODO 1338).
   */
  private async openDiff(threadId: string, cwd: string, payload: Record<string, unknown>): Promise<unknown> {
    const { host } = this
    const hasBase = payload['base'] !== undefined && payload['base'] !== null && payload['base'] !== ''
    const hasRev = payload['rev'] !== undefined && payload['rev'] !== null && payload['rev'] !== ''
    if (hasBase && hasRev) return { opened: false, error: 'give either base or rev, not both' }
    const rev = hasRev ? payload['rev'] : 'HEAD'
    if (!isGitRev(rev)) return { opened: false, error: 'invalid git revision' }

    const after = await this.readDiffFile(payload['path'], cwd)
    if (!after.ok) return { opened: false, error: after.error }
    let before: { readonly name: string; readonly text: string }
    if (hasBase) {
      const base = await this.readDiffFile(payload['base'], cwd)
      if (!base.ok) return { opened: false, error: `base: ${base.error}` }
      // If the names are the same, add the parent folder name so they can be told apart (no absolute path is passed, `DiffSide.name`).
      const same = basename(base.path) === basename(after.path)
      before = { name: same ? shortName(base.path) : basename(base.path), text: base.text }
      if (same) after.name = shortName(after.path)
    } else {
      const shown = await readFileAtRevision(after.path, rev, { maxBytes: MAX_OPEN_DIFF_BYTES })
      if (!shown.ok) return { opened: false, error: GIT_SHOW_ERRORS[shown.reason] }
      const text = decodeText(shown.bytes)
      if (text === null) return { opened: false, error: 'binary files cannot be compared' }
      // The name has the shape `HEAD:a.ts` (the end stays the extension, so the viewer can look up the language from the name).
      before = { name: `${rev}:${after.name}`, text }
    }
    // If shutdown started while reading, do nothing (12.9).
    if (host.isStopped()) return { error: 'aios is shutting down' }

    const views = host.viewsOf(threadId)
    const diff: DiffPayload = {
      kind: 'diff',
      before: { name: before.name, text: before.text, language: null },
      after: { name: after.name, text: after.text, language: null },
      // A diff opened by the AI is side by side (owner decision 2026-10-15). It can be switched to one column inside the viewer.
      layout: 'split'
    }
    // A newer request always replaces what was waiting, whether or not it can be shown now.
    this.pendingDiffs.discard(threadId)
    const identical = before.text === after.text ? { identical: true } : {}
    if (views.length === 0) {
      // TODO 1338: no window shows this conversation now (the user moved to another one). Wait in memory only, and show it when a window opens it.
      this.pendingDiffs.put(threadId, diff)
      log.info('gateway.viewer.diff', { threadId, windows: 0, git: !hasBase, pending: true })
      return {
        opened: true,
        windows: 0,
        before: before.name,
        after: after.path,
        ...identical,
        note: 'No window is showing this thread now. The diff will be shown when the user opens the thread.'
      }
    }
    for (const viewId of views) host.onViewerCommand(viewId, { kind: 'diff', threadId, diff })
    log.info('gateway.viewer.diff', { threadId, windows: views.length, git: !hasBase })
    return {
      opened: true,
      windows: views.length,
      before: before.name,
      after: after.path,
      ...identical
    }
  }

  /** One side's file of `openDiff`. The checks and the reading are `readDiffText` (`git/changed-diff.ts`). */
  private async readDiffFile(
    raw: unknown,
    cwd: string
  ): Promise<{ ok: true; path: string; name: string; text: string } | { ok: false; error: string }> {
    const path = resolveToolPath(raw, cwd)
    if (path === null) return { ok: false, error: 'invalid path' }
    const read = await readDiffText(pathToUri(path), this.host.fs)
    if (!read.ok) return { ok: false, error: DIFF_TEXT_ERRORS[read.reason] }
    return { ok: true, path: read.path, name: basename(read.path), text: read.text }
  }

  /**
   * The list of open files (item 97). This thread's memory (even if there is no window) and the ViewerPane of threads that other windows
   * are showing. **Paths only**: titles and contents of other threads are not passed.
   */
  private listOpenFiles(threadId: string): unknown {
    const { host } = this
    // TODO 1061 (3): per window, "what is in front now". Conversation -> the windows showing it.
    const viewsByThread = new Map<string, number[]>()
    for (const [viewId, shown] of host.allViewEntries()) {
      const list = viewsByThread.get(shown) ?? []
      list.push(viewId)
      viewsByThread.set(shown, list)
    }
    const shownIn = (viewId: number, id: string): ViewerShownReport | null => host.viewerShown?.(viewId, id) ?? null
    const files: { path: string; thread: 'current' | 'other'; visible: boolean; shown: boolean }[] = []
    const seen = new Set<string>()
    const push = (id: string, views: readonly number[]): void => {
      if (seen.has(id)) return
      seen.add(id)
      const uri = host.getThread(id)?.lastViewerUri ?? null
      // A web page (TODO 400) or the Source Control view of a folder (TODO 1508) is not a file, so it is not listed.
      if (uri === null || !uri.startsWith('file:')) return
      const folded = foldPath(uri)
      // In view (TODO 1061): some window's ViewerPane has this file in front now (false when behind a temporary diff view or behind Web).
      const shown = views.some((viewId) => {
        const report = shownIn(viewId, id)
        return report !== null && report.kind === 'file' && report.uri !== null && foldPath(report.uri) === folded
      })
      files.push({ path: uriToPath(uri), thread: id === threadId ? 'current' : 'other', visible: views.length > 0, shown })
    }
    const ownViews = host.viewsOf(threadId)
    push(threadId, ownViews)
    for (const [, shown] of host.allViewEntries()) push(shown, viewsByThread.get(shown) ?? [])
    // TODO 1052: the Web tabs of the windows showing this conversation (the targets `getOpenUrlText` can read). Only the badge's URL and title.
    // TODO 1061 (3): `shown` means that window's ViewerPane is showing Web now and that tab is the front tab.
    const web = host.webTabs
    const tabsOf = (viewId: number): readonly (ReadableWebTab & { shown: boolean })[] => {
      if (web === undefined) return []
      const report = shownIn(viewId, threadId)
      return web.list(viewId, threadId).map((tab) => ({ ...tab, shown: tab.active && report?.kind === 'web' }))
    }
    // Fetch once per window and use it for both `inView` and `webTabs` (58-6).
    const tabsByView = ownViews.map((viewId) => ({ viewId, tabs: tabsOf(viewId) }))
    // Review X-3 (TODO 1388): one of the AI's own tabs on a site without the person's consent is listed by its site only (no url / title).
    const agentListed = new Map<string, Record<string, unknown>>()
    for (const { tabs } of tabsByView) {
      // Review fix 2-3: a tab taken back from the AI is listed the same way until the person loads it.
      for (const tab of tabs) if (tab.agent === true || tab.released === true) agentListed.set(tab.tabId, this.listedWebTab(tab))
    }
    const inView = tabsByView.map(({ viewId, tabs }) => {
      const entry = describeInView(shownIn(viewId, threadId), tabs)
      const listed = entry.kind === 'web' && entry.tabId !== null ? agentListed.get(entry.tabId) : undefined
      return listed === undefined ? entry : { kind: 'web', ...listed }
    })
    const result: Record<string, unknown> = { files }
    // TODO 1329 (review): windows showing this conversation share its row - each tab once (the shown / front one kept).
    if (web !== undefined) {
      result['webTabs'] = uniqueWebTabs(
        tabsByView.flatMap(({ tabs }) => tabs),
        (tab) => tab
      ).map((tab) => {
        const listed = agentListed.get(tab.tabId)
        if (listed === undefined) return tab
        return { ...listed, active: tab.active, shown: tab.shown }
      })
    }
    // With no window there is nothing "in front" either (the same shape as before).
    if (ownViews.length > 0) result['inView'] = inView
    return result
  }

  /**
   * TODO 1052: only one read at a time (a view may be created without being shown). Review X-2 (TODO 1388): **one queue per conversation**,
   * not one for the app - a read or a browser operation waits in it while its consent card is open (an attended approval has no
   * deadline), and a card left open in conversation A must not stall conversation B's reads. What needs the order is within one
   * conversation: its reads go through the windows showing it (each window shows one conversation, so two conversations touch different
   * `WebViewHost`s), and its browser operations move and read the same tabs one after another.
   */
  private readonly webTabReads = new Map<string, Promise<unknown>>()

  /**
   * TODO 1388 review fix 4: the conversation's cancel epoch (`ApprovalBroker.cancelEpoch`) when a web read / browser call arrived, taken
   * **before** it waits in the read queue. A stop, an interrupt or a removal of the conversation after that makes the call stale: it
   * never inputs, never stands a card, and what it held is refused (`browserDeps().isStopped`, the same check as `callStillValid`).
   */
  private readonly webCallEpochs = new WeakMap<GatewayRequest, number>()

  /** Review fix 2-7: the response of a web read / capture whose turn was stopped (or the app is ending). Nothing was read. */
  private webCallStoppedError(): { error: string } {
    return {
      error: this.host.isStopped()
        ? 'aios is shutting down'
        : 'The call was stopped (the turn was stopped or interrupted, or the conversation was removed). Nothing was read.'
    }
  }

  private noteWebCallEpoch(request: GatewayRequest, threadId: string): void {
    if (!this.webCallEpochs.has(request)) this.webCallEpochs.set(request, this.host.approvalCancelEpoch?.(threadId) ?? 0)
  }

  /**
   * Review fix 2-1: the epoch the call noted when it arrived. A call that was never noted is noted now (never compared with 0: a
   * conversation stopped earlier would otherwise refuse every later call - the reverse error).
   */
  private webCallEpoch(request: GatewayRequest, threadId: string): number {
    this.noteWebCallEpoch(request, threadId)
    return this.webCallEpochs.get(request) ?? 0
  }

  private enqueueWebTabRead<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.webTabReads.get(threadId) ?? Promise.resolve()).then(fn)
    const settled = run.then(
      () => undefined,
      () => undefined
    )
    this.webTabReads.set(threadId, settled)
    void settled.then(() => {
      if (this.webTabReads.get(threadId) === settled) this.webTabReads.delete(threadId)
    })
    return run
  }

  /**
   * The gateway's `getOpenUrlText` (TODO 1052, 7.6.2). Returns the body (text only) of **a Web tab the user opened, in a window showing this conversation**.
   * A URL that is not open is not read (arbitrary URLs are not rendered in the background, owner decision 2026-10-29).
   * Consent is obtained in the approval inbox only the first time (one per app setting), and not asked afterwards. The body is neither saved nor logged (the log goes only as far as the host name).
   * A long body is cut and returned the same way as `getDocumentText` (UTF-8 byte position, `next_offset`).
   */
  private getOpenUrlText(request: GatewayRequest, threadId: string, thread: Thread): Promise<unknown> {
    this.noteWebCallEpoch(request, threadId)
    return this.enqueueWebTabRead(threadId, () => this.readOpenUrlText(request, threadId, thread))
  }

  private async readOpenUrlText(request: GatewayRequest, threadId: string, thread: Thread): Promise<unknown> {
    const { host } = this
    /** Review fix 2-7: the app ending, or this call made stale by a stop / interrupt / removal since it arrived (`noteWebCallEpoch`). */
    const stale = (): boolean => host.isStopped() || !this.callStillValid(request, threadId, this.webCallEpoch(request, threadId))
    if (stale()) return this.webCallStoppedError()
    const web = host.webTabs
    if (web === undefined) return { error: 'web tabs are not available' }
    const payload = request.payload
    // The gateway's zod narrows it, but main does not trust the gateway (item 86).
    const rawTabId = payload['tabId']
    const rawUrl = payload['url']
    if (rawTabId !== undefined && rawTabId !== null && (typeof rawTabId !== 'string' || rawTabId.length > 64)) {
      return { error: 'invalid tabId' }
    }
    if (rawUrl !== undefined && rawUrl !== null && (typeof rawUrl !== 'string' || rawUrl.length > MAX_EXTERNAL_URL_LENGTH)) {
      return { error: 'invalid url' }
    }
    const rawOffset = payload['offset'] ?? 0
    if (!isIntegerIn(rawOffset, 0, Number.MAX_SAFE_INTEGER)) return { error: 'offset must be a non-negative integer' }
    const rawLength = payload['length'] ?? DEFAULT_PAGE_TEXT_SLICE_BYTES
    if (!isIntegerIn(rawLength, MIN_PAGE_TEXT_SLICE_BYTES, MAX_PAGE_TEXT_SLICE_BYTES)) {
      return { error: `length must be an integer from ${MIN_PAGE_TEXT_SLICE_BYTES} to ${MAX_PAGE_TEXT_SLICE_BYTES}` }
    }
    const want = {
      tabId: typeof rawTabId === 'string' && rawTabId !== '' ? rawTabId : null,
      url: typeof rawUrl === 'string' && rawUrl.trim() !== '' ? rawUrl.trim() : null
    }

    if (host.viewsOf(threadId).length === 0) {
      return {
        error: 'No window is showing this conversation now, so its web tabs cannot be read. Ask the user to open it and try again.'
      }
    }
    // TODO 1061 (3): also attach the in-view (`shown`) mark (when there is no argument, the tab visible to the user is read).
    // TODO 1329 (review): the windows showing this conversation share its row - each tab once, through the window showing it.
    const collect = (): { viewId: number; tab: ReadableWebTab }[] =>
      uniqueWebTabs(
        host.viewsOf(threadId).flatMap((viewId) => {
          const report = host.viewerShown?.(viewId, threadId) ?? null
          return web.list(viewId, threadId).map((tab) => ({ viewId, tab: { ...tab, shown: tab.active && report?.kind === 'web' } }))
        }),
        (entry) => entry.tab
      )
    // If no URL was given and there is no tab at all, refuse before asking for consent (there would be nothing to read even if asked).
    if (want.url === null && collect().length === 0) {
      return { error: 'No web page is open in the viewer of this conversation. Open it with openUrl first.' }
    }
    // Review X-1 (TODO 1388): one of the AI's own tabs is read only through the browser tools' gates (its site's consent, shown in the
    // window, refused in an unattended turn), never by the 1052 read below - and so 1052's consent is not asked for it.
    const early = pickWebTab(
      collect().map((entry) => entry.tab),
      want
    )
    if (early.ok && early.tab.agent === true) return this.readAgentTabText(request, threadId, thread, early.tab.tabId, rawOffset, rawLength)
    // TODO 1388 review fix 1: a tab taken back from the AI is not read until the person loads it (no consent card for it either).
    if (early.ok && early.tab.released === true) return { error: RELEASED_TAB_ERROR, tabId: early.tab.tabId }

    // First-time consent (owner decision 2026-10-29: only once, like the `browser` of 848. Not asked afterwards).
    const consent = host.webTabReadConsent
    if (consent?.granted() !== true) {
      if (stale()) return this.webCallStoppedError()
      const denied = await this.askWebTabReadConsent(request, threadId, thread)
      if (denied !== null) return { error: denied }
      if (stale()) return this.webCallStoppedError()
      consent?.grant()
    }

    // Right after `openUrl` the renderer has not yet copied the URL into the tab, so wait a little until the tab for the URL appears.
    let entries = collect()
    let picked = pickWebTab(
      entries.map((entry) => entry.tab),
      want
    )
    const sleep = host.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (
      let waited = 0;
      !picked.ok && picked.reason !== 'no-such-tab' && want.url !== null && waited < WEB_TAB_MATCH_WAIT_MS;
      waited += WEB_TAB_MATCH_INTERVAL_MS
    ) {
      await sleep(WEB_TAB_MATCH_INTERVAL_MS)
      if (stale()) return this.webCallStoppedError()
      entries = collect()
      picked = pickWebTab(
        entries.map((entry) => entry.tab),
        want
      )
    }
    if (!picked.ok) {
      const tabs = entries.map(({ tab }) => this.listedWebTab(tab))
      if (picked.reason === 'no-such-tab') {
        return { error: 'No open web tab has that tabId. Call listOpenFiles to see the open web tabs.', tabs }
      }
      if (picked.reason === 'no-matching-url') {
        return {
          error: 'No open web tab shows that URL. Open it with openUrl first, or pass the tabId of an open tab.',
          tabs
        }
      }
      return { error: 'No web page is open in the viewer of this conversation. Open it with openUrl first.' }
    }
    const { tab } = picked
    // Review X-1: the tab that appeared after waiting (right after `openUrl`) is usually the AI's own.
    if (tab.agent === true) return this.readAgentTabText(request, threadId, thread, tab.tabId, rawOffset, rawLength)
    if (tab.released === true) return { error: RELEASED_TAB_ERROR, tabId: tab.tabId }
    const viewId = entries.find((entry) => entry.tab === tab)?.viewId
    if (viewId === undefined) return { error: TAB_TEXT_ERRORS.closed }

    let outcome: TabTextOutcome
    try {
      outcome = await web.read(viewId, tab.tabId, threadId)
    } catch {
      outcome = { ok: false, reason: 'unreadable' }
    }
    if (stale()) return this.webCallStoppedError()
    return this.presentTabText(threadId, tab.tabId, outcome, rawOffset, rawLength)
  }

  /**
   * Review X-1 (TODO 1388): `getOpenUrlText` on one of the AI's own tabs - the browser tools' gates (`runBrowserTool` with
   * `BROWSER_TEXT_KIND`), then the same text read and the same response. Runs inside the conversation's read queue already.
   */
  private readAgentTabText(
    request: GatewayRequest,
    threadId: string,
    thread: Thread,
    tabId: string,
    offset: number,
    length: number
  ): Promise<unknown> {
    const refused = this.browserUnattendedRefusal(threadId, request.kind)
    if (refused !== null) return Promise.resolve(refused)
    const present = (outcome: TabTextOutcome, id: string): Record<string, unknown> =>
      this.presentTabText(threadId, id, outcome, offset, length)
    return runBrowserTool(this.browserDeps(request, threadId, thread, present), BROWSER_TEXT_KIND, threadId, { tabId })
  }

  /**
   * Review X-3: a tab as `getOpenUrlText` / `listOpenFiles` list it. One of the AI's own tabs shows its url and title only for a consented
   * site (`listedAgentTab`, the same decision as the browser tools' refusals).
   */
  private listedWebTab<T extends ReadableWebTab>(tab: T): Record<string, unknown> {
    const hosts = this.host.webTabs?.agent?.hosts ?? { has: () => false }
    // Review fix 2-3: a tab the person took back from the AI (not loaded since) keeps the AI tab's filter: the AI may have been refused
    // that site and stayed there; taking the tab back must not show its address and title. After the person loads it, it is theirs.
    if (tab.released === true) return { ...listedAgentTab(hosts, tab), released: true }
    if (tab.agent !== true) return { tabId: tab.tabId, url: tab.url, title: tab.title }
    return { ...listedAgentTab(hosts, tab), agent: true }
  }

  /** TODO 1052: the response of `getOpenUrlText` for a text read (sliced by UTF-8 bytes; the body is not logged). */
  private presentTabText(threadId: string, tabId: string, outcome: TabTextOutcome, rawOffset: number, rawLength: number): Record<string, unknown> {
    if (!outcome.ok) {
      log.info('gateway.web.readText.failed', { threadId, reason: outcome.reason })
      return { error: TAB_TEXT_ERRORS[outcome.reason], tabId }
    }
    const slice = slicePageText(tidyPageText(outcome.text), rawOffset, rawLength)
    // Do not log the body. Only the host name and the size.
    log.info('gateway.web.readText', {
      threadId,
      host: webHostOf(outcome.url),
      bytes: slice.total,
      truncated: slice.truncated
    })
    const notes = [
      ...(outcome.loading ? ['The page was still loading, so the text may be incomplete.'] : []),
      // TODO 1055 (4): the maximum wait was reached before the body length settled (a page that keeps rendering). No wait-time argument is added; make it re-read.
      ...(outcome.settled ? [] : ['The page was still changing when it was read, so the text may be out of date. Call getOpenUrlText again to read the latest.']),
      ...(outcome.clipped ? ['The page is very long; only its beginning was taken.'] : [])
    ]
    return {
      url: outcome.url,
      title: outcome.title,
      tabId,
      offset: slice.offset,
      bytes: slice.bytes,
      total_bytes: slice.total,
      next_offset: slice.next_offset,
      truncated: slice.truncated,
      ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
      text: slice.text
    }
  }

  /**
   * The gateway's `getViewerScreenshot` (TODO 1061 (1), 7.6.2). Returns, as an image (up to 1568px on the long side, PNG or JPEG), the rendering of **what the ViewerPane
   * of a window showing this conversation has in front now**. What to capture is decided by the window's notice (`viewerShown`):
   *   - Web view: the tab being shown at that moment. The same choke point as the consent of 1052 (`web.tabReadConsent`) (it may include logged-in pages).
   *   - A file viewer: that file is re-checked with `assertAllowed(…, 'read')` (what the AI can open = what the user can open, 841).
   *     If it passes, consent is not asked (the body is already readable).
   *   - A temporary view (diff): not checked, since aios read it and showed it.
   * The image is neither saved nor logged (the log goes only as far as kind, size, format and host name). It is queued in the read queue (`webTabReads`).
   */
  private getViewerScreenshot(request: GatewayRequest, threadId: string, thread: Thread): Promise<unknown> {
    this.noteWebCallEpoch(request, threadId)
    return this.enqueueWebTabRead(threadId, () => this.captureViewer(request, threadId, thread))
  }

  private async captureViewer(request: GatewayRequest, threadId: string, thread: Thread): Promise<unknown> {
    const { host } = this
    /** Review fix 2-7: the app ending, or this call made stale by a stop / interrupt / removal since it arrived (`noteWebCallEpoch`). */
    const stale = (): boolean => host.isStopped() || !this.callStillValid(request, threadId, this.webCallEpoch(request, threadId))
    if (stale()) return this.webCallStoppedError()
    const capture = host.viewerCapture
    if (capture === undefined) return { error: 'screenshots are not available' }
    const views = host.viewsOf(threadId)
    if (views.length === 0) {
      return { error: 'No window is showing this conversation now, so its viewer pane cannot be captured. Ask the user to open it and try again.' }
    }
    // The first window that has something in front. A window with no notice (right after a reload) is skipped.
    let target: { viewId: number; report: ViewerShownReport } | null = null
    let sawClosed = false
    for (const viewId of views) {
      const report = host.viewerShown?.(viewId, threadId) ?? null
      if (report === null) continue
      if (report.kind === 'none') {
        sawClosed = true
        continue
      }
      target = { viewId, report }
      break
    }
    if (target === null) {
      return {
        error: sawClosed
          ? 'The viewer pane of this conversation shows nothing (it is empty or folded). Open a file with openFile or a page with openUrl first; that also unfolds it.'
          : 'What the viewer pane shows is not known yet. Try again in a moment.'
      }
    }
    const { viewId, report } = target
    let outcome: ScreenshotOutcome
    let described: Record<string, unknown>
    if (report.kind === 'web') {
      const activeTab = (): ReadableWebTab | undefined => (host.webTabs?.list(viewId, threadId) ?? []).find((item) => item.active)
      const emptyTab = { error: 'The viewer pane shows an empty browser tab. Open a page with openUrl first.' }
      const front = activeTab()
      if (front === undefined) return emptyTab
      // Review X-1 (TODO 1388): one of the AI's own tabs is captured only through the browser tools' gates (`browserScreenshot`: its
      // site's consent, refused in an unattended turn), not with 1052's consent.
      if (front.agent === true) {
        const refused = this.browserUnattendedRefusal(threadId, request.kind)
        if (refused !== null) return refused
        return runBrowserTool(this.browserDeps(request, threadId, thread), 'browserScreenshot', threadId, { tabId: front.tabId })
      }
      // TODO 1388 review fix 1: a tab taken back from the AI is not captured until the person loads it.
      if (front.released === true) return { error: RELEASED_TAB_ERROR, tabId: front.tabId }
      // It may include logged-in pages, so it goes through the same first-time consent as reading the body (1052).
      if (host.webTabReadConsent?.granted() !== true) {
        if (stale()) return this.webCallStoppedError()
        const denied = await this.askWebTabReadConsent(request, threadId, thread, 'getViewerScreenshot')
        if (denied !== null) return { error: denied }
        if (stale()) return this.webCallStoppedError()
        host.webTabReadConsent?.grant()
      }
      // Waiting for consent can take minutes, so even if the tab changed in the meantime, capture the tab that is in front now (58-2).
      const tab = activeTab()
      if (tab === undefined) return emptyTab
      // Review X-1: the front tab may have become one of the AI's while the card was open; it is not captured without its own gates.
      if (tab.agent === true) {
        const refused = this.browserUnattendedRefusal(threadId, request.kind)
        if (refused !== null) return refused
        return runBrowserTool(this.browserDeps(request, threadId, thread), 'browserScreenshot', threadId, { tabId: tab.tabId })
      }
      if (tab.released === true) return { error: RELEASED_TAB_ERROR, tabId: tab.tabId }
      described = { kind: 'web', tabId: tab.tabId, url: tab.url, title: tab.title }
      try {
        outcome = await capture.web(viewId, tab.tabId)
      } catch {
        outcome = { ok: false, reason: 'failed' }
      }
    } else {
      if (report.kind === 'file') {
        // Do not trust the window's notice (a renderer value) as is: re-check that it is within what the AI can open (= what the user can open).
        // Anything other than `file:` (a conversation transcript etc.) has no path, and capturing a pane needs no path, so capture without checking (58-3).
        const uri = report.uri
        if (uri !== null && !uri.startsWith('file:')) {
          described = { kind: 'other' }
        } else {
          let path: string
          try {
            path = host.fs.assertAllowed(uri ?? '', false, 'read')
          } catch {
            return { error: 'What the viewer pane shows now cannot be captured.' }
          }
          described = { kind: 'file', path, ...(report.entry === undefined ? {} : { entry: report.entry }) }
        }
      } else {
        described = { kind: 'diff' }
      }
      try {
        outcome = await capture.pane(viewId)
      } catch {
        outcome = { ok: false, reason: 'failed' }
      }
    }
    if (stale()) return this.webCallStoppedError()
    if (!outcome.ok) {
      log.info('gateway.viewer.screenshot.failed', { threadId, kind: report.kind, reason: outcome.reason })
      return { error: SCREENSHOT_ERRORS[outcome.reason], ...described }
    }
    // The image is not logged. Only kind, size and format (the host name for Web).
    log.info('gateway.viewer.screenshot', {
      threadId,
      kind: report.kind,
      ...(report.kind === 'web' ? { host: webHostOf(outcome.url ?? String(described['url'])) } : {}),
      width: outcome.width,
      height: outcome.height,
      mimeType: outcome.mimeType,
      bytes: Math.floor((outcome.data.length * 3) / 4)
    })
    const scaled = outcome.width !== outcome.originalWidth || outcome.height !== outcome.originalHeight
    return {
      ...described,
      ...(report.kind === 'web' && outcome.url !== undefined ? { url: outcome.url } : {}),
      width: outcome.width,
      height: outcome.height,
      ...(scaled ? { note: `Scaled down from ${outcome.originalWidth}x${outcome.originalHeight}.` } : {}),
      image: { data: outcome.data, mimeType: outcome.mimeType }
    }
  }

  /**
   * TODO 1388 stage 1 (7.6.10): the `browser*` tools on the AI's own tabs (`gateway-browser.ts`). Refused in every unattended turn
   * (a trigger's read-only turn is already refused by the allowlist in `handle`). Queued in the conversation's read queue
   * (`webTabReads`): one page operation at a time per conversation.
   */
  private handleBrowser(request: GatewayRequest): Promise<unknown> {
    const { host } = this
    if (host.isStopped()) return Promise.resolve({ error: 'aios is shutting down' })
    const threadId = host.threadIdForSession(request.sessionId)
    if (threadId === undefined) throw new Error('unknown session')
    const thread = host.getThread(threadId)
    if (thread === null) throw new Error('unknown thread')
    const refused = this.browserUnattendedRefusal(threadId, request.kind)
    if (refused !== null) return Promise.resolve(refused)
    this.noteWebCallEpoch(request, threadId)
    return this.enqueueWebTabRead(threadId, () =>
      runBrowserTool(this.browserDeps(request, threadId, thread), request.kind, threadId, request.payload)
    )
  }

  /** TODO 1388 (7.6.10 8.): browser control (and reading the AI's own tabs, review X-1) is refused in any unattended turn. */
  private browserUnattendedRefusal(threadId: string, kind: string): { error: string } | null {
    if (!this.unattendedTurn(threadId)) return null
    log.info('gateway.browser.unattended', { threadId, kind })
    return { error: BROWSER_UNATTENDED_MESSAGE }
  }

  /**
   * What `runBrowserTool` needs for one request (the browser tools, and review X-1's reads of the AI's own tabs through
   * `getOpenUrlText` / `getViewerScreenshot`). `presentText` turns the text read into `getOpenUrlText`'s response.
   */
  private browserDeps(
    request: GatewayRequest,
    threadId: string,
    thread: Thread,
    presentText?: (outcome: TabTextOutcome, tabId: string) => Record<string, unknown>
  ): BrowserToolDeps {
    const { host } = this
    const web = host.webTabs
    this.noteWebCallEpoch(request, threadId)
    const epochBefore = this.webCallEpoch(request, threadId)
    return {
      browser: web?.agent,
      rowTabIds: (viewId, id) => (web?.list(viewId, id) ?? []).map((tab) => tab.tabId),
      viewsOf: (id) => host.viewsOf(id),
      primaryViewOf: (id) => host.primaryViewOf(id),
      onViewerCommand: (viewId, command) => host.onViewerCommand(viewId, command),
      ...(host.viewerCapture === undefined ? {} : { capture: (viewId: number, tabId: string) => host.viewerCapture!.web(viewId, tabId) }),
      sleep: host.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
      // Review fix 4: the app ending, or this call made stale by a stop / interrupt / removal of the conversation since it arrived.
      isStopped: () => host.isStopped() || !this.callStillValid(request, threadId, epochBefore),
      askConsent: (site, url, summary, level) => this.askAgentSiteConsent(request, threadId, thread, site, url, summary, level),
      // TODO 1388 stage 2: the sends one operation holds (the page's POST, same-site XHR / Fetch). Every time; full delegation passes it.
      askSend: async (site, summary, input) => {
        const result = await this.askInInbox(request, threadId, thread, {
          toolName: `${GATEWAY_TOOL_PREFIX}${request.kind}`,
          summary: summaryOfText(summary),
          input: input as JsonValue,
          toolUseId: null,
          subtask: false,
          ask: { alwaysAsk: true }
        })
        if (result.allowed) return null
        return this.deniedMessage(thread, result, `The user did not allow the page of ${site} to send. Nothing was sent.`)
      },
      // Review fix (7.6.10 12.): a navigation in a conversation that read a secret passes the very gate `openUrl` passes (TODO 1043):
      // the same function, the same route name (`open-url`), so full delegation, "don't ask in this conversation" and a Teammate's
      // table decide it exactly as they decide `openUrl` - whether or not the target site has the person's consent. TODO 1388 stage 2:
      // `browserType` passes it too, with the text it would type on the card (`extra`).
      secretEgress: (url, extra) =>
        host.hasReadSecret?.(threadId) === true
          ? this.askSecretEgress(request, threadId, thread, request.kind, { url, ...(extra ?? {}) }, 'open-url')
          : Promise.resolve(null),
      ...(presentText === undefined ? {} : { presentText })
    }
  }

  /**
   * TODO 1388: the site consent card of the AI's browser (`BrowserToolDeps.askConsent`, and the `openUrl` gate for an inner address).
   * Null if allowed, else the refusal text for the model. TODO 1407 (3): the `operate` level is asked even in full delegation. TODO 1388
   * (owner decision 2026-12-11): so is any level of a key inside the network - judged on the very key that is granted (the same function
   * as the stored list) and allowed only by the person's own answer.
   */
  private async askAgentSiteConsent(
    request: GatewayRequest,
    threadId: string,
    thread: Thread,
    site: string,
    url: string,
    summary: string,
    level: AgentHostLevel
  ): Promise<string | null> {
    const inner = isInnerAgentHostKey(site)
    const result = await this.askInInbox(request, threadId, thread, {
      toolName: `${GATEWAY_TOOL_PREFIX}${request.kind}`,
      summary: summaryOfText(summary),
      input: { site, url, level, ...(inner ? { inside: true } : {}) },
      toolUseId: null,
      subtask: false,
      // TODO 1407 (3): reading a public site passes in full delegation (as before); the first press / type on a site is asked even there.
      ask: {
        alwaysAsk: true,
        ...(level === 'operate' || inner ? { delegationAsks: true as const } : {}),
        // TODO 1452 (3): lets the card say what is true (asked until answered, then remembered) and be written in the display language.
        siteConsent: {
          level,
          hasRead: level === 'operate' && this.host.webTabs?.agent?.hosts.has(site, 'read') === true,
          inside: inner,
          plainHttp: isPlainHttp(url)
        }
      }
    })
    if (result.allowed && (!inner || result.by === 'user')) return null
    if (result.allowed) log.warn('gateway.browser.consent.not-person', { site, by: result.by })
    return this.deniedMessage(
      thread,
      result,
      level === 'operate'
        ? `The user did not allow pressing or typing on pages of ${site}. Nothing was done there.`
        : `The user did not allow operating pages of ${site}. Nothing was done there.`
    )
  }

  /**
   * TODO 1388 (owner decision 2026-12-11): `openUrl` with a window makes the AI's tab and loads the page in the AI's session, so an
   * address inside the network is the same entry as `browserNavigate`: its key needs the person's consent first (the same card and list;
   * asked even in full delegation). A public site opens as before, unasked (owner decision 2026-10-15). An address that cannot be checked
   * is not opened. Null when it may open; otherwise the response for the model (nothing was opened).
   */
  private async openUrlInnerGate(request: GatewayRequest, threadId: string, thread: Thread, url: string): Promise<Record<string, unknown> | null> {
    const agent = this.host.webTabs?.agent
    if (agent === undefined) return null
    // The stop / interrupt check counts from when the call arrived (a stop during the name look-up or the card makes it stale).
    const epoch = this.webCallEpoch(request, threadId)
    let site: AgentSiteResult
    try {
      site = await agent.site(null, null, url)
    } catch {
      site = { ok: false, reason: 'address-unknown' }
    }
    if (!site.ok) {
      log.info('gateway.viewer.openUrl.address-unknown', { threadId, host: webHostOf(url) })
      return { opened: false, error: site.reason === 'not-web' ? 'only http and https URLs can be opened' : BROWSER_ADDRESS_UNKNOWN_MESSAGE }
    }
    if (!site.inner || agent.hosts.has(site.key, 'read')) return null
    const stopped = { opened: false, error: 'The call was stopped (the turn was stopped or interrupted, or aios is shutting down). Nothing was opened.' }
    const stale = (): boolean => this.host.isStopped() || !this.callStillValid(request, threadId, epoch)
    // No card is stood for a call that was stopped meanwhile.
    if (stale()) return stopped
    const denied = await this.askAgentSiteConsent(
      request,
      threadId,
      thread,
      site.key,
      cardUrl(url),
      agentHostConsentSummary(site.key, isPlainHttp(url), 'read', false, true),
      'read'
    )
    if (stale()) return stopped
    if (denied !== null) {
      log.info('gateway.browser.consent.denied', { site: site.key, consentLevel: 'read' })
      return { opened: false, error: denied, site: site.key, needsConsent: true }
    }
    agent.hosts.grant(site.key, 'read')
    log.info('gateway.browser.consent.granted', { site: site.key, consentLevel: 'read' })
    return null
  }

  /**
   * TODO 1052: asks in the approval inbox for the first-time consent to read the body of a Web tab (queued without looking at default, rules or strict mode, `alwaysAsk`).
   * null if it passes, the sentence returned to the model if refused. The `permission_request` pending / decided is left in the same shape as the relay of plugin tools.
   */
  private async askWebTabReadConsent(
    request: GatewayRequest,
    threadId: string,
    thread: Thread,
    tool: 'getOpenUrlText' | 'getViewerScreenshot' = 'getOpenUrlText'
  ): Promise<string | null> {
    const url = request.payload['url']
    const result = await this.askInInbox(request, threadId, thread, {
      toolName: `${GATEWAY_TOOL_PREFIX}${tool}`,
      summary: summaryOfText(WEB_TAB_READ_CONSENT_SUMMARY),
      input: typeof url === 'string' ? { url } : {},
      toolUseId: null,
      subtask: false,
      ask: { alwaysAsk: true }
    })
    if (result.allowed) {
      log.info('gateway.web.readConsent.granted', { threadId })
      return null
    }
    return this.deniedMessage(thread, result, 'The user did not allow reading web pages. The page was NOT read.')
  }
}
