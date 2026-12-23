/**
 * TODO 1497 stage 1 (ARCHITECTURE 7.6.9): the gateway's `addSchedule` / `listSchedules`, from the gateway's request to the row in the DB.
 *
 *  - Nothing is written until a person allows it: asked every time (full delegation, strict mode and allow-everything included), with the
 *    whole job in the frame and no "always allow"; a denial leaves nothing
 *  - Unattended turns are refused without asking (the table of every kind is in `gateway-unattended-turns.test.ts`)
 *  - Runs closer than 1 hour (interval, several times, across midnight, cron) and the 11th job are refused with a reason
 *  - The approved job is checked again before it is written; the AI cannot choose strict mode, the OS sandbox, a Teammate or the model;
 *    strict mode and the OS sandbox follow the conversation (a job is never looser than it)
 *  - The row carries the AI's mark, which a save with other contents drops (the on / off switch does not); the reminder sweep does not touch it
 *
 * Uses neither the model nor Electron (real in-memory DB, `JobScheduler`, `ApprovalBroker` and `GatewayRequests`).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { pathToUri } from '../src/common/uri.js'
import { ApprovalBroker } from '../src/main/approval/broker.js'
import { AI_SCHEDULE_LIMITS, AiScheduleGate } from '../src/main/schedule/ai-schedules.js'
import { checkJobInput } from '../src/main/schedule/input.js'
import { JobScheduler, type JobRunner } from '../src/main/schedule/scheduler.js'
import { ScheduledJobStore } from '../src/main/schedule/store.js'
import { GatewayRequests, SCHEDULE_STRICTER_MESSAGE, SCHEDULE_UNATTENDED_MESSAGE, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import { MAX_SCHEDULE_PROMPT, checkScheduleSpec, type ScheduleSpec, type ScheduledJobInput, type ScheduledPromptAction } from '../src/shared/schedule.js'
import { DEFAULT_APPROVAL_POLICY, GATEWAY_TOOL_PREFIX, asksEveryTime, type ApprovalItem, type ApprovalPolicy, type Thread } from '../src/shared/thread.js'

/** 2026-10-05 (Mon) 10:00 local. */
const T0 = new Date(2026, 9, 5, 10, 0, 0, 0).getTime()
const DAY = 86_400_000
const DELEGATED: ApprovalPolicy = { ...DEFAULT_APPROVAL_POLICY, autoAllowAll: true, fullDelegation: true }
const DAILY = { kind: 'daily', times: ['09:00'] }

/**
 * Every field a scheduled prompt can have, none at its default. `Required` makes the type check fail here when a field is added, so that whoever adds
 * one gives it a value and the tests below show whether the row keeps and compares it. (The permission table of a job is not in the row: `role_grants`.)
 */
const FULL_ACTION: Required<ScheduledPromptAction> = {
  kind: 'prompt',
  prompt: 'Read the mail\n\t- and sum it up\n',
  cwdUri: pathToUri('/tmp/aios full/\u4f5c\u696d'),
  modelId: 'model-a',
  thinking: 'high',
  approvalStrict: true,
  roleId: 'role-1',
  osSandbox: true
}
const FULL_JOB: Required<ScheduledJobInput> = {
  name: 'Full',
  enabled: true,
  spec: { kind: 'days', days: [1, 5], times: ['09:00', '18:00'] },
  action: FULL_ACTION,
  maxRuns: 5
}
/** Another value for every field of the action (but `kind`, which an update cannot change). */
const OTHER_ACTION: Required<Omit<ScheduledPromptAction, 'kind'>> = {
  prompt: 'Something else',
  cwdUri: null,
  modelId: null,
  thinking: null,
  approvalStrict: false,
  roleId: 'role-2',
  osSandbox: false
}

let dir: string
let db: Db
let scheduler: JobScheduler
let broker: ApprovalBroker
let requests: GatewayRequests
let pending: readonly ApprovalItem[]
let events: { kind: string; payload: Record<string, unknown> }[]
let unattended: boolean
let strict: boolean
let sandboxed: boolean
let folderUri: string | null
let excluded: string | null
let clock: number

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

function build(policy: ApprovalPolicy = DEFAULT_APPROVAL_POLICY): void {
  broker = new ApprovalBroker({ onChanged: (items) => (pending = items), onDecided: () => undefined }, policy)
  const gate = new AiScheduleGate(
    { create: (input, threadId) => scheduler.createAiPrompt(input, threadId), list: () => scheduler.promptRows() },
    (uri) => {
      if (excluded !== null && uri === pathToUri(excluded)) throw new Error('excluded')
    },
    () => clock
  )
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: (id) => id.replace('s', 't'),
    getThread: (id) =>
      ({ id, title: 'T', backend: 'x', cwdUri: pathToUri(dir), worktreeUri: null, approvalStrict: strict }) as unknown as Thread,
    getAdapter: () => undefined,
    getLive: () => undefined,
    subtaskOfToolUse: () => null,
    record: (_threadId, event) => void events.push(event as never),
    emitThread: () => undefined,
    requestApproval: (input) => broker.request(input),
    aiSchedules: () => gate,
    aiScheduleDefaults: (thread) => ({
      cwdUri: folderUri ?? thread.cwdUri,
      modelId: 'model-a',
      thinking: 'high',
      approvalStrict: thread.approvalStrict,
      osSandbox: sandboxed
    }),
    isUnattendedTurn: () => unattended
  }
  requests = new GatewayRequests(host as GatewayRequestHost)
}

const add = (payload: Record<string, unknown>, sessionId = 's1'): Promise<unknown> =>
  requests.handle({ sessionId, kind: 'addSchedule', payload: payload as never })
const rows = (): { action: string; kind: string; name: string }[] =>
  db.prepare('SELECT kind, name, action FROM scheduled_jobs').all() as never

/** Sends the request and answers the one frame it raises. */
async function addAnd(answer: 'allow' | 'allow-always' | 'deny', payload: Record<string, unknown> = { name: 'Mail', prompt: 'Read the mail', schedule: DAILY }): Promise<unknown> {
  const result = add(payload)
  await settle()
  expect(pending).toHaveLength(1)
  broker.decide(pending[0]!.id, { kind: answer })
  return result
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'aios-sched-')))
  db = new Database(':memory:')
  runMigrations(db)
  clock = T0
  pending = []
  events = []
  unattended = false
  strict = false
  sandboxed = false
  folderUri = null
  excluded = null
  const runner: JobRunner = {
    run: async () => 'thread',
    resume: async () => undefined,
    sendLater: async () => undefined,
    isThreadInterrupted: () => false,
    isThreadBusy: () => false,
    hasRoom: () => true
  }
  scheduler = new JobScheduler(new ScheduledJobStore(db), runner, { autoRun: true, now: () => clock, schedule: () => () => undefined })
  build()
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('addSchedule: asked every time', () => {
  it.each([
    ['the default policy', DEFAULT_APPROVAL_POLICY, false],
    ['full delegation', DELEGATED, false],
    ['strict mode', DEFAULT_APPROVAL_POLICY, true]
  ])('under %s it waits for a person, and nothing is written meanwhile', async (_label, policy, isStrict) => {
    strict = isStrict
    build(policy)
    const result = add({ name: 'Mail', prompt: 'Read the mail', schedule: DAILY })
    await settle()
    expect(pending).toHaveLength(1)
    const item = pending[0]!
    expect(item.reason?.kind).toBe('schedule-add')
    expect(asksEveryTime(item)).toBe(true)
    expect(item.roleGrant).toBeUndefined()
    expect(item.threadGrant).toBeUndefined()
    expect(rows()).toEqual([])
    broker.decide(item.id, { kind: 'allow' })
    expect(await result).toMatchObject({ ok: true, name: 'Mail', nextRunLocal: '2026-10-06T09:00' })
    expect(scheduler.overview().jobs).toMatchObject([{ name: 'Mail', enabled: true, byAi: true }])
  })

  it('the frame has the whole prompt (the longest one too), the folder, the model and the OS sandbox', async () => {
    const prompt = `${'a line of the prompt\n'.repeat(950)}the end`
    expect(prompt.length).toBeLessThanOrEqual(MAX_SCHEDULE_PROMPT)
    const result = add({ name: 'Long', prompt, schedule: { kind: 'days', days: ['fri', 'mon'], times: ['18:00', '9:00'] } })
    await settle()
    expect(pending[0]!.reason).toEqual({
      kind: 'schedule-add',
      job: {
        name: 'Long',
        prompt,
        spec: { kind: 'days', days: [1, 5], times: ['09:00', '18:00'] },
        cwdUri: pathToUri(dir),
        modelId: 'model-a',
        thinking: 'high',
        approvalStrict: false,
        osSandbox: false
      }
    })
    broker.decide(pending[0]!.id, { kind: 'allow' })
    await result
    // What was written is what was shown.
    expect(JSON.parse(rows()[0]!.action)).toEqual({
      kind: 'prompt',
      prompt,
      cwd: dir,
      modelId: 'model-a',
      thinking: 'high',
      approvalStrict: false,
      origin: { kind: 'ai', threadId: 't1' }
    })
  })

  it('a denial leaves nothing, and "always allow" makes no rule: the next one asks again', async () => {
    expect(await addAnd('deny')).toHaveProperty('error')
    expect(rows()).toEqual([])
    expect(await addAnd('allow-always')).toMatchObject({ ok: true })
    const again = add({ name: 'Second', prompt: 'p', schedule: DAILY })
    await settle()
    expect(pending).toHaveLength(1)
    broker.decide(pending[0]!.id, { kind: 'deny' })
    await again
    expect(rows().map((row) => row.name)).toEqual(['Mail'])
  })

  it('the approve stage does not ask a second time, and its tool_use mark goes to this frame', async () => {
    strict = true
    const payload = { name: 'Mail', prompt: 'p', schedule: DAILY }
    const approved = await requests.handle({
      sessionId: 's1',
      kind: 'approve',
      payload: { toolName: `${GATEWAY_TOOL_PREFIX}addSchedule`, input: payload, toolUseId: 'tu-1' }
    })
    expect(approved).toEqual({ allowed: true, message: '' })
    expect(pending).toEqual([])
    await addAnd('allow', payload)
    expect(events.map((event) => event.payload['toolUseId'])).toEqual(['tu-1', 'tu-1'])
  })

  it('an unattended turn is refused without asking; listing still works', async () => {
    unattended = true
    expect(await add({ name: 'Mail', prompt: 'p', schedule: DAILY })).toEqual({ error: SCHEDULE_UNATTENDED_MESSAGE })
    expect(pending).toEqual([])
    expect(rows()).toEqual([])
    expect(await requests.handle({ sessionId: 's1', kind: 'listSchedules', payload: {} })).toEqual({ ok: true, schedules: [] })
  })

  it.each([
    [true, false],
    [false, true],
    [true, true]
  ])('a job is not looser than the conversation: strict %s, OS sandbox %s, whatever the arguments say', async (isStrict, inSandbox) => {
    strict = isStrict
    sandboxed = inSandbox
    const result = add({ name: 'Mail', prompt: 'p', schedule: DAILY, approvalStrict: false, osSandbox: false })
    await settle()
    expect(pending[0]!.reason).toMatchObject({ job: { approvalStrict: isStrict, osSandbox: inSandbox } })
    broker.decide(pending[0]!.id, { kind: 'allow' })
    await result
    const { action } = scheduler.overview().jobs[0]!
    expect(action).toMatchObject({ approvalStrict: isStrict })
    expect(action.kind === 'prompt' && action.osSandbox === true).toBe(inSandbox)
  })

  it('arguments the tool does not have are dropped, not applied', async () => {
    await addAnd('allow', {
      name: 'Mail',
      prompt: 'p',
      schedule: DAILY,
      approvalStrict: true,
      osSandbox: true,
      roleId: 'r1',
      modelId: 'model-z',
      model: 'model-z',
      enabled: false,
      maxRuns: 3,
      action: { kind: 'plugin', pluginId: 'x', taskId: 'y' }
    })
    const job = scheduler.overview().jobs[0]!
    expect(job).toMatchObject({ enabled: true, maxRuns: null, action: { kind: 'prompt', prompt: 'p', approvalStrict: false, modelId: 'model-a' } })
    expect(job.action).not.toHaveProperty('osSandbox')
    expect(job.action).not.toHaveProperty('roleId')
  })
})

describe('addSchedule: refused before asking', () => {
  const refused = async (payload: Record<string, unknown>, text: RegExp): Promise<void> => {
    expect(await add({ name: 'x', prompt: 'p', schedule: DAILY, ...payload })).toEqual({ error: expect.stringMatching(text) })
    expect(pending).toEqual([])
    expect(rows()).toEqual([])
  }

  it.each([
    [{ kind: 'interval', minutes: 59 }],
    [{ kind: 'daily', times: ['09:00', '09:59'] }],
    [{ kind: 'daily', times: ['00:15', '23:30'] }],
    [{ kind: 'days', days: ['sun', 'mon'], times: ['00:15', '23:30'] }],
    [{ kind: 'cron', expression: '*/30 * * * *' }],
    [{ kind: 'cron', expression: '0,59 9 * * *' }],
    // The day is outside the 8-day look-ahead of the check.
    [{ kind: 'cron', expression: '0,30 9 1 1 *' }]
  ])('runs closer than an hour: %j', async (schedule) => refused({ schedule }, /at least 60 minutes/))

  it.each([
    [{ kind: 'interval', minutes: 60 }],
    [{ kind: 'daily', times: ['09:00', '10:00'] }],
    [{ kind: 'days', days: ['mon'], times: ['00:15', '23:30'] }],
    [{ kind: 'cron', expression: '30 * * * *' }],
    [{ kind: 'cron', expression: '0 9 1 1 *' }]
  ])('an hour or more apart is asked: %j', async (schedule) => {
    expect(await addAnd('allow', { name: 'x', prompt: 'p', schedule })).toMatchObject({ ok: true })
  })

  it.each([
    [{ kind: 'once', at: '2026-10-06T09:00' }],
    [{ kind: 'weekdays', time: '09:00' }],
    [{ kind: 'daily' }],
    [{ kind: 'daily', times: [] }],
    [{ kind: 'daily', times: ['25:00'] }],
    [{ kind: 'days', times: ['09:00'] }],
    [{ kind: 'days', days: [1], times: ['09:00'] }],
    [{ kind: 'interval', minutes: 20_000 }],
    [{ kind: 'cron', expression: 'nope' }],
    ['every day']
  ])('a schedule that cannot be read: %j', async (schedule) => refused({ schedule }, /schedule/))

  it('an empty or too long name or prompt, and text a person could not see in the frame', async () => {
    await refused({ name: ' ' }, /name is required/)
    await refused({ name: 'a\nb' }, /single line/)
    await refused({ name: 'x'.repeat(201) }, /too long/)
    await refused({ prompt: ' \n' }, /prompt is required/)
    await refused({ prompt: 'x'.repeat(MAX_SCHEDULE_PROMPT + 1) }, /too long/)
    const hiddenOnes = ['\u200b', '\u202e', '\u{e0041}', '\u0007', '\u2066', '\ufeff', '\ufe0f\ufe0e', '\u200d\u200c', '\u034f', '\u2800', '\u3164', '\u180b', '\ufe00', '\ud800']
    for (const hidden of hiddenOnes) {
      await refused({ prompt: `read the mail${hidden}` }, /invisible/)
      await refused({ name: `a${hidden}b` }, /invisible/)
    }
  })

  it('hidden characters put between visible ones, one at a time, are refused too', async () => {
    for (const hidden of ['\ufe0f', '\ufe01', '\u{e0100}', '\u{e01ef}', '\u034f', '\u200d', '\u200c']) {
      await refused({ prompt: [...'read the mail'].join(hidden) }, /invisible/)
      await refused({ prompt: [...'\u6bce\u671d\u8aad\u3080'].join(hidden) }, /invisible/)
    }
    await refused({ prompt: 'x' + '\u034f'.repeat(50) }, /invisible/)
    // An emoji takes one selector, not a second one, and not the ones that are not for emoji.
    await refused({ prompt: '\u2764\ufe0f\ufe0f' }, /invisible/)
    await refused({ prompt: '\u2764\u{e0100}' }, /invisible/)
    await refused({ prompt: '1\ufe0f' }, /invisible/)
  })

  it('emoji sequences, tabs and Japanese text are ordinary text', async () => {
    // Heart on fire, a woman technologist with a skin tone, a rainbow flag, a keycap, a Persian and a Hindi word with a joiner.
    const prompt = '\u2764\ufe0f\u200d\ud83d\udd25 \u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u{1f3f3}\ufe0f\u200d\u{1f308} 1\ufe0f\u20e3 \u0645\u06cc\u200c\u0631\u0648\u0645 \u0915\u094d\u200d\u0937 \u6bce\u671d\u3001\u30e1\u30fc\u30eb\u3092\u8aad\u3080\n\t- a'
    expect(await addAnd('allow', { name: '\u6717\u8aad', prompt, schedule: DAILY })).toMatchObject({ ok: true })
    expect(JSON.parse(rows()[0]!.action)).toMatchObject({ prompt })
  })

  it('a folder that is excluded, missing, a file or relative', async () => {
    writeFileSync(join(dir, 'file.txt'), 'x')
    mkdirSync(join(dir, 'secret'))
    excluded = join(dir, 'secret')
    for (const cwd of [excluded, join(dir, 'gone'), join(dir, 'file.txt'), pathToUri(excluded)]) await refused({ cwd }, /working folder/)
    await refused({ cwd: 'relative/path' }, /absolute/)
  })

  it('a folder whose decoded path has something the frame would not show: given as a URI, as a path, or the conversation\'s own', async () => {
    for (const hidden of ['\u200b', '\n', '\t', '\u202e']) {
      const folder = join(dir, `a${hidden}b`)
      mkdirSync(folder)
      expect(pathToUri(folder)).toContain('%')
      await refused({ cwd: pathToUri(folder) }, /invisible/)
      await refused({ cwd: folder }, /invisible/)
      folderUri = pathToUri(folder)
      await refused({}, /invisible/)
      folderUri = null
    }
  })

  it('a folder given as a path is used', async () => {
    mkdirSync(join(dir, 'sub'))
    await addAnd('allow', { name: 'x', prompt: 'p', schedule: DAILY, cwd: join(dir, 'x', '..', 'sub') })
    expect(JSON.parse(rows()[0]!.action)).toMatchObject({ cwd: join(dir, 'sub') })
  })
})

describe('addSchedule: the limit, and the check after the answer', () => {
  const fill = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i += 1) await addAnd('allow', { name: `job ${i}`, prompt: 'p', schedule: DAILY })
  }

  it('the 11th is refused with a reason, across conversations; switching one off and on does not free a place, saving other contents does (it is then the user\'s)', async () => {
    await fill(AI_SCHEDULE_LIMITS.total)
    expect(await add({ name: 'one more', prompt: 'p', schedule: DAILY }, 's2')).toEqual({ error: expect.stringContaining('limit 10') })
    expect(pending).toEqual([])
    const { id, name, enabled, spec, action, maxRuns } = scheduler.overview().jobs[0]!
    // What the list's switch sends: the whole row with only `enabled` changed.
    for (const on of [!enabled, enabled]) {
      scheduler.update(id, { name, enabled: on, spec, action, maxRuns })
      expect(scheduler.overview().jobs[0]).toMatchObject({ enabled: on, byAi: true })
      expect(await add({ name: 'one more', prompt: 'p', schedule: DAILY })).toEqual({ error: expect.stringContaining('limit 10') })
    }
    if (action.kind !== 'prompt') throw new Error('expected a prompt job')
    scheduler.update(id, { name, enabled, spec, action: { ...action, prompt: 'mine now' }, maxRuns })
    expect(scheduler.overview().jobs[0]!.byAi).toBeUndefined()
    expect(await addAnd('allow', { name: 'one more', prompt: 'p', schedule: DAILY })).toMatchObject({ ok: true })
  })

  it.each([
    ['name', { name: 'renamed' }],
    ['schedule', { spec: { kind: 'daily', times: ['10:00'] } }],
    ['run limit', { maxRuns: 3 }]
  ] as const)('a save that changes the %s drops the mark', async (_label, patch) => {
    await addAnd('allow')
    const { id, name, enabled, spec, action, maxRuns } = scheduler.overview().jobs[0]!
    scheduler.update(id, { name, enabled, spec, action, maxRuns, ...patch })
    expect(scheduler.overview().jobs[0]!.byAi).toBeUndefined()
  })

  /** What the list's switch and the editor's save do: the row as the renderer got it, through the IPC's check. */
  const saveOver = (id: string, patch: Partial<ScheduledJobInput>): void => {
    const { name, enabled, spec, action, maxRuns } = scheduler.overview().jobs.find((job) => job.id === id)!
    const sent = structuredClone({ name, enabled, spec, action, maxRuns, ...patch })
    scheduler.update(id, checkJobInput(sent, () => undefined, clock))
  }

  it('a job with every field set keeps the mark and its place when it is switched off and on', async () => {
    const { id } = scheduler.createAiPrompt(FULL_JOB, 't1')!
    // The row and the overview keep every field (one that got lost would also make the switch look like an edit, or drop it silently).
    expect(scheduler.overview().jobs[0]).toMatchObject({ ...FULL_JOB, byAi: true })
    expect(scheduler.overview().jobs[0]!.action).toEqual(FULL_ACTION)
    await fill(AI_SCHEDULE_LIMITS.total - 1)
    for (const enabled of [false, true]) {
      saveOver(id, { enabled })
      const job = scheduler.overview().jobs.find((row) => row.id === id)
      expect(job).toMatchObject({ ...FULL_JOB, enabled, byAi: true })
      expect(job?.action).toEqual(FULL_ACTION)
      expect(await add({ name: 'one more', prompt: 'p', schedule: DAILY })).toEqual({ error: expect.stringContaining('limit 10') })
    }
  })

  it.each(Object.entries(OTHER_ACTION))('a save that changes the action\'s %s drops the mark', (field, value) => {
    const { id } = scheduler.createAiPrompt(FULL_JOB, 't1')!
    saveOver(id, { action: { ...FULL_ACTION, [field]: value } })
    expect(scheduler.overview().jobs[0]!.byAi).toBeUndefined()
  })

  it.each([['strict mode'], ['the OS sandbox']])('%s turned on in the conversation while it waited: nothing is written; loosening it writes what was shown', async (what) => {
    const set = (on: boolean): void => {
      if (what === 'strict mode') strict = on
      else sandboxed = on
    }
    const result = add({ name: 'x', prompt: 'p', schedule: DAILY })
    await settle()
    set(true)
    broker.decide(pending[0]!.id, { kind: 'allow' })
    expect(await result).toEqual({ error: SCHEDULE_STRICTER_MESSAGE })
    expect(rows()).toEqual([])
    const again = add({ name: 'x', prompt: 'p', schedule: DAILY })
    await settle()
    set(false)
    broker.decide(pending[0]!.id, { kind: 'allow' })
    expect(await again).toMatchObject({ ok: true })
    expect(JSON.parse(rows()[0]!.action)).toMatchObject(what === 'strict mode' ? { approvalStrict: true } : { osSandbox: true })
  })

  it('two frames for the last place: the second approval is refused, not written', async () => {
    await fill(AI_SCHEDULE_LIMITS.total - 1)
    const a = add({ name: 'a', prompt: 'p', schedule: DAILY })
    const b = add({ name: 'b', prompt: 'p', schedule: DAILY }, 's2')
    await settle()
    expect(pending).toHaveLength(2)
    for (const item of [...pending]) broker.decide(item.id, { kind: 'allow' })
    expect(await a).toMatchObject({ ok: true })
    expect(await b).toEqual({ error: expect.stringContaining('NOT registered') })
    expect(rows()).toHaveLength(AI_SCHEDULE_LIMITS.total)
  })

  it('a folder that went away while it waited is refused after the answer', async () => {
    mkdirSync(join(dir, 'sub'))
    const result = add({ name: 'x', prompt: 'p', schedule: DAILY, cwd: join(dir, 'sub') })
    await settle()
    rmSync(join(dir, 'sub'), { recursive: true })
    broker.decide(pending[0]!.id, { kind: 'allow' })
    expect(await result).toEqual({ error: expect.stringContaining('NOT registered') })
    expect(rows()).toEqual([])
  })

  it('nothing is written once the scheduler stopped', async () => {
    const result = add({ name: 'x', prompt: 'p', schedule: DAILY })
    await settle()
    await scheduler.stop()
    broker.decide(pending[0]!.id, { kind: 'allow' })
    expect(await result).toHaveProperty('error')
    expect(rows()).toEqual([])
  })
})

describe('listSchedules and the row afterwards', () => {
  it('lists prompt jobs without their prompts, marks the ones of the AI and of this conversation, and leaves reminders out', async () => {
    scheduler.create({
      name: 'Mine',
      enabled: false,
      spec: { kind: 'interval', minutes: 5 },
      action: { kind: 'prompt', prompt: 'SECRET-PROMPT', cwdUri: null, modelId: null, thinking: null, approvalStrict: false }
    })
    scheduler.create({ name: 'Tea', enabled: true, spec: { kind: 'daily', times: ['15:00'] }, action: { kind: 'reminder', body: '' } })
    await addAnd('allow', { name: 'Mail', prompt: 'SECRET-PROMPT', schedule: { kind: 'days', days: ['mon'], times: ['09:00'] } })
    const listed = await requests.handle({ sessionId: 's2', kind: 'listSchedules', payload: {} })
    expect(JSON.stringify(listed)).not.toContain('SECRET-PROMPT')
    expect(listed).toMatchObject({
      ok: true,
      schedules: [
        { name: 'Mine', enabled: false, nextRunLocal: null, folder: null, registeredByAi: false, registeredHere: false },
        { name: 'Mail', enabled: true, schedule: { days: ['mon'] }, folder: dir, registeredByAi: true, registeredHere: false }
      ]
    })
    expect(await requests.handle({ sessionId: 's1', kind: 'listSchedules', payload: {} })).toMatchObject({
      schedules: [{}, { registeredHere: true }]
    })
  })

  it('the clean-up of fired AI reminders does not remove a disabled AI job', async () => {
    await addAnd('allow')
    db.prepare('UPDATE scheduled_jobs SET enabled = 0').run()
    clock += 3 * DAY
    scheduler.tick()
    expect(rows()).toHaveLength(1)
  })
})

describe('checkScheduleSpec with a raised minimum', () => {
  it('the default minimum is unchanged', () => {
    const spec: ScheduleSpec = { kind: 'cron', expression: '0,30 9 * * *' }
    expect(checkScheduleSpec(spec, T0)).toBeNull()
    expect(checkScheduleSpec(spec, T0, 60)).toBe('schedule-too-frequent')
  })
})
