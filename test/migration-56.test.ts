/**
 * TODO 1571: migration 56 re-cuts the `tool_use` arguments that were saved whole. The model is not called.
 */
import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import { MAX_ARG_CHARS, MAX_ARG_ITEMS, storedToolInput, toJsonValue } from '../src/common/clip-json.js'
import { PRE_REDACT_CHARS, redactJson } from '../src/common/redact.js'

const opened: Db[] = []
afterEach(() => {
  for (const db of opened.splice(0)) db.close()
})

function open(): Db {
  const db = new Database(':memory:')
  opened.push(db)
  db.pragma('foreign_keys = ON')
  runMigrations(db)
  db.prepare(`INSERT INTO threads (id, title, cwd, created_at, updated_at) VALUES ('t', 't', '/w', 1, 1)`).run()
  // Rows are put in as an older version left them, then migration 56 is applied again.
  db.pragma('user_version = 55')
  return db
}

function insert(db: Db, id: string, kind: string, payload: string): void {
  db.prepare(
    `INSERT INTO thread_events (id, thread_id, session_id, seq, ts, kind, actor, payload, payload_bytes)
     VALUES (?, 't', NULL, (SELECT COUNT(*) FROM thread_events), 1, ?, 'main', ?, ?)`
  ).run(id, kind, payload, Buffer.byteLength(payload, 'utf8'))
}

function row(db: Db, id: string): { payload: string; bytes: number } {
  return db.prepare(`SELECT payload, payload_bytes AS bytes FROM thread_events WHERE id = ?`).get(id) as {
    payload: string
    bytes: number
  }
}

function toolUse(input: unknown, truncated: boolean): string {
  return JSON.stringify({ toolUseId: 'u', name: 'Write', summary: '/a', input, truncated, messageId: 'm' })
}

const BIG = 'あ'.repeat(50_000)

describe('migration 56: tool_use arguments saved whole are cut', () => {
  it('a long string and a long array are cut as at save time, and payload_bytes follows', () => {
    const db = open()
    insert(db, 'str', 'tool_use', toolUse({ file_path: '/a', content: BIG }, false))
    insert(db, 'arr', 'tool_use', toolUse({ list: Array.from({ length: MAX_ARG_ITEMS + 30 }, () => 0) }, false))
    runMigrations(db)

    const str = JSON.parse(row(db, 'str').payload) as Record<string, unknown>
    expect(str).toMatchObject({ toolUseId: 'u', name: 'Write', summary: '/a', truncated: true, messageId: 'm' })
    expect(str['input']).toEqual({ file_path: '/a', content: `${'あ'.repeat(MAX_ARG_CHARS)}… (50000 chars)` })
    expect(row(db, 'str').bytes).toBe(Buffer.byteLength(row(db, 'str').payload, 'utf8'))
    const arr = JSON.parse(row(db, 'arr').payload) as { input: { list: unknown[] }; truncated: boolean }
    expect(arr.input.list).toHaveLength(MAX_ARG_ITEMS)
    expect(arr.truncated).toBe(true)
    expect(row(db, 'arr').bytes).toBe(Buffer.byteLength(row(db, 'arr').payload, 'utf8'))
  })

  it('redaction comes before the cut: a secret across the boundary leaves no front', () => {
    const db = open()
    const secret = `ghp_${'aB3dE5fG7h'.repeat(4)}`
    const content = `${'a '.repeat(MAX_ARG_CHARS).slice(0, MAX_ARG_CHARS - 10)} ${secret}${' tail'.repeat(300)}`
    insert(db, 'x', 'tool_use', toolUse({ content }, false))
    runMigrations(db)
    expect(row(db, 'x').payload).not.toContain('ghp_aB3')
  })

  it('rows with nothing to cut, already cut rows, other kinds and broken JSON are left byte for byte', () => {
    const db = open()
    const untouched: readonly (readonly [string, string, string])[] = [
      // Short, with a shape today's redaction would mask: a row that needs no cut is not rewritten.
      ['short', 'tool_use', toolUse({ command: 'curl -H "Authorization: Bearer Zq9xK2mLp8Rt4VwNb6Hy1"' }, false)],
      ['long-payload', 'tool_use', toolUse({ a: 'x'.repeat(MAX_ARG_CHARS), b: 'y'.repeat(MAX_ARG_CHARS) }, false)],
      // The adapter's own cut: the string is over the limit by the length of its note.
      ['cut', 'tool_use', toolUse({ content: `${'x'.repeat(MAX_ARG_CHARS)}… (50000 chars)` }, true)],
      ['child', 'tool_use', toolUse(null, false)],
      ['text', 'assistant_text', JSON.stringify({ text: BIG, truncated: false })],
      ['broken', 'tool_use', `{"truncated":false,"input":{"content":"${BIG}`],
      ['array', 'tool_use', `[{"truncated":false},"${BIG}"]`]
    ]
    for (const [id, kind, payload] of untouched) insert(db, id, kind, payload)
    runMigrations(db)
    for (const [id, , payload] of untouched) {
      expect(row(db, id), id).toEqual({ payload, bytes: Buffer.byteLength(payload, 'utf8') })
    }
  })

  it('a second run changes nothing', () => {
    const db = open()
    insert(db, 'str', 'tool_use', toolUse({ content: BIG }, false))
    runMigrations(db)
    const first = row(db, 'str')
    db.pragma('user_version = 55')
    runMigrations(db)
    expect(row(db, 'str')).toEqual(first)
  })
})

// The arguments as a backend that hands them over whole gives them: the same function serves save time and the migration.
describe('storedToolInput: arguments that are not cut yet', () => {
  it('a secret across the cut leaves no front behind, also in a string long enough to be pre-clipped', () => {
    const secrets: readonly (readonly [string, string])[] = [
      ['AKIAIOSFODNN7EXAMPLE', 'AKIAIOS'],
      [`ghp_${'aB3dE5fG7h'.repeat(4)}`, 'ghp_aB3'],
      ['password=Zq9xK2mLp8Rt4Vw', 'Zq9x'],
      ['API_KEY = "Zq9xK2mLp8Rt4VwNb6"', 'Zq9x'],
      ['postgres://u:Zq9xK2mLp8@db.example.com/x', 'Zq9x'],
      ['Authorization: Bearer Zq9xK2mLp8Rt4VwNb6Hy1', 'Zq9x']
    ]
    const leaks: string[] = []
    for (const [secret, mark] of secrets) {
      for (const tail of [300, PRE_REDACT_CHARS / 2]) {
        for (let back = 1; back < secret.length; back += 1) {
          const text = `${'a '.repeat(MAX_ARG_CHARS).slice(0, MAX_ARG_CHARS - back - 1)} ${secret}${' tail'.repeat(tail)}`
          const stored = storedToolInput({ command: text, list: [text] }, false)
          if (JSON.stringify(stored).includes(mark)) leaks.push(`${mark} tail=${tail} back=${back}`)
        }
      }
    }
    expect(leaks).toEqual([])
  })

  it('gives what redacting the whole and then cutting gives; the note of a long string counts the original', () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => `const a${i} = "token=Zq9xK2mLp8Rt4Vw${i}"`).join('\n')
    const input = {
      content: lines,
      plain: 'x'.repeat(PRE_REDACT_CHARS * 3),
      list: Array.from({ length: MAX_ARG_ITEMS + 30 }, (_, i) => `item ${i}`),
      short: 'password=Zq9xK2mLp8Rt4Vw',
      token: lines
    }
    expect(lines.length).toBeGreaterThan(PRE_REDACT_CHARS * 2)
    const note = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replace(/\(\d+ chars\)/g, '(n chars)'))
    const whole = toJsonValue(redactJson(input).value, { hit: false })
    const stored = storedToolInput(input, false)
    expect(note(stored.input)).toEqual(note(whole))
    expect(stored.truncated).toBe(true)
    expect((stored.input as { content: string }).content.endsWith(`(${lines.length} chars)`)).toBe(true)
    expect((stored.input as { plain: string }).plain.endsWith(`(${PRE_REDACT_CHARS * 3} chars)`)).toBe(true)
  })

  // Compares 256 KB with 16 MB rather than a fixed number of milliseconds. Reading the whole string makes the larger one about 64 times slower.
  it('one long argument does not take time in proportion to its length', () => {
    const fastest = (size: number): number => {
      const content = 'const token = "v" // password: x\n'.repeat(Math.ceil(size / 33)).slice(0, size)
      let best = Number.POSITIVE_INFINITY
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now()
        storedToolInput({ content }, false)
        best = Math.min(best, performance.now() - started)
      }
      return best
    }
    const small = fastest(256 * 1024)
    expect(fastest(16 * 1024 * 1024)).toBeLessThan(Math.max(small, 20) * 10)
  }, 60_000)
})
