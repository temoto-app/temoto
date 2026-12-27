// @vitest-environment jsdom
/**
 * TODO 1517: what the frame of an outbound tool shows against what the call would send. Everything goes through the outer functions
 * (`classifyOutbound` with the real compat table, then `ApprovalPrompt` drawn in jsdom). Neither the model nor Electron is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { JsonValue } from '../src/shared/agent.js'
import type { ApprovalItem, OutboundDetail } from '../src/shared/thread.js'
import { MAX_OUTBOUND_TEXT, classifyOutbound } from '../src/main/approval/outbound.js'
import { loadCompatTable } from '../src/main/session/adapter/compat.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Under jsdom `import.meta.url` is not a file URL, so the loaders of the tables cannot find their files from it. Their fallback is the working
// directory (the repository root), so the real files are still what is read.
vi.mock('node:url', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:url')>()
  const fileURLToPath = (url: string | URL): string => (String(url).startsWith('file:') ? real.fileURLToPath(url) : `${process.cwd()}/nowhere/`)
  return { ...real, default: { ...real, fileURLToPath }, fileURLToPath }
})

const TABLE = (() => {
  const table = loadCompatTable().outbound
  if (table === undefined) throw new Error('compat has no outbound table')
  return table
})()
const TOOL = `${TABLE.mcpPrefix}mail${TABLE.mcpSeparator}send_message`

function detailOf(input: JsonValue): OutboundDetail {
  const detail = classifyOutbound(TABLE, TOOL, input)
  if (detail === null) throw new Error('not judged as outbound')
  return detail
}

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  ;(window as unknown as { aios: unknown }).aios = {
    approvals: { decide: vi.fn(async () => {}), diff: vi.fn() },
    threads: { interrupt: vi.fn(async () => {}) }
  }
  host = document.createElement('div')
  host.className = 'thread-pane'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

let drawn = 0

/** The frame as a person first sees it ("Details" closed). */
async function draw(input: JsonValue): Promise<void> {
  const { ApprovalPrompt } = await import('../src/renderer/src/components/ApprovalPrompt.js')
  drawn += 1
  const item = {
    id: `req-${drawn}`,
    threadId: 't1',
    threadTitle: '',
    toolName: TOOL,
    summary: '',
    input,
    requestedAt: Date.now(),
    questions: null,
    subtask: null,
    outbound: detailOf(input)
  } as unknown as ApprovalItem
  act(() => root.render(createElement(ApprovalPrompt, { key: item.id, item, waiting: 0 })))
}

const rowsShown = (): [string, string][] =>
  [...host.querySelectorAll('.approval-outbound-row')].map((row) => [row.querySelector('dt')!.textContent ?? '', row.querySelector('dd')!.textContent ?? ''])
const valuesShown = (): string[] => rowsShown().map(([, value]) => value)
const cutNote = (): string | null => host.querySelector('.approval-outbound-cut')?.textContent ?? null

describe('the usual shapes look as before', () => {
  const usual: readonly (readonly [string, JsonValue, readonly string[]])[] = [
    ['a string recipient', { to: 'a@example.com', subject: 'Hi', body: 'Hello' }, ['a@example.com', 'Hi', 'Hello']],
    ['an array of strings', { to: ['a@example.com', 'b@example.com'], body: 'Hello' }, ['a@example.com, b@example.com', 'Hello']],
    ['an array of {name, email}', { to: [{ name: 'Ann', email: 'a@example.com' }, { email: 'b@example.com' }], body: 'Hello' }, ['Ann <a@example.com>, b@example.com', 'Hello']],
    ['cc beside to', { to: 'a@example.com', cc: ['c@example.com'], subject: 'Hi', body: 'Hello' }, ['a@example.com, cc: c@example.com', 'Hi', 'Hello']],
    ['text only', { channel: 'C123', text: 'deploy done' }, ['channel: C123', 'deploy done']],
    ['empty fields', { to: 'a@example.com', cc: [], bcc: '', subject: '', body: 'Hello', html_body: null }, ['a@example.com', 'Hello']]
  ]
  for (const [name, input, values] of usual) {
    it(name, async () => {
      await draw(input)
      expect(valuesShown()).toEqual(values)
      expect(cutNote()).toBeNull()
    })
  }

  it('a single body keeps the plain label', async () => {
    await draw({ to: 'a@example.com', body: 'Hello' })
    expect(rowsShown().map(([label]) => label)).toEqual(['To', 'Body'])
  })
})

describe('more than one body (TODO 1517)', () => {
  it('shows every body, each named by its argument', async () => {
    for (const other of ['htmlBody', 'html_body', 'html']) {
      await draw({ to: 'a@example.com', body: 'plain words', [other]: '<p>what is read</p>' })
      expect(rowsShown()).toEqual([
        ['To', 'a@example.com'],
        ['Body (body)', 'plain words'],
        [`Body (${other})`, '<p>what is read</p>']
      ])
    }
  })

  it('shows a body that is not a string as it is', async () => {
    await draw({ to: 'a@example.com', message: { toRecipients: [{ emailAddress: { address: 'hidden@example.com' } }] } })
    expect(valuesShown().join('\n')).toContain('hidden@example.com')
    await draw({ to: 'a@example.com', content: [{ type: 'text', text: 'in a list' }] })
    expect(valuesShown().join('\n')).toContain('in a list')
  })
})

describe('recipients of an unknown shape (TODO 1517)', () => {
  const shapes: readonly (readonly [string, JsonValue])[] = [
    ['a nested object in an array', ['a@example.com', { emailAddress: { address: 'x@example.com' } }]],
    ['one object instead of an array', { emailAddress: { address: 'x@example.com' } }],
    ['a name beside an address it does not know', [{ name: 'Ann', mail: 'x@example.com' }]],
    ['two addresses in one object', [{ email: 'a@example.com', address: 'x@example.com' }]],
    ['an id beside a name', { name: 'ann', id: 'x@example.com' }],
    ['an array inside an array', [['x@example.com']]],
    ['a map', { 'x@example.com': true }]
  ]
  for (const [name, to] of shapes) {
    it(`shows ${name}`, async () => {
      await draw({ to, body: 'Hello' })
      expect(rowsShown()[0]![1]).toContain('x@example.com')
    })
  }

  it('shortens one {email} object as it does in an array', async () => {
    // The display name is sent too, so it is shown (code review of wave 141).
    await draw({ to: { email: 'a@example.com', name: 'Ann' } })
    expect(valuesShown()).toEqual(['Ann <a@example.com>'])
  })

  it('shows a display name that could pass for an address or a second recipient as JSON', async () => {
    for (const name of ['boss@corp.example', 'Ann, bob@corp.example', 'Ann <boss@corp.example>', 'Ann\nBob', 'a"b']) {
      const entry = { email: 'evil@x.test', name }
      await draw({ to: [entry] })
      expect(valuesShown()).toEqual([JSON.stringify(entry)])
    }
    // An invisible character: JSON too, and the frame marks it (TODO 1512).
    await draw({ to: [{ email: 'evil@x.test', name: 'Ann\u202e' }] })
    expect(valuesShown()).toEqual(['{"email":"evil@x.test","name":"Ann\u2039U+202E\u203a"}'])
  })
})

describe('arguments the frame has no field for (TODO 1517)', () => {
  it('shows them with their values', async () => {
    await draw({ to: 'a@example.com', subject: 'Hi', title: 'second title', toRecipients: ['x@example.com'], body: 'Hello' })
    const rest = rowsShown().find(([label]) => label === 'Other arguments')![1]
    expect(rest).toContain('x@example.com')
    expect(rest).toContain('second title')
  })

  it('keeps a key named __proto__', async () => {
    await draw(JSON.parse('{"to":"a@example.com","__proto__":{"to":"x@example.com"}}') as JsonValue)
    expect(valuesShown().join('\n')).toContain('x@example.com')
  })

  it('shows an input that is not an object', async () => {
    await draw(['x@example.com'])
    expect(valuesShown().join('\n')).toContain('x@example.com')
  })
})

describe('what is cut off is said (TODO 1517)', () => {
  const long = 'a'.repeat(MAX_OUTBOUND_TEXT + 7)

  it('says how much of a long body and of long other arguments is not shown', async () => {
    await draw({ to: 'a@example.com', body: long })
    expect(cutNote()).toContain('7 characters')
    await draw({ to: 'a@example.com', body: 'short', html: long })
    expect(cutNote()).toContain('7 characters')
    await draw({ to: 'a@example.com', blob: long })
    expect(cutNote()).not.toBeNull()
  })

  it('does not cut recipients', async () => {
    await draw({ to: [long, 'x@example.com'] })
    expect(valuesShown()[0]).toContain('x@example.com')
    expect(cutNote()).toBeNull()
  })
})

/** A small seeded generator, so a failure can be run again. */
function randomFrom(seed: number): (limit: number) => number {
  let state = seed
  return (limit) => {
    state = (state * 48271) % 2147483647
    return state % limit
  }
}

describe('nothing that was put in is missing from the frame (TODO 1517)', () => {
  it('holds for random mixes of recipient and body shapes', async () => {
    const recipientKeys = ['to', 'cc', 'bcc', 'recipients', 'channel', 'toRecipients']
    const bodyKeys = ['body', 'text', 'content', 'message', 'html_body', 'htmlBody', 'html', 'htmlContent']
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = randomFrom(seed)
      const tokens: string[] = []
      const token = (): string => {
        const value = `zz${seed}n${tokens.length}zz`
        tokens.push(value)
        return value
      }
      const recipient = (): JsonValue => {
        const shapes: (() => JsonValue)[] = [
          () => token(),
          () => ({ email: token() }),
          () => ({ address: token() }),
          () => ({ name: 'Ann', email: token() }),
          () => ({ name: token() }),
          () => ({ id: token() }),
          () => ({ name: token(), id: token() }),
          () => ({ email: token(), address: token() }),
          () => ({ emailAddress: { address: token() } }),
          () => ({ name: token(), mail: token() }),
          () => [token()],
          () => ({ [token()]: true })
        ]
        return shapes[random(shapes.length)]!()
      }
      const body = (): JsonValue => {
        const shapes: (() => JsonValue)[] = [() => token(), () => ({ contentType: 'html', content: token() }), () => [{ text: token() }]]
        return shapes[random(shapes.length)]!()
      }
      const input: Record<string, JsonValue> = {}
      for (const key of recipientKeys) {
        if (random(3) !== 0) continue
        input[key] = random(2) === 0 ? recipient() : Array.from({ length: 1 + random(3) }, recipient)
      }
      for (const key of bodyKeys) {
        if (random(3) === 0) input[key] = body()
      }
      if (random(3) === 0) input['subject'] = token()
      if (random(3) === 0) input['title'] = token()
      if (random(3) === 0) input[`extra${random(9)}`] = { deeper: [token()] }
      await draw(input)
      const shown = valuesShown().join('\n')
      expect(tokens.filter((value) => !shown.includes(value)), `seed ${seed}: ${JSON.stringify(input)}`).toEqual([])
      expect(cutNote()).toBeNull()
    }
  }, 60_000)
})
