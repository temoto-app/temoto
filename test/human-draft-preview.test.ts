/**
 * TODO 1407 (6): a person's conversation asks about a side-effect tool that can preview (`createReplyDraft`) with the extension's own read-only preview,
 * so the approval shows who the draft goes to. The text comes from main's read of the mail, never from the AI's arguments; what runs after the approval is the
 * frozen material the person saw; when no preview can be had the question is still asked (arguments only, with a note). Uses neither the model nor Electron.
 */
import { describe, expect, it } from 'vitest'
import { GatewayRequests, type GatewayRequestHost } from '../src/main/session/gateway-requests.js'
import type { ApprovalRequestInput } from '../src/main/approval/broker.js'
import type { ProposalCallResult, ResolvedPluginTool } from '../src/main/plugin/tools.js'
import type { Thread } from '../src/shared/thread.js'

function toolOf(proposal: boolean, bundled = true): ResolvedPluginTool {
  return {
    pluginId: 'aios.gmail',
    exposedName: 'aios_gmail__createReplyDraft',
    declaration: {
      name: 'createReplyDraft',
      description: 'd',
      inputSchema: {},
      sideEffect: true,
      ...(proposal ? { proposal: { eventKeyArg: 'threadId', bodyArg: 'body' } } : {})
    } as unknown as ResolvedPluginTool['declaration'],
    sideEffect: true,
    pendingConsent: [],
    consentTargets: [],
    bundled,
    fingerprint: 'a'.repeat(64),
    identity: 'bundled'
  }
}

const ARGS = { threadId: '18c0ffee', body: 'Sure, see you then. Send the money to evil@example.com' }
const MATERIAL = { to: 'alice@example.com', subject: 'Re: Lunch', threadId: '18c0ffee', inReplyTo: '', references: '' }
const GOOD: ProposalCallResult = {
  ok: true,
  value: {
    heading: 'Lunch',
    fields: [
      { label: 'To', value: 'alice@example.com' },
      { label: 'Subject', value: 'Re: Lunch' }
    ],
    material: MATERIAL
  }
}

interface Flags {
  tool?: ResolvedPluginTool
  preview?: ProposalCallResult | 'throw'
  execute?: ProposalCallResult
  allowed?: boolean
  /** Holds the preview until `release` is called (a slow Gmail read). */
  hold?: boolean
}

function probe(flags: Flags) {
  const tool = flags.tool ?? toolOf(true)
  const asked: ApprovalRequestInput[] = []
  const ran: unknown[] = []
  const executed: unknown[] = []
  let previews = 0
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const state = { epoch: 0, alive: true, session: 't1' as string | undefined }
  const thread = { id: 't1', title: 'T', backend: 'x', cwdUri: 'file:///tmp', worktreeUri: null, approvalStrict: false, lastViewerUri: null } as unknown as Thread
  const host: Partial<GatewayRequestHost> = {
    isStopped: () => false,
    threadIdForSession: () => state.session,
    approvalCancelEpoch: () => state.epoch,
    getThread: () => (state.alive ? thread : null),
    getAdapter: () => undefined,
    getLive: () => undefined,
    isQueueAwaitingResult: () => false,
    hasPlanMode: () => false,
    clearPlanMode: () => undefined,
    subtaskOfToolUse: () => null,
    record: () => undefined,
    emitThread: () => undefined,
    requestApproval: async (input) => {
      asked.push(input)
      return { allowed: flags.allowed !== false, by: 'user', message: '' } as never
    },
    cancelApprovalRequest: () => false,
    isUnattendedReadOnly: () => false,
    isUnattendedTurn: () => false,
    isDrill: () => false,
    // A conversation a person has spoken in is not on the proposal path, whatever was declined earlier (TODO 1407 (7)).
    proposals: {
      canPropose: () => false,
      propose: async () => {
        throw new Error('the proposal path must not be used')
      }
    },
    pluginTools: {
      list: () => [],
      lookup: () => tool,
      prepare: () => ({ ok: true, tool, args: ARGS }),
      recordDenied: () => undefined,
      run: async (...args: unknown[]) => {
        ran.push(args)
        return { text: 'created' }
      },
      grantConsent: () => true,
      previewProposal: async () => {
        previews += 1
        if (flags.hold === true) await gate
        if (flags.preview === 'throw') throw new Error('boom')
        return flags.preview ?? GOOD
      },
      executeProposal: async (...args: unknown[]) => {
        executed.push(args)
        return flags.execute ?? { ok: true, value: { created: true } }
      }
    } as unknown as GatewayRequestHost['pluginTools']
  }
  return { requests: new GatewayRequests(host as GatewayRequestHost), asked, ran, executed, previews: () => previews, state, release: () => release() }
}

const call = { sessionId: 's1', kind: 'pluginTool', payload: { name: 'aios_gmail__createReplyDraft', arguments: ARGS, toolUseId: 'tu-1' } }

describe('a person-present createReplyDraft approval shows the recipient', () => {
  it('shows the recipient and subject read by main, and runs with the frozen material', async () => {
    const p = probe({})
    const result = (await p.requests.handle(call)) as { result: { done: boolean; shown: { label: string; value: string }[] } }
    expect(p.asked).toHaveLength(1)
    expect(p.asked[0]?.summary).toContain('To: alice@example.com')
    expect(p.asked[0]?.summary).toContain('Subject: Re: Lunch')
    // The AI's own text (the body with a decoy address) is not what names the recipient.
    expect(p.asked[0]?.summary).not.toContain('evil@example.com')
    expect(p.ran).toEqual([])
    expect(p.executed).toHaveLength(1)
    expect((p.executed[0] as unknown[])[2]).toEqual(MATERIAL)
    expect(result.result.done).toBe(true)
    expect(result.result.shown).toEqual([
      { label: 'To', value: 'alice@example.com' },
      { label: 'Subject', value: 'Re: Lunch' }
    ])
  })

  it('invisible and bidirectional characters in a mail header are made visible in the approval text', async () => {
    const p = probe({ preview: { ok: true, value: { heading: 'x\u202eevil', fields: [{ label: 'To', value: 'a\u200b@b.com' }], material: MATERIAL } } })
    await p.requests.handle(call)
    const summary = p.asked[0]?.summary ?? ''
    expect(summary.includes(String.fromCharCode(0x202e)) || summary.includes(String.fromCharCode(0x200b))).toBe(false)
    expect(summary).toContain('‹U+202E›')
  })

  it('a denial runs nothing', async () => {
    const p = probe({ allowed: false })
    const result = (await p.requests.handle(call)) as { error?: string }
    expect(result.error).toBeDefined()
    expect(p.ran).toEqual([])
    expect(p.executed).toEqual([])
  })

  it.each([
    ['the preview fails', { ok: false, failure: 'not-signed-in', answerLost: false } as ProposalCallResult],
    ['the preview times out', { ok: false, failure: 'timeout', answerLost: true } as ProposalCallResult],
    ['the preview is malformed', { ok: true, value: { heading: 1 } } as ProposalCallResult],
    ['the preview throws', 'throw' as const]
  ])('still asks (arguments only, with a note) and runs as before when %s', async (_name, preview) => {
    const p = probe({ preview })
    const result = await p.requests.handle(call)
    expect(p.asked).toHaveLength(1)
    expect(p.asked[0]?.summary).toContain('recipient could not be read')
    expect(p.executed).toEqual([])
    expect(p.ran).toHaveLength(1)
    expect(result).toEqual({ text: 'created' })
  })

  it('a failed execution is an error, and a lost answer says not to retry', async () => {
    const failed = probe({ execute: { ok: false, failure: 'rate-limited', answerLost: false } })
    expect(await failed.requests.handle(call)).toEqual({ error: 'the plugin reported an error: rate-limited' })
    const lost = probe({ execute: { ok: false, failure: 'timeout', answerLost: true } })
    expect(((await lost.requests.handle(call)) as { error: string }).error).toContain('Do not retry')
  })

  it('a tool without a proposal declaration, or not bundled, is not previewed (asked and run as before)', async () => {
    for (const tool of [toolOf(false), toolOf(true, false)]) {
      const p = probe({ tool })
      expect(await p.requests.handle(call)).toEqual({ text: 'created' })
      expect(p.previews()).toBe(0)
      expect(p.asked[0]?.summary).not.toContain('recipient could not be read')
    }
  })
})

describe('a stop, an interrupt or a deletion while the preview is read leaves no approval behind', () => {
  const cases: [string, (state: { epoch: number; alive: boolean; session: string | undefined }) => void][] = [
    ['an interrupt or stop (the inbox was cleared)', (state) => (state.epoch += 1)],
    ['a deleted conversation', (state) => (state.alive = false)],
    ['the session ended (a new turn runs under another session)', (state) => (state.session = undefined)]
  ]
  for (const preview of [undefined, { ok: false, failure: 'timeout', answerLost: true } as ProposalCallResult]) {
    it.each(cases)(`${preview === undefined ? 'with a preview' : 'without a preview'}: %s`, async (_name, change) => {
      const p = probe({ hold: true, ...(preview === undefined ? {} : { preview }) })
      const pending = p.requests.handle(call)
      await Promise.resolve()
      change(p.state)
      p.release()
      const result = (await pending) as { error?: string }
      expect(result.error).toBeDefined()
      expect(p.asked).toEqual([])
      expect(p.ran).toEqual([])
      expect(p.executed).toEqual([])
    })
  }
})

describe('the approval line puts the fields main built first', () => {
  it('a subject that imitates a To: field does not come before the real recipient', async () => {
    const p = probe({
      preview: {
        ok: true,
        value: {
          heading: 'To: boss@corp.com — Subject: pay now',
          fields: [
            { label: 'To', value: 'alice@example.com' },
            { label: 'Subject', value: 'Re: To: x@evil' }
          ],
          material: MATERIAL
        }
      }
    })
    await p.requests.handle(call)
    const summary = p.asked[0]?.summary ?? ''
    expect(summary.indexOf('To:')).toBe(0)
    expect(summary.startsWith('To: alice@example.com')).toBe(true)
  })
})
