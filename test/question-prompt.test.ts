// @vitest-environment jsdom
/**
 * Item 166 (wave 13 bundle L): draws the question screen (`QuestionPrompt`) in jsdom and checks the path from key input
 * to the answer that reaches `window.aios.approvals.decide`. Uses neither the model nor Electron.
 *
 * - Options are listed vertically, and the description appears under the label (previously only a hover title).
 * - "Other" is the last row: you type in the field, and Enter decides. Enter during IME composition does not decide.
 * - Item 895: all questions are listed vertically in one frame, and the "answer" button sends (there are no tabs, no confirmation screen, and no chat rows).
 * - Esc means "do not answer" (deny).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ApprovalDecision, ApprovalItem, ApprovalQuestion } from '../src/shared/thread.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const decide = vi.fn<(id: string, decision: ApprovalDecision) => Promise<void>>(async () => {})

const fruit: ApprovalQuestion = {
  question: 'Pick one favorite fruit.',
  header: 'Favorite fruit',
  multiSelect: false,
  options: [
    { label: 'apple', description: 'Choose apple' },
    { label: 'orange', description: 'Choose orange' },
    { label: 'grape', description: 'Choose grape' }
  ]
}
const color: ApprovalQuestion = {
  question: 'Favorite colors? (any number)',
  header: '',
  multiSelect: true,
  options: [
    { label: 'red', description: '' },
    { label: 'blue', description: '' }
  ]
}

const item = (questions: ApprovalQuestion[]): ApprovalItem =>
  ({
    id: 'req-1',
    threadId: 't1',
    threadTitle: '',
    toolName: 'x',
    summary: '',
    input: {},
    requestedAt: Date.now(),
    questions,
    subtask: null
  }) as unknown as ApprovalItem

let root: Root
let host: HTMLDivElement

beforeEach(() => {
  decide.mockClear()
  ;(window as unknown as { aios: unknown }).aios = { approvals: { decide } }
  host = document.createElement('div')
  host.className = 'thread-pane'
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

async function render(questions: ApprovalQuestion[]): Promise<HTMLElement> {
  const { QuestionPrompt } = await import('../src/renderer/src/components/QuestionPrompt.js')
  act(() => root.render(createElement(QuestionPrompt, { item: item(questions), waiting: 0 })))
  return host.querySelector<HTMLElement>('.question-frame')!
}

function press(target: Element, key: string, over: Partial<KeyboardEventInit> = {}): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...over }))
  })
}

const FRUIT = 'Pick one favorite fruit.'
const COLOR = 'Favorite colors? (any number)'

function type(textarea: HTMLTextAreaElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const submitButton = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('.question-submit')!

describe('QuestionPrompt (item 166 / 895)', () => {
  it('the same shape even for one question: header badge, question text, numbered cards, the other field, and a note; no tabs, no confirmation, no talk row', async () => {
    await render([fruit])
    expect(host.querySelector('.question-header')!.textContent).toBe('Favorite fruit')
    expect(host.querySelector('.question-text')!.textContent).toBe(FRUIT)
    const rows = [...host.querySelectorAll('.question-choice')]
    expect(rows).toHaveLength(4) // 3 options + other
    expect(rows[0]!.querySelector('.question-label')!.textContent).toBe('1. apple')
    expect(rows[0]!.querySelector('.question-desc')!.textContent).toBe('Choose apple')
    expect(rows[3]!.classList.contains('other')).toBe(true)
    expect(rows[3]!.querySelector('textarea')).not.toBeNull()
    expect(host.querySelector('.question-tab')).toBeNull()
    expect(host.querySelector('.chat-row')).toBeNull()
    expect(host.querySelector('.question-footnote')).not.toBeNull()
    // Key input is accepted as soon as it appears.
    expect(document.activeElement).toBe(host.querySelector('.question-frame'))
  })

  it('a single choice is not sent on selecting; it is sent with "Answer"', async () => {
    const frame = await render([fruit])
    expect(submitButton().disabled).toBe(true)
    press(frame, '2')
    expect(decide).not.toHaveBeenCalled()
    expect(host.querySelectorAll('.question-choice.picked')).toHaveLength(1)
    expect(submitButton().disabled).toBe(false)
    act(() => submitButton().click())
    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide.mock.calls[0]![1]).toEqual({ kind: 'answer', answers: { [FRUIT]: ['orange'] }, texts: {} })
  })

  it('all questions appear at once, and "Answer" cannot be pressed until all are answered; ⌘Enter can also send', async () => {
    const frame = await render([fruit, color])
    expect(host.querySelectorAll('.question-block')).toHaveLength(2)
    press(frame, '1') // Question 1: apple
    expect(submitButton().disabled).toBe(true)
    press(frame, 'Enter', { metaKey: true })
    expect(decide).not.toHaveBeenCalled()
    // ↑↓ cross questions: row 1 of question 1 → Other (3 times) → row 1 of question 2.
    for (let i = 0; i < 4; i += 1) press(frame, 'ArrowDown')
    press(frame, '1') // Question 2: red (marked)
    press(frame, '2') // blue (marked)
    expect(submitButton().disabled).toBe(false)
    press(frame, 'Enter', { metaKey: true })
    expect(decide.mock.calls[0]![1]).toEqual({
      kind: 'answer',
      answers: { [FRUIT]: ['apple'], [COLOR]: ['red', 'blue'] },
      texts: {}
    })
  })

  it('moves with down and selects with Enter', async () => {
    const frame = await render([fruit])
    press(frame, 'ArrowDown')
    press(frame, 'ArrowDown')
    press(frame, 'Enter')
    act(() => submitButton().click())
    expect(decide.mock.calls[0]![1]).toMatchObject({ answers: { [FRUIT]: ['grape'] } })
  })

  it('"Other" is a field per question; writing and pressing Enter decides it (Enter during composition does not); sending is done with "Answer"', async () => {
    const frame = await render([fruit])
    press(frame, '4') // Goes into the "Other" field
    const textarea = host.querySelector('textarea')!
    expect(document.activeElement).toBe(textarea)
    type(textarea, 'melon\nplease')
    press(textarea, 'Enter', { isComposing: true })
    expect(document.activeElement).toBe(textarea)
    press(textarea, 'Enter')
    expect(document.activeElement).toBe(frame)
    expect(decide).not.toHaveBeenCalled()
    act(() => submitButton().click())
    expect(decide.mock.calls[0]![1]).toEqual({
      kind: 'answer',
      answers: { [FRUIT]: [] },
      texts: { [FRUIT]: 'melon\nplease' }
    })
  })

  it('the "Other" of each of 2 questions are separate fields, and writing only one cannot send while the other is unanswered', async () => {
    const frame = await render([fruit, color])
    const areas = host.querySelectorAll('textarea')
    expect(areas).toHaveLength(2)
    act(() => areas[1]!.focus()) // Entering the field moves the cursor to that question
    type(areas[1]!, 'green')
    expect(submitButton().disabled).toBe(true)
    press(areas[1]!, 'Escape') // From the field to the frame (does not close without answering)
    expect(document.activeElement).toBe(frame)
    expect(decide).not.toHaveBeenCalled()
    press(frame, '1') // The cursor is on question 2 (it was in the field), so red of question 2
    const first = frame.querySelectorAll('.question-block')[0]!.querySelectorAll('.question-choice')[0]!
    act(() => (first as HTMLElement).click())
    expect(submitButton().disabled).toBe(false)
    act(() => submitButton().click())
    expect(decide.mock.calls[0]![1]).toMatchObject({
      kind: 'answer',
      texts: { [COLOR]: 'green' }
    })
  })

  it('Esc does not answer (a refusal); Esc during composition is not picked up', async () => {
    const frame = await render([fruit])
    press(frame, 'Escape', { isComposing: true })
    expect(decide).not.toHaveBeenCalled()
    press(frame, 'Escape')
    // No sentence attached: main returns the CLI's default refusal sentence (stay stopped and wait) (item 183).
    expect(decide.mock.calls[0]![1]).toEqual({ kind: 'deny' })
  })

  it('the "Don’t answer" button is also a refusal', async () => {
    await render([fruit, color])
    const buttons = host.querySelectorAll<HTMLButtonElement>('.question-actions button')
    act(() => buttons[1]!.click())
    expect(decide.mock.calls[0]![1]).toEqual({ kind: 'deny' })
  })
})

describe('QuestionPrompt: a resting pointer does not move the cursor (TODO 1533)', () => {
  it('only a move to a new position selects the row under it', async () => {
    const mouse = (target: Element, type: 'mousemove' | 'mouseover', x: number, y: number): void => {
      act(() => {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, screenX: x, screenY: y }))
      })
    }
    mouse(document.body, 'mousemove', 100, 200)
    await render([fruit])
    const rows = host.querySelectorAll('.question-choice')
    const active = (): number => [...rows].findIndex((r) => r.classList.contains('active'))
    mouse(rows[2]!, 'mouseover', 100, 200)
    mouse(rows[2]!, 'mousemove', 100, 200)
    expect(active()).toBe(0)
    mouse(rows[2]!, 'mousemove', 101, 200)
    expect(active()).toBe(2)
  })
})
