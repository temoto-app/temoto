/**
 * Conditional formats of `.xlsx` (TODO 1502, ARCHITECTURE 7.4.9), the part that needs no calculation engine:
 * `cellIs`, `containsText` / `notContainsText` / `beginsWith` / `endsWith`, `containsBlanks` / `notContainsBlanks`, and `expression` of two shapes:
 * `MOD(ROW(),n)=k` (alternating rows / columns) and `<cell><operator><constant or cell>` (`$C2="done"`).
 * Anything else (color scales, data bars, icons, other formulas) is skipped: the cell is then drawn without the condition's look.
 *
 * The rules and the cells both come from the file, so the work is kept small instead of being counted: few rules, few ranges, and only the first
 * `MAX_COMPARED_TEXT` characters of any text. A test then costs next to nothing whatever the file holds, and the caller only bounds how many it runs.
 */
import { parseRange, type CellRange } from '@shared/xlsx-cells.js'
import type { SheetCell } from '../../_shared/sheet.js'
import type { PartialLook } from './styles.js'
import { childElements, descendants, own } from './xml.js'

/** Reads the value of a cell of the same sheet (a date as its serial number, an empty cell as null). */
export type ReadValue = (row: number, col: number) => string | number | boolean | null

export interface ConditionRule {
  readonly ranges: readonly CellRange[]
  readonly look: PartialLook
  readonly stop: boolean
  /** `value` is the cell's own value, as `comparable` gives it (read once per cell, not per rule). */
  readonly test: (value: Constant | null, row: number, col: number, read: ReadValue) => boolean
}

/** Bounds per sheet: the rules, and the ranges of all of them together. What is past them is not applied. */
export const MAX_RULES = 50
export const MAX_RANGES = 500
/** A longer `sqref` is cut (`MAX_RANGES` of the longest address fit). */
const MAX_SQREF = 12_000
/** Only the first characters of a text are compared, on both sides. */
export const MAX_COMPARED_TEXT = 256
/** A rule about a longer text (`containsText` etc.) or a longer formula is skipped. */
const MAX_RULE_TEXT = 32
const MAX_RULE_FORMULA = 512

type Constant = string | number | boolean
type Operand = (row: number, col: number, read: ReadValue) => Constant | null
type Test = ConditionRule['test']

type Operator = '=' | '<>' | '<' | '<=' | '>' | '>='

/** A text as it is compared: cut first, then lowered. */
function comparedText(text: string): string {
  return text.slice(0, MAX_COMPARED_TEXT).toLowerCase()
}

const CELL_OPERATORS: Readonly<Record<string, Operator>> = {
  equal: '=',
  notEqual: '<>',
  lessThan: '<',
  lessThanOrEqual: '<=',
  greaterThan: '>',
  greaterThanOrEqual: '>='
}

/** Compares as Excel does: numbers < text < booleans, text without case (both sides are lowered already), and an empty cell is the zero of the other side's kind. */
function compare(a: Constant | null, b: Constant | null, op: Operator): boolean {
  const zero = (other: Constant | null): Constant => (typeof other === 'string' ? '' : typeof other === 'boolean' ? false : 0)
  const [x, y] = [a ?? zero(b), b ?? zero(a)]
  const rank = (v: Constant): number => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2)
  let order = rank(x) - rank(y)
  if (order === 0) order = x === y ? 0 : x < y ? -1 : 1
  // Two texts that are the same up to the cut may differ after it: no condition is met.
  if (order === 0 && typeof x === 'string' && x.length >= MAX_COMPARED_TEXT) return false
  switch (op) {
    case '=':
      return order === 0
    case '<>':
      return order !== 0
    case '<':
      return order < 0
    case '<=':
      return order <= 0
    case '>':
      return order > 0
    case '>=':
      return order >= 0
  }
}

/** A constant, or a reference to one cell of the same sheet (relative parts move with the cell from `origin`, the top-left of the rule). */
function parseOperand(text: string, origin: { row: number; col: number }): Operand | null {
  const source = text.trim()
  if (/^[+-]?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(source)) {
    const value = Number(source)
    return () => value
  }
  if (/^"(?:[^"]|"")*"$/.test(source)) {
    const value = comparedText(source.slice(1, -1).replace(/""/g, '"'))
    return () => value
  }
  if (/^(true|false)$/i.test(source)) {
    const value = source.toLowerCase() === 'true'
    return () => value
  }
  const match = /^(\$?)([A-Z]{1,3})(\$?)([1-9]\d{0,6})$/i.exec(source)
  const at = match === null ? null : parseRange(source.replace(/\$/g, '').toUpperCase())
  if (match === null || at === null) return null
  return (row, col, read) => read(match[3] === '$' ? at.r1 : at.r1 + row - origin.row, match[1] === '$' ? at.c1 : at.c1 + col - origin.col)
}

function parseExpression(formula: string, origin: { row: number; col: number }): Test | null {
  const stripe = /^MOD\((ROW|COLUMN)\(\)(?:([+-])(\d{1,7}))?,(\d{1,7})\)(=|<>)(\d{1,7})$/i.exec(formula.replace(/\s+/g, ''))
  if (stripe !== null) {
    const rows = stripe[1]?.toUpperCase() === 'ROW'
    const shift = Number(stripe[3] ?? '0') * (stripe[2] === '-' ? -1 : 1)
    const n = Number(stripe[4])
    const k = Number(stripe[6])
    if (n === 0) return null
    return (_value, row, col) => (((((rows ? row : col) + 1 + shift) % n) + n) % n === k) === (stripe[5] === '=')
  }
  // The first operator outside quotes splits the two sides (a scan, not one pattern: quotes in a hostile formula must not make it backtrack).
  let at = 0
  for (let quoted = false; at < formula.length; at++) {
    if (formula[at] === '"') quoted = !quoted
    else if (!quoted && /[<>=]/.test(formula[at] ?? '')) break
  }
  const op = /^(?:<=|>=|<>|=|<|>)/.exec(formula.slice(at, at + 2))?.[0] as Operator | undefined
  if (op === undefined) return null
  const left = parseOperand(formula.slice(0, at), origin)
  const right = parseOperand(formula.slice(at + op.length), origin)
  if (left === null || right === null) return null
  return (_value, row, col, read) => compare(left(row, col, read), right(row, col, read), op)
}

function parseTest(rule: Element, origin: { row: number; col: number }): Test | null {
  const formulas = childElements(rule, 'formula').slice(0, 2).map((el) => el.textContent ?? '')
  const text = rule.getAttribute('text') ?? ''
  if (text.length > MAX_RULE_TEXT || formulas.some((f) => f.length > MAX_RULE_FORMULA)) return null
  const needle = text.toLowerCase()
  const textOf = (value: Constant | null): string => (value === null ? '' : typeof value === 'string' ? value : String(value).toLowerCase())
  /** `whole` = the test needs the whole text, so a text that was cut meets no condition. */
  const onText = (whole: boolean, test: (text: string) => boolean): Test | null => {
    if (needle === '') return null
    return (value) => {
      const shown = textOf(value)
      return !(whole && shown.length >= MAX_COMPARED_TEXT) && test(shown)
    }
  }
  switch (rule.getAttribute('type')) {
    case 'expression':
      return parseExpression((formulas[0] ?? '').trim(), origin)
    case 'cellIs': {
      const operator = rule.getAttribute('operator') ?? ''
      const first = parseOperand(formulas[0] ?? '', origin)
      if (first === null) return null
      if (operator === 'between' || operator === 'notBetween') {
        const second = parseOperand(formulas[1] ?? '', origin)
        if (second === null) return null
        return (value, row, col, read) => {
          const [a, b] = [first(row, col, read), second(row, col, read)]
          const inside = (compare(value, a, '>=') && compare(value, b, '<=')) || (compare(value, b, '>=') && compare(value, a, '<='))
          return inside === (operator === 'between')
        }
      }
      const op = own(CELL_OPERATORS, operator)
      return op === undefined ? null : (value, row, col, read) => compare(value, first(row, col, read), op)
    }
    case 'containsText':
      return onText(false, (t) => t.includes(needle))
    case 'notContainsText':
      return onText(true, (t) => !t.includes(needle))
    case 'beginsWith':
      return onText(false, (t) => t.startsWith(needle))
    case 'endsWith':
      return onText(true, (t) => t.endsWith(needle))
    case 'containsBlanks':
      return (value) => textOf(value).trim() === ''
    case 'notContainsBlanks':
      return (value) => textOf(value).trim() !== ''
    default:
      return null
  }
}

/** The rules of a sheet this app can judge, strongest first (the smallest `priority`). */
export function readConditions(sheet: Document, dxfs: readonly PartialLook[]): ConditionRule[] {
  const found: { priority: number; rule: ConditionRule }[] = []
  let rangesLeft = MAX_RANGES
  for (const block of descendants(sheet, 'conditionalFormatting')) {
    // The `x14:` copies in `<extLst>` keep their ranges elsewhere and have no `sqref` here.
    if (found.length >= MAX_RULES || rangesLeft <= 0) break
    const ranges = (block.getAttribute('sqref') ?? '')
      .slice(0, MAX_SQREF)
      .split(/\s+/)
      .slice(0, rangesLeft)
      .map(parseRange)
      .filter((r): r is CellRange => r !== null)
    if (ranges.length === 0) continue
    const origin = { row: Math.min(...ranges.map((r) => r.r1)), col: Math.min(...ranges.map((r) => r.c1)) }
    for (const el of childElements(block, 'cfRule')) {
      if (found.length >= MAX_RULES || rangesLeft < ranges.length) break
      const look = dxfs[Number(el.getAttribute('dxfId') ?? 'NaN')]
      const test = look === undefined ? null : parseTest(el, origin)
      if (look === undefined || test === null) continue
      // Every rule goes over the ranges of its block, so they count once per rule.
      rangesLeft -= ranges.length
      const priority = Number(el.getAttribute('priority') ?? '0')
      const stop = el.getAttribute('stopIfTrue') === '1' || el.getAttribute('stopIfTrue') === 'true'
      found.push({ priority: Number.isFinite(priority) ? priority : 0, rule: { ranges, look, stop, test } })
    }
  }
  return found.sort((a, b) => a.priority - b.priority).map((f) => f.rule)
}

/** A cell's value as the rules compare it. */
export function comparable(cell: SheetCell, serialOf: (date: Date) => number): string | number | boolean | null {
  if (cell === undefined || cell === null) return null
  if (cell instanceof Date) return serialOf(cell)
  return typeof cell === 'string' ? comparedText(cell) : cell
}
