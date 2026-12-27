/**
 * The gateway's `htmlToPdf` in main (TODO 1523, ARCHITECTURE.md 7.6.11): the arguments, the answers, the cancel, the refusals of read-only turns and
 * drills, and the approval, which is that of the backend's own file write (the real Adapters and the real Broker). No model, no window.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { htmlToPdfInput } from '../src/gateway/viewer-schemas.js'
import { ApprovalBroker, type ApprovalRequestInput, type ApprovalRuleStore } from '../src/main/approval/broker.js'
import { HtmlPdfError, type HtmlPdfFailure, type HtmlToPdfRequest, type HtmlToPdfResult } from '../src/main/export/html-to-pdf.js'
import { ClaudeCodeAdapter } from '../src/main/session/adapter/index.js'
import { OpenCodeAdapter } from '../src/main/session/adapter-opencode/index.js'
import { loadOpenCodeTable } from '../src/main/session/adapter-opencode/compat.js'
import { GatewayRequests, UNATTENDED_DENIED_MESSAGE, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import { FsAccess } from '../src/main/fs/access.js'
import { gatewayWriteTarget, judgedAsWrite } from '../src/main/session/gateway-writes.js'
import type { AgentAdapter } from '../src/main/session/types.js'
import { DEFAULT_APPROVAL_POLICY, GATEWAY_TOOL_PREFIX, type ApprovalItem, type ApprovalPolicy, type ApprovalRule, type Thread } from '../src/shared/thread.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

const TOOL = `${GATEWAY_TOOL_PREFIX}htmlToPdf`
const INPUT = { path: 'report.html', output: 'out/report.pdf' }
const MADE: HtmlToPdfResult = { path: '/w/a.pdf', bytes: 10, replaced: false, notLoaded: { count: 0, named: [] }, removed: [] }

const claudeCode = new ClaudeCodeAdapter()
const openCode = new OpenCodeAdapter({ link: { baseUrl: 'http://127.0.0.1:9', authorization: 'x' } }, loadOpenCodeTable())
const ADAPTERS: readonly (readonly [string, AgentAdapter, string])[] = [
  ['the CLI', claudeCode, 'Write'],
  ['OpenCode', openCode, 'Edit']
]

/** The home of the test's `FsAccess`; `CWD` is the working folder in it. */
let root: string
let CWD: string
beforeAll(() => {
  root = realpathSync(makeTestDir('gateway-html-to-pdf'))
  CWD = join(root, 'work')
  for (const folder of ['work/out', 'work/keep/.ssh', 'outside', 'reference', '.ssh']) mkdirSync(join(root, folder), { recursive: true })
  for (const file of ['work/report.html', 'work/keep/.ssh/id_a.html', 'outside/page.html', 'reference/page.html']) writeFileSync(join(root, file), '<p>x</p>')
  symlinkSync(join(root, 'outside'), join(CWD, 'link'))
})
afterAll(() => removeTestDir(root))

interface Options {
  readonly convert?: ((request: HtmlToPdfRequest) => Promise<HtmlToPdfResult>) | null
  readonly adapter?: AgentAdapter
  readonly policy?: ApprovalPolicy
  readonly rules?: readonly ApprovalRule[]
  readonly strict?: boolean
  readonly readOnly?: boolean
  readonly drill?: boolean
  /** A scheduled job's turn nobody started. */
  readonly unattendedTurn?: boolean
  readonly references?: readonly string[]
}

function setup(options: Options = {}) {
  const requests: HtmlToPdfRequest[] = []
  const approvals: ApprovalRequestInput[] = []
  const stops: unknown[] = []
  const state = { epoch: 0, stopped: false, session: true, thread: true }
  const store: ApprovalRuleStore = { loadApprovalRules: () => options.rules ?? [], saveApprovalRules: () => undefined }
  const broker = new ApprovalBroker({ onChanged: () => undefined, onDecided: () => undefined }, options.policy ?? DEFAULT_APPROVAL_POLICY, store)
  const convert = options.convert ?? (async () => MADE)
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => state.stopped,
    threadIdForSession: () => (state.session ? 't1' : undefined),
    getThread: (id) =>
      state.thread ? ({ id, title: 'T', backend: 'x', cwdUri: `file://${CWD}`, worktreeUri: null, approvalStrict: options.strict === true } as unknown as Thread) : null,
    getLive: () => undefined,
    getAdapter: () => options.adapter,
    emitThread: () => undefined,
    record: () => undefined,
    hasPlanMode: () => false,
    viewsOf: () => [],
    conflictingViews: () => [],
    isQueueAwaitingResult: () => false,
    subtaskOfToolUse: () => null,
    approvalCancelEpoch: () => state.epoch,
    requestApproval: (input) => {
      approvals.push(input)
      return broker.request(input)
    },
    fs: new FsAccess(root, [root]),
    referenceDirsOf: () => options.references ?? [],
    isUnattendedReadOnly: () => options.readOnly === true,
    isUnattendedTurn: () => options.unattendedTurn === true,
    isDrill: () => options.drill === true,
    recordDrillOp: (_id, op) => void stops.push(op),
    ...(options.convert === null
      ? {}
      : {
          htmlToPdf: {
            convert: (request) => {
              requests.push(request)
              return convert(request)
            }
          }
        })
  }
  const gateway = new GatewayRequests(host as GatewayRequestHost)
  const call = (payload: Record<string, unknown> = INPUT) => gateway.handle({ sessionId: 's1', kind: 'htmlToPdf', payload } as never) as Promise<Record<string, unknown>>
  const approve = (input: Record<string, unknown> = INPUT, toolName = TOOL) =>
    gateway.handle({ sessionId: 's1', kind: 'approve', payload: { toolName, input, toolUseId: 'tu1' } } as never) as Promise<{ allowed: boolean }>
  return { requests, approvals, stops, state, broker, call, approve }
}

/** The approval that is waiting, once there is one. */
async function waiting(broker: ApprovalBroker): Promise<ApprovalItem> {
  await vi.waitFor(() => expect(broker.list()).toHaveLength(1))
  return broker.list()[0]!
}

afterEach(() => vi.useRealTimers())

describe('the arguments', () => {
  it('takes exactly the two paths', () => {
    expect(htmlToPdfInput.safeParse(INPUT).success).toBe(true)
    for (const bad of [{ path: 'a.html' }, { output: 'a.pdf' }, { path: '', output: 'a.pdf' }, { path: 'a.html', output: 1 }, { path: 'a'.repeat(4097), output: 'a.pdf' }]) {
      expect(htmlToPdfInput.safeParse(bad).success).toBe(false)
    }
  })

  it('resolves relative paths and file URIs against the working folder', async () => {
    const s = setup()
    await s.call()
    await s.call({ path: 'file:///w/a%20b.html', output: '/w/a.pdf' })
    expect(s.requests.map(({ htmlPath, pdfPath }) => [htmlPath, pdfPath])).toEqual([
      [`${CWD}/report.html`, `${CWD}/out/report.pdf`],
      ['/w/a b.html', '/w/a.pdf']
    ])
  })

  it('refuses unreadable paths without starting', async () => {
    const s = setup()
    expect(await s.call({ path: 3, output: 'a.pdf' })).toEqual({ created: false, error: 'invalid path' })
    expect(await s.call({ path: 'https://x.example/a.html', output: 'a.pdf' })).toMatchObject({ created: false })
    expect(await s.call({ path: 'a.html' })).toEqual({ created: false, error: 'invalid output path' })
    expect(s.requests.filter(({ htmlPath }) => !htmlPath.startsWith(CWD))).toEqual([])
  })
})

describe('the answer', () => {
  it('names the file and points to openFile; what was not loaded is listed', async () => {
    expect(await setup().call()).toEqual({ created: true, path: '/w/a.pdf', bytes: 10, replaced: false, next: 'Show the PDF to the user with openFile.' })
    const partial = setup({ convert: async () => ({ ...MADE, notLoaded: { count: 12, named: ['http://x.example/a.png'] }, removed: ['iframe'] }) })
    expect(await partial.call()).toMatchObject({ created: true, notLoaded: ['http://x.example/a.png'], notLoadedCount: 12, ignoredElements: ['iframe'] })
  })

  it('every failure is a fixed English sentence', async () => {
    const codes: HtmlPdfFailure[] = ['input-not-html', 'input-not-allowed', 'input-not-found', 'output-not-pdf', 'output-no-folder', 'output-link', 'busy', 'timeout', 'draw-failed']
    const said = new Set<unknown>()
    for (const code of codes) {
      const answer = await setup({ convert: () => Promise.reject(new HtmlPdfError(code)) }).call()
      expect(answer['created']).toBe(false)
      expect(answer['error']).toMatch(/^[\x20-\x7e]+\.$/)
      said.add(answer['error'])
    }
    expect(said.size).toBe(codes.length)
    const other = await setup({ convert: () => Promise.reject(new Error('/secret/path')) }).call()
    expect(JSON.stringify(other)).not.toContain('/secret/path')
  })

  it('refuses after the shutdown and without the service', async () => {
    const s = setup()
    s.state.stopped = true
    expect(await s.call()).toMatchObject({ created: false })
    expect(s.requests).toEqual([])
    expect(await setup({ convert: null }).call()).toMatchObject({ created: false })
  })
})

describe('the conversation goes away', () => {
  const pendingRun = (options: Options = {}) => {
    const s = setup({ ...options, convert: ({ signal }) => new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new HtmlPdfError('cancelled')))) })
    return s
  }
  for (const [name, change] of [
    ['an interrupt', (state) => (state.epoch += 1)],
    ['the end of the session', (state) => (state.session = false)],
    ['the quit', (state) => (state.stopped = true)]
  ] as readonly (readonly [string, (state: ReturnType<typeof setup>['state']) => unknown])[]) {
    it(`${name} aborts the drawing`, async () => {
      vi.useFakeTimers()
      const s = pendingRun()
      const run = s.call()
      await vi.advanceTimersByTimeAsync(2000)
      expect(s.requests[0]?.signal?.aborted).toBe(false)
      expect(s.requests[0]?.stillWanted?.()).toBe(true)
      change(s.state)
      expect(s.requests[0]?.stillWanted?.()).toBe(false)
      await vi.advanceTimersByTimeAsync(600)
      expect(await run).toEqual({ created: false, error: 'The call was cancelled. Nothing was written.' })
      expect(vi.getTimerCount()).toBe(0)
    })
  }

  it('a removed conversation is not wanted at the last check', async () => {
    const s = setup()
    await s.call()
    s.state.thread = false
    expect(s.requests[0]?.stillWanted?.()).toBe(false)
  })
})

describe('turns that may not write', () => {
  it('a read-only unattended turn is refused at the tool stage', async () => {
    const s = setup({ readOnly: true })
    expect(await s.call()).toEqual({ error: UNATTENDED_DENIED_MESSAGE })
    expect(s.requests).toEqual([])
  })

  it('a drill stops and records it', async () => {
    const s = setup({ drill: true })
    expect(await s.call()).toHaveProperty('error')
    expect(s.requests).toEqual([])
    expect(s.stops).toEqual([expect.objectContaining({ toolName: TOOL, input: INPUT, stage: 'tool' })])
  })
})

describe('the approval is that of a file write', () => {
  const STOP_ALL: ApprovalPolicy = { autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: [] }

  it('the target is read from this tool only', () => {
    expect(gatewayWriteTarget(TOOL, INPUT)).toBe('out/report.pdf')
    expect(gatewayWriteTarget(TOOL, { output: 'file:///w/a%20b.pdf' })).toBe('/w/a b.pdf')
    expect(gatewayWriteTarget('Write', INPUT)).toBeNull()
    expect(gatewayWriteTarget(`${GATEWAY_TOOL_PREFIX}openFile`, INPUT)).toBeNull()
    for (const bad of [null, [], {}, { output: 1 }, { output: ' ' }]) expect(gatewayWriteTarget(TOOL, bad)).toBeNull()
    expect(judgedAsWrite(undefined, TOOL, INPUT)).toBeNull()
  })

  for (const [name, adapter, write] of ADAPTERS) {
    describe(name, () => {
      it('is judged under the name of the file write', () => {
        expect(judgedAsWrite(adapter, TOOL, INPUT)?.toolName).toBe(write)
        expect(adapter.writeToolTargetPath?.(TOOL, INPUT)).toBe('out/report.pdf')
      })

      it('passes by default without asking', async () => {
        const s = setup({ adapter })
        expect((await s.approve()).allowed).toBe(true)
        expect(s.broker.list()).toEqual([])
        expect(s.approvals[0]).toMatchObject({ toolName: TOOL, judgedAs: write })
      })

      it('is asked in strict mode, with both files on the line', async () => {
        const s = setup({ adapter, strict: true })
        const run = s.approve()
        const item = await waiting(s.broker)
        expect(item).toMatchObject({ toolName: TOOL, summary: 'report.html → out/report.pdf' })
        s.broker.decide(item.id, { kind: 'deny' } as never)
        expect((await run).allowed).toBe(false)
      })

      it('follows the rule and the list of the file write, not its own name', async () => {
        const rule = (toolName: string): ApprovalRule => ({ id: 'r', toolName, command: null, createdAt: 1 }) as unknown as ApprovalRule
        expect((await setup({ adapter, policy: STOP_ALL, rules: [rule(write)] }).approve()).allowed).toBe(true)
        expect((await setup({ adapter, policy: { ...STOP_ALL, autoAllowTools: [write] } }).approve()).allowed).toBe(true)
        const s = setup({ adapter, policy: STOP_ALL, rules: [rule('Read')] })
        const run = s.approve()
        s.broker.decide((await waiting(s.broker)).id, { kind: 'deny' } as never)
        expect((await run).allowed).toBe(false)
      })

      it('in strict mode, "do not ask in this conversation" for the PDF covers a write to the same place and the other way round', async () => {
        for (const [first, second] of [
          [TOOL, write],
          [write, TOOL]
        ] as const) {
          const inputOf = (tool: string): Record<string, unknown> => (tool === TOOL ? INPUT : (judgedAsWrite(adapter, TOOL, INPUT)?.input as Record<string, unknown>))
          const s = setup({ adapter, strict: true })
          const run = s.approve(inputOf(first), first)
          s.broker.decide((await waiting(s.broker)).id, { kind: 'allow-thread' } as never)
          expect((await run).allowed).toBe(true)
          expect((await s.approve(inputOf(second), second)).allowed).toBe(true)
          expect(s.broker.list()).toEqual([])
        }
      })

      it('a target that would linger is asked by default too, as it is for the file write', async () => {
        const output = join(homedir(), 'Library', 'LaunchAgents', 'x.pdf')
        const viaWrite = judgedAsWrite(adapter, TOOL, { ...INPUT, output })!
        expect(adapter.persistenceAction?.(viaWrite.toolName, viaWrite.input, (path) => [path])).toBeTruthy()
        const s = setup({ adapter })
        const run = s.approve({ ...INPUT, output })
        s.broker.decide((await waiting(s.broker)).id, { kind: 'deny' } as never)
        expect((await run).allowed).toBe(false)
        expect(s.approvals[0]?.persistence).toBeTruthy()
      })
    })
  }
})

describe('the rest of the call is judged too: the read of the input and the folders outside', () => {
  const STOP_ALL: ApprovalPolicy = { autoAllowAll: false, autoAllowTools: [], bashDenyPatterns: [] }
  const rule = (toolName: string): ApprovalRule => ({ id: `r-${toolName}`, toolName, command: null, createdAt: 1 }) as unknown as ApprovalRule
  const SECRET = 'keep/.ssh/id_a.html'
  type Setup = ReturnType<typeof setup>
  /** Whether the call passes or is queued. A queued one is refused, so nothing is left. */
  const outcome = async (s: Setup, input: Record<string, unknown>, tool = TOOL): Promise<'passes' | 'asks'> => {
    let settled = false
    const run = s.approve(input, tool).then((result) => {
      settled = true
      return result.allowed
    })
    await new Promise((resolve) => setImmediate(resolve))
    if (settled) return (await run) ? 'passes' : 'asks'
    s.broker.decide(s.broker.list()[0]!.id, { kind: 'deny' } as never)
    await run
    return 'asks'
  }
  const inputs = (): Record<string, Record<string, unknown>> => ({
    'both inside': INPUT,
    'a secret read': { path: SECRET, output: 'out/report.pdf' },
    'a refused place read': { path: join(root, '.ssh', 'id_b.html'), output: 'out/report.pdf' },
    'read outside': { path: join(root, 'outside/page.html'), output: 'out/report.pdf' },
    'read outside through a link': { path: 'link/page.html', output: 'out/report.pdf' },
    'read outside with dots': { path: '../outside/page.html', output: 'out/report.pdf' },
    'written outside': { path: 'report.html', output: join(root, 'outside/a.pdf') },
    'written outside through a link': { path: 'report.html', output: 'link/a.pdf' },
    'both outside': { path: join(root, 'outside/page.html'), output: join(root, 'outside/a.pdf') }
  })
  const table = async (make: () => Setup): Promise<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (const [name, input] of Object.entries(inputs())) out[name] = await outcome(make(), input)
    return out
  }
  const CASES = ['both inside', 'a secret read', 'a refused place read', 'read outside', 'read outside through a link', 'read outside with dots', 'written outside', 'written outside through a link', 'both outside']
  const all = (value: string): Record<string, string> => Object.fromEntries(CASES.map((name) => [name, value]))

  for (const [name, adapter, write] of ADAPTERS) {
    const separate = adapter === openCode
    /** With only the write allowed: what is read outside asks as a read; what is written outside asks where the backend asks about the folder. */
    const writeOnly = {
      ...all('asks'),
      'both inside': 'passes',
      'written outside': separate ? 'asks' : 'passes',
      'written outside through a link': separate ? 'asks' : 'passes'
    }
    describe(name, () => {
      it('by default everything passes, in the unattended turn of a scheduled job too', async () => {
        expect(await table(() => setup({ adapter }))).toEqual(all('passes'))
        expect(await table(() => setup({ adapter, unattendedTurn: true }))).toEqual(all('passes'))
      })

      it('strict mode asks about all of them', async () => {
        expect(await table(() => setup({ adapter, strict: true }))).toEqual(all('asks'))
      })

      it('a rule or a list that names only the write does not cover the rest', async () => {
        expect(await table(() => setup({ adapter, policy: STOP_ALL, rules: [rule(write)] }))).toEqual(writeOnly)
        expect(await table(() => setup({ adapter, policy: { ...STOP_ALL, autoAllowTools: [write] } }))).toEqual(writeOnly)
        // The other calls allowed too: all of it passes. The read alone never does.
        const names = [write, 'Read', 'ExternalDirectory']
        expect(await table(() => setup({ adapter, policy: { ...STOP_ALL, autoAllowTools: names } }))).toEqual(all('passes'))
        expect(await table(() => setup({ adapter, policy: { ...STOP_ALL, autoAllowTools: ['Read', 'ExternalDirectory'] } }))).toEqual(all('asks'))
      })

      it('the write itself is judged as before', async () => {
        const input = judgedAsWrite(adapter, TOOL, { path: 'x', output: join(root, 'outside/a.pdf') })!.input as Record<string, unknown>
        const s = setup({ adapter, policy: STOP_ALL, rules: [rule(write)] })
        expect(await outcome(s, input, write)).toBe('passes')
        expect(s.approvals[0]).not.toHaveProperty('alsoJudged')
        expect(await outcome(setup({ adapter, policy: STOP_ALL }), input, write)).toBe('asks')
        const other = setup({ adapter })
        await outcome(other, { path: '/etc/hosts' }, `${GATEWAY_TOOL_PREFIX}openFile`)
        expect(other.approvals[0]).not.toHaveProperty('alsoJudged')
        expect(other.approvals[0]).not.toHaveProperty('judgedAs')
      })

      it('"do not ask in this conversation" for the write does not cover a read outside, and is not offered for it', async () => {
        const s = setup({ adapter, strict: true })
        const run = s.approve(INPUT)
        s.broker.decide((await waiting(s.broker)).id, { kind: 'allow-thread' } as never)
        expect((await run).allowed).toBe(true)
        expect(await outcome(s, INPUT)).toBe('passes')
        for (const path of [SECRET, join(root, 'outside/page.html'), 'link/page.html']) expect(await outcome(s, { path, output: 'out/report.pdf' }), path).toBe('asks')
        const queued = s.approve({ path: join(root, 'outside/page.html'), output: 'out/b.pdf' })
        const item = await waiting(s.broker)
        expect(item.threadGrant).toBeUndefined()
        s.broker.decide(item.id, { kind: 'deny' } as never)
        await queued
      })

      it('a new row for the write does not release a waiting call that also reads outside', async () => {
        const s = setup({ adapter, strict: true })
        const reads = s.approve({ path: join(root, 'outside/page.html'), output: 'out/report.pdf' })
        await waiting(s.broker)
        const plain = s.approve(INPUT)
        await vi.waitFor(() => expect(s.broker.list()).toHaveLength(2))
        const item = s.broker.list().find((entry) => entry.threadGrant !== undefined)!
        s.broker.decide(item.id, { kind: 'allow-thread' } as never)
        expect((await plain).allowed).toBe(true)
        expect(s.broker.list()).toHaveLength(1)
        s.broker.decide(s.broker.list()[0]!.id, { kind: 'deny' } as never)
        expect((await reads).allowed).toBe(false)
      })

      it('reading a secret marks the conversation, by its name and through a link', async () => {
        symlinkSync(join(CWD, SECRET), join(CWD, `alias-${write}.html`))
        for (const [path, marked] of [
          ['report.html', false],
          [SECRET, true],
          [join(root, '.ssh', 'id_b.html'), true],
          [`alias-${write}.html`, true]
        ] as const) {
          const s = setup({ adapter })
          await outcome(s, { path, output: 'out/report.pdf' })
          expect(s.broker.hasReadSecret('t1'), path).toBe(marked)
        }
      })

      it('read-only turns and drills stop at the approval stage too', async () => {
        for (const input of Object.values(inputs())) {
          const readOnly = setup({ adapter, readOnly: true })
          expect((await readOnly.approve(input)).allowed).toBe(false)
          const drill = setup({ adapter, drill: true })
          expect((await drill.approve(input)).allowed).toBe(false)
          expect(drill.stops).toHaveLength(1)
          expect([...readOnly.approvals, ...drill.approvals]).toEqual([])
        }
      })
    })
  }

  it('the reference folders are read without asking by the backend that takes them', async () => {
    const adapter = new ClaudeCodeAdapter()
    vi.spyOn(adapter, 'supports').mockImplementation((feature) => feature === 'extra-dirs')
    const policy = { ...STOP_ALL, autoAllowTools: ['Write'] }
    const input = { path: join(root, 'reference/page.html'), output: 'out/report.pdf' }
    expect(await outcome(setup({ adapter, policy, references: [join(root, 'reference')] }), input)).toBe('passes')
    expect(await outcome(setup({ adapter, policy, references: [join(root, 'ref')] }), input)).toBe('asks')
    expect(await outcome(setup({ adapter: openCode, policy: { ...STOP_ALL, autoAllowTools: ['Edit'] }, references: [join(root, 'reference')] }), input)).toBe('asks')
  })
})
