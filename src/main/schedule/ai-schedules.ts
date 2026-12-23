/**
 * TODO 1497 stage 1 (ARCHITECTURE 6.2.4, 7.6.9): the entry the gateway's `addSchedule` / `listSchedules` call. Independent of electron
 * (tests call it directly). Changing, stopping, deleting and running are not here (stage 2 / the settings screen).
 *
 * Unlike a reminder (`ai-reminders.ts`), a scheduled prompt runs the model unattended again and again, so **nothing is written without a
 * person's approval**: `prepare` checks the request and builds the exact row, `GatewayRequests` shows that row in the approval frame, and
 * `commit` checks it again (the count, the folder and the clock may have moved while it waited) and writes it.
 *
 * The AI cannot choose strict mode, the permission table, the OS sandbox, a Teammate, the model or a run limit: a value sent under such a name
 * is dropped. Strict mode and the OS sandbox follow the conversation that asks, so a job is never looser than it; the rest are literals or defaults. The gateway is not trusted (item 86), so every value is re-validated.
 */
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ThinkingLevel } from '@shared/agent.js'
import {
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_SCHEDULE_NAME,
  MAX_SCHEDULE_PROMPT,
  checkScheduleSpec,
  nextScheduleTime,
  readScheduleSpec,
  runsPerDay,
  type ScheduleSpec,
  type ScheduledJobInput,
  type ScheduledJobOutcome,
  type ScheduledPromptAction,
  type Weekday
} from '@shared/schedule.js'
import type { ApprovalScheduleDetail } from '@shared/thread.js'
import { pathToUri, uriToPath } from '../../common/uri.js'
import { toLocalMinute } from './ai-reminders.js'
import { checkJobInput } from './input.js'

export const AI_SCHEDULE_LIMITS = {
  /** Prompt jobs the AI registered, across all conversations, enabled or not. A row the user saved in the editor is the user's and not counted. */
  total: 10,
  /** The shortest gap between two consecutive runs (minutes). The user can choose a shorter one in the editor (`MIN_SCHEDULE_INTERVAL_MINUTES`). */
  minIntervalMinutes: 60,
  /** Rows returned by `listSchedules`. */
  maxListed: 100
} as const

const DAY_NAMES: readonly string[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** One row as the gate reads it. */
export interface AiScheduleRow {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  readonly spec: ScheduleSpec
  readonly cwd: string | null
  readonly nextRunAt: number | null
  readonly lastRunAt: number | null
  readonly lastOutcome: ScheduledJobOutcome | null
  /** The conversation whose AI registered it, or null for the user's own. */
  readonly aiThreadId: string | null
}

/** What the gate needs from the scheduler. */
export interface AiScheduleBackend {
  /** Null once shutdown has begun. */
  create(input: ScheduledJobInput, threadId: string): { readonly id: string } | null
  /** Every prompt job (the user's and the AI's). */
  list(): readonly AiScheduleRow[]
}

/** What a job gets when the request does not (and mostly cannot) say it. */
export interface AiScheduleDefaults {
  /** The conversation's folder. Null for a scratch conversation (each run then gets its own scratch folder). */
  readonly cwdUri: string | null
  readonly modelId: string | null
  readonly thinking: ThinkingLevel | null
  /** The conversation is in strict mode / inside the OS sandbox: then so is the job. */
  readonly approvalStrict: boolean
  readonly osSandbox: boolean
}

export interface PreparedAiSchedule {
  readonly input: ScheduledJobInput
  /** What the approval frame shows: the same values as `input`. */
  readonly detail: ApprovalScheduleDetail
}

export type AiScheduleResult = { readonly ok: true; readonly [key: string]: unknown } | { readonly error: string }

/** Nothing (or only a blank) is drawn for these: other control characters, format characters, everything Unicode calls ignorable, lone surrogates, the blank Braille cell. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/u
/** An emoji other than the ASCII digits, `#` and `*` (which Unicode also lists as emoji). */
const EMOJI = /(?![0-9#*])\p{Emoji}/u
/** Scripts whose spelling uses the joiners between letters. */
const JOINING =
  /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}]/u

/**
 * Whether the text has a character a person cannot see in the approval frame, or one that reorders what they see. The frame is the only brake on
 * a planted instruction (hidden characters can spell out a whole one), so such text is refused rather than shown. Newline and tab are fine here.
 *
 * Allowed only where it is needed: one U+FE0E / U+FE0F right after an emoji (or in a keycap), a zero-width joiner between two emoji, and a joiner
 * or non-joiner between two letters of a script that spells with them. The ideographic variation selectors (U+E0100..E01EF) are refused even
 * after a Han character: each one can carry a byte.
 */
export function hasHiddenText(text: string): boolean {
  if (!UNSEEN.test(text)) return false
  const chars = [...text]
  return chars.some((char, i) => {
    if (!UNSEEN.test(char) || char === '\n' || char === '\t') return false
    const before = chars[i - 1] ?? ''
    const after = chars[i + 1] ?? ''
    if (char === '\ufe0e' || char === '\ufe0f') return !(EMOJI.test(before) || (/[0-9#*]/.test(before) && after === '\u20e3'))
    if (char === '\u200d' && (EMOJI.test(before) || before === '\ufe0f') && EMOJI.test(after)) return false
    if (char === '\u200c' || char === '\u200d') return !(JOINING.test(before) && JOINING.test(after))
    return true
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `{ kind, times?, days?, minutes?, expression? }` with weekday names -> the job's spec. A string is the reason it cannot be read. */
function readSpec(value: unknown): ScheduleSpec | string {
  if (!isRecord(value)) return 'schedule is required.'
  const kind = value['kind']
  if (kind !== 'daily' && kind !== 'days' && kind !== 'interval' && kind !== 'cron') {
    return 'schedule.kind must be daily, days, interval or cron.'
  }
  let days: Weekday[] | undefined
  if (kind === 'days') {
    const names = value['days']
    if (!Array.isArray(names) || names.length === 0) return 'schedule.days must list at least one of sun, mon, tue, wed, thu, fri, sat.'
    days = []
    for (const name of names) {
      const at = typeof name === 'string' ? DAY_NAMES.indexOf(name) : -1
      if (at === -1) return 'schedule.days must list only sun, mon, tue, wed, thu, fri, sat.'
      days.push(at as Weekday)
    }
  }
  const spec = readScheduleSpec({ ...value, ...(days === undefined ? {} : { days }) })
  return spec ?? 'schedule could not be read: daily and days need times ("HH:MM"), interval needs minutes, cron needs expression.'
}

/** Why this spec is refused, or null. The floor is the actual gap between runs, for every kind. */
function specError(spec: ScheduleSpec, now: number): string | null {
  switch (checkScheduleSpec(spec, now, AI_SCHEDULE_LIMITS.minIntervalMinutes)) {
    case null:
      return null
    case 'schedule-too-frequent':
      return `the runs are too close together: at least ${AI_SCHEDULE_LIMITS.minIntervalMinutes} minutes between two runs (every pair of times, also across midnight). The user can choose a shorter interval in the scheduled-runs editor.`
    case 'schedule-interval-invalid':
      return `schedule.minutes must be a whole number from ${AI_SCHEDULE_LIMITS.minIntervalMinutes} to ${MAX_SCHEDULE_INTERVAL_MINUTES}.`
    case 'schedule-cron-invalid':
      return 'schedule.expression is not a valid 5-field cron expression (minute hour day month weekday) with a matching time.'
    default:
      return 'schedule could not be read (times are 24-hour "HH:MM").'
  }
}

function specView(spec: ScheduleSpec): Record<string, unknown> {
  return spec.kind === 'days' ? { ...spec, days: spec.days.map((day) => DAY_NAMES[day]) } : { ...spec }
}

export class AiScheduleGate {
  constructor(
    private readonly backend: AiScheduleBackend,
    /** `FsAccess.assertAllowed(uri, true)`: throws when the folder is excluded or not a folder. */
    private readonly assertAllowed: (uri: string) => void,
    private readonly now: () => number = Date.now
  ) {}

  /** `args`: `{ name, prompt, schedule, cwd? }`. Nothing is written. */
  prepare(args: unknown, defaults: AiScheduleDefaults): PreparedAiSchedule | { readonly error: string } {
    const record = isRecord(args) ? args : {}
    const name = typeof record['name'] === 'string' ? record['name'].trim() : ''
    if (name === '') return { error: 'name is required (a short title of the job).' }
    if (name.length > MAX_SCHEDULE_NAME) return { error: `name is too long (at most ${MAX_SCHEDULE_NAME} characters).` }
    if (/[\n\t]/.test(name) || hasHiddenText(name)) return { error: 'name must be a single line without invisible characters.' }
    // Kept exactly as it will be shown, stored and sent (only the line ends are made uniform).
    const prompt = typeof record['prompt'] === 'string' ? record['prompt'].replace(/\r\n?/g, '\n') : ''
    if (prompt.trim() === '') return { error: 'prompt is required (what each run should do; it does not see this conversation).' }
    if (prompt.length > MAX_SCHEDULE_PROMPT) return { error: `prompt is too long (at most ${MAX_SCHEDULE_PROMPT} characters).` }
    if (hasHiddenText(prompt)) {
      return { error: 'prompt contains invisible or direction-changing characters. The user must be able to read all of it: remove them.' }
    }
    const spec = readSpec(record['schedule'])
    if (typeof spec === 'string') return { error: spec }
    const folder = this.folderOf(record['cwd'], defaults.cwdUri)
    if ('error' in folder) return folder
    const action: ScheduledPromptAction = {
      kind: 'prompt',
      prompt,
      cwdUri: folder.cwdUri,
      modelId: defaults.modelId,
      thinking: defaults.thinking,
      // From the conversation, never from an argument. The OS sandbox OFF is the default of 1496 (the key is omitted).
      approvalStrict: defaults.approvalStrict,
      ...(defaults.osSandbox ? { osSandbox: true } : {})
    }
    const input: ScheduledJobInput = { name, enabled: true, spec, maxRuns: null, action }
    const refused = this.check(input)
    if (refused !== null) return { error: refused }
    return {
      input,
      detail: {
        name,
        prompt,
        spec,
        cwdUri: action.cwdUri,
        modelId: action.modelId,
        thinking: action.thinking,
        approvalStrict: action.approvalStrict,
        osSandbox: action.osSandbox === true
      }
    }
  }

  /** Writes a prepared job after the person allowed it. Everything is checked again. */
  commit(threadId: string, prepared: PreparedAiSchedule): AiScheduleResult {
    const refused = this.check(prepared.input)
    if (refused !== null) return { error: `${refused} The job was NOT registered.` }
    const job = this.backend.create(prepared.input, threadId)
    if (job === null) return { error: 'aios is shutting down' }
    const next = nextScheduleTime(prepared.input.spec, this.now())
    return {
      ok: true,
      id: job.id,
      name: prepared.input.name,
      schedule: specView(prepared.input.spec),
      nextRunLocal: next === null ? null : toLocalMinute(next)
    }
  }

  /** The prompt jobs. **No prompt text** is returned (another job's instructions are not this conversation's business). */
  list(threadId: string): AiScheduleResult {
    const now = this.now()
    const rows = this.backend.list()
    return {
      ok: true,
      schedules: rows.slice(0, AI_SCHEDULE_LIMITS.maxListed).map((row) => ({
        id: row.id,
        name: row.name,
        enabled: row.enabled,
        schedule: specView(row.spec),
        runsPerDay: runsPerDay(row.spec, now),
        folder: row.cwd,
        nextRunLocal: row.nextRunAt === null ? null : toLocalMinute(row.nextRunAt),
        lastRunLocal: row.lastRunAt === null ? null : toLocalMinute(row.lastRunAt),
        lastOutcome: row.lastOutcome,
        registeredByAi: row.aiThreadId !== null,
        registeredHere: row.aiThreadId === threadId
      })),
      ...(rows.length > AI_SCHEDULE_LIMITS.maxListed ? { truncated: true, total: rows.length } : {})
    }
  }

  private folderOf(value: unknown, fallback: string | null): { readonly cwdUri: string | null } | { readonly error: string } {
    const given = value === undefined || value === null ? fallback : value
    if (given === null) return { cwdUri: null }
    if (typeof given !== 'string' || given.trim() === '' || given.length > 4096) return { error: 'cwd must be the absolute path of a folder.' }
    let path = given.trim()
    try {
      if (path.startsWith('file://')) path = uriToPath(path)
    } catch {
      return { error: 'cwd must be the absolute path of a folder.' }
    }
    if (path === '~') path = homedir()
    else if (path.startsWith('~/')) path = join(homedir(), path.slice(2))
    if (!isAbsolute(path)) return { error: 'cwd must be an absolute path (or start with ~/).' }
    path = resolve(path)
    // On the final path (a `file://` value was percent-decoded above), and on the conversation's own folder too: this is what the frame shows.
    if (/[\n\t]/.test(path) || hasHiddenText(path)) {
      return { error: 'the path of the working folder contains invisible characters or line breaks, so the user could not check it. Pass another cwd.' }
    }
    return { cwdUri: pathToUri(path) }
  }

  /** The checks made both before asking and after the answer. */
  private check(input: ScheduledJobInput): string | null {
    const now = this.now()
    const tooOften = specError(input.spec, now)
    if (tooOften !== null) return tooOften
    const registered = this.backend.list().filter((row) => row.aiThreadId !== null).length
    if (registered >= AI_SCHEDULE_LIMITS.total) {
      return `there are already ${registered} scheduled jobs registered by the AI (limit ${AI_SCHEDULE_LIMITS.total}). Ask the user to delete some in the scheduled-runs list.`
    }
    try {
      // The same check as the settings screen's save. The folder goes through the one gate (`assertAllowed`) before anything touches it.
      checkJobInput(
        input,
        (uri) => {
          this.assertAllowed(uri)
          if (!statSync(uriToPath(uri)).isDirectory()) throw new Error('not a folder')
        },
        now
      )
    } catch {
      return input.action.kind === 'prompt' && input.action.cwdUri !== null
        ? 'the working folder does not exist or is not allowed. Pass another cwd.'
        : 'the job was rejected as invalid.'
    }
    return null
  }
}
