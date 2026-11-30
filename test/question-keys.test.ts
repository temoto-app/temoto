/**
 * Item 166 (wave 13 bundle L): key handling and row order of the question screen (pure functions for the renderer).
 *
 * The shape follows the question screen of CLI 2.1.280 (numbered options → "Other" → for multi-select, a "next / send" row;
 * ↑↓ / digits / Enter; Tab / ←→ move between questions; Esc declines to answer). **Keys during IME composition are not taken** (T16).
 */
import { describe, expect, it } from 'vitest'
import {
  moveQuestionCursor,
  questionKeyAction,
  questionRows,
  type QuestionKeyContext
} from '../src/renderer/src/question-keys.js'
import type { ComposerKey } from '../src/renderer/src/composer-keys.js'
import type { ApprovalQuestion } from '../src/shared/thread.js'

const key = (k: string, over: Partial<ComposerKey> = {}): ComposerKey => ({
  key: k,
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 0,
  ...over
})

const list: QuestionKeyContext = { numbered: 4, inText: false, caretAtStart: false, caretAtEnd: false }
const text: QuestionKeyContext = { ...list, inText: true }

const single: ApprovalQuestion = {
  question: 'Which?',
  header: '',
  multiSelect: false,
  options: [
    { label: 'A', description: 'description of a' },
    { label: 'B', description: '' },
    { label: 'C', description: '' }
  ]
}

describe('questionRows (item 895)', () => {
  it('only choices + other (even for multi-select there is no row for "Next" or "Talk")', () => {
    expect(questionRows(single)).toEqual({ options: 3, other: 3, count: 4, numbered: 4 })
    expect(questionRows({ ...single, multiSelect: true })).toEqual({ options: 3, other: 3, count: 4, numbered: 4 })
  })
})

describe('questionKeyAction (list)', () => {
  it('moves with up/down, selects with Enter / Space, and does not answer with Esc', () => {
    expect(questionKeyAction(key('ArrowDown'), list)).toEqual({ kind: 'move', delta: 1 })
    expect(questionKeyAction(key('ArrowUp'), list)).toEqual({ kind: 'move', delta: -1 })
    expect(questionKeyAction(key('Enter'), list)).toEqual({ kind: 'activate' })
    expect(questionKeyAction(key(' '), list)).toEqual({ kind: 'activate' })
    expect(questionKeyAction(key('Escape'), list)).toEqual({ kind: 'cancel' })
  })

  it('number keys select the numbered row (up to other); out of range and 0 do nothing', () => {
    expect(questionKeyAction(key('1'), list)).toEqual({ kind: 'choose', row: 0 })
    expect(questionKeyAction(key('4'), list)).toEqual({ kind: 'choose', row: 3 })
    expect(questionKeyAction(key('5'), list)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key('0'), list)).toEqual({ kind: 'none' })
    // On a confirmation screen (no numbered rows), digits have no effect.
    expect(questionKeyAction(key('1'), { ...list, numbered: 0 })).toEqual({ kind: 'none' })
  })

  it('does not take Tab / left-right (leaves it to focus movement)', () => {
    for (const k of ['Tab', 'ArrowRight', 'ArrowLeft']) expect(questionKeyAction(key(k), list)).toEqual({ kind: 'none' })
  })

  it('⌘ / Ctrl + Enter answers (even inside the field)', () => {
    expect(questionKeyAction(key('Enter', { metaKey: true }), list)).toEqual({ kind: 'submit' })
    expect(questionKeyAction(key('Enter', { ctrlKey: true }), text)).toEqual({ kind: 'submit' })
    expect(questionKeyAction(key('Enter', { metaKey: true, isComposing: true }), list)).toEqual({ kind: 'none' })
  })

  it('keys during composition (IME) are not picked up: Enter, Esc, and numbers', () => {
    for (const k of ['Enter', 'Escape', '1', 'ArrowDown', ' ']) {
      expect(questionKeyAction(key(k, { isComposing: true }), list)).toEqual({ kind: 'none' })
      // A safeguard for an implementation that does not set isComposing (keyCode 229).
      expect(questionKeyAction(key(k, { keyCode: 229 }), list)).toEqual({ kind: 'none' })
    }
  })

  it('does not take keys with ⌘ / Ctrl / ⌥ (yields to shortcuts)', () => {
    expect(questionKeyAction(key('1', { metaKey: true }), list)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key('1', { ctrlKey: true }), list)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key('ArrowDown', { altKey: true }), list)).toEqual({ kind: 'none' })
  })
})

describe('questionKeyAction (inside the "Other" field)', () => {
  it('Enter commits the answer, and Shift+Enter is a newline (left to the field)', () => {
    expect(questionKeyAction(key('Enter'), text)).toEqual({ kind: 'commitText' })
    expect(questionKeyAction(key('Enter', { shiftKey: true }), text)).toEqual({ kind: 'none' })
  })

  it('Esc returns to the list instead of closing without answering (does not erase what was written)', () => {
    expect(questionKeyAction(key('Escape'), text)).toEqual({ kind: 'leaveText' })
  })

  it('digits and Space go into the field as characters', () => {
    expect(questionKeyAction(key('1'), text)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key(' '), text)).toEqual({ kind: 'none' })
  })

  it('only up at the top / down at the bottom leaves for the list (in the middle it is movement inside the field)', () => {
    expect(questionKeyAction(key('ArrowUp'), text)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key('ArrowUp'), { ...text, caretAtStart: true })).toEqual({ kind: 'move', delta: -1 })
    expect(questionKeyAction(key('ArrowDown'), text)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key('ArrowDown'), { ...text, caretAtEnd: true })).toEqual({ kind: 'move', delta: 1 })
  })

  it('does nothing for Enter that confirms composition or Esc that cancels composition', () => {
    expect(questionKeyAction(key('Enter', { isComposing: true }), text)).toEqual({ kind: 'none' })
    expect(questionKeyAction(key('Escape', { isComposing: true }), text)).toEqual({ kind: 'none' })
  })
})

describe('moveQuestionCursor (vertical cursor across all questions)', () => {
  const two = [single, { ...single, question: 'another one', options: [single.options[0]!] }]
  it('crosses the question boundary and stops at the ends', () => {
    expect(moveQuestionCursor({ q: 0, row: 3 }, 1, two)).toEqual({ q: 1, row: 0 })
    expect(moveQuestionCursor({ q: 1, row: 0 }, -1, two)).toEqual({ q: 0, row: 3 })
    expect(moveQuestionCursor({ q: 0, row: 0 }, -1, two)).toEqual({ q: 0, row: 0 })
    expect(moveQuestionCursor({ q: 1, row: 1 }, 1, two)).toEqual({ q: 1, row: 1 })
    expect(moveQuestionCursor({ q: 0, row: 1 }, 1, two)).toEqual({ q: 0, row: 2 })
    expect(moveQuestionCursor({ q: 0, row: 0 }, 1, [])).toEqual({ q: 0, row: 0 })
  })
})
