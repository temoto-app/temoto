/**
 * The trigger intake and queue (TODO 1216, ARCHITECTURE 6.2.6).
 *
 * extension (plugin-host) -> CapabilityBroker (declaration and consent) -> **here** (shape, duplicates, rules, the daily limit) -> queue ->
 * `SessionManager.runTriggered` (one new conversation per item, the first turn unattended and read-only).
 *
 * **Independent of electron.** The clock, the timer, the entry point that starts a conversation and the extensions' declarations are injected, and tests drive it with fakes
 * (`test/trigger-service.test.ts`). The rules:
 *
 * - **Only one unattended conversation is started at a time**: the next is not started until the first turn of the previously started conversation ends (`TriggerRunner.isUnattended`).
 *   If the limit on concurrent runs is hit, it waits (`hasRoom`). It may start even while a human's conversation is responding (the idea of 974; it is a different conversation, so no disturbance).
 * - **If it cannot be started** (not logged in, a model not in the list, a startup failure), `runTriggered` logically deletes the empty conversation and throws. This
 *   writes `failed` and retries through the queue with a gap, up to `TRIGGER_MAX_ATTEMPTS` times. When used up, `gave-up` (the same key is not accepted again).
 * - **Only instances that may run** (`autoRun`, the same judgment as scheduled runs 6.2.4): a proxy-verification copy or `AIOS_DISABLE_AGENT` does not
 *   accept (`unavailable`, nothing is written).
 * - **Batching (TODO 1392 stage 2)**: a rule with `batchMinutes` > 0 does not start its events one by one. The queue holds them; once `batchMinutes` minutes have passed since the oldest waiting
 *   event of that rule was accepted, up to `TRIGGER_BATCH_MAX_EVENTS` events (and `TRIGGER_BATCH_MAX_CHARS` characters) of that rule start **one** conversation
 *   (`composeTriggerBatchPrompt`: one frame per event). The excess stays in the queue for the next one (already past its window, so it starts as soon as the one-at-a-time rule allows).
 *   Nothing is stored for the window: the waiting events are already persisted rows (`pending`) with their acceptance time, so a restart restores the same wait. `batchMinutes` 0 is the old path.
 * - **A working folder that cannot be used now (TODO 1491)**: the rule's folder is asked for (`workingFolderProblem`: the gate, then whether it is there) just before a start. If it cannot be
 *   used, nothing starts (never in a scratch area) and no attempt is used: the events stay in the queue (the rows stay `queued`, so a restart keeps them) and the rule is **held** with
 *   the reason. The folder is asked again when the allowed volumes change (`recheckFolders`), when the rule is saved, and otherwise only every `TRIGGER_HOLD_RECHECK_MS`, once per rule: not on
 *   every look at the queue, because asking can touch a mounted network volume that has stopped. What is kept is bounded (`triggerHoldLimit`, `TRIGGER_HOLD_MAX_MS`), oldest dropped first.
 * - **The extension's account ended (TODO 1492)**: it signed out, or another one took its place. An event accepted before that starts no conversation, whatever
 *   the order of things; one accepted after it, and those of other extensions, are not touched. Three places hold this, and nothing else has to know: `accountEnded` empties
 *   the queue and the rows and moves the extension's account number on, `enqueue` (the only way into the queue) refuses an event of an older number, and a start under way
 *   asks `withdrawn` right before its message goes. A conversation whose message has gone is not stopped.
 * - **Shutdown** (12.9): `stop()` accepts nothing after that, and returns after the result of the one item being started (creating a conversation and sending) has been written.
 *   Items in the queue are restored at the next startup from the contents written to the row when accepted (`pending`, fix V) (`start` -> `TriggerStore.recover`).
 */
import { STALE_DEFAULT_INSTRUCTIONS } from './stale-defaults.js'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { errorFields, log } from '../../common/logger.js'
import {
  checkTriggerEvent,
  composeTriggerBatchPrompt,
  composeTriggerPrompt,
  isValidBatchMinutes,
  resolveLocalizedText,
  sanitizeTriggerTitle,
  startOfLocalDay,
  type LocalizedText,
  type PluginTriggerEvent,
  type TriggerAutoDisabled,
  type TriggerDeclaration,
  type TriggerEmitResult,
  type TriggerOverview,
  type TriggerRow,
  type TriggerRule,
  type TriggerToolChoice
} from '@shared/trigger.js'
import { DEFAULT_LOCALE, type Locale } from '@shared/locale.js'
import { reasonError, parseReason, type ReasonCode } from '@shared/reason.js'
import { hashTriggerKey, TRIGGER_ACCOUNT_ENDED, TRIGGER_FOLDER_DROPPED, type PendingTriggerRow, type StoredTriggerRule, type TriggerPayload, type TriggerStore } from './store.js'

/** TODO 1404 (8): how long the "carried over" note stays after the last refusal for the queue limit. */
export const TRIGGER_CARRIED_OVER_MS = 2 * 60 * 60_000

/** How many times one item that could not be started is tried (including the first). */
export const TRIGGER_MAX_ATTEMPTS = 3
/** The gap before a retry. */
export const TRIGGER_RETRY_DELAY_MS = 5 * 60_000
/** The interval at which the queue is looked at again (to catch the end of the previous conversation's turn and a free concurrency slot). */
export const TRIGGER_PUMP_MS = 30_000
/** TODO 1392 stage 2: the most events one batched conversation takes. The excess waits for the next batch (nothing is dropped). */
export const TRIGGER_BATCH_MAX_EVENTS = 10
/** TODO 1392 stage 2: the most characters (titles + URLs + reference texts of the events) one batched conversation takes. At least one event is always taken. */
export const TRIGGER_BATCH_MAX_CHARS = 12_000
/**
 * The queue limit **per rule** (TODO 1392 review): a rule that collects events for a long window must not use up the queue of the other rules. A rule with batching may hold up to
 * `max(MAX_TRIGGER_QUEUE, its daily cap)` waiting events (a whole day's worth at its own cap). Over it the event is refused as `unavailable`: the extension carries it over and reports it again
 * (`daily-cap` would be settled as "skipped" and lost, and it is not about today's cap).
 */
export const MAX_TRIGGER_QUEUE = 200
/** The guard on the whole queue (memory): only a pile of many rules can reach it, since each rule is held to its own limit above. */
export const MAX_TRIGGER_QUEUE_TOTAL = 2_000
/** The most waiting events one rule may hold (see `MAX_TRIGGER_QUEUE`). */
export function triggerQueueLimit(rule: { readonly batchMinutes: number; readonly dailyCap: number }): number {
  return rule.batchMinutes > 0 ? Math.max(MAX_TRIGGER_QUEUE, rule.dailyCap) : MAX_TRIGGER_QUEUE
}

/** TODO 1491: how often the folder of a held rule is asked for again when nothing says it changed. */
export const TRIGGER_HOLD_RECHECK_MS = 30 * 60_000
/** TODO 1491: how long an event is kept for a folder that cannot be used (on top of the rule's own batch window). */
export const TRIGGER_HOLD_MAX_MS = 7 * 24 * 60 * 60_000
/**
 * TODO 1491: how many events a held rule keeps. Without batching each becomes a conversation, so no more than one day's worth is kept (the events of
 * the day it is back come on top of it, one conversation at a time); a batching rule keeps what it may collect anyway.
 */
export function triggerHoldLimit(rule: { readonly batchMinutes: number; readonly dailyCap: number }): number {
  return rule.batchMinutes > 0 ? triggerQueueLimit(rule) : Math.min(rule.dailyCap, triggerQueueLimit(rule))
}

/** The part of one tool an extension declared that is needed for editing rules (TODO 1227). */
export interface TriggerSourceTool {
  readonly name: string
  readonly title?: string
  /** TODO 1452 (2): the heading per display language (preferred over `title` in the editor's choices). */
  readonly displayTitle?: LocalizedText
  readonly description: string
  readonly sideEffect?: boolean
  /** TODO 1392 stage 3a: the manifest's `proposal` declaration (a bundled extension's side-effect tool a rule can let a conversation propose). */
  readonly proposal?: unknown
  /**
   * TODO 1227 (fix X): the fingerprint of the tool declaration (`pluginToolFingerprint`). A rule's permission is kept as a pair of the name and this fingerprint, and the choke point compares it
   * with the current fingerprint at the time of use. A tool without one (empty) is not offered as a candidate.
   */
  readonly fingerprint?: string
}

/** An extension's declaration (from PluginHost). All installed extensions (disabled ones too, to show them in the list). */
export interface TriggerSourceEntry {
  readonly pluginId: string
  readonly pluginName: string
  readonly enabled: boolean
  readonly triggers: readonly TriggerDeclaration[]
  /**
   * TODO 1227: whether it is bundled (`PluginHost.isBundled` - decided by where it was loaded from, not the manifest's self-report). Omitted is false
   * (the non-bundled side = the strict side).
   */
  readonly bundled?: boolean
  /** TODO 1227: the manifest's `mcp.tools` (candidates for tools a rule can allow). Omitted means none. */
  readonly tools?: readonly TriggerSourceTool[]
  /**
   * TODO 1227 fix X (security review): an identity the extension cannot fake (`PluginHost.identityOf`: `bundled` for bundled ones, the SHA-256 of the contents for external ones).
   * null if unreadable, and null if omitted (= it cannot be said to be the same as the extension when the rule was written - the side that reverts to disabled).
   */
  readonly identity?: string | null
}

/**
 * TODO 1227 fix X: whether the extension when the rule was written and the current extension are the same (compared by identity). An old row without the value from when it was written is
 * considered the same only when the current one is bundled (decided by where it was loaded from).
 */
function sameOwner(entry: TriggerSourceEntry, ownerIdentity: string | null): boolean {
  const current = entry.identity ?? null
  if (current === null) return false
  return ownerIdentity === current || (ownerIdentity === null && current === 'bundled')
}

/**
 * TODO 1227: tools a rule can allow in an unattended turn. **Only tools without `sideEffect` of a non-bundled extension** (read tools of a bundled extension
 * pass even without a rule, so they are not candidates. A tool with side effects cannot be allowed in an unattended turn).
 */
export function triggerToolChoices(entry: TriggerSourceEntry, locale: Locale = DEFAULT_LOCALE): readonly TriggerToolChoice[] {
  return [...allowableTools(entry).keys()].flatMap((name) => {
    const tool = entry.tools?.find((item) => item.name === name)
    return tool === undefined ? [] : [{ name: tool.name, title: toolHeading(tool, locale), description: tool.description }]
  })
}

/** TODO 1452 (2): the heading of a tool in the display language (`displayTitle`, then `title`, then the name). */
function toolHeading(tool: TriggerSourceTool, locale: Locale): string {
  return tool.displayTitle === undefined ? (tool.title ?? tool.name) : resolveLocalizedText(tool.displayTitle, locale)
}

/** TODO 1227 (fix X): the name of a tool a rule can allow -> the fingerprint of the current declaration (the same range as `triggerToolChoices`). */
export function allowableTools(entry: TriggerSourceEntry): ReadonlyMap<string, string> {
  const out = new Map<string, string>()
  if (entry.bundled === true) return out
  for (const tool of entry.tools ?? []) {
    if (tool.sideEffect === true || tool.fingerprint === undefined || tool.fingerprint === '' || out.has(tool.name)) continue
    out.set(tool.name, tool.fingerprint)
  }
  return out
}

/**
 * TODO 1392 stage 3a (owner decisions 2026-12-09, Q3 / Q7): the name of a tool a rule can let a conversation *propose* -> the fingerprint of the current declaration.
 * **Only a bundled extension's** side-effect tools that declare `proposal`, and only with a readable fingerprint (the identity is in it).
 */
export function proposableTools(entry: TriggerSourceEntry): ReadonlyMap<string, string> {
  const out = new Map<string, string>()
  if (entry.bundled !== true) return out
  for (const tool of entry.tools ?? []) {
    if (tool.sideEffect !== true || tool.proposal === undefined) continue
    if (tool.fingerprint === undefined || tool.fingerprint === '' || out.has(tool.name)) continue
    out.set(tool.name, tool.fingerprint)
  }
  return out
}

/** TODO 1392 stage 3a: the choices shown in a rule's editor for `proposableTools`. */
export function triggerProposalChoices(entry: TriggerSourceEntry, locale: Locale = DEFAULT_LOCALE): readonly TriggerToolChoice[] {
  return [...proposableTools(entry).keys()].flatMap((name) => {
    const tool = entry.tools?.find((item) => item.name === name)
    return tool === undefined ? [] : [{ name: tool.name, title: toolHeading(tool, locale), description: tool.description }]
  })
}

/** The shape passed to `SessionManager.runTriggered`. The working folder is a path (null means no affiliation). */
export interface TriggerLaunch {
  readonly pluginId: string
  readonly triggerId: string
  readonly triggerName: string
  readonly title: string
  readonly url: string | null
  readonly cwd: string | null
  readonly prompt: string
  readonly modelId: string | null
  readonly thinking: TriggerRule['thinking']
}

export interface TriggerRunner {
  /** Start a conversation and send the first message. Returns the id of the started conversation. A failure throws (the callee deletes the empty conversation).
   * TODO 1492: once `withdrawn` answers true the message must not go out any more (ask right before it does, with no await in between): fail instead. */
  run(launch: TriggerLaunch, withdrawn: () => boolean): Promise<string>
  /** Whether that conversation's first (unattended) turn has not ended yet. */
  isUnattended(threadId: string): boolean
  /** TODO 1405 (3): whether that conversation wanted the OS sandbox but started without it. Omitted = never (tests). */
  isSandboxMissing?(threadId: string): boolean
  /** Whether one more session can be started now. */
  hasRoom(): boolean
}

export interface TriggerServiceOptions {
  /** Whether this instance starts conversations (the same value as `scheduleAutoRun`). If false, events are not accepted. */
  readonly autoRun: boolean
  /** Why a conversation cannot start in this folder now, null if it can (`FsAccess.workingFolderProblem`: the gate, then whether it is there). */
  readonly workingFolderProblem: (path: string) => ReasonCode | null
  /**
   * TODO 1491: whether it is known which allowed volumes are there (`FsAccess.rulesReceived`). While false, a folder on a connected volume is refused too, so
   * nothing is dropped for its age: it is judged at `recheckFolders`, once the answer has come. Omitted is true (tests).
   */
  readonly volumesKnown?: () => boolean
  /**
   * Fix X: the real path (an absolute path with symlinks resolved). null if missing or unresolvable. The default is `fs.realpathSync.native`.
   * Used to compare, real path against real path, whether an event's working folder is inside the rule's working folder (replaced in tests).
   */
  readonly realpath?: (path: string) => string | null
  readonly onChanged?: () => void
  /**
   * TODO 1371: the display language (a setting's value, not a window: triggers run with no window). Decides which language the default instructions,
   * the implicit procedure and the presets come in. Omitted is `en` (tests).
   */
  readonly locale?: () => Locale
  /**
   * TODO 1227 fix X: whether the computation of extension identities (`PluginHost.identitiesReady`) has finished. While false, events are not accepted (`unavailable`),
   * and the owner match of rules is not done (so a null before computation is not misread as "swapped"). Omitted is true (tests).
   */
  readonly ownersReady?: () => boolean
  readonly now?: () => number
  readonly setInterval?: (fn: () => void, ms: number) => unknown
  readonly clearInterval?: (handle: unknown) => void
  readonly retryDelayMs?: number
}

interface QueueItem {
  readonly rowId: number
  readonly pluginId: string
  readonly triggerId: string
  /** The contents of the event (no key is held - deduplication is the row's `key_hash`). */
  readonly event: TriggerPayload
  /** TODO 1492: which of the extension's accounts it was accepted for (`accountEpoch`). */
  readonly epoch: number
  /** When the event was accepted (the row's `created_at`). The start of a batch's wait. */
  readonly createdAt: number
  /** When it was last accepted or tried (`created_at` of a re-accepted row is its first acceptance). TODO 1491: the start of the time it may be held. */
  readonly touchedAt: number
  /** The number of attempts (the same as the row's `attempts`). */
  attempts: number
  /** Do not start before this (the gap before a retry). */
  notBefore: number
}

/** Where to start a conversation (null = no working folder), or why that cannot be done now. */
type Folder = { readonly cwd: string | null } | { readonly problem: ReasonCode }

const scopeOf = (item: { readonly pluginId: string; readonly triggerId: string }): string => `${item.pluginId}:${item.triggerId}`

export class TriggerService {
  private readonly queue: QueueItem[] = []
  /** TODO 1491: rules whose folder could not be used at the last look -> why, and when to look again. Memory only: a restart looks again. */
  private readonly held = new Map<string, { readonly problem: ReasonCode; readonly recheckAt: number }>()
  private launching: Promise<void> | null = null
  /** TODO 1492: how many accounts of each extension have ended in this run of the app. */
  private readonly epochs = new Map<string, number>()
  /** TODO 1492: the events being started. */
  private starting: readonly QueueItem[] = []
  /** TODO 1492: what the end / start of an account still has to write to the table, in order (normally written at once). Until it is, that extension's events are not accepted. */
  private readonly accountWrites: { readonly pluginId: string; readonly write: () => void }[] = []
  private closed = false
  /** TODO 1392 review: started conversations whose rows could not be marked `started` yet (see `flushUnmarked`). */
  /** TODO 1404 (8): when each rule last refused an event for the queue limit (memory only; the extension reports it again). */
  private readonly carriedOver = new Map<string, number>()
  private unmarked: { ids: number[]; threadId: string }[] = []
  /** The conversation started last. The next is not started until its first turn ends. */
  private activeThreadId: string | null = null
  private timer: unknown = null
  private stopped = false
  private readonly now: () => number

  constructor(
    private readonly store: TriggerStore,
    private readonly source: { entries(): readonly TriggerSourceEntry[] },
    private readonly runner: TriggerRunner,
    private readonly options: TriggerServiceOptions
  ) {
    this.now = options.now ?? Date.now
  }

  /**
   * Once at startup. Sweep old rows, put events accepted in the previous run and not yet started back in the queue (fix V), and set the re-check tick.
   * An instance that does not run (`autoRun` false) does not touch waiting rows (neither restores nor discards).
   */
  start(): void {
    if (this.stopped) return
    this.reconcileOwners()
    this.narrowRuleTools()
    this.resetStaleInstructions()
    this.flushAccountWrites()
    const pending = this.store.recover(this.now()).filter((row) => !this.accountUnsettled(row.pluginId))
    if (!this.options.autoRun) {
      log.warn('trigger.autoRun.off', {})
      return
    }
    this.restore(pending)
    const set = this.options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
    this.timer = set(() => this.pump(), TRIGGER_PUMP_MS)
    this.pump()
  }

  /** TODO 1260: rules still holding a retired default instruction go back to following the current default. */
  private resetStaleInstructions(): void {
    for (const d of STALE_DEFAULT_INSTRUCTIONS) {
      const n = this.store.resetStaleInstructions(d.pluginId, d.triggerId, d.texts)
      if (n > 0) log.info('trigger.instructions.reset', { pluginId: d.pluginId, triggerId: d.triggerId, count: n })
    }
  }

  /**
   * Fix V (code-review): put events accepted in the previous run and not yet started (`queued`, and `failed` ones waiting for a retry) back in
   * the queue. An extension never reports an accepted key again, so they would be lost unless restored here. Re-checked before restoring:
   *  - Contents unreadable or failing the shape check (`checkTriggerEvent`) -> discard (`failed`, `interrupted`).
   *  - The attempt count is used up (one that failed midway through shutdown) -> `gave-up`.
   *  - The extension, declaration or rule is disabled -> **discard** (`failed`, `disabled`, delete the contents). Not picked up even if re-enabled - events during
   *    the disabled period are not shown (the same idea as 1217's "mail from before the time it was enabled is not shown"). If the extension reports again, it is accepted.
   *  - The daily limit: a row accepted on a previous day uses today's allowance (a row accepted today was already counted when accepted). The excess is discarded and counted as "passed over for the limit".
   *  - The queue limit (`triggerQueueLimit`, per rule; `MAX_TRIGGER_QUEUE_TOTAL` for the whole). The excess is passed over (not counted as a daily-cap skip).
   * `started` (ended after being started) is not returned by `recover` - the conversation already exists, so it is not started twice.
   */
  private restore(rows: readonly PendingTriggerRow[]): void {
    const now = this.now()
    const today = startOfLocalDay(now)
    const revivedOld = new Map<string, number>()
    const perRule = new Map<string, number>()
    let restored = 0
    for (const row of rows) {
      const scope = { pluginId: row.pluginId, triggerId: row.triggerId }
      const checked = row.payload === null ? null : checkTriggerEvent({ ...row.payload, key: `row-${row.id}` })
      if (checked === null || checked.trigger !== row.triggerId) {
        this.store.mark(row.id, 'failed', { reason: 'interrupted', dropPending: true }, now)
        log.info('trigger.restore.dropped', { ...scope, reason: 'unreadable' })
        continue
      }
      if (row.attempts >= TRIGGER_MAX_ATTEMPTS) {
        this.store.mark(row.id, 'gave-up', { reason: 'interrupted' }, now)
        log.info('trigger.restore.dropped', { ...scope, reason: 'attempts' })
        continue
      }
      const found = this.declaration(row.pluginId, row.triggerId)
      const rule = this.store.rule(row.pluginId, row.triggerId)
      if (found === null || !found.entry.enabled || !rule.enabled) {
        this.store.mark(row.id, 'failed', { reason: 'disabled', dropPending: true }, now)
        log.info('trigger.restore.dropped', { ...scope, reason: 'disabled' })
        continue
      }
      const scopeKey = `${row.pluginId}:${row.triggerId}`
      const old = row.createdAt < today
      const overCap =
        old && this.store.acceptedToday(row.pluginId, row.triggerId, now) + (revivedOld.get(scopeKey) ?? 0) >= rule.dailyCap
      if (overCap) {
        this.store.mark(row.id, 'failed', { reason: 'daily-cap', dropPending: true }, now)
        this.store.noteCapped(row.pluginId, row.triggerId, now)
        log.info('trigger.restore.dropped', { ...scope, reason: 'daily-cap' })
        continue
      }
      // The queue limit is per rule (TODO 1392 review): one rule's pile never costs another rule its rows. Only the guard on the whole queue is shared.
      if ((perRule.get(scopeKey) ?? 0) >= triggerQueueLimit(rule) || this.queue.length >= MAX_TRIGGER_QUEUE_TOTAL) {
        this.store.mark(row.id, 'failed', { reason: 'queue-full', dropPending: true }, now)
        log.info('trigger.restore.dropped', { ...scope, reason: 'queue-full' })
        continue
      }
      perRule.set(scopeKey, (perRule.get(scopeKey) ?? 0) + 1)
      if (old) revivedOld.set(scopeKey, (revivedOld.get(scopeKey) ?? 0) + 1)
      const { key: _key, ...event } = checked
      this.enqueue({
        rowId: row.id,
        pluginId: row.pluginId,
        triggerId: row.triggerId,
        epoch: this.accountEpoch(row.pluginId),
        event,
        createdAt: row.createdAt,
        touchedAt: row.updatedAt,
        attempts: row.attempts,
        // Rows that were waiting for a retry get a gap from the previous failure.
        notBefore: row.state === 'failed' ? row.updatedAt + (this.options.retryDelayMs ?? TRIGGER_RETRY_DELAY_MS) : now
      })
      restored += 1
    }
    if (rows.length > 0) {
      log.info('trigger.restored', { pending: rows.length, restored })
      this.options.onChanged?.()
    }
  }

  /**
   * TODO 1227 (fix X, code-review): narrow the tool permissions of rules of **currently loaded** extensions to the current candidates (name and fingerprint).
   * Rule rows are not deleted - so that an extension that merely failed to load (manifest validation failure, a temporary failure, a startup that went back to a previous version) does not lose its
   * instruction text, working folder, limit and permissions. That extension's events do not come, so the rule does not run. A row may be deleted only when the
   * user explicitly removes the extension (the current app has no way to delete - 6.2.6). That permissions do not come back to life is guaranteed by the choke point comparing against the
   * current declaration at the time of use (the fingerprint of `TriggerStore.allowsTool`).
   */
  /**
   * TODO 1227 fix X (security review): compare the extension when the rule was written with the current extension by identity, and if they differ (cannot be loaded, swapped,
   * an updated external extension, bundled and external swapped) **revert the rule to disabled and remove the tool permissions** (the row stays).
   * An id and tool names can be claimed by the extension, so when a different thing with the same id and the same name comes in, it does not run until the user enables it again.
   * The screen shows "the extension was not found / changed" (`TriggerRow.autoDisabled`).
   */
  reconcileOwners(): void {
    // Do not match before extension identities have been computed (so a misread does not revert rules to disabled).
    if (!this.ownersReady()) return
    const identities = new Map<string, string | null>()
    for (const entry of this.source.entries()) identities.set(entry.pluginId, entry.identity ?? null)
    const disabled = this.store.reconcileOwners(identities, this.now())
    if (disabled > 0) {
      log.warn('trigger.rules.auto-disabled', { disabled })
      this.options.onChanged?.()
    }
  }

  /**
   * TODO 1233: an extension was uninstalled - remove that extension's events from the queue (memory) and tell the screen.
   * The one item being started (`launching`) is not stopped (the conversation already exists). **Call it after the transaction that deleted the DB rows (rules and waiting events) has
   * committed** (`TriggerStore.forgetPlugin` is inside `PluginHost.uninstall`'s transaction; this is
   * `PluginHostDeps.onPluginForgotten`) - wave 86 fix Y (code-review): when the queue was trimmed inside the transaction, on a rollback
   * the DB still held the waiting events while the queue lost them, and they were silently never started.
   */
  dropPlugin(pluginId: string): void {
    log.info('trigger.plugin.dropped', { pluginId, dropped: this.emptyQueueOf(pluginId) })
    this.options.onChanged?.()
  }

  private emptyQueueOf(pluginId: string): number {
    let dropped = 0
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i]?.pluginId !== pluginId) continue
      this.queue.splice(i, 1)
      dropped += 1
    }
    for (const scope of this.held.keys()) if (scope.startsWith(`${pluginId}:`)) this.held.delete(scope)
    return dropped
  }

  private accountEpoch(pluginId: string): number {
    return this.epochs.get(pluginId) ?? 0
  }

  /**
   * TODO 1492: the extension's account signed out or was replaced (`account` = its digest, null = unknown). Its events that have not started a conversation are
   * dropped, in memory and in the table (`TriggerStore.accountEnded`). Works before `start()` too (nothing is restored then). Never throws.
   */
  accountEnded(pluginId: string, account: string | null): void {
    // After `stop()` the DB may be closed. No account changes then: the credentials stop writing before this does (`shutdown-plan.ts`).
    if (this.closed) return
    this.epochs.set(pluginId, this.accountEpoch(pluginId) + 1)
    const dropped = this.emptyQueueOf(pluginId)
    for (const key of this.carriedOver.keys()) if (key.startsWith(`${pluginId}\u0000`)) this.carriedOver.delete(key)
    const inFlight = [...this.starting.filter((item) => item.pluginId === pluginId).map((item) => item.rowId), ...this.unmarked.flatMap((entry) => entry.ids)]
    const at = this.now()
    this.accountWrites.push({ pluginId, write: () => this.store.accountEnded(pluginId, account, inFlight, at) })
    this.flushAccountWrites()
    log.info('trigger.account.ended', { pluginId, dropped, known: account !== null })
    this.options.onChanged?.()
  }

  /** TODO 1492: an account signed in (after `accountEnded`, if it replaced another). Never throws. */
  accountStarted(pluginId: string, account: string | null): void {
    if (this.closed) return
    this.accountWrites.push({ pluginId, write: () => this.store.accountStarted(pluginId, account) })
    this.flushAccountWrites()
  }

  /** Whether the table does not know yet that an account of this extension ended or started. */
  private accountUnsettled(pluginId: string): boolean {
    return this.accountWrites.some((entry) => entry.pluginId === pluginId)
  }

  private flushAccountWrites(): void {
    for (let next = this.accountWrites[0]; next !== undefined; next = this.accountWrites[0]) {
      try {
        next.write()
      } catch (err) {
        log.warn('trigger.account.unwritten', { pluginId: next.pluginId, ...errorFields(err) })
        return
      }
      this.accountWrites.shift()
    }
  }

  /** The only way into the queue. TODO 1492: an event of an account that ended meanwhile does not get in. */
  private enqueue(item: QueueItem): void {
    if (item.epoch === this.accountEpoch(item.pluginId)) this.queue.push(item)
  }

  /**
   * TODO 1452 (1): the overview depends on which extensions are enabled (`overview()` hides a disabled extension's triggers), so the owner of that
   * state (`PluginHost`) calls this on every change; the screen otherwise kept the launch-time list until a restart.
   */
  notifyChanged(): void {
    this.options.onChanged?.()
  }

  private narrowRuleTools(): void {
    const allowable = new Map<string, ReadonlyMap<string, string>>()
    const proposable = new Map<string, ReadonlyMap<string, string>>()
    for (const entry of this.source.entries()) {
      allowable.set(entry.pluginId, allowableTools(entry))
      proposable.set(entry.pluginId, proposableTools(entry))
    }
    const narrowed = this.store.narrowGrants(allowable, proposable)
    if (narrowed > 0) log.info('trigger.rules.narrowed', { narrowed })
  }

  /** Shutdown (12.9): accept nothing afterwards, and wait for the one item being started. */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) {
      const clear = this.options.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>))
      clear(this.timer)
      this.timer = null
    }
    await this.launching?.catch(() => undefined)
    // Last chance to write `started` for a conversation whose write failed earlier: after this the DB is closed and the next launch would restore those events (a second conversation).
    this.flushUnmarked()
    this.flushAccountWrites()
    this.closed = true
    if (this.accountWrites.length > 0) log.error('trigger.account.lost', { writes: this.accountWrites.length })
    if (this.unmarked.length > 0) {
      log.error('trigger.mark.lost', { conversations: this.unmarked.length, events: this.unmarked.reduce((sum, entry) => sum + entry.ids.length, 0) })
    }
  }

  /** Fix X: whether extension identities have been computed (`TriggerServiceOptions.ownersReady`, omitted is true). */
  private ownersReady(): boolean {
    return this.options.ownersReady?.() ?? true
  }

  private declaration(pluginId: string, triggerId: string): { entry: TriggerSourceEntry; trigger: TriggerDeclaration } | null {
    const entry = this.source.entries().find((item) => item.pluginId === pluginId)
    const trigger = entry?.triggers.find((item) => item.id === triggerId)
    return entry === undefined || trigger === undefined ? null : { entry, trigger }
  }

  /**
   * Accept one event (from the Broker's `triggers.emit`). Declaration and consent are after the Broker has looked. Here: shape, duplicates, rules and limits.
   * **Keys, titles and reference text are not logged** (Conventions).
   */
  async emit(pluginId: string, raw: PluginTriggerEvent): Promise<TriggerEmitResult> {
    if (this.stopped || !this.ownersReady() || !this.options.autoRun) return { accepted: false, reason: 'unavailable' }
    const event = checkTriggerEvent(raw)
    const found = event === null ? null : this.declaration(pluginId, event.trigger)
    if (event === null || found === null || !found.entry.enabled) {
      log.info('trigger.rejected', { pluginId, reason: 'invalid' })
      return { accepted: false, reason: 'invalid' }
    }
    // Fix V: if an optional `cwd` fails the shape check, accept with only the `cwd` dropped (the value is not logged).
    if (raw.cwd !== undefined && event.cwd === undefined) log.info('trigger.cwd.dropped', { pluginId, triggerId: event.trigger, reason: 'shape' })
    const triggerId = event.trigger
    const rule = this.store.rule(pluginId, triggerId)
    if (!rule.enabled) return { accepted: false, reason: 'disabled' }
    // Fix X: an event from an extension other than the one when the rule was enabled (a different thing claiming the same id, or an update) is not accepted, and the rule reverts to disabled.
    if (!sameOwner(found.entry, rule.ownerIdentity)) {
      this.reconcileOwners()
      return { accepted: false, reason: 'disabled' }
    }
    if (this.accountWrites.length > 0) this.flushAccountWrites()
    if (this.accountUnsettled(pluginId)) return { accepted: false, reason: 'unavailable' }
    const now = this.now()
    const keyHash = hashTriggerKey(event.key)
    const existing = this.store.lookup(pluginId, triggerId, keyHash)
    // A re-report: only what could not be started before (`failed`) is accepted again. If it is still in the queue, it is a duplicate.
    if (existing !== null && (existing.state !== 'failed' || this.queue.some((item) => item.rowId === existing.id))) {
      return { accepted: false, reason: 'duplicate' }
    }
    // TODO 1492: its start has not ended, or ended without being written. Accepting it again would start it twice; once it is settled, a new report gets the right answer.
    if (existing !== null && (this.starting.some((item) => item.rowId === existing.id) || this.unmarked.some((entry) => entry.ids.includes(existing.id)))) {
      return { accepted: false, reason: 'unavailable' }
    }
    // The daily limit (only new keys are counted - a re-accepted row was counted on the day it was accepted). Not carried over; the number passed over is kept.
    if (existing === null && this.store.acceptedToday(pluginId, triggerId, now) >= rule.dailyCap) {
      this.store.noteCapped(pluginId, triggerId, now)
      log.info('trigger.capped', { pluginId, triggerId, cap: rule.dailyCap })
      this.options.onChanged?.()
      return { accepted: false, reason: 'daily-cap' }
    }
    // The queue limit is per rule (TODO 1392 review), so a rule that is collecting events never makes another rule's events be refused. Full = `unavailable`, which the extension
    // carries over and reports again (it is not today's cap, and `daily-cap` would be settled as skipped).
    // TODO 1491: a held rule does not refuse for its own limit: its oldest events make room (below).
    const held = this.held.has(scopeOf({ pluginId, triggerId }))
    const waiting = this.queue.filter((item) => item.pluginId === pluginId && item.triggerId === triggerId).length
    if ((!held && waiting >= triggerQueueLimit(rule)) || this.queue.length >= MAX_TRIGGER_QUEUE_TOTAL) {
      log.info('trigger.queue.full', { pluginId, triggerId, waiting })
      // Only the rule's own limit is shown as "carried over" (a full whole queue is not this rule's doing).
      if (!held && waiting >= triggerQueueLimit(rule)) this.carriedOver.set(`${pluginId}\u0000${triggerId}`, now)
      this.options.onChanged?.()
      return { accepted: false, reason: 'unavailable' }
    }
    // Fix V: the contents are held in the row until started (to put it back in the queue across an app shutdown). The key is not held.
    const { key: _key, ...payload } = event
    let rowId: number
    let attempts = 0
    if (existing === null) {
      rowId = this.store.insertQueued(pluginId, triggerId, keyHash, now, payload)
    } else {
      rowId = existing.id
      attempts = existing.attempts
      this.store.requeue(rowId, now, payload)
    }
    // A re-accepted failed row keeps its first acceptance time in `created_at` (requeue does not rewrite it), but its wait starts again now.
    this.enqueue({ rowId, pluginId, triggerId, epoch: this.accountEpoch(pluginId), event: payload, createdAt: now, touchedAt: now, attempts, notBefore: now })
    if (held) this.trimHeld({ pluginId, triggerId }, rule, now)
    this.carriedOver.delete(`${pluginId}\u0000${triggerId}`)
    log.info('trigger.accepted', { pluginId, triggerId, queued: this.queue.length, retry: existing !== null })
    this.options.onChanged?.()
    this.pump()
    return { accepted: true }
  }

  /** TODO 1416: whether a trigger is starting its conversation now (an idle restart for an update waits for it). */
  get startingRun(): boolean {
    return this.launching !== null
  }

  /** Look at the queue and start one item (or one batch, TODO 1392) if possible. May be called any number of times (tick, event, end of a turn). */
  pump(): void {
    if (this.stopped) return
    this.flushUnmarked()
    this.flushAccountWrites()
    this.dropUnrunnable()
    if (this.launching !== null) return
    if (this.activeThreadId !== null && this.runner.isUnattended(this.activeThreadId)) return
    const now = this.now()
    const next = this.nextStart(now)
    if (next === null) return
    const { group, cwd } = next
    for (const item of group) {
      const index = this.queue.indexOf(item)
      if (index >= 0) this.queue.splice(index, 1)
    }
    this.starting = group
    const launching = this.launch(group, cwd).finally(() => {
      this.starting = []
      if (this.launching === launching) this.launching = null
      this.options.onChanged?.()
      // If there were items that could not be started, go on to the next (those that were started wait for the end of the first turn).
      queueMicrotask(() => this.pump())
    })
    this.launching = launching
  }

  /** The next events to start and where. Rules whose folder cannot be used now are held and passed over, so they never keep the other rules waiting (TODO 1491). */
  private nextStart(now: number): { readonly group: readonly QueueItem[]; readonly cwd: string | null } | null {
    for (;;) {
      const group = this.nextGroup(now)
      const first = group?.[0]
      if (group === null || first === undefined || !this.runner.hasRoom()) return null
      const rule = this.store.rule(first.pluginId, first.triggerId)
      const found = this.declaration(first.pluginId, first.triggerId)
      // `launch` drops these; the folder is not asked for.
      if (!rule.enabled || found === null || !sameOwner(found.entry, rule.ownerIdentity)) return { group, cwd: null }
      const folder = this.folderOf(group, rule)
      if ('cwd' in folder) {
        if (this.held.delete(scopeOf(first))) log.info('trigger.hold.released', { pluginId: first.pluginId, triggerId: first.triggerId })
        return { group, cwd: folder.cwd }
      }
      this.hold(first, rule, folder.problem, now)
    }
  }

  private hold(scope: { readonly pluginId: string; readonly triggerId: string }, rule: StoredTriggerRule, problem: ReasonCode, now: number): void {
    const key = scopeOf(scope)
    const before = this.held.get(key)
    this.held.set(key, { problem, recheckAt: now + TRIGGER_HOLD_RECHECK_MS })
    this.trimHeld(scope, rule, now)
    if (before?.problem === problem) return
    log.warn('trigger.held', { pluginId: scope.pluginId, triggerId: scope.triggerId, reason: problem })
    this.options.onChanged?.()
  }

  /** Drops what a held rule may no longer keep, oldest first. An event dropped here may be reported again (`failed`), and the row of the list counts it. */
  private trimHeld(scope: { readonly pluginId: string; readonly triggerId: string }, rule: StoredTriggerRule, now: number): void {
    const mine = this.queue.filter((item) => scopeOf(item) === scopeOf(scope)).sort((a, b) => a.createdAt - b.createdAt || a.rowId - b.rowId)
    const over = mine.length - triggerHoldLimit(rule)
    const aged = this.options.volumesKnown?.() ?? true
    const oldest = now - TRIGGER_HOLD_MAX_MS - rule.batchMinutes * 60_000
    const dropped = mine.filter((item, index) => index < over || (aged && item.touchedAt < oldest))
    if (dropped.length === 0) return
    for (const item of dropped) {
      this.queue.splice(this.queue.indexOf(item), 1)
      this.store.mark(item.rowId, 'failed', { reason: TRIGGER_FOLDER_DROPPED, dropPending: true }, now)
    }
    log.warn('trigger.dropped', { pluginId: scope.pluginId, triggerId: scope.triggerId, reason: TRIGGER_FOLDER_DROPPED, events: dropped.length })
    this.options.onChanged?.()
  }

  /** TODO 1491: the allowed volumes changed (one was connected, checked, removed or refused), so ask for the folders of the held rules again now. */
  recheckFolders(): void {
    if (this.stopped || this.held.size === 0) return
    for (const [key, entry] of this.held) this.held.set(key, { ...entry, recheckAt: 0 })
    this.pump()
  }

  /**
   * TODO 1392 review: a rule that cannot start anything (the rule is disabled, or the extension is disabled / has no such declaration) must not keep its waiting events for the
   * length of a batch window (up to a week). Same reasons and same handling as at the time of starting (`launch`): `failed` / `disabled`, contents dropped. **Not before the extension
   * identities have been computed** (`ownersReady`): right after launch the extension list may still be filling in, which must not look like "the extension is gone".
   * The one being started (`launching`) is already out of the queue.
   */
  private dropUnrunnable(): void {
    if (this.queue.length === 0 || !this.ownersReady()) return
    const verdict = new Map<string, boolean>()
    const now = this.now()
    let dropped = 0
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const item = this.queue[i]
      if (item === undefined) continue
      const scope = `${item.pluginId}:${item.triggerId}`
      let runnable = verdict.get(scope)
      if (runnable === undefined) {
        const found = this.declaration(item.pluginId, item.triggerId)
        runnable = found !== null && found.entry.enabled && this.store.rule(item.pluginId, item.triggerId).enabled
        verdict.set(scope, runnable)
      }
      if (runnable) continue
      this.queue.splice(i, 1)
      this.held.delete(scope)
      this.store.mark(item.rowId, 'failed', { reason: 'disabled', dropPending: true }, now)
      dropped += 1
    }
    if (dropped > 0) {
      log.info('trigger.dropped', { reason: 'disabled', events: dropped, where: 'queue' })
      this.options.onChanged?.()
    }
  }

  /**
   * TODO 1392 review: rows of a started conversation whose `started` write failed. They are written again at the next look at the queue and at `stop()` (before the DB is closed),
   * so a restart does not restore them and start the same events twice.
   */
  private flushUnmarked(): void {
    for (let i = this.unmarked.length - 1; i >= 0; i -= 1) {
      const entry = this.unmarked[i]
      if (entry === undefined) continue
      try {
        this.store.markStartedMany(entry.ids, entry.threadId, this.now())
        this.unmarked.splice(i, 1)
      } catch (err) {
        log.warn('trigger.mark.retry-failed', { events: entry.ids.length, ...errorFields(err) })
      }
    }
  }

  /**
   * TODO 1392 stage 2: what to start next. The first waiting item (retry gaps respected) of a rule **without batching** starts alone, exactly as before. Items of a rule with
   * `batchMinutes` > 0 are skipped while their window is open (so they never hold back other rules), and once the oldest of them is `batchMinutes` old the group
   * (oldest first, within `TRIGGER_BATCH_MAX_EVENTS` / `TRIGGER_BATCH_MAX_CHARS`) starts together. A disabled rule counts as no batching, so its events are dropped at once by `launch`.
   */
  private nextGroup(now: number): QueueItem[] | null {
    const minutesByScope = new Map<string, number>()
    const collecting = new Set<string>()
    for (const item of this.queue) {
      if (item.notBefore > now) continue
      const scope = scopeOf(item)
      if (collecting.has(scope)) continue
      // Held (TODO 1491). A clock set back does not lengthen the wait.
      const recheckAt = this.held.get(scope)?.recheckAt ?? 0
      if (recheckAt > now && recheckAt - now <= TRIGGER_HOLD_RECHECK_MS) continue
      let minutes = minutesByScope.get(scope)
      if (minutes === undefined) {
        const rule = this.store.rule(item.pluginId, item.triggerId)
        minutes = rule.enabled && isValidBatchMinutes(rule.batchMinutes) ? rule.batchMinutes : 0
        minutesByScope.set(scope, minutes)
      }
      if (minutes === 0) return [item]
      const same = this.queue
        .filter((other) => other.pluginId === item.pluginId && other.triggerId === item.triggerId && other.notBefore <= now)
        .sort((a, b) => a.createdAt - b.createdAt || a.rowId - b.rowId)
      const oldest = same[0]
      if (oldest === undefined || oldest.createdAt + minutes * 60_000 > now) {
        collecting.add(scope)
        continue
      }
      const group: QueueItem[] = []
      let chars = 0
      for (const candidate of same) {
        const size = candidate.event.title.length + (candidate.event.url?.length ?? 0) + candidate.event.prompt.length
        if (group.length > 0 && (group.length >= TRIGGER_BATCH_MAX_EVENTS || chars + size > TRIGGER_BATCH_MAX_CHARS)) break
        group.push(candidate)
        chars += size
      }
      return group
    }
    return null
  }

  private locale(): Locale {
    return this.options.locale?.() ?? DEFAULT_LOCALE
  }

  private localized(text: LocalizedText | undefined): string | null {
    return text === undefined ? null : resolveLocalizedText(text, this.locale())
  }

  /** Start one conversation for `items` (one item = the plain path; several = a batch of one rule, TODO 1392) in `cwd` (null = no working folder). */
  private async launch(items: readonly QueueItem[], cwd: string | null): Promise<void> {
    const first = items[0]
    if (first === undefined) return
    const found = this.declaration(first.pluginId, first.triggerId)
    const rule = this.store.rule(first.pluginId, first.triggerId)
    // While waiting, the extension or the rule became disabled, or the extension was swapped (fix X): do not start (the contents are discarded. If reported again it is accepted - fix V).
    // A rule edited while events were waiting is read here, at the time of starting: the new instructions apply to the waiting events.
    if (found === null || !found.entry.enabled || !rule.enabled || !sameOwner(found.entry, rule.ownerIdentity)) {
      for (const item of items) this.store.mark(item.rowId, 'failed', { reason: 'disabled', dropPending: true }, this.now())
      log.info('trigger.dropped', { pluginId: first.pluginId, triggerId: first.triggerId, reason: 'disabled', events: items.length })
      return
    }
    const common = {
      pluginName: found.entry.pluginName,
      triggerName: resolveLocalizedText(found.trigger.name, this.locale()),
      instructions: rule.instructions ?? this.localized(found.trigger.defaultPrompt) ?? '',
      procedure: this.localized(found.trigger.procedure) ?? undefined,
      locale: this.locale()
    }
    const prompt =
      items.length === 1
        ? composeTriggerPrompt({ ...common, event: first.event })
        : composeTriggerBatchPrompt({ ...common, events: items.map((item) => item.event) })
    // TODO 1404 (7): probe that the rows can be written before a conversation exists. If not, start nothing (retry later, no attempt used): the `started` write after
    // the start could otherwise fail for good and the next launch would start the same events again.
    try {
      this.store.assertWritable(items.map((item) => item.rowId), this.now())
    } catch (err) {
      log.error('trigger.mark.unwritable', { pluginId: first.pluginId, triggerId: first.triggerId, events: items.length, ...errorFields(err) })
      for (const item of items) {
        item.notBefore = this.now() + (this.options.retryDelayMs ?? TRIGGER_RETRY_DELAY_MS)
        this.enqueue(item)
      }
      return
    }
    const withdrawn = (): boolean => first.epoch !== this.accountEpoch(first.pluginId)
    for (const item of items) item.attempts += 1
    let threadId: string
    try {
      threadId = await this.runner.run(
        {
          pluginId: first.pluginId,
          triggerId: first.triggerId,
          triggerName: resolveLocalizedText(found.trigger.name, this.locale()),
          title: items.length === 1 ? first.event.title : sanitizeTriggerTitle(`${first.event.title} (+${items.length - 1})`),
          url: items.length === 1 ? (first.event.url ?? null) : null,
          cwd,
          prompt,
          modelId: rule.modelId,
          thinking: rule.thinking
        },
        withdrawn
      )
    } catch (err) {
      if (withdrawn()) {
        for (const item of items) this.store.mark(item.rowId, 'failed', { reason: TRIGGER_ACCOUNT_ENDED, attempt: true, dropPending: true }, this.now())
        log.info('trigger.withdrawn', { pluginId: first.pluginId, triggerId: first.triggerId, events: items.length })
        return
      }
      const code = parseReason(err instanceof Error ? err.message : '')?.code ?? 'error'
      // Each event has its own attempt count (a restored row may already have used some), so each is given up or retried on its own. They are retried through the queue,
      // and a retried batch is collected again (their acceptance times are old, so it starts as soon as the retry gap has passed).
      for (const item of items) {
        const gaveUp = item.attempts >= TRIGGER_MAX_ATTEMPTS || this.stopped
        this.store.mark(item.rowId, gaveUp && !this.stopped ? 'gave-up' : 'failed', { reason: code, attempt: true }, this.now())
        log.warn('trigger.failed', {
          pluginId: item.pluginId,
          triggerId: item.triggerId,
          attempts: item.attempts,
          gaveUp,
          reason: code,
          events: items.length,
          ...errorFields(err)
        })
        if (!gaveUp) {
          item.notBefore = this.now() + (this.options.retryDelayMs ?? TRIGGER_RETRY_DELAY_MS)
          this.enqueue(item)
        }
      }
      return
    }
    // The conversation exists now. Writing the rows is NOT inside the retry path above: a failure here must never put these events back in the queue (a second conversation for the same events).
    this.activeThreadId = threadId
    try {
      if (items.length === 1) this.store.mark(first.rowId, 'started', { threadId, attempt: true }, this.now())
      else this.store.markStartedMany(items.map((item) => item.rowId), threadId, this.now())
    } catch (err) {
      this.unmarked.push({ ids: items.map((item) => item.rowId), threadId })
      log.error('trigger.mark.failed', { pluginId: first.pluginId, triggerId: first.triggerId, events: items.length, ...errorFields(err) })
    }
    log.info('trigger.started', { pluginId: first.pluginId, triggerId: first.triggerId, threadId, events: items.length })
  }

  /**
   * The folder for one start. One event: the event's own (if inside the rule's). Several: only when they all resolve to the same one; otherwise the rule's own.
   * A rule without a folder starts without one; a rule whose folder cannot be used starts nothing (TODO 1491).
   */
  private folderOf(items: readonly QueueItem[], rule: StoredTriggerRule): Folder {
    const base = rule.cwd
    if (base === null) return { cwd: null }
    const problem = this.options.workingFolderProblem(base)
    if (problem !== null) return { problem }
    const cwds = items.map((item) => this.pickCwd(item.event.cwd ?? null, base))
    return { cwd: cwds.every((value) => value === cwds[0]) ? (cwds[0] ?? base) : base }
  }

  /**
   * Decide the working folder (fix X, security review). **The rule's working folder is authoritative** (the one the user chose). The working folder is
   * the execution context that selects that project's settings, `.mcp.json` and instruction files, so a value from outside (an extension's event) must not choose it:
   *  - The rule has no working folder -> no affiliation (the event's working folder is **not accepted**). `fromRule` has been checked by the caller.
   *  - The event's working folder is accepted only when its real path (realpath, symlinks resolved) is the same as or inside the rule's working folder's real path
   *    (the resolved path is what is accepted - so even if a symlink is swapped before starting, it does not get outside). Otherwise the rule's working folder.
   *  - It goes through the gate (`workingFolderProblem`) twice: as the extension wrote it, **before** `realpath` touches anything on the way (TODO 1475 item 11: it may name a
   *    volume that is not allowed or has stopped), and as resolved.
   */
  private pickCwd(fromEvent: string | null, fromRule: string): string {
    if (fromEvent === null) return fromRule
    const realpath = this.options.realpath ?? defaultRealpath
    // Folded as a string first, the way the gate reads it: `realpath` would follow a link in front of a `..` that the gate never saw.
    const ruleReal = realpath(resolve(fromRule))
    // A relative name (TODO 1218) is resolved under the rule's working folder. Whether absolute or relative, the same check sees whether the real path is inside the rule's.
    // Absolute vs relative is decided by `path.isAbsolute` (the event shape check `isPosixAbsoluteCwd` passes only names starting with `/` as absolute, so they do not disagree).
    const eventPath = resolve(fromRule, fromEvent)
    if (this.options.workingFolderProblem(eventPath) !== null) {
      log.info('trigger.cwd.ignored', { reason: 'refused' })
      return fromRule
    }
    const eventReal = realpath(eventPath)
    if (ruleReal !== null && eventReal !== null && isWithin(eventReal, ruleReal) && this.options.workingFolderProblem(eventReal) === null) {
      return eventReal
    }
    log.info('trigger.cwd.ignored', { reason: ruleReal === null || eventReal === null ? 'unresolved' : 'outside-rule' })
    return fromRule
  }

  /** The list (the "Triggers" section of the scheduled-runs view). Declarations of enabled extensions only (a disabled extension's triggers are hidden; the stored rules are kept). */
  overview(): TriggerOverview {
    const now = this.now()
    const rows: TriggerRow[] = []
    for (const entry of this.source.entries()) {
      if (!entry.enabled) continue
      for (const trigger of entry.triggers) {
        const stats = this.store.stats(entry.pluginId, trigger.id, now)
        rows.push({
          pluginId: entry.pluginId,
          triggerId: trigger.id,
          pluginName: entry.pluginName,
          name: resolveLocalizedText(trigger.name, this.locale()),
          description: trigger.description === undefined ? null : resolveLocalizedText(trigger.description, this.locale()),
          defaultPrompt: this.localized(trigger.defaultPrompt),
          presets: (trigger.presets ?? []).map((preset) => ({
            id: preset.id,
            name: resolveLocalizedText(preset.name, this.locale()),
            text: resolveLocalizedText(preset.prompt, this.locale())
          })),
          pluginEnabled: entry.enabled,
          bundled: entry.bundled === true,
          toolChoices: triggerToolChoices(entry, this.locale()),
          proposalChoices: triggerProposalChoices(entry, this.locale()),
          rule: this.viewRule(entry, trigger.id),
          autoDisabled: this.pendingOwnerReason(entry, trigger.id),
          today: { accepted: stats.accepted, capped: stats.capped },
          lastAcceptedAt: stats.lastAcceptedAt,
          lastThreadId: stats.lastThreadId,
          ...(stats.lastThreadId !== null && this.runner.isSandboxMissing?.(stats.lastThreadId) === true ? { lastSandboxMissing: true } : {}),
          failedRecent: stats.failedRecent,
          ...this.heldView(entry.pluginId, trigger.id, stats.folderDropped),
          ...(stats.accountDropped === 0 ? {} : { accountDropped: stats.accountDropped }),
          carriedOver: this.isCarriedOver(entry, trigger.id, now)
        })
      }
    }
    return { autoRun: this.options.autoRun, queued: this.queue.length, triggers: rows }
  }

  /**
   * The rule passed to the renderer. Tool permissions show only those whose fingerprint matches the current candidates (a permission that stopped taking effect because the declaration changed
   * is not shown as "allowed" - including changes by an update after startup, after the startup narrowing).
   */
  /**
   * TODO 1404 review: the note is shown only while it matches the state: a refusal for this rule's own limit within `TRIGGER_CARRIED_OVER_MS`, the rule is still enabled for the same
   * extension, and its queue is still at the limit. Otherwise the stale entry is dropped (so enabling again later shows nothing old).
   */
  private isCarriedOver(entry: TriggerSourceEntry, triggerId: string, now: number): boolean {
    const key = `${entry.pluginId}\u0000${triggerId}`
    const at = this.carriedOver.get(key)
    if (at === undefined) return false
    const rule = this.store.rule(entry.pluginId, triggerId)
    const waiting = this.queue.filter((item) => item.pluginId === entry.pluginId && item.triggerId === triggerId).length
    const live = now - at < TRIGGER_CARRIED_OVER_MS && entry.enabled && rule.enabled && sameOwner(entry, rule.ownerIdentity) && waiting >= triggerQueueLimit(rule)
    if (!live) this.carriedOver.delete(key)
    return live
  }

  /** TODO 1491: why a rule's events wait, and how many were dropped while they did. Nothing when there is nothing to say. */
  private heldView(pluginId: string, triggerId: string, dropped: number): Pick<TriggerRow, 'held' | 'heldDropped'> {
    const scope = scopeOf({ pluginId, triggerId })
    const waiting = this.queue.filter((item) => scopeOf(item) === scope).length
    const held = this.held.get(scope)
    return {
      ...(held === undefined || waiting === 0 ? {} : { held: { reason: held.problem, waiting } }),
      ...(dropped === 0 ? {} : { heldDropped: dropped })
    }
  }

  private viewRule(entry: TriggerSourceEntry, triggerId: string): TriggerRule {
    const rule = this.store.ruleForView(entry.pluginId, triggerId)
    // Fix X: if it is a different extension from when the rule was written, do not show it as enabled or as having permissions (events are not accepted, and the choke point's fingerprint includes the identity too).
    if (!sameOwner(entry, this.store.rule(entry.pluginId, triggerId).ownerIdentity)) return { ...rule, enabled: false, allowedTools: [], proposalTools: [] }
    const allowable = allowableTools(entry)
    const proposable = proposableTools(entry)
    const grants = this.store.grants(entry.pluginId, triggerId)
    const live = grants.filter((grant) => !grant.propose && allowable.get(grant.name) === grant.fingerprint).map((grant) => grant.name)
    const liveProposals = grants.filter((grant) => grant.propose && proposable.get(grant.name) === grant.fingerprint).map((grant) => grant.name)
    return { ...rule, allowedTools: live, proposalTools: liveProposals }
  }

  /**
   * TODO 1227 fix X (security review): the reason the user's confirmation is needed to re-enable a rule. The mark that aios reverted it (`auto_disabled`) if present
   * (it does not disappear even if the real one comes back); if it has not been reverted yet (before the match, etc.) but the extension differs from when it was written and is enabled or has permissions,
   * `plugin-changed`. Otherwise null.
   */
  private pendingOwnerReason(entry: TriggerSourceEntry, triggerId: string): TriggerAutoDisabled | null {
    const stored = this.store.rule(entry.pluginId, triggerId)
    // The mark stays until the user enables it again, even if the owner is the same again (the real one came back).
    if (stored.autoDisabled !== null) return stored.autoDisabled
    if (sameOwner(entry, stored.ownerIdentity)) return null
    return stored.enabled || this.store.grants(entry.pluginId, triggerId).length > 0 ? 'plugin-changed' : null
  }

  /**
   * Write a rule (an edit from the renderer). A trigger that is not in the declaration is refused. The working folder is after the IPC has checked it.
   * TODO 1227: tools allowed in an unattended turn are only **tools without `sideEffect` that the extension itself declares now, and only when the extension is not bundled**
   * (`triggerToolChoices`). If there is even one tool of another extension, one with side effects, or an unknown name, it is refused (the renderer's value is not trusted).
   */
  updateRule(
    pluginId: string,
    triggerId: string,
    input: TriggerRule,
    acknowledged: TriggerAutoDisabled | null = null
  ): TriggerOverview {
    const found = this.declaration(pluginId, triggerId)
    if (found === null) throw reasonError('invalid-value', { field: 'trigger' })
    let rule = input
    const choices = allowableTools(found.entry)
    if (rule.allowedTools.some((name) => !choices.has(name))) {
      log.warn('trigger.rule.tools.rejected', { pluginId, triggerId })
      throw reasonError('invalid-value', { field: 'allowedTools' })
    }
    // TODO 1392 stage 3a: the proposable tools are checked the same way (a bundled extension's declared proposal tool; the renderer's value is not trusted).
    const proposable = proposableTools(found.entry)
    if (rule.proposalTools.some((name) => !proposable.has(name))) {
      log.warn('trigger.rule.proposals.rejected', { pluginId, triggerId })
      throw reasonError('invalid-value', { field: 'proposalTools' })
    }
    // Fix X: permissions are kept as pairs of the name and the fingerprint of the current declaration (the choke point compares at the time of use).
    // A rule of an extension whose identity cannot be read cannot be enabled (even if written, it would revert to disabled at the next startup or event - refusing is better than silently reverting).
    if ((found.entry.identity ?? null) === null && (rule.enabled || rule.allowedTools.length > 0 || rule.proposalTools.length > 0)) {
      log.warn('trigger.rule.owner.unknown', { pluginId, triggerId })
      throw reasonError('invalid-value', { field: 'plugin' })
    }
    // Fix X (security review): first match against the current extension. A rule tied to an extension different from when it was written (it was enabled or had permissions)
    // is re-tied to the current extension only when the user has seen "disabled because the extension changed / was not found" (`acknowledged` equals the current reason)
    // and enables it again. Otherwise (a save from a stale screen, switching the list, etc.) it is forced to disabled with no permissions,
    // and the mark and the previous owner are kept (consent is not silently moved to a different thing).
    this.reconcileOwners()
    const pending = this.pendingOwnerReason(found.entry, triggerId)
    const reenabling = rule.enabled || rule.allowedTools.length > 0 || rule.proposalTools.length > 0
    if (pending !== null && !(reenabling && acknowledged === pending)) {
      if (reenabling) log.warn('trigger.rule.owner.unacknowledged', { pluginId, triggerId, reason: pending })
      rule = { ...rule, enabled: false, allowedTools: [], proposalTools: [] }
      this.store.setRule(pluginId, triggerId, rule, this.now(), {
        ownerIdentity: this.store.rule(pluginId, triggerId).ownerIdentity,
        autoDisabled: pending
      })
    } else {
      // Also keep the identity of the extension at the time of writing (if it becomes a different extension, it reverts to disabled).
      this.store.setRule(pluginId, triggerId, rule, this.now(), { fingerprints: choices, proposalFingerprints: proposable, ownerIdentity: found.entry.identity ?? null })
    }
    // The folder may be another one now: ask at the next look at the queue (TODO 1491).
    this.held.delete(scopeOf({ pluginId, triggerId }))
    log.info('trigger.rule.updated', {
      pluginId,
      triggerId,
      enabled: rule.enabled,
      cap: rule.dailyCap,
      batchMinutes: rule.batchMinutes,
      allowedTools: rule.allowedTools.length,
      proposalTools: rule.proposalTools.length
    })
    this.options.onChanged?.()
    return this.overview()
  }
}

/** `fs.realpathSync.native` (null for a path that is missing or unreadable). */
function defaultRealpath(path: string): string | null {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

/** Whether `child` is the same as or inside `parent` (both are real paths of absolute paths). A folder whose name starts with `..` is not mistaken for outside. */
export function isWithin(child: string, parent: string): boolean {
  if (!isAbsolute(child) || !isAbsolute(parent)) return false
  const rel = relative(parent, child)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
