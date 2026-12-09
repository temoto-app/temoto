/**
 * TODO 1392 review fix: the AI's text of a proposable tool call is kept only in the proposal row, including a call that comes from a child agent
 * (whose `summary` the timeline otherwise keeps), and a refused proposal call leaves no arguments in its permission rows.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import type { AiosEvent } from '../src/shared/agent.js'
import { runMigrations } from '../src/common/migrations.js'
import { ThreadStore } from '../src/main/session/store.js'

describe('a proposal tool call in the timeline', () => {
  let db: Db
  let store: ThreadStore
  beforeEach(() => {
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    store = new ThreadStore(db, '/Users/tester')
    store.isProposalTool = (name) => name === 'mcp__aios__aios_gmail__createReplyDraft'
    store.createThread({ id: 'thread-1', title: 't', cwd: '/Users/tester/work', allowedDirs: [], retention: 'forever', backend: 'agent-cli', modelId: null, thinking: null })
  })
  afterEach(() => db.close())

  const use = (actor: 'main' | 'subagent', name: string): AiosEvent => ({
    id: `e-${actor}-${name}`,
    sessionId: 's',
    threadId: 'thread-1',
    ts: 1,
    actor,
    kind: 'tool_use',
    payload: { toolUseId: `tu-${actor}`, name, summary: 'Dear Alice, the secret plan body', input: { threadId: 'x', body: 'Dear Alice, the secret plan body' }, truncated: false }
  } as AiosEvent)

  it.each(['main', 'subagent'] as const)('keeps no arguments and no summary (%s)', (actor) => {
    const thread = store.getThread('thread-1')
    if (thread === null) throw new Error('no thread')
    store.appendEvents(thread, 's', [use(actor, 'mcp__aios__aios_gmail__createReplyDraft')])
    const saved = store.readTimeline('thread-1').find((e) => e.kind === 'tool_use')
    expect(JSON.stringify(saved)).not.toContain('secret plan body')
  })

  it('another tool of a child agent keeps its one-line summary as before', () => {
    const thread = store.getThread('thread-1')
    if (thread === null) throw new Error('no thread')
    store.appendEvents(thread, 's', [use('subagent', 'Read')])
    const saved = store.readTimeline('thread-1').find((e) => e.kind === 'tool_use')
    expect(JSON.stringify(saved)).toContain('secret plan body')
  })
})
