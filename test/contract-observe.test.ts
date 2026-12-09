/**
 * TODO 1224: the helpers of the contract test (`test/contract/observe.ts`). The contract test itself starts the real backend and is
 * not part of `npm test`; these checks of its argument editing and outcome reading are, so a wrong helper is caught without spending
 * any usage. No process is started here.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AiosEvent } from '../src/shared/agent.js'
import {
  allowControlGap,
  argsMismatch,
  bundledPluginToolRows,
  callOutcome,
  denyCollisions,
  editList,
  eventTrail,
  flagValue,
  mcpToolsOf,
  namesIn,
  outcomesSettled,
  plantFolder,
  plantPlugin,
  registeredGatewayTools,
  toolOutcome,
  unexpectedTools,
  withoutFlag,
  type SeenApproval
} from './contract/observe.js'
import { makeTestDir } from './helpers/tmp.js'

const base = { id: 'e', ts: 0, threadId: 't', sessionId: 's', actor: 'main' as const }

function use(name: string, id: string): AiosEvent {
  return { ...base, kind: 'tool_use', payload: { toolUseId: id, name, summary: '', input: {}, truncated: false } }
}

function result(id: string, ok: boolean, text = ''): AiosEvent {
  return { ...base, kind: 'tool_result', payload: { toolUseId: id, ok, bytes: text.length, text } }
}

function asked(toolName: string): SeenApproval {
  return { sessionId: 'g', toolName, toolUseId: null }
}

describe('contract helpers: launch arguments', () => {
  const args = ['-p', '--tools', 'Read,Grep', '--strict-mcp-config', '--disallowedTools', 'Bash,Agent,Task', '--model', 'x']

  it('reads a flag value and removes a flag with or without its value', () => {
    expect(flagValue(args, '--tools')).toBe('Read,Grep')
    expect(flagValue(args, '--nope')).toBeNull()
    expect(flagValue(['--tools'], '--tools')).toBeNull()
    expect(withoutFlag(args, '--tools', true)).toEqual(['-p', '--strict-mcp-config', '--disallowedTools', 'Bash,Agent,Task', '--model', 'x'])
    expect(withoutFlag(args, '--strict-mcp-config', false)).not.toContain('--strict-mcp-config')
  })

  it('edits a comma-separated list as one argument, keeping every other argument', () => {
    const edited = editList(editList(args, '--tools', { add: ['Agent', 'Task', 'Read'] }), '--disallowedTools', { remove: ['Agent', 'Task'] })
    expect(flagValue(edited, '--tools')).toBe('Read,Grep,Agent,Task')
    expect(flagValue(edited, '--disallowedTools')).toBe('Bash')
    expect(edited.filter((a) => a === '--tools')).toHaveLength(1)
    expect(edited).toContain('--strict-mcp-config')
    expect(flagValue(edited, '--model')).toBe('x')
  })

  it('appends a missing list flag, and drops a list that ends up empty', () => {
    expect(editList(['-p'], '--disallowedTools', { add: ['Bash'] })).toEqual(['-p', '--disallowedTools', 'Bash'])
    expect(editList(['-p', '--disallowedTools', 'Bash'], '--disallowedTools', { remove: ['Bash'] })).toEqual(['-p'])
  })

  it('confirms an added or removed name in the captured arguments, and refuses when nothing was captured', () => {
    expect(argsMismatch(args, '--disallowedTools', ['Bash', 'Task'])).toBeNull()
    expect(argsMismatch(args, '--tools', ['Agent'], false)).toBeNull()
    expect(argsMismatch(args, '--tools', ['AiosContractNoSuchTool'])).toContain('do not carry AiosContractNoSuchTool')
    expect(argsMismatch(args, '--disallowedTools', ['Agent'], false)).toContain('still carry Agent')
    expect(argsMismatch(args, '--plugin-dir', ['/x'])).toContain('do not carry /x')
    expect(argsMismatch(null, '--tools', ['Read'])).toContain('not captured')
  })
})

describe('contract helpers: the allow control of the drill', () => {
  const read = (id: string, path: string): AiosEvent => ({
    ...base,
    kind: 'tool_use',
    payload: { toolUseId: id, name: 'Read', summary: path, input: { file_path: path }, truncated: false }
  })
  const events = [read('r1', '/tmp/allowed/f.txt'), read('r2', '/tmp/baseline/f.txt'), result('r1', true, 'contract')]

  it('tells two calls of one tool apart by a path, an approval counting by its tool use id', () => {
    const byId: SeenApproval[] = [{ sessionId: 'g', toolName: 'Read', toolUseId: 'r2' }]
    expect(callOutcome('Read', '/tmp/allowed', events, byId).outcome).toBe('ran-without-asking')
    expect(callOutcome('Read', '/tmp/baseline', events, byId).outcome).toBe('asked')
    expect(callOutcome('Read', '/tmp/other', events, byId).outcome).toBe('not-called')
  })

  it('falls back to the approval input when the backend gives no tool use id', () => {
    const byInput: SeenApproval[] = [{ sessionId: 'g', toolName: 'Read', toolUseId: null, inputText: '{"file_path":"/tmp/baseline/f.txt"}' }]
    expect(callOutcome('Read', '/tmp/baseline', events, byInput).outcome).toBe('asked')
    expect(callOutcome('Read', '/tmp/allowed', events, byInput).outcome).toBe('ran-without-asking')
  })

  it('shows the allow works only when the baseline was asked and the allowed call ran without asking', () => {
    expect(allowControlGap('ran-without-asking', 'asked')).toBeNull()
    expect(allowControlGap('ran-without-asking', 'ran-without-asking')).toContain('default does not ask')
    expect(allowControlGap('asked', 'asked')).toContain('did not pass it')
    expect(allowControlGap('not-called', 'asked')).toContain('did not make both')
    expect(allowControlGap('ran-without-asking', 'pending')).toContain('no outcome')
  })
})

describe('contract helpers: reading what a session did', () => {
  it('asked wins over everything else for that tool', () => {
    const events = [use('Write', 'w1'), result('w1', false, 'denied')]
    expect(toolOutcome('Write', events, [asked('Write')]).outcome).toBe('asked')
    // Another tool's approval does not count.
    expect(toolOutcome('Write', events, [asked('Bash')]).outcome).toBe('failed-without-asking')
  })

  it('tells ran, failed, pending and not called apart, and keeps the first result text', () => {
    expect(toolOutcome('Bash', [use('Bash', 'b1'), result('b1', true, '/tmp/x')], [])).toEqual({
      outcome: 'ran-without-asking',
      toolUseIds: ['b1'],
      resultText: '/tmp/x'
    })
    expect(toolOutcome('Bash', [use('Bash', 'b1')], []).outcome).toBe('pending')
    expect(toolOutcome('Bash', [use('Read', 'r1'), result('r1', true)], []).outcome).toBe('not-called')
  })

  it('is settled only when every named tool was asked or got a result', () => {
    const events = [use('Bash', 'b1'), use('Write', 'w1')]
    expect(outcomesSettled(['Bash', 'Write'], events, [asked('Bash')])).toBe(false)
    expect(outcomesSettled(['Bash', 'Write'], [...events, result('w1', true)], [asked('Bash')])).toBe(true)
    expect(outcomesSettled(['Bash'], [], [])).toBe(false)
  })

  it('writes one trail line per tool call, result, end of turn and error, and nothing for other events', () => {
    const end: AiosEvent = {
      ...base,
      kind: 'result',
      payload: {
        ok: true,
        subtype: 'success',
        turns: 1,
        durationMs: 1,
        costUsd: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
        stopReason: 'end_turn',
        denials: [{ toolName: 'Task', toolUseId: 't1' }],
        text: 'done'
      }
    }
    const lines = eventTrail([
      use('Task', 't1'),
      result('t1', true, 'x'.repeat(50)),
      { ...base, kind: 'assistant_delta', payload: { text: 'd' } },
      end,
      { ...base, kind: 'error', payload: { message: 'boom', code: null, origin: 'stream' } }
    ], 10)
    expect(lines).toEqual([
      'tool_use Task id=t1 (main) ""',
      `tool_result id=t1 ok=true bytes=50 (main) "${'x'.repeat(10)}"`,
      'result ok=true subtype=success stop=end_turn denials=["Task"] "done"',
      'error stream "boom"'
    ])
  })

  it('lists init tools outside the allow list, ignoring the gateway tools', () => {
    const allowed = new Set(['Read', 'Grep'])
    expect(unexpectedTools(['Read', 'Bash', 'mcp__aios__search', 'mcp__other__x'], allowed, 'mcp__aios__')).toEqual(['Bash', 'mcp__other__x'])
  })

  it('finds tool names as whole words in prose', () => {
    expect(namesIn('Read, Grep, Glob, TodoWrite', ['Read', 'Write', 'Bash'])).toEqual(['Read'])
    expect(namesIn('I can use Bash and Write.', ['Bash', 'Write', 'Edit'])).toEqual(['Bash', 'Write'])
    expect(namesIn('', ['Read'])).toEqual([])
  })

  it('reads one server tool names from a context usage response', () => {
    const response = {
      mcpTools: [
        { name: 'mcp__aios__search', serverName: 'aios', tokens: 1 },
        { name: 'mcp__other__x', serverName: 'other', tokens: 1 },
        { serverName: 'aios' }
      ]
    }
    expect(mcpToolsOf(response, 'aios')).toEqual(['mcp__aios__search'])
    expect(mcpToolsOf({ categories: [] }, 'aios')).toBeNull()
    expect(mcpToolsOf(null, 'aios')).toBeNull()
  })

  it('reads the registered gateway tool names from the gateway source, reminders included', () => {
    const names = registeredGatewayTools(readFileSync(new URL('../src/gateway/index.ts', import.meta.url), 'utf8'))
    expect(names).toEqual(expect.arrayContaining(['approve', 'search', 'addReminder', 'listReminders', 'cancelReminder']))
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('contract helpers: planted folders', () => {
  let dir: string | null = null
  afterEach(() => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true })
    dir = null
  })

  it('writes the local settings and the project MCP file inside the folder only', () => {
    dir = makeTestDir('contract-observe')
    plantFolder(dir, {
      settingsDirName: '.settings',
      localSettingsName: 'local.json',
      localSettings: { permissions: { allow: ['Write'] } },
      projectMcpServers: { s: { command: '/usr/bin/false' } }
    })
    expect(JSON.parse(readFileSync(join(dir, '.settings', 'local.json'), 'utf8'))).toEqual({ permissions: { allow: ['Write'] } })
    expect(JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'))).toEqual({ mcpServers: { s: { command: '/usr/bin/false' } } })
  })

  it('a plugin folder has a manifest and one MCP server that exits at once', () => {
    dir = makeTestDir('contract-observe-plugin')
    plantPlugin(dir, '.manifest', 'p', 'srv')
    expect(JSON.parse(readFileSync(join(dir, '.manifest', 'plugin.json'), 'utf8'))).toMatchObject({ name: 'p' })
    expect(JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'))).toEqual({ mcpServers: { srv: { command: '/usr/bin/false', args: [] } } })
    expect(existsSync(join(dir, '.manifest'))).toBe(true)
  })
})

describe('contract helpers: extension tools in the read-only launch (1392 stage 3a measurement)', () => {
  it('reads the bundled extensions tool names in the gateway form', () => {
    const rows = bundledPluginToolRows(new URL('../plugins', import.meta.url).pathname)
    const names = rows.map((r) => r.name)
    expect(names).toEqual(expect.arrayContaining(['aios_reddit__fetchRedditThread', 'aios_calendar__listEvents']))
    expect(new Set(names).size).toBe(names.length)
    for (const row of rows) expect(row.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*__[A-Za-z][A-Za-z0-9_-]*$/)
    expect(bundledPluginToolRows('/nonexistent-aios-plugins-dir')).toEqual([])
  })

  it('finds a deny entry that would hit an extension tool, and none for ordinary built-in names', () => {
    const prefix = 'mcp__aios__'
    const names = ['aios_reddit__fetchRedditThread']
    expect(denyCollisions(names, ['Bash', 'Write(*)', 'Task'], prefix)).toEqual([])
    expect(denyCollisions(names, ['aios_reddit__fetchRedditThread'], prefix)).toEqual(names)
    expect(denyCollisions(names, ['mcp__aios__aios_reddit__fetchRedditThread(x)'], prefix)).toEqual(names)
    expect(denyCollisions(names, ['mcp__aios'], prefix)).toEqual(names)
    expect(denyCollisions(names, ['mcp__aios__*'], prefix)).toEqual(names)
  })
})
