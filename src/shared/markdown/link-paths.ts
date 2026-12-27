/**
 * Turns "paths / URLs that are not Markdown links" in an answer body into links (TODO 548, ARCHITECTURE.md 5.1).
 *
 * markdown-it's linkify picks up only raw `http(s)://…` URLs, so paths inside the PC (`/Users/…`, `/tmp/…`, `~/…`,
 * `file:///…`) and paths / URLs inside inline `` `code` `` could not be clicked (table for bundle D in `docs/notes/wave27.md`).
 * This is a markdown-it core rule that fills that gap, plus pure functions that look only at the shape.
 *
 * - **Decided by shape only. Existence is not checked** (no stat on every render). When clicked, main's `fs.resolveLink` checks the choke point
 *   (`FsAccess.assertAllowed`) and existence, and if missing the reason appears in the band (item 254).
 * - **Nothing inside a code block (```` ``` ````, indented) becomes a link** (owner decision 2026-10-09: it gets in the way of copying).
 *   A fence is a block token and this walks only the children of inline tokens, so it structurally cannot touch it.
 * - **Anything already inside a link (`[…](…)`, a linkify URL) is left alone.** It does not descend into an image's alt (the image's children) either.
 * - In the body (text) it picks up **absolute paths only**: those starting with a known top-level folder (`/Users`, `/tmp`, ... `ROOTS`),
 *   `~/…`, and `file:///…`. This avoids picking up slash commands like `/compact` or `GET /api/v1`. Relative paths are
 *   not picked up in the body (`and/or`, `text/plain`). Paths containing spaces cannot be picked up in the body either (the shape does not say where they end).
 * - Inline `` `code` `` becomes a link **only when the whole content is one path / URL**. Its delimiters are clear, so
 *   it also picks up absolute paths with spaces (when the last name has an extension) and relative paths that contain `/` and end with an extension (`src/a.ts:42`).
 * - A line-number tail (`:42` / `:3:1` / `#L42`) is kept in the href (item 273; main cuts it out).
 * - **Names next to the only folder** (TODO 1486 / 1501, `env.folderNames`): when the answer names exactly one absolute folder, a file name
 *   (`a.png`, a known extension) in inline code **or in the body** links into it, and a relative path (`b/x.png`) carries it as a further base
 *   (`data-link-folder`). A name that is clearly part of a relative folder (on the same line right after `ref/`, or in a list under `ref/`) links to `ref/a.png` in the
 *   answer's folder. These absolute links carry the folder too: main looks for the name elsewhere when it is not in there (TODO 1504),
 *   which it never does for a path the answer wrote itself. Any other name that has a relative folder around it (same line or table row, the heading above, a list's parent) is not
 *   linked. A written path with `/` keeps its href. See `answerFolder`, `proseNames` and `Scope`.
 *
 * Only pure functions and markdown-it rules. It depends on neither the DOM nor Node (called from `render.ts`, shared by the renderer and plugins).
 */
import type MarkdownIt from 'markdown-it'
import type { Token } from 'markdown-it'

/** The top-level folders regarded as the start of an absolute path in the body (macOS and generic Unix). */
export const PATH_ROOTS = [
  'Users',
  'Volumes',
  'Applications',
  'Library',
  'System',
  'private',
  'tmp',
  'var',
  'etc',
  'opt',
  'usr',
  'home',
  'mnt',
  'srv',
  'bin',
  'sbin',
  'dev',
  'cores',
  'nix'
] as const

/**
 * Characters allowed in a path in the body. It cuts at whitespace, quotes, brackets, Markdown symbols, `,` `;` `:`, and full-width punctuation and brackets.
 * `:` is added only in the line-number tail (`LINE_TAIL`).
 */
const PATH_CHAR = String.raw`[^\s<>"'\x60|()\[\]{},;:、。，．：；！？「」『』（）【】〈〉《》“”‘’]`

/** The line-number tail (the form of item 273). */
const LINE_TAIL = String.raw`(?::\d+(?::\d+)?)?(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?`

const ROOT_ALT = PATH_ROOTS.join('|')

/**
 * An absolute path / `~/` / `file:///` in the body. It does not start when the previous character is an ASCII word character or a path character
 * (it does not pick up from the middle of `km/h`, `and/or`, `a/tmp/x`). It does pick up a path right after Japanese text (for example "output is /tmp/a.png" written without a space).
 */
const PROSE_PATH = new RegExp(
  String.raw`(?<![A-Za-z0-9_.~/\\%-])(?:file:\/\/(?=\/)|~(?=\/))?\/(?:(?<=~\/)|(?<=file:\/\/\/)|(?:${ROOT_ALT})(?![A-Za-z0-9_.-]))${PATH_CHAR}*${LINE_TAIL}`,
  'g'
)

/** If non-ASCII such as Japanese follows an extension immediately, cut there (for example "a.png" followed directly by Japanese text). */
const EXT_THEN_NON_ASCII = /\.[A-Za-z][A-Za-z0-9]{0,9}(?=\P{ASCII})/u

/** Trailing sentence punctuation (English `.`, `!`, `?`) and emphasis marks are dropped. */
const TRAILING_CHARS = '.!?*_~'

/**
 * After whitespace (other than newline / tab) comes a word that does not start with `/` or `~` and contains `/` (the middle of a path with spaces).
 * The word ends at the ideographic full stop (U+3002) or comma (U+3001) (TODO 1487): a sentence boundary, not the next part of a name.
 * Other full-width symbols such as brackets stay part of the word, names use them.
 */
const CONTINUES_WITH_SPACE = /^[^\S\r\n\t][^\s/~。、][^\s。、]*\//

/** After a file name with an extension, a Japanese particle written straight before an absolute path is text, not a name (TODO 1487). */
const PARTICLE_THEN_PATH = new RegExp(String.raw`^[^\S\r\n\t](?:は|に|を|と|が|へ|で|も|から|には|では)\/(?:${ROOT_ALT})\/`)
const HEAD_HAS_EXT = new RegExp(String.raw`[^/]\.[A-Za-z][A-Za-z0-9]{0,9}${LINE_TAIL}$`)

/** Whether the text after a match says that the match stopped in the middle of a path with spaces. */
function continuesPath(head: string, after: string): boolean {
  // A name cannot start with a space in practice, so a path that ends in `/` is complete.
  if (head.endsWith('/') || !CONTINUES_WITH_SPACE.test(after)) return false
  return !(HEAD_HAS_EXT.test(head) && PARTICLE_THEN_PATH.test(after))
}

/** One path found in the body. `start` / `end` are positions in `text`, and `href` is the value put on the `<a>`. */
export interface PathMatch {
  readonly start: number
  readonly end: number
  readonly href: string
}

/** `file:///…` / `~/…` / absolute path -> href. The path part is encoded as a URL, and the line fragment (`#L…`) is kept as is. */
export function pathHref(raw: string): string | null {
  let text = raw
  let fragment = ''
  const hash = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.exec(text)
  if (hash !== null) {
    fragment = hash[0]
    text = text.slice(0, hash.index)
  }
  if (/^file:\/\//i.test(text)) {
    try {
      text = decodeURIComponent(text.slice('file://'.length))
    } catch {
      text = text.slice('file://'.length)
    }
  }
  if (text === '' || text.includes('\0')) return null
  // Main's `parseHref` cuts the fragment at `#` and runs `decodeURIComponent` on the rest, so `%`, `#` and `?` are also encoded.
  return encodeURI(text).replace(/#/g, '%23').replace(/\?/g, '%3F') + fragment
}

/** Tidies one match (cut before Japanese, drop trailing punctuation). null if it becomes empty. */
function trimMatch(text: string): string | null {
  let out = text
  const cut = EXT_THEN_NON_ASCII.exec(out)
  if (cut !== null) out = out.slice(0, cut.index + cut[0].length)
  // A regex (/[.!?*_~]+$/) is O(n^2) on long runs, so this is a loop counting from the end (TODO 862).
  let end = out.length
  while (end > 0 && TRAILING_CHARS.includes(out[end - 1]!)) end--
  out = out.slice(0, end)
  // A bare top-level folder name (`/Users`) or just `~/` is too weak as a path, so it is not picked up.
  if (/^(?:file:\/\/)?\/[^/]*$/.test(out) || /^~\/?$/.test(out) || /^file:\/\/\/?$/.test(out)) return null
  return out
}

/** Finds all paths in the body (the text token of Markdown). */
export function findPaths(text: string): PathMatch[] {
  const out: PathMatch[] = []
  if (!text.includes('/')) return out
  PROSE_PATH.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PROSE_PATH.exec(text)) !== null) {
    const trimmed = trimMatch(match[0])
    if (trimmed === null) continue
    // If something that looks like a continuation of the path (a word containing `/`) follows the whitespace, the match was cut in the middle of a path
    // with spaces (`/Users/a/My Docs/x.md`). Linking only the head would search for something else (`My`) when clicked, so it is not linked.
    if (trimmed.length === match[0].length && continuesPath(trimmed, text.slice(match.index + trimmed.length))) continue
    const href = pathHref(trimmed)
    if (href === null) continue
    out.push({ start: match.index, end: match.index + trimmed.length, href })
  }
  return out
}

/** Whether the content of inline code is a single http(s) URL. */
const CODE_URL = /^https?:\/\/[^\s<>"'\x60]+$/i

/** Inline code: an absolute path (a known top-level folder) / `~/` / `file:///`. Spaces are allowed (the extension is required below). */
const CODE_ABSOLUTE = new RegExp(String.raw`^(?:file:\/\/)?(?:~|\/(?:${ROOT_ALT}))(?:\/[^\0<>"|\x60\n]*)?$`)

/** The last name has an extension (and a line-number tail). */
const ENDS_WITH_EXT = new RegExp(String.raw`\.[A-Za-z0-9]{1,10}${LINE_TAIL}$`)

/** One name of a relative path (no whitespace, separators or shell symbols). */
const SEGMENT = String.raw`[^\s/\\<>"'\x60|:*?()\[\]{}$&;=,]+`

/** Inline code: a relative path that contains `/` and ends with an extension (starting with a letter) (`src/a.ts:42`, `./x.md`). */
const CODE_RELATIVE = new RegExp(
  String.raw`^(?:\.{1,2}\/)?(?:${SEGMENT}\/)+${SEGMENT}\.[A-Za-z][A-Za-z0-9]{0,9}${LINE_TAIL}$|^\.{1,2}\/${SEGMENT}\.[A-Za-z][A-Za-z0-9]{0,9}${LINE_TAIL}$`
)

/**
 * The content of inline code -> the href if it should become a link, null if not.
 * `normalizeUrl` is markdown-it's `normalizeLink` (URL encoding).
 */
export function inlineCodeHref(content: string, normalizeUrl: (url: string) => string = (url) => url): string | null {
  const text = content.trim()
  if (text === '' || text.length > 4096 || text.includes('\n')) return null
  if (CODE_URL.test(text)) return normalizeUrl(text)
  if (CODE_ABSOLUTE.test(text)) {
    const trimmed = trimMatch(text)
    if (trimmed === null || trimmed !== text) return null
    // If it contains spaces, only a shape that can be called a file name rather than a command (`/usr/bin/env node`) (ends with an extension, no options).
    if (/\s/.test(text) && (!ENDS_WITH_EXT.test(text) || /\s-/.test(text))) return null
    return pathHref(text)
  }
  if (CODE_RELATIVE.test(text)) return pathHref(text)
  return null
}

/** The extensions that make a word a file name. */
const KNOWN_EXT =
  'png|jpe?g|gif|webp|svg|bmp|tiff|heic|pdf|md|markdown|txt|csv|tsv|jsonl?|ya?ml|toml|xml|html?|css|[cm]?js|tsx?|jsx|py|rb|go|rs|c|h|cpp|hpp|java|kt|swift|sh|sql|log|zip|tar|gz|docx|xlsx|pptx|mp4|mov|mp3|wav|m4a|ipynb|patch|diff'

/** A file name without a folder, by a known extension only: an identifier or a version (`foo.bar`, `v1.2`) must not become a link. */
const BARE_NAME = new RegExp(
  String.raw`^(?!\.\.)[^\s/\\<>"'\x60|:*?()\[\]{}$&;=,@#%（）「」『』【】、。]+\.(?:${KNOWN_EXT})${LINE_TAIL}$`,
  'i'
)

/** Names that read as an extension but are code or a product (`console.log`, `Node.js`, `res.json`, `a.b.c`). */
const NOT_A_FILE = [
  /^(?:console|math|logger|np|numpy|this|self|window)\./i,
  /^(?:res|req)\.(?:json|html)$/i,
  /^(?:node|vue|next|nuxt|d3|three|react|express|chart|p5)\.js$/i,
  // Library names (`socket.io.js`). Other names with two dots (`vite.config.js`, `a.test.ts`) are files.
  /\.io\.js$/i,
  /\.[^.]*\.[ch](?:[:#].*)?$/i
]

/**
 * Extensions that also read as a property or a domain (`rect.h`, `response.json`, `e.log`, `docs.rs`). With one of them a name that is a single
 * all-lowercase word is taken for code, unless it is a conventional file name.
 */
const WORD_WITH_CODE_EXT = /^([a-z]+)\.(?:c|h|log|rs|js|json)(?:[:#].*)?$/
const CONVENTIONAL_STEMS = new Set(['index', 'main', 'lib', 'mod', 'package', 'tsconfig', 'manifest'])

export function isBareFileName(content: string): boolean {
  if (content.length > 255 || !BARE_NAME.test(content) || NOT_A_FILE.some((re) => re.test(content))) return false
  const word = WORD_WITH_CODE_EXT.exec(content)?.[1]
  return word === undefined || CONVENTIONAL_STEMS.has(word)
}

/** One spelling per place, to tell whether two mentions are the same folder. `~/…` stays apart from the absolute spelling (the home is not known here). */
function folderKey(path: string): string {
  return path
    .normalize('NFC')
    .replace(/\/+$/, '')
    .replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, '')
}

/** `file://…` -> the path, anything else as is. */
function plainPath(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw
  try {
    return decodeURIComponent(raw.slice('file://'.length))
  } catch {
    return raw.slice('file://'.length)
  }
}

/** A longer folder (absolute or relative) is not used: it is repeated in the href of every name next to it. */
const MAX_FOLDER = 1024

/**
 * The one folder an answer names, or null (TODO 1486). Decided by shape, and every doubt gives null:
 * - a folder is an absolute / `~/` path that ends in `/` (also one in a code block, or the target of a Markdown link);
 * - null if there are two different ones (a parent and its child count as two), or if an absolute path outside code blocks has no
 *   extension and no `/` at the end (it may be a second folder, or the head of a path with spaces).
 * A path to a file with an extension does not count as a folder, and neither does a relative one (`out/`, TODO 1501).
 */
export function answerFolder(tokens: readonly Token[]): string | null {
  const folders = new Map<string, string>()
  const unsure = new Set<string>()
  const addPath = (path: string, inBlock: boolean): void => {
    const plain = plainPath(path)
    if (plain.endsWith('/')) {
      if (!folders.has(folderKey(plain))) folders.set(folderKey(plain), plain)
    }
    else if (!inBlock && !HEAD_HAS_EXT.test(plain)) unsure.add(folderKey(plain))
  }
  const scan = (text: string, inBlock: boolean): void => {
    for (const match of text.matchAll(PROSE_PATH)) {
      const trimmed = trimMatch(match[0])
      if (trimmed !== null) addPath(trimmed, inBlock)
    }
  }
  for (const block of tokens) {
    if (block.type === 'fence' || block.type === 'code_block') {
      scan(block.content, true)
      continue
    }
    let depth = 0
    for (const token of block.children ?? []) {
      if (token.type === 'link_open') {
        depth += 1
        // A URL (`https:`, `thread:`) is not a path; `file:` and scheme-less targets are.
        const href = String(token.attrGet('href') ?? '')
        if (/^(?![a-z][a-z0-9+.-]*:)|^file:/i.test(href) && !href.startsWith('#')) {
          let target = plainPath(href)
          try {
            target = decodeURIComponent(target)
          } catch {
            // keep as written
          }
          if (target.startsWith('/') || target.startsWith('~/')) addPath(target, false)
        }
      } else if (token.type === 'link_close') depth -= 1
      else if (depth === 0 && token.type === 'code_inline') {
        const content = token.content.trim()
        // The whole content is one path (spaces allowed) unless it reads as a command with arguments.
        if (CODE_ABSOLUTE.test(content) && !/\s[/~-]/.test(content)) {
          const trimmed = trimMatch(content)
          if (trimmed !== null) addPath(trimmed, false)
        } else if (!CODE_URL.test(content)) scan(content, false)
      } else if (depth === 0 && token.type === 'text') scan(token.content, false)
    }
  }
  if (folders.size !== 1) return null
  const [[key, path]] = [...folders] as [[string, string]]
  unsure.delete(key)
  return unsure.size === 0 && path.length <= MAX_FOLDER ? path : null
}

/*
 * TODO 1501: names written in the body (not in inline code), and names that belong to a relative folder. Only used when `answerFolder` found
 * a folder. Everything here works on one word at a time, so a long line stays linear.
 */

/** What separates words in the body. A `:` before a digit is a line number. `'` is not one (`Bob's.md` is a single word). */
const WORD_BREAK = /([\s<>"\x60|()[\]{},;=、。，．：；！？「」『』（）【】〈〉《》“”‘’→]|:(?!\d))/

/** Marks dropped from the front of a word. */
const LEADING_MARKS = "'・●■□◆▶▸※✓✔"

/** A known extension with Japanese written right after it: the name ends there (a particle right after `a.md`). */
const NAME_END = new RegExp(String.raw`\.(?:${KNOWN_EXT})${LINE_TAIL}(?=\P{ASCII})`, 'giu')

/** Particles after which an ASCII name may be written without a space ("see README.md" written without a space). The possessive particle (U+306E) is not one: it is often inside a name. */
const PARTICLES = 'はをがにへでもとや'

/** Japanese glued to ASCII letters (the word for "file name" directly followed by `README.md`): where the name starts cannot be told. */
const GLUED = /\P{ASCII}[A-Za-z]/u
const HIRAGANA = /\p{Script=Hiragana}/u

/** Product names written in a sentence (`Svelte.js`); inline code keeps them as names. */
const PROSE_PRODUCT = /^[A-Z][A-Za-z0-9]*\.js$/

/** A first segment that is a host name (`github.com/a/b.md`). */
const HOST_SEGMENT = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/

/** A relative folder written as a word of its own. */
const RELATIVE_DIR = new RegExp(String.raw`^(?:\.{1,2}\/)?(?:${SEGMENT}\/)+$`)

/** Japanese that may be written right after a folder (`ref/` followed by "inside", "folder", "below" and the like). */
const AFTER_DIR = /^(?:[\p{Script=Hiragana}内中配下]|以下|直下|フォルダ|ディレクトリ)*$/u

/** Closing quotes, and the opening ones plus list separators: a quoted text that ends in a name it does not start with is a longer name. */
const CLOSING_QUOTES = '」』”’"\''
const BEFORE_QUOTED_NAME = '「『“‘"\'、,'
/** A name written right after one of these is the end of a longer name. */
const AFTER_CLOSING_BRACKET = '】）)]'

/**
 * What may stand between a relative folder and the first name that belongs to it. Each text must have one reading only: with a separate
 * alternative for the pair U+306B U+306F next to the two single letters, a long run of it took exponential time.
 */
const FOLDER_THEN_NAME = /^(?:[ \t\u3000]|内の|内に|内は|中の|中に|配下の|配下に|の|に|は|:|：|\(|（|→)*$/

/** What may stand between two names of the same folder. */
const NAME_THEN_NAME = /^(?:[ \t\u3000]|、|,|・|と|や)*$/

/** A line that ends with a folder (and perhaps a note in brackets): a list right after it holds what is in the folder. */
const FOLDER_ENDS_LINE = /^[\s:：]*(?:[（(][^（()）]{0,30}[）)])?[\s:：]*$/

/** A longer word is not a name. */
const MAX_WORD = 1024
/** Enough of the text since the last folder / name to judge it. */
const MAX_BETWEEN = 48

interface ProseName {
  readonly start: number
  readonly end: number
  readonly kind: 'name' | 'path' | 'folder'
}

/** Drops a particle glued before an ASCII name. Returns the number of characters dropped. */
function particleLength(word: string): number {
  const slash = word.indexOf('/')
  for (let i = (slash < 0 ? word.length : slash) - 1; i >= 0; i--) {
    if (word.charCodeAt(i) < 0x80) continue
    return PARTICLES.includes(word[i]!) && /[A-Za-z0-9]/.test(word[i + 1] ?? '') ? i + 1 : 0
  }
  return 0
}

/** What one word (no separators, no Japanese after an extension) is: a file name, a relative path, a relative folder, or nothing. */
function proseName(word: string): { readonly start: number; readonly end: number; readonly kind: ProseName['kind'] } | null {
  let start = 0
  while (start < word.length && LEADING_MARKS.includes(word[start]!)) start++
  start += particleLength(word.slice(start))
  let end = word.length
  while (end > start && (TRAILING_CHARS.includes(word[end - 1]!) || word[end - 1] === "'")) end--
  let text = word.slice(start, end)
  if (text === '' || text.startsWith('/') || text.startsWith('~') || /[@\\]|:\/\//.test(text)) return null
  const slash = text.lastIndexOf('/')
  if (slash >= 0 && HOST_SEGMENT.test(text.slice(0, text.indexOf('/')))) return null
  if (slash >= 0 && AFTER_DIR.test(text.slice(slash + 1))) {
    text = text.slice(0, slash + 1)
    // One glued to Japanese is still a folder here; `FolderContext.folder` does not use it.
    return RELATIVE_DIR.test(text) ? { start, end: start + text.length, kind: 'folder' } : null
  }
  const last = text.slice(slash + 1)
  if (last.length > 255 || !BARE_NAME.test(last) || GLUED.test(text) || HIRAGANA.test(last)) return null
  if (slash >= 0) {
    // `TypeScript/Next.js`, `Vue/Nuxt.js`: two product names, not a file.
    const products = PROSE_PRODUCT.test(last) && text.slice(0, slash).split('/').every((part) => /^[A-Z]/.test(part))
    return !products && !text.startsWith('..') && CODE_RELATIVE.test(text) ? { start, end, kind: 'path' } : null
  }
  return isBareFileName(last) && !PROSE_PRODUCT.test(last) ? { start, end, kind: 'name' } : null
}

/** The names and relative folders in a piece of body text, in order. */
function proseNames(text: string): ProseName[] {
  const out: ProseName[] = []
  const add = (from: number, to: number): void => {
    const found = proseName(text.slice(from, to))
    if (found !== null) out.push({ start: from + found.start, end: from + found.end, kind: found.kind })
  }
  let at = 0
  let previous = ''
  let separator = ''
  for (const [index, part] of text.split(WORD_BREAK).entries()) {
    const end = at + part.length
    // The odd entries are the separators. `user@host:report.md` is a place on another machine.
    const remote = separator === ':' && previous.includes('@')
    if (index % 2 === 1) separator = part
    else previous = part
    if (index % 2 === 0 && !remote && part.length > 1 && part.length <= MAX_WORD) {
      let from = at
      for (const match of part.matchAll(NAME_END)) {
        const to = at + match.index + match[0].length
        add(from, to)
        from = to
      }
      add(from, end)
    }
    at = end
  }
  return out
}

/** Whether a name in the body is only the end of a longer one (`"My Report.pdf"`, a name after a closing bracket). */
function isTailOfName(text: string, start: number, end: number): boolean {
  const before = text[start - 1] ?? ''
  if (before !== '' && AFTER_CLOSING_BRACKET.includes(before)) return true
  let after = end
  while (after < text.length && TRAILING_CHARS.includes(text[after]!)) after++
  const next = text[after] ?? ''
  return next !== '' && CLOSING_QUOTES.includes(next) && before !== '' && !BEFORE_QUOTED_NAME.includes(before)
}

/** Whether a token of a line writes a relative folder (`out/`), which the names around it may belong to. */
function namesRelativeFolder(token: Token): boolean {
  if (token.type === 'link_open') {
    const href = String(token.attrGet('href') ?? '')
    return href.endsWith('/') && !/^(?:[a-z][a-z0-9+.-]*:|[/~#])/i.test(href)
  }
  if (token.type !== 'text' && token.type !== 'code_inline') return false
  // A whole path (`/tmp/x/`, `b/x.png`) is not one.
  if (token.type === 'code_inline' && (/^\s*(?:[/~]|file:)/i.test(token.content) || inlineCodeHref(token.content) !== null)) return false
  return proseNames(token.content).some((hit) => hit.kind === 'folder')
}

/** For each token of an inline block, whether its line writes a relative folder. */
function folderLines(children: readonly Token[]): boolean[] {
  const out: boolean[] = []
  let from = 0
  for (let i = 0; i <= children.length; i++) {
    const type = children[i]?.type
    if (i < children.length && type !== 'softbreak' && type !== 'hardbreak') continue
    const found = children.slice(from, i).some(namesRelativeFolder)
    while (out.length <= i) out.push(found)
    from = i + 1
  }
  return out
}

/** What surrounds a block, for the names in it that no relative folder on their own line claims. */
interface Scope {
  /** The relative folder of the list this is in: names belong to it. */
  dir: string | null
  /** A relative folder is around (a list's parent, a table header) and it cannot be told whether the names are in it. */
  doubt: boolean
  /** The same, from the last heading. */
  heading: boolean
}

/**
 * The relative folder that claims the names right after it on the same line. `''` = one that cannot be used (`../x/`).
 */
class FolderContext {
  private dir: string | null = null
  private named = false
  private between = ''
  private folders = 0

  text(text: string): void {
    this.between = (this.between + text.slice(0, MAX_BETWEEN + 1)).slice(0, MAX_BETWEEN + 1)
  }

  newLine(): void {
    this.dir = null
    this.between = ''
    this.folders = 0
  }

  folder(written: string): void {
    const unusable = written.startsWith('..') || written.length > MAX_FOLDER || GLUED.test(written)
    this.dir = unusable ? '' : written.replace(/^\.\//, '')
    this.named = false
    this.between = ''
    this.folders++
  }

  /** The folder that claims a name written here, or null. */
  take(): string | null {
    const joins = this.between.length <= MAX_BETWEEN && (this.named ? NAME_THEN_NAME : FOLDER_THEN_NAME).test(this.between)
    if (!joins) this.dir = null
    this.named = true
    this.between = ''
    return this.dir
  }

  /** The folder a list right after this text belongs to: the only one of the last line, and at its end. */
  tail(): string | null {
    const ends = !this.named && this.between.length <= MAX_BETWEEN && FOLDER_ENDS_LINE.test(this.between)
    return this.folders === 1 && ends && this.dir !== '' ? this.dir : null
  }
}

/** The keys of the `md.render` env that this looks at. */
interface LinkPathsEnv {
  readonly linkPaths?: boolean
  readonly folderNames?: boolean
}

/**
 * Adds markdown-it core rules. It works only for renders with `env.linkPaths === true` (the answers in ThreadPane)
 * (the `aios.markdown` viewer stays as before).
 */
export function linkPathsPlugin(md: InstanceType<typeof MarkdownIt>): void {
  md.core.ruler.push('aios_link_paths', (state) => {
    if ((state.env as LinkPathsEnv | undefined)?.linkPaths !== true) return
    const makeLink = (href: string, level: number): [Token, Token] => {
      const open = new state.Token('link_open', 'a', 1)
      open.attrs = [['href', href]]
      open.markup = 'aios-path'
      open.info = 'auto'
      open.level = level
      const close = new state.Token('link_close', 'a', -1)
      close.markup = 'aios-path'
      close.info = 'auto'
      close.level = level
      return [open, close]
    }
    // TODO 1486: read before any token is rewritten.
    const folder = (state.env as LinkPathsEnv).folderNames === true ? answerFolder(state.tokens) : null
    const inFolder = (name: string): string => pathHref(`${folder!.replace(/\/+$/, '')}/${name}`)!
    /** TODO 1501: the scopes of the open lists, items, quotes and tables, and the one the text just before would give a list. */
    const scopes: Scope[] = [{ dir: null, doubt: false, heading: false }]
    let pending: Scope | null = null
    let items = 0
    let rowHasFolder = false
    for (const [index, block] of state.tokens.entries()) {
      const scope = scopes.at(-1)!
      switch (block.type) {
        case 'bullet_list_open':
        case 'ordered_list_open':
        case 'list_item_open':
        case 'blockquote_open':
        case 'table_open':
          scopes.push({ ...((block.type.endsWith('list_open') ? pending : null) ?? scope) })
          if (block.type === 'list_item_open') items++
          pending = null
          break
        case 'list_item_close':
          items--
          scopes.pop()
          break
        case 'bullet_list_close':
        case 'ordered_list_close':
        case 'blockquote_close':
        case 'table_close':
          scopes.pop()
          pending = null
          break
        case 'tr_open':
          rowHasFolder = false
          for (let i = index + 1; i < state.tokens.length && state.tokens[i]!.type !== 'tr_close'; i++) {
            rowHasFolder ||= state.tokens[i]!.children?.some(namesRelativeFolder) === true
          }
          // A folder in the header row speaks for the whole column.
          if (rowHasFolder && state.tokens[index - 1]?.type === 'thead_open') scope.doubt = true
          break
        case 'tr_close':
          rowHasFolder = false
          break
        case 'fence':
        case 'code_block':
        case 'hr':
          pending = null
      }
      if (block.type !== 'inline' || block.children === null) continue
      const around = scopes.at(-1)!
      const inHeading = state.tokens[index - 1]?.type === 'heading_open'
      // A new heading takes over from the one before it.
      if (inHeading) around.heading = false
      const lineHasFolder = folderLines(block.children)
      const context = new FolderContext()
      const children: Token[] = []
      /** The href of a bare name, or null when it may belong to a relative folder that cannot be told. */
      const nameHref = (name: string, position: number): string | null => {
        const claimed = context.take()
        if (claimed !== null) return claimed !== '' && around.dir === null && !around.doubt ? inFolder(claimed + name) : null
        if (lineHasFolder[position] === true || rowHasFolder) return null
        if (around.dir !== null) return inFolder(around.dir + name)
        return around.doubt || around.heading ? null : inFolder(name)
      }
      const link = (href: string, level: number, content: Token, withFolder: boolean): void => {
        const [open, close] = makeLink(href, level)
        // A relative path keeps its href (main resolves it as before) and names the folder as a further base. On a name put into the
        // folder, it says that the folder is a guess (TODO 1504).
        if (withFolder) open.attrPush(['data-link-folder', folder!])
        content.level = level + 1
        children.push(open, content, close)
      }
      const textToken = (content: string, level: number): Token => {
        const token = new state.Token('text', '', 0)
        token.content = content
        token.level = level
        return token
      }
      /** The part of a text token that holds no absolute path: names are picked up when the answer has a folder. */
      const pushText = (content: string, level: number, position: number, afterPath: boolean): void => {
        let at = 0
        if (folder !== null) {
          for (const hit of proseNames(content)) {
            // Stuck to the end of a path: a part of it, not a name of its own.
            if (hit.start === 0 && afterPath) continue
            context.text(content.slice(at, hit.start))
            const written = content.slice(hit.start, hit.end)
            let href: string | null = null
            let withFolder = false
            if (hit.kind === 'folder') context.folder(written)
            else if (isTailOfName(content, hit.start, hit.end)) context.text(written)
            else if (hit.kind === 'path') {
              context.take()
              href = pathHref(written)
              withFolder = true
            } else {
              href = nameHref(written, position)
              withFolder = true
            }
            if (href !== null && md.validateLink(href)) {
              if (hit.start > at) children.push(textToken(content.slice(at, hit.start), level))
              link(href, level, textToken(written, level), withFolder)
            } else if (hit.end > at) children.push(textToken(content.slice(at, hit.end), level))
            at = hit.end
          }
        }
        context.text(content.slice(at))
        if (at < content.length) children.push(textToken(content.slice(at), level))
      }
      let depth = 0
      for (const [position, token] of block.children.entries()) {
        if (token.type === 'link_open') depth += 1
        else if (token.type === 'link_close') depth -= 1
        if (depth > 0 || token.type === 'link_close') {
          context.text(token.content === '' ? '[]' : token.content)
          children.push(token)
          continue
        }
        if (token.type === 'softbreak' || token.type === 'hardbreak') context.newLine()
        else if (token.type === 'code_inline') {
          const content = token.content.trim()
          let href = inlineCodeHref(token.content, (url) => md.normalizeLink(url))
          let withFolder = false
          if (folder !== null && href === null && !content.startsWith('~') && RELATIVE_DIR.test(content)) context.folder(content)
          else if (folder !== null && href === null && isBareFileName(content)) {
            href = nameHref(content, position)
            withFolder = true
          } else if (href !== null && CODE_RELATIVE.test(content) && !CODE_ABSOLUTE.test(content)) {
            context.take()
            withFolder = folder !== null && !content.startsWith('..')
          } else context.text(content)
          if (href !== null && md.validateLink(href)) {
            link(href, token.level, token, withFolder)
            continue
          }
        } else if (token.type === 'text') {
          let at = 0
          for (const hit of findPaths(token.content)) {
            if (hit.start > at) pushText(token.content.slice(at, hit.start), token.level, position, at > 0)
            const written = token.content.slice(hit.start, hit.end)
            context.text(written)
            link(hit.href, token.level, textToken(written, token.level), false)
            at = hit.end
          }
          if (at === 0) pushText(token.content, token.level, position, false)
          else if (at < token.content.length) pushText(token.content.slice(at), token.level, position, true)
          continue
        }
        children.push(token)
      }
      // What a list right after this text (or nested in this item) is in. A paragraph speaks by its last line, an item by all of it.
      const inItem = items > 0
      const written = inItem ? lineHasFolder.includes(true) : lineHasFolder.at(-1) === true
      pending = null
      if (written) {
        const tail = around.dir === null && !around.doubt ? context.tail() : null
        pending = { dir: tail, doubt: tail === null, heading: around.heading }
        // Later paragraphs of the same item.
        if (inItem) {
          around.dir = null
          around.doubt = true
        }
      }
      if (inHeading) around.heading = lineHasFolder.includes(true)
      block.children = children
    }
  })
}
