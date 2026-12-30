/**
 * Write proposals (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1): the service that freezes an unattended conversation's write and runs it only on a person's approval.
 * Uses neither the model, Electron nor the network: the extension is a fake, the DB is in memory with the real migrations.
 *
 * The "after a failure" table of 6.2.6.1 (section 6) is tested row by row: expired, declined, run failed (retry), answer lost, double approval, app quit while running,
 * conversation deleted, extension updated / rule disabled.
 */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { ProposalStore } from '../src/main/proposal/store.js'
import { ProposalService, type ProposalDeps, type ProposalTimelineNote } from '../src/main/proposal/service.js'
import type { ProposalCallResult, ResolvedPluginTool } from '../src/main/plugin/tools.js'
import { hashTriggerKey } from '../src/main/trigger/store.js'
import { PROPOSAL_TTL_MS, checkProposalDecideInput, sanitizeDisplay } from '../src/shared/proposal.js'

const FP = 'a'.repeat(64)
const THREAD = 'thread-1'
const KEY = 'gmail-thread-abc'

function makeTool(overrides: Partial<ResolvedPluginTool> = {}, irreversible = false): ResolvedPluginTool {
  return {
    pluginId: 'aios.gmail',
    exposedName: 'aios_gmail__createReplyDraft',
    declaration: {
      name: 'createReplyDraft',
      title: 'Create a reply draft',
      description: 'd',
      inputSchema: {},
      sideEffect: true,
      proposal: { eventKeyArg: 'threadId', bodyArg: 'body', ...(irreversible ? { irreversible: true } : {}) }
    },
    sideEffect: true,
    pendingConsent: [],
    consentTargets: [],
    bundled: true,
    fingerprint: FP,
    identity: 'bundled',
    ...overrides
  }
}

interface World {
  now: number
  tool: ResolvedPluginTool | null
  alive: Set<string>
  secret: boolean
  unattended: boolean
  ruleOn: boolean
  events: Set<string>
  ready: boolean
  preview: ProposalCallResult
  exec: ProposalCallResult | (() => Promise<ProposalCallResult>)
  executed: { args: Record<string, unknown>; material: unknown }[]
  previews: number
  notes: ProposalTimelineNote[]
  changes: number
}

function world(): World {
  return {
    now: 1_000_000,
    tool: makeTool(),
    alive: new Set([THREAD, 'thread-2']),
    secret: false,
    unattended: true,
    ruleOn: true,
    events: new Set([`${THREAD}|${hashTriggerKey(KEY)}`]),
    ready: true,
    preview: {
      ok: true,
      value: {
        heading: 'Lunch?',
        fields: [
          { label: 'To', value: 'alice@example.com' },
          { label: 'Subject', value: 'Re: Lunch?' }
        ],
        material: { to: 'alice@example.com', subject: 'Re: Lunch?', threadId: KEY }
      }
    },
    exec: { ok: true, value: { created: true } },
    executed: [],
    previews: 0,
    notes: [],
    changes: 0
  }
}

let db: Db
let w: World
let service: ProposalService
let store: ProposalStore

function build(): ProposalService {
  const deps: ProposalDeps = {
    store,
    relay: {
      lookup: () => w.tool,
      previewProposal: async () => {
        w.previews += 1
        return w.preview
      },
      executeProposal: async (_tool, args, material) => {
        w.executed.push({ args, material })
        return typeof w.exec === 'function' ? w.exec() : w.exec
      }
    },
    threadAlive: (id) => w.alive.has(id),
    originOf: (id) => (w.alive.has(id) ? { pluginId: 'aios.gmail', triggerId: 'new-mail' } : null),
    hasReadSecret: () => w.secret,
    isUnattendedReadOnly: () => w.unattended,
    ruleAllowsProposal: () => w.ruleOn,
    eventStartedThread: (_p, _t, hash, thread) => w.events.has(`${thread}|${hash}`),
    triggerName: () => 'New mail to me',
    extensionsReady: () => w.ready,
    note: (_thread, note) => w.notes.push(note),
    onChanged: () => {
      w.changes += 1
    },
    now: () => w.now
  }
  return new ProposalService(deps)
}

beforeEach(() => {
  db = new Database(':memory:')
  runMigrations(db)
  w = world()
  store = new ProposalStore(db)
  service = build()
  service.start()
})

afterEach(() => {
  db.close()
})

const ARGS = { threadId: KEY, body: 'Sounds good, see you at noon.' }

async function make(args: Record<string, unknown> = ARGS, thread = THREAD): Promise<number> {
  const result = await service.propose(thread, w.tool as ResolvedPluginTool, args)
  if (result.kind === 'refused') throw new Error(`refused: ${result.reason}`)
  return result.id
}

function rowOf(id: number) {
  return store.get(id) as NonNullable<ReturnType<ProposalStore['get']>>
}

describe('making a proposal sends nothing', () => {
  it('freezes the call into a pending row, runs nothing, and builds the frame from main\'s own data', async () => {
    const id = await make()
    expect(w.executed).toEqual([])
    expect(w.previews).toBe(1)
    const row = rowOf(id)
    expect(row.state).toBe('pending')
    expect(row.expiresAt - row.createdAt).toBe(PROPOSAL_TTL_MS)
    const [view] = service.list()
    expect(view?.triggerName).toBe('New mail to me')
    expect(view?.operation).toBe('Create a reply draft')
    expect(view?.fields).toEqual([
      { label: 'To', value: 'alice@example.com' },
      { label: 'Subject', value: 'Re: Lunch?' }
    ])
    expect(view?.body).toBe(ARGS.body)
    expect(view?.hash).toBe(row.hash)
  })

  it('the frame text shows invisible and bidirectional characters as visible marks and folds a long blank run (T3)', async () => {
    const id = await make({ threadId: KEY, body: 'hello‮evil​\n\n\n\n\n\nBye' })
    expect(rowOf(id).state).toBe('pending')
    const view = service.list()[0]
    expect(view?.body).toContain('‹U+202E›')
    expect(view?.body).toContain('‹U+200B›')
    expect(view?.body).not.toMatch(/\n{4}/)
    expect(sanitizeDisplay('a\u0007b')).toBe('a‹U+0007›b')
  })

  it('strings of a program without a key before them are no secret (TODO 1547)', async () => {
    const body = `name = f"Hello {user} there"; raw = r'a b'; data = b"x y"; msg = 'it\\'s a test'; echo $'a b'`
    expect(rowOf(await make({ threadId: KEY, body })).state).toBe('pending')
  })

  it('a duplicate call with the same content returns the same id (one frame)', async () => {
    const id = await make()
    const again = await service.propose(THREAD, w.tool as ResolvedPluginTool, ARGS)
    expect(again).toEqual({ kind: 'duplicate', id })
    expect(service.list()).toHaveLength(1)
  })

  it('a different content for the same event replaces the older pending one (superseded), one frame', async () => {
    const first = await make()
    const second = await make({ threadId: KEY, body: 'Actually 1pm.' })
    expect(second).not.toBe(first)
    expect(rowOf(first).state).toBe('superseded')
    expect(rowOf(first).payload).toBeNull()
    expect(service.list().map((view) => view.id)).toEqual([second])
  })
})

describe('the lines no approval can move (refused without a question)', () => {
  const refusal = async (args: Record<string, unknown> = ARGS, thread = THREAD) => {
    const result = await service.propose(thread, w.tool as ResolvedPluginTool, args)
    expect(result.kind).toBe('refused')
    expect(store.live()).toHaveLength(0)
    return result.kind === 'refused' ? result.reason : null
  }

  it('a conversation that read a secret', async () => {
    w.secret = true
    expect(await refusal()).toBe('secret-read')
    expect(w.previews).toBe(0)
  })

  it('a text that redaction would change (it is not sent in a changed form)', async () => {
    expect(await refusal({ threadId: KEY, body: 'my key is AKIAIOSFODNN7EXAMPLE and sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' })).toBe('secret-in-body')
  })

  it("an event key that did not start this conversation (another conversation's, or the AI's invention)", async () => {
    expect(await refusal({ threadId: 'some-other-thread', body: 'hi' })).toBe('event-mismatch')
    w.events.add(`thread-2|${hashTriggerKey('x')}`)
    expect(await refusal({ threadId: 'x', body: 'hi' }, THREAD)).toBe('event-mismatch')
  })

  it('not allowed: not unattended, rule off, another extension, not bundled, no declaration, consent pending', async () => {
    w.unattended = false
    expect(await refusal()).toBe('not-allowed')
    w.unattended = true
    w.ruleOn = false
    expect(await refusal()).toBe('not-allowed')
    w.ruleOn = true
    w.tool = makeTool({ bundled: false })
    expect(await refusal()).toBe('not-allowed')
    w.tool = makeTool({ pluginId: 'aios.other' })
    expect(await refusal()).toBe('not-allowed')
    w.tool = makeTool({ fingerprint: '' })
    expect(await refusal()).toBe('not-allowed')
    w.tool = makeTool({ pendingConsent: ['browser'] })
    expect(await refusal()).toBe('not-allowed')
    w.tool = makeTool({ declaration: { name: 'x', description: 'd', inputSchema: {}, sideEffect: true } })
    expect(await refusal()).toBe('not-allowed')
    expect(w.previews).toBe(0)
  })

  it('bad arguments (no body, a huge body, no key)', async () => {
    expect(await refusal({ threadId: KEY, body: '   ' })).toBe('bad-arguments')
    expect(await refusal({ threadId: KEY, body: 'x'.repeat(20_001) })).toBe('bad-arguments')
    expect(await refusal({ body: 'hi' })).toBe('bad-arguments')
  })

  it('the extension cannot preview (not signed in, no mail to reply to): nothing is queued', async () => {
    w.preview = { ok: false, failure: 'no-target', answerLost: false }
    expect(await refusal()).toBe('preview-failed')
    w.preview = { ok: true, value: { heading: 'x', fields: 'nope', material: {} } }
    expect(await refusal()).toBe('preview-failed')
    w.preview = { ok: true, value: { heading: 'x', fields: [], material: 'y'.repeat(20_000) } }
    expect(await refusal()).toBe('preview-failed')
  })

  it('a flood: the per-conversation cap, and one proposal per event across conversations', async () => {
    for (let i = 0; i < 10; i += 1) {
      const key = `k${i}`
      w.events.add(`${THREAD}|${hashTriggerKey(key)}`)
      await make({ threadId: key, body: `body ${i}` })
    }
    w.events.add(`${THREAD}|${hashTriggerKey('k10')}`)
    expect(await service.propose(THREAD, w.tool as ResolvedPluginTool, { threadId: 'k10', body: 'one more' })).toEqual({ kind: 'refused', reason: 'too-many' })
    // The same event from another conversation while the first is pending.
    w.events.add(`thread-2|${hashTriggerKey('k0')}`)
    expect(await service.propose('thread-2', w.tool as ResolvedPluginTool, { threadId: 'k0', body: 'again' })).toEqual({ kind: 'refused', reason: 'already-proposed' })
  })

  it('a declined event is not proposed again, in any conversation, however the AI rephrases', async () => {
    const id = await make()
    const view = service.list()[0]!
    await service.decide({ id, hash: view.hash, decision: 'decline' })
    expect(await refusal({ threadId: KEY, body: 'Rephrased: see you at noon!' })).toBe('declined-before')
    w.events.add(`thread-2|${hashTriggerKey(KEY)}`)
    expect(await refusal({ threadId: KEY, body: 'again' }, 'thread-2')).toBe('declined-before')
  })

  it("TODO 1407 (7): the 'declined' memory is read only by an unattended read-only conversation; a conversation a person has spoken in never reaches it", async () => {
    const id = await make()
    await service.decide({ id, hash: rowOf(id).hash, decision: 'decline' })
    expect(await refusal()).toBe('declined-before')
    // A person spoke in the conversation: it leaves the proposal path (not-allowed, not declined-before). The person's own request goes the approval-inbox way, which never
    // consults the proposals, so the earlier decline does not stand in its way. The exception opens nothing on this path.
    w.unattended = false
    expect(await refusal()).toBe('not-allowed')
    expect(store.live()).toHaveLength(0)
  })

  it.each(['expired', 'invalidated', 'superseded', 'withdrawn'] as const)(
    'TODO 1407 (7): a %s earlier proposal is not a decline (the event can be proposed; only declined blocks as declined-before)',
    async (state) => {
      const id = await make()
      store.settle(id, 'pending', state, w.now)
      const again = await service.propose(THREAD, w.tool as ResolvedPluginTool, { threadId: KEY, body: 'a new body' })
      expect(again.kind).toBe('created')
    }
  )

  it.each(['unknown', 'failed', 'done'] as const)('TODO 1407 (7): a %s earlier proposal still blocks, as already-proposed (not as declined)', async (state) => {
    const id = await make()
    store.settle(id, 'pending', state, w.now)
    expect(await service.propose(THREAD, w.tool as ResolvedPluginTool, { threadId: KEY, body: 'a new body' })).toEqual({ kind: 'refused', reason: 'already-proposed' })
  })

  it('a done event is not proposed again either (no second draft)', async () => {
    const id = await make()
    await service.decide({ id, hash: rowOf(id).hash, decision: 'execute' })
    expect(rowOf(id).state).toBe('done')
    expect(await refusal({ threadId: KEY, body: 'again' })).toBe('already-proposed')
  })
})

describe('approval runs the frozen content, once', () => {
  it('executes with the frozen arguments and the extension\'s own material (the decision carries no content)', async () => {
    const id = await make()
    const row = rowOf(id)
    const result = await service.decide({ id, hash: row.hash, decision: 'execute' })
    expect(result).toEqual({ ok: true, state: 'done', failure: null })
    expect(w.executed).toEqual([{ args: ARGS, material: { to: 'alice@example.com', subject: 'Re: Lunch?', threadId: KEY } }])
    // A value from the window cannot carry content: the validator keeps only the three fields.
    expect(checkProposalDecideInput({ id, hash: row.hash, decision: 'execute', body: 'evil', to: 'evil@example.com' })).toEqual({ id, hash: row.hash, decision: 'execute' })
    expect(checkProposalDecideInput({ id, hash: 'short', decision: 'execute' })).toBeNull()
    expect(checkProposalDecideInput({ id, hash: row.hash, decision: 'send' })).toBeNull()
  })

  it('after done: the content is dropped (only its length stays) and a timeline line is left', async () => {
    const id = await make()
    await service.decide({ id, hash: rowOf(id).hash, decision: 'execute' })
    const row = rowOf(id)
    expect(row.state).toBe('done')
    expect(row.payload).toBeNull()
    expect(row.bodyLen).toBe(ARGS.body.length)
    expect(w.notes).toEqual([{ kind: 'executed', operation: 'Create a reply draft', failure: null }])
    expect(service.list()).toHaveLength(0)
  })

  it('a hash that is not the one the person saw is refused and nothing runs', async () => {
    const id = await make()
    expect(await service.decide({ id, hash: 'b'.repeat(64), decision: 'execute' })).toEqual({ ok: false, reason: 'hash-mismatch' })
    expect(await service.decide({ id: 999, hash: 'b'.repeat(64), decision: 'execute' })).toEqual({ ok: false, reason: 'not-found' })
    expect(w.executed).toEqual([])
    expect(rowOf(id).state).toBe('pending')
  })

  it('a double approval (two presses at once, or a press after done) runs it once', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    let release: (value: ProposalCallResult) => void = () => undefined
    w.exec = () => new Promise<ProposalCallResult>((resolve) => (release = resolve))
    const first = service.decide({ id, hash, decision: 'execute' })
    const second = await service.decide({ id, hash, decision: 'execute' })
    expect(second).toEqual({ ok: false, reason: 'busy' })
    release({ ok: true, value: {} })
    expect(await first).toEqual({ ok: true, state: 'done', failure: null })
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: false, reason: 'not-actionable' })
    expect(w.executed).toHaveLength(1)
  })

  it('declining runs nothing, drops the content, leaves one line', async () => {
    const id = await make()
    expect(await service.decide({ id, hash: rowOf(id).hash, decision: 'decline' })).toEqual({ ok: true, state: 'declined', failure: null })
    expect(w.executed).toEqual([])
    expect(rowOf(id).payload).toBeNull()
    expect(w.notes.map((note) => note.kind)).toEqual(['declined'])
  })
})

describe('what happens after things go wrong (6.2.6.1 section 6)', () => {
  it('past 7 days: expired, nothing runs, the content is dropped, the person gets "expired"', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    w.now += PROPOSAL_TTL_MS
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: false, reason: 'expired' })
    expect(rowOf(id).state).toBe('expired')
    expect(rowOf(id).payload).toBeNull()
    expect(w.executed).toEqual([])
    expect(w.notes.map((note) => note.kind)).toEqual(['expired'])
  })

  it('the list settles an expired proposal by itself (nothing stale is offered)', async () => {
    const id = await make()
    w.now += PROPOSAL_TTL_MS + 1
    expect(service.list()).toEqual([])
    expect(rowOf(id).state).toBe('expired')
  })

  it('the run failed (signed out, network, the service): failed, the content stays, a person can run it again, and then it is done once', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    w.exec = { ok: false, failure: 'not-signed-in', answerLost: false }
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: true, state: 'failed', failure: 'not-signed-in' })
    expect(rowOf(id).state).toBe('failed')
    expect(rowOf(id).payload).not.toBeNull()
    expect(service.list()[0]?.failure).toBe('not-signed-in')
    w.exec = { ok: true, value: {} }
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: true, state: 'done', failure: null })
    expect(w.executed).toHaveLength(2)
    expect(rowOf(id).state).toBe('done')
  })

  it('the answer was lost (timeout, the extension stopped): unknown, never retried by itself; a draft can be run again by a person', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    w.exec = { ok: false, failure: 'timeout', answerLost: true }
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: true, state: 'unknown', failure: 'timeout' })
    expect(w.executed).toHaveLength(1)
    expect(rowOf(id).state).toBe('unknown')
    w.exec = { ok: true, value: {} }
    expect(await service.decide({ id, hash, decision: 'execute' })).toMatchObject({ ok: true, state: 'done' })
  })

  it('an irreversible operation whose answer was lost is not run again (the person checks the service); the content is dropped', async () => {
    w.tool = makeTool({}, true)
    const id = await make()
    const hash = rowOf(id).hash
    w.exec = { ok: false, failure: 'crashed', answerLost: true }
    expect(await service.decide({ id, hash, decision: 'execute' })).toMatchObject({ ok: true, state: 'unknown' })
    expect(rowOf(id).payload).toBeNull()
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: false, reason: 'not-actionable' })
    expect(w.executed).toHaveLength(1)
  })

  it('the app quit while it ran: at launch an executing row becomes unknown and is not run', async () => {
    const id = await make()
    db.prepare(`UPDATE write_proposals SET state = 'executing' WHERE id = ?`).run(id)
    service = build()
    service.recoverInterrupted()
    service.start()
    expect(rowOf(id).state).toBe('unknown')
    expect(w.executed).toEqual([])
    expect(service.list()[0]?.state).toBe('unknown')
  })

  it('the app quit before the person decided: the row is still pending next launch with the same deadline', async () => {
    const id = await make()
    const before = rowOf(id)
    service = build()
    service.start()
    const after = rowOf(id)
    expect(after.state).toBe('pending')
    expect(after.expiresAt).toBe(before.expiresAt)
    expect(service.list()).toHaveLength(1)
  })

  it('the conversation was deleted: withdrawn, nothing runs', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    w.alive.delete(THREAD)
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: false, reason: 'withdrawn' })
    expect(rowOf(id).state).toBe('withdrawn')
    expect(w.executed).toEqual([])
  })

  it('the rule was disabled / lost its permission, or the extension was updated / swapped / disabled: invalidated, nothing runs', async () => {
    const cases: { name: string; change: () => void }[] = [
      { name: 'rule', change: () => (w.ruleOn = false) },
      { name: 'updated', change: () => (w.tool = makeTool({ fingerprint: 'c'.repeat(64) })) },
      { name: 'swapped', change: () => (w.tool = makeTool({ identity: 'sha-of-another-folder' })) },
      { name: 'unbundled', change: () => (w.tool = makeTool({ bundled: false })) },
      { name: 'disabled', change: () => (w.tool = null) }
    ]
    for (const item of cases) {
      w = world()
      w.events.add(`${THREAD}|${hashTriggerKey(item.name)}`)
      service = build()
      service.start()
      const id = await make({ threadId: item.name, body: 'hello' })
      const hash = rowOf(id).hash
      item.change()
      expect([item.name, await service.decide({ id, hash, decision: 'execute' })]).toEqual([item.name, { ok: false, reason: 'invalidated' }])
      expect(rowOf(id).state).toBe('invalidated')
      expect(rowOf(id).payload).toBeNull()
      expect(w.executed).toEqual([])
    }
  })

  it('the list does not offer what can no longer run, but does not read "no tools loaded yet" at launch as "removed"', async () => {
    const id = await make()
    w.ruleOn = false
    expect(service.list()).toEqual([])
    expect(rowOf(id).state).toBe('invalidated')
  })

  it('before the extension list is complete, a missing tool is not treated as removed', async () => {
    const id = await make()
    w.tool = null
    w.ready = false
    service.sweep()
    expect(rowOf(id).state).toBe('pending')
    w.ready = true
    service.sweep()
    expect(rowOf(id).state).toBe('invalidated')
  })

  it('shutdown waits for a running execution and refuses new work (no write after the DB is closed)', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    let release: (value: ProposalCallResult) => void = () => undefined
    w.exec = () => new Promise<ProposalCallResult>((resolve) => (release = resolve))
    const running = service.decide({ id, hash, decision: 'execute' })
    let stopped = false
    const stopping = service.stop().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)
    expect(await service.decide({ id, hash, decision: 'decline' })).toEqual({ ok: false, reason: 'shutting-down' })
    release({ ok: true, value: {} })
    await running
    await stopping
    expect(rowOf(id).state).toBe('done')
    expect(await service.propose(THREAD, makeTool(), ARGS)).toEqual({ kind: 'refused', reason: 'unavailable' })
  })
})

describe('nothing automatic can approve (structure)', () => {
  it('the service and its store do not import the approval broker or anything that settles an approval', () => {
    for (const file of ['service.ts', 'store.ts', 'ipc.ts']) {
      const source = readFileSync(new URL(`../src/main/proposal/${file}`, import.meta.url), 'utf8')
      expect(source).not.toMatch(/from '\.\.\/approval\//)
      expect(source).not.toMatch(/broker\.request|requestApproval|new ApprovalBroker/)
    }
  })

  it('`decide` is reachable from one IPC handler only: not from the gateway, the plugin host, the plugins or the session code', () => {
    const roots = ['../src/gateway/index.ts', '../src/main/session/gateway-requests.ts', '../src/plugin-host/index.ts', '../src/main/plugin/tools.ts']
    for (const path of roots) {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8')
      expect(source).not.toMatch(/\.decide\(/)
      expect(source).not.toMatch(/proposalDecide/)
    }
  })

  it('the migration is re-appliable (IF NOT EXISTS) and the table exists', () => {
    db.exec('DROP TABLE write_proposals')
    db.pragma('user_version = 52')
    expect(runMigrations(db)).toBeGreaterThanOrEqual(53)
    expect(db.prepare(`SELECT COUNT(*) AS n FROM write_proposals`).get()).toEqual({ n: 0 })
  })
})

describe('a press right after launch (review fix)', () => {
  it('a run started in this launch is never turned into `unknown` by the launch-time settling, and its result is kept', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    // A new launch: the interrupted rows are settled first (synchronously, before any press), then a press, then `start()` after the identities.
    service = build()
    service.recoverInterrupted()
    let release: (value: ProposalCallResult) => void = () => undefined
    w.exec = () => new Promise<ProposalCallResult>((resolve) => (release = resolve))
    // Before `start()` a press is told to wait; nothing runs.
    expect(await service.decide({ id, hash, decision: 'execute' })).toEqual({ ok: false, reason: 'busy' })
    expect(w.executed).toEqual([])
    service.start()
    const pending = service.decide({ id, hash, decision: 'execute' })
    await Promise.resolve()
    expect(rowOf(id).state).toBe('executing')
    // Whatever runs at launch again (a second `start()`, a list) does not touch the row this launch is running.
    service.start()
    service.list()
    expect(rowOf(id).state).toBe('executing')
    release({ ok: true, value: { created: true } })
    expect(await pending).toEqual({ ok: true, state: 'done', failure: null })
    expect(rowOf(id).state).toBe('done')
    expect(w.executed).toHaveLength(1)
    // And a second press does not make a second draft.
    expect(await service.decide({ id, hash, decision: 'execute' })).toMatchObject({ ok: false })
    expect(w.executed).toHaveLength(1)
  })

  it('if the row is no longer `executing` when the run ends, the mismatch is not hidden (the window is not told `done`)', async () => {
    const id = await make()
    const hash = rowOf(id).hash
    let release: (value: ProposalCallResult) => void = () => undefined
    w.exec = () => new Promise<ProposalCallResult>((resolve) => (release = resolve))
    const pending = service.decide({ id, hash, decision: 'execute' })
    await Promise.resolve()
    db.prepare(`UPDATE write_proposals SET state = 'unknown' WHERE id = ?`).run(id)
    release({ ok: true, value: {} })
    expect(await pending).toEqual({ ok: false, reason: 'busy' })
    expect(rowOf(id).state).toBe('unknown')
  })

  it('an irreversible operation interrupted by a crash drops its content and offers no re-run (the same rule as a lost answer)', async () => {
    w.tool = makeTool({}, true)
    const id = await make()
    db.prepare(`UPDATE write_proposals SET state = 'executing' WHERE id = ?`).run(id)
    service = build()
    service.recoverInterrupted()
    service.start()
    expect(rowOf(id).payload).toBeNull()
    expect(service.list().filter((view) => view.id === id)).toEqual([])
    expect(w.executed).toEqual([])
  })

  it('n proposals expiring together send one change notice from the sweep, not n squared', async () => {
    for (let n = 0; n < 5; n += 1) {
      w.events.add(`${THREAD}|${hashTriggerKey(`${KEY}-${n}`)}`)
      await make({ threadId: `${KEY}-${n}`, body: `b${n}` })
    }
    expect(store.pendingTotal()).toBe(5)
    w.changes = 0
    w.now += PROPOSAL_TTL_MS + 1
    service.list()
    expect(w.changes).toBeLessThanOrEqual(1)
  })
})
