/**
 * The list and past parts of transcripts (item 111, ARCHITECTURE.md 4.5.9). On the Adapter side.
 * ('Continue in terminal' resume command was removed in item 162.)
 *
 * It runs the real `TranscriptReader` pointed at transcripts in a temp directory (`<home>/.claude/projects/<dir>/<sid>.jsonl`). Neither the CLI nor a model is called. The line shapes mirror the real CLI 2.1.280 transcript (from this machine): `user` / `assistant` (`uuid` / `cwd` / `sessionId` / `isSidechain` / `isMeta`), `ai-title`, and `queue-operation` (a line that is not a conversation).
 *
 * What is pinned down:
 * - List: session id / cwd / title (`ai-title`) / first message / model of the last response / size. Child transcripts (all sidechain) and transcripts without a conversation do not appear. Most recent first.
 * - Past parts: only the lines up to the read-through point (`limit`). For user / assistant bodies, tool_use, and tool_result, only the length. Sidechain and meta lines do not appear. The id starts with `transcript:`.
 * - `describeUri`: can be turned back into the file from an index hit's `uri`.
 * - `filterOwnedTranscript`: conversations aios owns are not included / up to the read-through point.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TranscriptReader } from '../src/main/session/adapter/transcript.js'
import { loadBackendPaths, loadCompatTable } from '../src/main/session/adapter/compat.js'
import { filterOwnedTranscript } from '../src/main/index/client.js'
import { TRANSCRIPT_EVENT_ID_PREFIX } from '../src/shared/thread.js'

let home: string
let projects: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aios-transcript-H-'))
  const configured = loadBackendPaths().transcriptDir
  projects = join(home, configured.replace(/^~\//, ''))
  mkdirSync(projects, { recursive: true })
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

interface LineOptions {
  readonly sidechain?: boolean
  readonly meta?: boolean
  readonly model?: string
  readonly ts?: string
}

function userLine(sid: string, cwd: string, uuid: string, text: string | unknown[], options: LineOptions = {}): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: options.sidechain === true,
    ...(options.meta === true ? { isMeta: true } : {}),
    type: 'user',
    message: { role: 'user', content: typeof text === 'string' ? text : text },
    uuid,
    timestamp: options.ts ?? '2026-09-27T01:00:00.000Z',
    cwd,
    sessionId: sid,
    version: '2.1.280'
  })
}

function assistantLine(sid: string, cwd: string, uuid: string, content: unknown[], options: LineOptions = {}): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: options.sidechain === true,
    type: 'assistant',
    message: { role: 'assistant', model: options.model ?? 'claude-sonnet-5', content, usage: { input_tokens: 1, output_tokens: 1 } },
    uuid,
    timestamp: options.ts ?? '2026-09-27T01:00:01.000Z',
    cwd,
    sessionId: sid,
    version: '2.1.280'
  })
}

function writeTranscript(project: string, sid: string, lines: readonly string[], mtimeMs?: number): string {
  const dir = join(projects, project)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sid}.jsonl`)
  writeFileSync(file, lines.join('\n') + '\n')
  if (mtimeMs !== undefined) utimesSync(file, new Date(mtimeMs), new Date(mtimeMs))
  return file
}

const CWD = '/Users/tester/work/app'
const SID = '11111111-1111-4111-8111-111111111111'

describe('the last response of the past part (TODO 1563 review)', () => {
  const FILE = `-Users-tester-work-app/${SID}.jsonl`
  const reply = (uuid: string, text = 'ok', options: LineOptions = {}): string =>
    assistantLine(SID, CWD, uuid, [{ type: 'text', text }], options)
  const bytes = (lines: readonly string[]): number => Buffer.byteLength(lines.join('\n') + '\n')

  it('is the last one up to the limit, also when the transcript is larger than what is read for display (16 MB)', async () => {
    const lines: string[] = []
    for (let i = 0; i < 200; i += 1) lines.push(userLine(SID, CWD, `u${i}`, 'q'), reply(`a${i}`, 'x'.repeat(100_000)))
    const limit = bytes(lines)
    expect(limit).toBeGreaterThan(16 * 1024 * 1024)
    writeTranscript('-Users-tester-work-app', SID, [...lines, userLine(SID, CWD, 'later', 'q'), reply('after-the-limit')])
    const reader = new TranscriptReader(home)
    expect(await reader.lastResponseId(FILE, limit)).toBe('a199')
    // What is read for display ends earlier: its last response must not be taken for the last one.
    const shown = await reader.readHistory(FILE, { threadId: 't1', sessionId: SID }, limit)
    const last = shown!.filter((e) => e.kind === 'assistant_text').at(-1)!
    expect(last.id).not.toContain('a199')
  })

  it('looks further back when the end is one long message, and gives up (null) when no response is within reach', async () => {
    const far = [reply('a1'), userLine(SID, CWD, 'u2', 'y'.repeat(1024 * 1024))]
    writeTranscript('-Users-tester-work-app', SID, far)
    expect(await new TranscriptReader(home).lastResponseId(FILE, bytes(far))).toBe('a1')
    const tooFar = [reply('a1'), ...Array.from({ length: 17 }, (_, i) => userLine(SID, CWD, `u${i}`, 'y'.repeat(1024 * 1024)))]
    writeTranscript('-Users-tester-work-app', SID, tooFar)
    expect(await new TranscriptReader(home).lastResponseId(FILE, bytes(tooFar))).toBeNull()
  })

  it('counts a tool call, not a child, an internal or an empty line; null without a response, an identifier or the file', async () => {
    const lines = [
      reply('a1'),
      assistantLine(SID, CWD, 'a2', [{ type: 'tool_use', id: 't', name: 'Read', input: {} }]),
      reply('child', 'x', { sidechain: true }),
      reply('blank', '  '),
      userLine(SID, CWD, 'u1', 'q')
    ]
    writeTranscript('-Users-tester-work-app', SID, lines)
    const reader = new TranscriptReader(home)
    expect(await reader.lastResponseId(FILE, bytes(lines))).toBe('a2')
    // Shorter than at the time of continuing: it was rewritten, so its end is not where the conversation was continued.
    expect(await reader.lastResponseId(FILE, bytes(lines) + 1)).toBeNull()
    expect(await reader.lastResponseId('nope/x.jsonl', 10)).toBeNull()
    const noId = [reply('a1'), JSON.stringify({ ...(JSON.parse(reply('x')) as object), uuid: undefined })]
    writeTranscript('-Users-tester-work-app', SID, noId)
    expect(await reader.lastResponseId(FILE, bytes(noId))).toBeNull()
    const asked = [userLine(SID, CWD, 'u1', 'q')]
    writeTranscript('-Users-tester-work-app', SID, asked)
    expect(await reader.lastResponseId(FILE, bytes(asked))).toBeNull()
  })
})

describe('transcript list (item 111)', () => {
  it('a secret across the cut of the first message is masked before the cut, because the message becomes a title (TODO 1530)', async () => {
    writeTranscript('-Users-tester-work-app', SID, [
      userLine(SID, CWD, 'u1', `${'x'.repeat(120)} postgres://user:${'S3cretSeed'.repeat(10)}@db/app`),
      assistantLine(SID, CWD, 'a1', [{ type: 'text', text: 'Yes' }])
    ], Date.now())
    const [found] = await new TranscriptReader(home).listSessions()
    expect(found!.firstPrompt).toBe(`${'x'.repeat(120)} postgres://user:[redacted]@db/app`)
  })

  it('reads session id, cwd, title, first message, the model of the last response, and size, most recent first', async () => {
    writeTranscript('-Users-tester-work-app', SID, [
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: SID }),
      userLine(SID, CWD, 'u1', [{ type: 'text', text: '  Fix the tests\nline 2 ' }]),
      assistantLine(SID, CWD, 'a1', [{ type: 'text', text: 'Yes' }], { model: 'claude-haiku-4-5-20251001' }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'Fix tests', sessionId: SID }),
      userLine(SID, CWD, 'u2', [{ type: 'text', text: 'Continue' }]),
      assistantLine(SID, CWD, 'a2', [{ type: 'text', text: 'Understood' }], { model: 'claude-sonnet-5' }),
      // The model name is not taken from the answer of a built-in command (which does not call the API).
      assistantLine(SID, CWD, 'a3', [{ type: 'text', text: 'cost' }], { model: loadCompatTable().streamEvents?.syntheticModel ?? '<synthetic>' })
    ], Date.now() - 60_000)
    const OTHER = '22222222-2222-4222-8222-222222222222'
    writeTranscript('-Users-tester-other', OTHER, [
      userLine(OTHER, '/Users/tester/other', 'u1', 'plain string prompt'),
      assistantLine(OTHER, '/Users/tester/other', 'a1', [{ type: 'text', text: 'ok' }])
    ], Date.now())

    const reader = new TranscriptReader(home)
    const sessions = await reader.listSessions()
    expect(sessions.map((s) => s.sessionId)).toEqual([OTHER, SID])
    const found = sessions[1]!
    expect(found.cwd).toBe(CWD)
    expect(found.title).toBe('Fix tests')
    expect(found.firstPrompt).toBe('Fix the tests line 2')
    expect(found.model).toBe('claude-sonnet-5')
    expect(found.uri).toBe(`transcript://-Users-tester-work-app/${SID}.jsonl`)
    expect(found.size).toBeGreaterThan(0)
    // A message whose body is a plain string also becomes the 'first message'. If there is no title, it is null.
    expect(sessions[0]!.firstPrompt).toBe('plain string prompt')
    expect(sessions[0]!.title).toBeNull()
    expect(await reader.findSession(SID)).toEqual(found)
    expect(await reader.findSession('nope')).toBeNull()
  })

  it('does not show or use transcripts of child agents (all sidechain), transcripts without a conversation, and messages that are command wrappers', async () => {
    const SIDE = '33333333-3333-4333-8333-333333333333'
    writeTranscript('-Users-tester-work-app', SIDE, [
      userLine(SIDE, CWD, 'u1', [{ type: 'text', text: 'child task' }], { sidechain: true }),
      assistantLine(SIDE, CWD, 'a1', [{ type: 'text', text: 'done' }], { sidechain: true })
    ])
    const EMPTY = '44444444-4444-4444-8444-444444444444'
    writeTranscript('-Users-tester-work-app', EMPTY, [
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: EMPTY })
    ])
    const CMD = '55555555-5555-4555-8555-555555555555'
    writeTranscript('-Users-tester-work-app', CMD, [
      userLine(CMD, CWD, 'u0', '<command-name>/model</command-name>'),
      userLine(CMD, CWD, 'u1', '<local-command-stdout>Set model</local-command-stdout>', { meta: true }),
      userLine(CMD, CWD, 'u2', [{ type: 'text', text: 'Main topic' }]),
      assistantLine(CMD, CWD, 'a1', [{ type: 'text', text: 'ok' }])
    ])
    const reader = new TranscriptReader(home)
    const sessions = await reader.listSessions()
    expect(sessions.map((s) => s.sessionId)).toEqual([CMD])
    expect(sessions[0]!.firstPrompt).toBe('Main topic')
  })

  it('even for a large transcript reads only the head and the tail, and picks up the title from the tail too', async () => {
    const filler = 'x'.repeat(1000)
    const lines = [userLine(SID, CWD, 'u1', [{ type: 'text', text: 'First' }])]
    for (let i = 0; i < 200; i++) {
      lines.push(assistantLine(SID, CWD, `a${i}`, [{ type: 'text', text: filler }], { model: 'claude-haiku-4-5-20251001' }))
    }
    lines.push(JSON.stringify({ type: 'ai-title', aiTitle: 'Tail title', sessionId: SID }))
    lines.push(assistantLine(SID, CWD, 'last', [{ type: 'text', text: 'Last' }], { model: 'claude-opus-5-5' }))
    writeTranscript('-Users-tester-work-app', SID, lines)
    const reader = new TranscriptReader(home)
    const found = await reader.findSession(SID)
    expect(found?.title).toBe('Tail title')
    expect(found?.model).toBe('claude-opus-5-5')
    expect(found?.firstPrompt).toBe('First')
  })

  it('describeUri: goes back to the file from the uri of an index hit (with a message id)', async () => {
    writeTranscript('-Users-tester-work-app', SID, [
      userLine(SID, CWD, 'u1', [{ type: 'text', text: 'q' }]),
      assistantLine(SID, CWD, 'a1', [{ type: 'text', text: 'a' }])
    ])
    const reader = new TranscriptReader(home)
    const content = await reader.readMessages(`-Users-tester-work-app/${SID}.jsonl`)
    expect(content?.sessionId).toBe(SID)
    const hitUri = `transcript://-Users-tester-work-app/${SID}.jsonl/a1`
    expect((await reader.describeUri(hitUri))?.sessionId).toBe(SID)
    expect(await reader.describeUri('transcript://nope')).toBeNull()
    expect(await reader.describeUri('file:///etc/passwd')).toBeNull()
    // Nothing comes out of the transcript directory.
    expect(await reader.describeUri('transcript://../../etc/passwd.jsonl/x')).toBeNull()
  })
})

describe('past part of a transcript (item 111)', () => {
  it('turns rows up to the read stop into user / assistant / tool_use / tool_result events, and sidechain and meta do not appear', async () => {
    const lines = [
      userLine(SID, CWD, 'u1', [{ type: 'text', text: 'Question' }], { ts: '2026-09-27T01:00:00.000Z' }),
      assistantLine(SID, CWD, 'a1', [
        { type: 'thinking', thinking: '…' },
        { type: 'text', text: 'Looking' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/Users/tester/work/app/a.ts' } }
      ]),
      userLine(SID, CWD, 'r1', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'const a = 1\n' }]),
      userLine(SID, CWD, 'side', [{ type: 'text', text: 'child' }], { sidechain: true }),
      userLine(SID, CWD, 'meta', '<local-command-stdout>x</local-command-stdout>', { meta: true }),
      assistantLine(SID, CWD, 'a2', [{ type: 'text', text: 'Answer' }]),
      userLine(SID, CWD, 'u2', [{ type: 'text', text: 'Follow-up question (sent from aios)' }])
    ]
    const file = writeTranscript('-Users-tester-work-app', SID, lines)
    // The read-through point = up to just before the last line (the part sent by aios).
    const limit = Buffer.byteLength(lines.slice(0, -1).join('\n') + '\n', 'utf8')
    const reader = new TranscriptReader(home)
    const events = await reader.readHistory(`-Users-tester-work-app/${SID}.jsonl`, { threadId: 't1', sessionId: SID }, limit)
    expect(events).not.toBeNull()
    expect(events!.map((e) => e.kind)).toEqual(['user_text', 'assistant_text', 'tool_use', 'tool_result', 'assistant_text'])
    for (const event of events!) {
      expect(event.id.startsWith(TRANSCRIPT_EVENT_ID_PREFIX)).toBe(true)
      expect(event.threadId).toBe('t1')
      expect(event.sessionId).toBe(SID)
      expect(event.actor).toBe('main')
    }
    const [q, a, tool, result] = events!
    expect(q!.kind === 'user_text' && q!.payload).toEqual({ text: 'Question', messageId: 'u1' })
    expect(q!.ts).toBe(Date.parse('2026-09-27T01:00:00.000Z'))
    expect(a!.kind === 'assistant_text' && a!.payload.text).toBe('Looking')
    expect(tool!.kind === 'tool_use' && tool!.payload.toolUseId).toBe('toolu_1')
    expect(tool!.kind === 'tool_use' && tool!.payload.name).toBe('Read')
    // tool_result is only the length (the body is not included; constraint 10).
    expect(result!.kind === 'tool_result' && result!.payload).toEqual({ toolUseId: 'toolu_1', ok: true, bytes: 12 })
    // Nothing past the read-through point comes out. Specifying beyond it (the whole file) does return it.
    const whole = await reader.readHistory(`-Users-tester-work-app/${SID}.jsonl`, { threadId: 't1', sessionId: SID }, 1 << 30)
    expect(whole!.map((e) => e.kind)).toEqual([...events!.map((e) => e.kind), 'user_text'])
    expect(await reader.readHistory('nope/x.jsonl', { threadId: 't1', sessionId: SID }, limit)).toBeNull()
    expect(file.endsWith('.jsonl')).toBe(true)
  })
  it('TODO 878: shows nameless attachments as many as the image blocks of a user row, does not carry base64, and an image-only message also appears', async () => {
    const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA'.repeat(50) } }
    const lines = [
      userLine(SID, CWD, 'u1', [{ type: 'text', text: 'Look' }, img, img]),
      assistantLine(SID, CWD, 'a1', [{ type: 'text', text: 'Yes' }]),
      userLine(SID, CWD, 'u2', [img]),
      userLine(SID, CWD, 'u3', [{ type: 'text', text: 'No image' }])
    ]
    writeTranscript('-Users-tester-work-app', SID, lines)
    const reader = new TranscriptReader(home)
    const events = await reader.readHistory(`-Users-tester-work-app/${SID}.jsonl`, { threadId: 't1', sessionId: SID }, 1 << 30)
    const users = events!.filter((e) => e.kind === 'user_text').map((e) => (e.kind === 'user_text' ? e.payload : null))
    expect(users[0]).toEqual({ text: 'Look', attachments: [{ name: '' }, { name: '' }], messageId: 'u1' })
    expect(users[1]).toEqual({ text: '', attachments: [{ name: '' }], messageId: 'u2' })
    expect(users[2]).toEqual({ text: 'No image', messageId: 'u3' })
    expect(JSON.stringify(events)).not.toContain('AAAA')
  })
})

describe('excluding conversation transcripts that aios owns from the index (item 111)', () => {
  const messages = [
    { id: 'm1', offset: 0, length: 100 },
    { id: 'm2', offset: 101, length: 100 },
    { id: 'm3', offset: 202, length: 100 }
  ]
  it('all ids not in the table, null (started by aios) is not included, and up to the read stop if there is one', () => {
    const owned = new Map<string, number | null>([
      ['own', null],
      ['adopted', 201]
    ])
    expect(filterOwnedTranscript('other', messages, owned)).toEqual({ skip: false, messages })
    expect(filterOwnedTranscript(null, messages, owned)).toEqual({ skip: false, messages })
    expect(filterOwnedTranscript('own', messages, owned)).toEqual({ skip: true, messages: [] })
    expect(filterOwnedTranscript('adopted', messages, owned)).toEqual({
      skip: false,
      messages: messages.slice(0, 2)
    })
  })
})

describe('a transcript whose first lines are bigger than the head that is read (TODO 1568)', () => {
  const image = (bytes: number): unknown => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(bytes) } })
  const big = (bytes: number): unknown[] => [image(bytes), { type: 'text', text: 'What is in this picture?' }]
  const answer = (): string => assistantLine(SID, CWD, 'a1', [{ type: 'text', text: 'A cat' }], { model: 'claude-opus-5' })

  it.each([100 * 1024, 3 * 1024 * 1024])('is listed with its first message when the first message holds %i bytes of image', async (bytes) => {
    writeTranscript('-Users-tester-work-app', SID, [userLine(SID, CWD, 'u1', big(bytes)), answer()], Date.now())
    const reader = new TranscriptReader(home)
    const [found] = await reader.listSessions()
    expect(found).toMatchObject({ sessionId: SID, cwd: CWD, firstPrompt: 'What is in this picture?', model: 'claude-opus-5' })
    expect(await reader.findSession(SID)).not.toBeNull()
  })

  it('finds it behind small lines that are not conversation, and with no newline at the end', async () => {
    const queued = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: SID, content: 'x'.repeat(200 * 1024) })
    const file = writeTranscript('-Users-tester-work-app', SID, ['{"type":"mode"}', queued, userLine(SID, CWD, 'u1', big(10))])
    writeFileSync(file, ['{"type":"mode"}', queued, userLine(SID, CWD, 'u1', big(10))].join('\n'))
    const [found] = await new TranscriptReader(home).listSessions()
    expect(found).toMatchObject({ sessionId: SID, firstPrompt: 'What is in this picture?' })
  })

  it('a big child transcript is still left out, and so is one whose first conversation line is past the limit', async () => {
    writeTranscript('-Users-tester-work-app', SID, [userLine(SID, CWD, 'u1', big(100 * 1024), { sidechain: true })])
    writeTranscript('-Users-tester-work-app', '22222222-2222-4222-8222-222222222222', [
      userLine('22222222-2222-4222-8222-222222222222', CWD, 'u1', big(17 * 1024 * 1024))
    ])
    expect(await new TranscriptReader(home).listSessions()).toEqual([])
  })
})

describe('what listing many big transcripts costs (TODO 1568, review)', () => {
  const sidOf = (i: number): string => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`
  const picture = (sid: string, bytes: number): string =>
    userLine(sid, CWD, 'u1', [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(bytes) } },
      { type: 'text', text: 'What is in this picture?' }
    ])
  const write = (count: number): void => {
    for (let i = 0; i < count; i += 1) writeTranscript('-Users-tester-work-app', sidOf(i), [picture(sidOf(i), 3 * 1024 * 1024)], 1_700_000_000_000 + i * 1000)
  }

  it('lists 50 conversations that begin with 3 MB of image without parsing the image', async () => {
    write(50)
    const parse = vi.spyOn(JSON, 'parse')
    const started = performance.now()
    const list = await new TranscriptReader(home).listSessions()
    const elapsed = performance.now() - started
    const longest = Math.max(...parse.mock.calls.map(([text]) => String(text).length))
    parse.mockRestore()
    expect(list).toHaveLength(50)
    expect(list.every((s) => s.firstPrompt === 'What is in this picture?')).toBe(true)
    // The tail that is read (64 KB) is the most that is parsed.
    expect(longest).toBeLessThanOrEqual(64 * 1024)
    expect(elapsed).toBeLessThan(10_000)
  }, 30_000)

  it('reads only so much per listing, the newest first, and gets to the rest the next time', async () => {
    write(6)
    const reader = new TranscriptReader(home, { listScanBytes: 7 * 1024 * 1024 })
    const first = await reader.listSessions()
    expect(first.map((s) => s.sessionId)).toEqual([sidOf(5), sidOf(4)])
    expect(await reader.listSessions()).toHaveLength(4)
    expect(await reader.listSessions()).toHaveLength(6)
    // Asking for one conversation is not cut off by the budget of a listing.
    expect(await new TranscriptReader(home, { listScanBytes: 1 }).findSession(sidOf(0))).not.toBeNull()
  })

  it('leaves a data string with escaped quotes, and a long text, as they are', async () => {
    const data = `${'x'.repeat(4000)}\\"${'y'.repeat(4000)}`
    const line = `{"type":"user","sessionId":"${SID}","cwd":"${CWD}","uuid":"u","message":{"role":"user","content":[{"type":"other","data":"${data}"},{"type":"text","text":"${'t'.repeat(80 * 1024)}"}]}}`
    writeTranscript('-Users-tester-work-app', SID, [line])
    const [found] = await new TranscriptReader(home).listSessions()
    expect(found?.firstPrompt.startsWith('tttt')).toBe(true)
  })
})
