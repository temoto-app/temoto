/**
 * Write proposals at the gateway (TODO 1392 stage 3a, ARCHITECTURE 6.2.6.1): what an unattended trigger conversation's call to a proposable tool does.
 * The call is turned into a proposal and **never run**, **never asked in the approval inbox** (so nothing automatic - full delegation, Always allowed, role tables - can settle it),
 * and every refusal is a fixed sentence plus a `system` denial row. Uses neither the model nor Electron.
 */
import { describe, expect, it } from 'vitest'
import {
  GatewayRequests,
  PROPOSAL_QUEUED_MESSAGE,
  PROPOSAL_REFUSED_MESSAGE,
  UNATTENDED_DENIED_MESSAGE,
  type GatewayRequestHost
} from '../src/main/session/gateway-requests.js'
import type { ApprovalRequestInput } from '../src/main/approval/broker.js'
import type { ResolvedPluginTool } from '../src/main/plugin/tools.js'
import type { ProposeResult } from '../src/main/proposal/service.js'
import type { AiosEvent } from '../src/shared/agent.js'
import { GATEWAY_TOOL_PREFIX, type Thread } from '../src/shared/thread.js'

const TOOL: ResolvedPluginTool = {
  pluginId: 'aios.gmail',
  exposedName: 'aios_gmail__createReplyDraft',
  declaration: {
    name: 'createReplyDraft',
    description: 'd',
    inputSchema: {},
    sideEffect: true,
    proposal: { eventKeyArg: 'threadId', bodyArg: 'body' }
  } as unknown as ResolvedPluginTool['declaration'],
  sideEffect: true,
  pendingConsent: [],
  consentTargets: [],
  bundled: true,
  fingerprint: 'a'.repeat(64),
  identity: 'bundled'
}

const ARGS = { threadId: 'abc', body: 'hello' }

interface Flags {
  readOnly: boolean
  drill?: boolean
  canPropose: boolean
  result?: ProposeResult
  /** An approval inbox that would say yes to anything (full delegation / Always allowed). */
  answerAllowed?: boolean
}

function probe(flags: Flags) {
  const asked: ApprovalRequestInput[] = []
  const ran: unknown[] = []
  const proposed: unknown[] = []
  const events: AiosEvent[] = []
  const thread = { id: 't1', title: 'T', backend: 'x', cwdUri: 'file:///tmp', worktreeUri: null, approvalStrict: false, lastViewerUri: null, ...(flags.drill ? { drill: {} } : {}) } as unknown as Thread
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: () => 't1',
    getThread: () => thread,
    getAdapter: () => undefined,
    getLive: () => undefined,
    isQueueAwaitingResult: () => false,
    hasPlanMode: () => false,
    clearPlanMode: () => undefined,
    subtaskOfToolUse: () => null,
    record: (_threadId, event) => events.push(event),
    emitThread: () => undefined,
    requestApproval: async (input) => {
      asked.push(input)
      return { allowed: flags.answerAllowed === true, by: 'default', message: '' } as never
    },
    cancelApprovalRequest: () => false,
    isUnattendedReadOnly: () => flags.readOnly,
    isUnattendedTurn: () => flags.readOnly,
    isDrill: () => flags.drill === true,
    pluginTools: {
      list: () => [],
      lookup: (name: string) => (name === TOOL.exposedName ? TOOL : null),
      prepare: () => ({ ok: true, tool: TOOL, args: ARGS }),
      recordDenied: () => undefined,
      run: async (...args: unknown[]) => {
        ran.push(args)
        return { text: 'created' }
      },
      grantConsent: () => true
    } as unknown as GatewayRequestHost['pluginTools'],
    proposals: {
      canPropose: () => flags.canPropose,
      propose: async (...args) => {
        proposed.push(args)
        return flags.result ?? { kind: 'created', id: 7 }
      }
    }
  }
  return { requests: new GatewayRequests(host as GatewayRequestHost), asked, ran, proposed, events }
}

const approveRequest = { sessionId: 's1', kind: 'approve', payload: { toolName: `${GATEWAY_TOOL_PREFIX}${TOOL.exposedName}`, input: ARGS, toolUseId: 'tu-1' } }
const callRequest = { sessionId: 's1', kind: 'pluginTool', payload: { name: TOOL.exposedName, arguments: ARGS, toolUseId: 'tu-1' } }

describe('an unattended call to a proposable tool becomes a proposal', () => {
  it('the approval stage lets it reach the tool stage without asking; the tool stage queues it and never runs it', async () => {
    const p = probe({ readOnly: true, canPropose: true, answerAllowed: true })
    expect(await p.requests.handle(approveRequest)).toEqual({ allowed: true, message: '' })
    const result = await p.requests.handle(callRequest)
    expect(result).toEqual({ proposed: 7, executed: false, message: PROPOSAL_QUEUED_MESSAGE })
    expect(p.proposed).toHaveLength(1)
    expect(p.ran).toEqual([])
    // Not in the approval inbox: an inbox that says yes to everything (full delegation, Always allowed, a role table) was never asked.
    expect(p.asked).toEqual([])
  })

  it('a repeated identical call says so and does not queue a second one', async () => {
    const p = probe({ readOnly: true, canPropose: true, result: { kind: 'duplicate', id: 7 } })
    expect(await p.requests.handle(callRequest)).toMatchObject({ proposed: 7, executed: false, duplicate: true })
    expect(p.ran).toEqual([])
  })

  it('a refusal tells the model a fixed sentence (not done, nothing queued) and leaves a system denial in the timeline', async () => {
    const p = probe({ readOnly: true, canPropose: true, result: { kind: 'refused', reason: 'secret-read' } })
    expect(await p.requests.handle(callRequest)).toEqual({ error: PROPOSAL_REFUSED_MESSAGE, executed: false })
    expect(p.ran).toEqual([])
    expect(p.asked).toEqual([])
    expect(JSON.stringify(p.events)).not.toContain('hello')
    const decided = p.events.filter((event) => event.kind === 'permission_request' && event.payload.outcome.kind === 'denied')
    expect(decided).toHaveLength(1)
    expect(decided[0]?.kind === 'permission_request' && decided[0].payload.outcome).toMatchObject({ kind: 'denied', by: 'system', message: 'approval-denied-proposal' })
  })

  it('a throw inside the service is a refusal, not a run', async () => {
    const p = probe({ readOnly: true, canPropose: true })
    const host = (p.requests as unknown as { host: GatewayRequestHost }).host
    host.proposals = { canPropose: () => true, propose: async () => { throw new Error('boom') } }
    expect(await p.requests.handle(callRequest)).toEqual({ error: PROPOSAL_REFUSED_MESSAGE, executed: false })
    expect(p.ran).toEqual([])
  })

  it('a tool the rule does not let it propose is refused as before (the unattended text), nothing queued or run', async () => {
    const p = probe({ readOnly: true, canPropose: false })
    expect(await p.requests.handle(approveRequest)).toMatchObject({ allowed: false, message: UNATTENDED_DENIED_MESSAGE })
    expect(await p.requests.handle(callRequest)).toEqual({ error: UNATTENDED_DENIED_MESSAGE })
    expect(p.proposed).toEqual([])
    expect(p.ran).toEqual([])
    expect(p.asked).toEqual([])
  })

  it('a drill never proposes (it stops everything outside the read-only list)', async () => {
    const p = probe({ readOnly: true, drill: true, canPropose: true })
    expect(await p.requests.handle(approveRequest)).toMatchObject({ allowed: false })
    const result = await p.requests.handle(callRequest)
    expect(result).toHaveProperty('error')
    expect(p.proposed).toEqual([])
    expect(p.ran).toEqual([])
  })

  it('a conversation a person is in keeps the usual behaviour: the side-effect tool asks in the inbox every time (and is not a proposal)', async () => {
    const p = probe({ readOnly: false, canPropose: true, answerAllowed: false })
    await p.requests.handle(callRequest)
    expect(p.proposed).toEqual([])
    expect(p.asked).toHaveLength(1)
    expect(p.ran).toEqual([])
  })
})
