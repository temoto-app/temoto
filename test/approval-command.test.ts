/**
 * TODO 1509: a command in the approval frame is shown with its lines, while what is matched and stored stays main's folded string. The requests go through the
 * real Broker and the frame is really drawn, so "what the frame shows" and "what the press allows" are compared with each other.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ApprovalBroker, type ApprovalRequestInput } from '../src/main/approval/broker.js'
import { normalizeCommand, splitCommand } from '../src/main/approval/policy.js'
import { summarize } from '../src/main/session/gateway-requests.js'
import { DEFAULT_APPROVAL_POLICY, type ApprovalItem } from '../src/shared/thread.js'
import { commandForDisplay, foldWhitespace, shownCommand } from '../src/renderer/src/approval-command.js'
import { ApprovalPrompt } from '../src/renderer/src/components/ApprovalPrompt.js'
import { translate } from '../src/renderer/src/i18n/index.js'

// The Broker reads its tables by file URL, which the jsdom environment does not have, and the frame needs a window when it is imported:
// so this file runs in the node environment with a jsdom window of its own, set before the imports.
vi.hoisted(() => {
  const require = process.getBuiltinModule('node:module').createRequire(`${process.cwd()}/package.json`)
  const { JSDOM } = require('jsdom') as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
  const { window } = new JSDOM('<!doctype html>')
  Object.assign(globalThis, { window, document: window.document, HTMLAnchorElement: window.HTMLAnchorElement })
})

const COMMANDS = [
  'terraform plan\nterraform apply',
  'terraform plan\r\nterraform apply',
  'terraform plan -out=a',
  'terraform plan && terraform apply',
  'terraform plan | sh',
  "cat <<'EOF' > a.txt\n  indented\n\n  text\nEOF\nrm x",
  `foo "${'long '.repeat(100)}"\nrm -rf y`,
  `foo${'\n \n'.repeat(30)}rm z`,
  'terraform plan sh',
  'terraform plan\nsh'
]

const bash = (command: string): ApprovalRequestInput => ({
  threadId: 't1',
  threadTitle: 'T',
  toolName: 'Bash',
  summary: summarize({ command }),
  input: { command },
  strict: true,
  grantSubject: { kind: 'command', command }
})
const makeBroker = (): ApprovalBroker => new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, DEFAULT_APPROVAL_POLICY, null, null)
const queued = (command: string): { broker: ApprovalBroker; item: ApprovalItem; done: Promise<unknown> } => {
  const broker = makeBroker()
  const done = broker.request(bash(command))
  return { broker, item: broker.list()[0]!, done }
}

const host = document.createElement('div')
const draw = (item: ApprovalItem): void => {
  host.innerHTML = renderToStaticMarkup(createElement(ApprovalPrompt, { item, waiting: 0 }))
}
const bodyShown = (): string => host.querySelector('.approval-command')!.textContent!
const lastRow = (): Element => [...host.querySelectorAll('.question-choice')].at(-1)!

describe('the command shown in the approval frame (TODO 1509)', () => {
  it('folds whitespace the same way as main', () => {
    for (const command of [...COMMANDS, 'a\u00a0b\u2028c\ufeff d\t\ve']) expect(foldWhitespace(command)).toBe(normalizeCommand(command))
  })

  it('shows every command whole and with its lines: folded, or split at the separators, it is the command that is judged', () => {
    for (const command of COMMANDS) {
      const { item } = queued(command)
      draw(item)
      expect(normalizeCommand(bodyShown())).toBe(normalizeCommand(command))
      expect(splitCommand(bodyShown())).toEqual(splitCommand(command.replace(/\r\n/g, '\n')))
    }
    draw(queued(COMMANDS[0]!).item)
    expect(bodyShown()).toBe('terraform plan\nterraform apply')
  })

  it('the "this conversation" row names the whole command with its lines, and a press lets exactly that command pass', async () => {
    const command = 'terraform plan\nterraform apply'
    const { broker, item, done } = queued(command)
    expect(item.threadGrant!.subjects).toEqual([{ kind: 'command-exact', value: command }])
    draw(item)
    expect(lastRow().querySelector('.approval-subject')!.textContent).toBe(command)
    broker.decide(item.id, { kind: 'allow-thread' })
    await done
    expect(await broker.request(bash(command))).toMatchObject({ allowed: true, by: 'rule' })
    // What the row did not show is asked: each line alone, the lines the other way round, one more line, and the same words on one line.
    for (const other of ['terraform plan', 'terraform apply', 'terraform apply\nterraform plan', `${command}\nrm x`, 'terraform plan terraform apply']) {
      void broker.request(bash(other))
      const waiting = broker.list().at(-1)!
      expect(waiting.input).toEqual({ command: other })
      broker.decide(waiting.id, { kind: 'deny' })
    }
  })

  it('a one-line command stays inside the sentence, and a prefix target still ends with an ellipsis', () => {
    draw(queued('terraform plan | sh').item)
    expect(lastRow().querySelector('.approval-subject')).toBeNull()
    expect(lastRow().textContent).toContain('terraform plan | sh')
    draw(queued('terraform plan -out=a').item)
    expect(lastRow().textContent).toContain('terraform plan …')
  })

  it('nothing invisible misleads: codes for bidirectional and zero-width characters, a CR as a line, no long blank run', () => {
    expect(commandForDisplay('echo a\u202eb\u200bc')).toBe('echo a‹U+202E›b‹U+200B›c')
    expect(commandForDisplay('echo ok\rrm x')).toBe('echo ok\nrm x')
    expect(commandForDisplay(`ls${'\n\t \n'.repeat(500)}rm x`)).toBe('ls\n\n\nrm x')
    expect(commandForDisplay(`ls${' '.repeat(5000)}; rm x`).length).toBeLessThan(40)
    expect(commandForDisplay(`x${' '.repeat(200_000)}y`).length).toBeLessThan(40)
  })

  // Review of wave 139: whatever main's folding eats, or the eye takes for nothing, must not make a gap that hides what follows.
  const BLANKS = [
    ' ', '\t', '\u00a0', '\u1680', '\u2003', '\u200a', '\u202f', '\u205f', '\u3000', '\ufeff', // white space
    '\u2800', '\u3164', '\u115f', '\u1160', '\uffa0', '\u{1d159}', '\u{13441}', // blank glyphs
    '\u200b', '\u200d', '\u2060', '\u00ad', '\u034f', '\u180e', '\u202e', '\ufe0f', '\u{e0020}', '\u0007', // nothing drawn
    '\r', '\v', '\f', '\u0085', '\u2028', '\u2029' // ends a line, or looks like it
  ]
  it('no blank-looking character, in lines, in one line or mixed, puts distance between two commands', () => {
    const all = BLANKS.join('')
    const near = (command: string): void => {
      const shown = commandForDisplay(command)
      const name = JSON.stringify(command.slice(0, 12))
      expect(shown.startsWith('ls'), name).toBe(true)
      expect(shown.endsWith('rm -rf x'), name).toBe(true)
      expect(shown.split('\n').length, name).toBeLessThanOrEqual(4)
      expect(shown.length, name).toBeLessThan(160)
    }
    for (const ch of [...BLANKS, all]) {
      near(`ls${`\n${ch}`.repeat(500)}\nrm -rf x`)
      near(`ls${`\n${ch.repeat(100)}`.repeat(50)}\nrm -rf x`)
      near(`ls${`\n${ch}\n \n\u00a0`.repeat(200)}\nrm -rf x`)
      near(`ls ${ch.repeat(500)}; rm -rf x`)
      near(`ls ${`${ch} `.repeat(500)}; rm -rf x`)
    }
  })

  it('a blank that is not a space or a tab is named, also at the end of a line; ordinary text and emoji are untouched', () => {
    expect(commandForDisplay('rm a\u00a0b\u3000c')).toBe('rm a‹U+00A0›b‹U+3000›c')
    expect(commandForDisplay('rm a\u00a0\nls')).toBe('rm a‹U+00A0›\nls')
    expect(commandForDisplay('ls\n\u00a0\nrm x')).toBe('ls\n‹U+00A0›\nrm x')
    const plain = "git commit -m '⚠️ 直した é'\n\tif x; then\n\n    y\n\n\nfi"
    expect(commandForDisplay(plain)).toBe(plain)
  })

  it('the review\'s command: the second command is right below in the body and in the conversation row', () => {
    const { item } = queued(`ls -x foo${'\n\u00a0'.repeat(500)}\nrm -rf x`)
    draw(item)
    for (const shown of [bodyShown(), lastRow().querySelector('.approval-subject')!.textContent!]) {
      expect(shown).toBe('ls -x foo\n‹U+00A0›\n‹U+00A0›\nrm -rf x')
    }
  })

  it('the arguments are used only when they are what main summarized; otherwise the summary is shown', () => {
    const item = queued('terraform plan\nterraform apply').item
    expect(shownCommand({ ...item, summary: 'something else' })).toBeNull()
    expect(shownCommand({ ...item, summary: 'terraform' })).toBeNull()
    expect(shownCommand({ ...item, input: { file_path: '/a' }, summary: '/a' })).toBeNull()
    draw({ ...item, summary: 'something else' })
    expect(bodyShown()).toBe('something else')
  })

  it('nothing is masked: what is shown is what runs (TODO 1512)', () => {
    const command = 'export API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\nmake x'
    draw(queued(command).item)
    expect(bodyShown()).toBe(command)
  })
})

describe('the Japanese of the "this conversation" row (TODO 1509)', () => {
  const ja = (key: Parameters<typeof translate>[1], params: Record<string, string>): string => translate('ja', key, params)
  it('reads naturally for each kind of target', () => {
    const row = (key: 'pathRead' | 'pathWrite' | 'host', value: string): string => ja('approval.allowThreadAction', { subject: ja(`approval.roleSubject.${key}`, { value }) })
    expect(row('pathWrite', '/w/a')).toBe('この会話では /w/a 以下への書き込みを聞かない')
    expect(row('pathRead', '/w/a')).toBe('この会話では /w/a 以下の読み取りを聞かない')
    expect(row('host', 'example.com')).toBe('この会話では example.com からの取得を聞かない')
    expect(ja('approval.allowThread', { subject: 'terraform plan …' })).toBe('この会話では terraform plan … を聞かない')
  })
})
