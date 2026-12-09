/**
 * The plugin-host side of `aios.gmail` (TODO 952 stage 2, ARCHITECTURE 7.5 / 6.2.4).
 *
 * **This code does not run in main** (constraint 8). It reaches Gmail only through `api.net.fetch` (Broker; the allowed host is `gmail.googleapis.com`,
 * and the Broker attaches the token when given the credential name `google:gmail.modify`), and stores locally only through `api.index.put` (the canonical copy is main's
 * `plugin_documents`, the index lives in the index process). Tasks are called by aios's `JobScheduler` (no timers of its own).
 */
import type { PluginModule, PluginTaskArg } from '@shared/plugin.js'
import { executeReplyDraft, previewReplyDraft, proposalError } from './draft.js'
import { runSync } from './sync.js'

function readArg(arg: unknown): PluginTaskArg {
  const record = (typeof arg === 'object' && arg !== null ? arg : {}) as Record<string, unknown>
  const state = record['state']
  const reason = record['reason']
  return {
    state: typeof state === 'object' && state !== null && !Array.isArray(state) ? (state as PluginTaskArg['state']) : null,
    reason: reason === 'idle' || reason === 'manual' ? reason : 'scheduled'
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

const plugin: PluginModule = {
  tasks: {
    sync: (arg, api) => runSync(readArg(arg), api)
  },
  mcp: {
    // Called only by a person's own turn, after the approval inbox asked (sideEffect). An unattended trigger conversation never reaches this: aios turns its call into a proposal.
    createReplyDraft: async (args, api) => {
      const input = record(args)
      const preview = await previewReplyDraft(api, input)
      await executeReplyDraft(api, input, preview.material)
      return { drafted: true, to: preview.material.to, subject: preview.material.subject, note: 'A draft was created in Gmail. It was not sent.' }
    }
  },
  proposals: {
    // TODO 1392 stage 3a: preview is read-only (who the reply goes to, from the mail itself); execute runs only after a person approved the frozen proposal.
    createReplyDraft: async (arg, api) => {
      const input = record(arg)
      const args = record(input['args'])
      if (input['phase'] === 'preview') return previewReplyDraft(api, args)
      if (input['phase'] === 'execute') return executeReplyDraft(api, args, input['material'])
      throw proposalError('rejected')
    }
  }
}

export default plugin
