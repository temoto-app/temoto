// Comment-like text that the lexers in comments-core.mjs cannot see (TODO 1351). Only lint:comments uses this file;
// the translator tools (comments-i18n.mjs) do not.
//   sql    `-- ...` inside the text of a TypeScript / JavaScript template literal (migrations and queries)
//   jsonc  `//` and block comments in a .json file (tsconfig*.json); a valid JSON file has none
//   json   the string values of note keys (`$comment`, `$comment2`, `_comment` ...) in a .json file
// Every function returns [{ pos, end }] (character offsets into the text), like the ranges of comments-core.mjs.
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { ROOT_DIRS, langOf } from './comments-core.mjs'

const SKIP_PREFIXES = ['spikes/', 'test/fixtures/']
const SKIP_DIR_NAMES = new Set(['node_modules', 'out', 'dist', 'coverage'])
const toPosix = (p) => p.split(path.sep).join('/')

/** SQL `--` comments inside the template literals of a ts / js file. */
export function sqlCommentRanges(file, text) {
  if (langOf(file) !== 'ts') return []
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  const out = []
  // start..end is the raw text of one template piece; `inStr` carries an open SQL string over a `${}` (`'${x}' -- note`).
  // SQL single-quoted strings (with '' as an escaped quote) may contain `--` and block-comment openers. A string is closed at the end of a line,
  // so one stray quote (`SELECT it's`) cannot hide the rest of the piece. Comments are consumed whole, so a quote inside one is harmless.
  const scan = (start, end, inStr) => {
    let i = start
    while (i < end) {
      const c = text[i]
      if (c === '\n') inStr = false
      else if (inStr) {
        if (c === "'") {
          if (text[i + 1] === "'") i++
          else inStr = false
        }
      } else if (c === "'") inStr = true
      // A line comment is `--` at the start of a line or after whitespace, followed by whitespace (so `--flag` and `<!--` are not).
      else if (c === '-' && text[i + 1] === '-' && (i === start || /\s/.test(text[i - 1])) && (i + 2 >= end || /\s/.test(text[i + 2]))) {
        let j = text.indexOf('\n', i)
        if (j < 0 || j > end) j = end
        out.push({ pos: i, end: j })
        i = j
        continue
      } else if (c === '/' && text[i + 1] === '*') {
        let j = text.indexOf('*' + '/', i + 2)
        j = j < 0 || j + 2 > end ? end : j + 2
        out.push({ pos: i, end: j })
        i = j
        continue
      }
      i++
    }
    return inStr
  }
  const K = ts.SyntaxKind
  const visit = (n) => {
    if (n.kind === K.NoSubstitutionTemplateLiteral) scan(n.getStart(sf) + 1, n.getEnd() - 1, false)
    else if (n.kind === K.TemplateExpression) {
      let inStr = scan(n.head.getStart(sf) + 1, n.head.getEnd() - 2, false)
      for (const span of n.templateSpans) {
        const lit = span.literal
        inStr = scan(lit.getStart(sf) + 1, lit.getEnd() - (lit.kind === K.TemplateTail ? 1 : 2), inStr)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

/** Line and block comments of a JSONC text (string-aware). */
export function jsoncCommentRanges(text) {
  const out = []
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      i++
    } else if (c === '/' && text[i + 1] === '/') {
      let j = text.indexOf('\n', i)
      if (j < 0) j = text.length
      out.push({ pos: i, end: j })
      i = j
    } else if (c === '/' && text[i + 1] === '*') {
      let j = text.indexOf('*' + '/', i + 2)
      j = j < 0 ? text.length : j + 2
      out.push({ pos: i, end: j })
      i = j
    } else i++
  }
  return out
}

/** Keys whose string values are maintainer notes. */
export const JSON_NOTE_KEY = /^(\$comment|_comment$)/
/** Data fields that are notes too, per path prefix (`source` in the tables under compat/ says where a measured number came from). */
export const JSON_EXTRA_NOTE_KEYS = { 'compat/': ['source'] }

/** The extra note keys that apply to a repo-relative path. */
export const extraNoteKeysOf = (rel) => Object.entries(JSON_EXTRA_NOTE_KEYS).flatMap(([prefix, keys]) => (rel.startsWith(prefix) ? keys : []))

/** The string values (also array elements) whose nearest key is a note key. Tolerates JSONC comments. */
export function jsonNoteStrings(text, extraKeys = []) {
  const isNote = (k) => typeof k === 'string' && (JSON_NOTE_KEY.test(k) || extraKeys.includes(k))
  const out = []
  const stack = [] // { type: 'obj' | 'arr', key, pending, note } (note: inside a note key's value, however deeply nested)
  const keyOf = () => {
    const top = stack[stack.length - 1]
    if (!top) return null
    return top.type === 'obj' ? top.pending : top.key
  }
  const inNote = () => {
    const top = stack[stack.length - 1]
    return Boolean((top && top.note) || isNote(keyOf()))
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '/') {
      const j = text.indexOf('\n', i)
      i = j < 0 ? text.length : j
    } else if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*' + '/', i + 2)
      i = j < 0 ? text.length : j + 2
    } else if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const top = stack[stack.length - 1]
      if (top && top.type === 'obj' && top.pending === null) top.pending = text.slice(i + 1, j)
      else {
        const key = keyOf()
        if (isNote(key) || (top && top.note)) out.push({ pos: i, end: j + 1 })
        if (top && top.type === 'obj') top.pending = null
      }
      i = j + 1
    } else {
      if (c === '{') stack.push({ type: 'obj', key: keyOf(), pending: null, note: inNote() })
      else if (c === '[') stack.push({ type: 'arr', key: keyOf(), pending: null, note: inNote() })
      else if (c === ',') {
        const top = stack[stack.length - 1]
        if (top && top.type === 'obj') top.pending = null
      } else if (c === '}' || c === ']') {
        stack.pop()
        const top = stack[stack.length - 1]
        if (top && top.type === 'obj') top.pending = null
      }
      i++
    }
  }
  return out
}

/** The .json files under the inputs (build outputs, dot-dirs, spikes, fixtures and package-lock.json are skipped). */
export function listJsonFiles(inputs) {
  const out = []
  const walk = (p) => {
    const rel = toPosix(path.relative(process.cwd(), p))
    if (SKIP_PREFIXES.some((s) => (rel + '/').startsWith(s))) return
    const st = fs.statSync(p)
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p)) {
        if (e.startsWith('.') || SKIP_DIR_NAMES.has(e)) continue
        walk(path.join(p, e))
      }
    } else if (/\.json$/.test(p) && !/package-lock\.json$/.test(p)) out.push(p)
  }
  inputs.forEach((i) => {
    if (fs.existsSync(i)) walk(i)
  })
  return out.sort()
}

/** Default inputs of the JSON pass: the usual root directories plus the top-level .json files (tsconfig*.json). */
export function defaultJsonInputs() {
  const files = fs.readdirSync('.').filter((f) => fs.statSync(f).isFile() && /\.json$/.test(f))
  return [...ROOT_DIRS.filter((d) => fs.existsSync(d)), ...files]
}
