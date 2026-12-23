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
 * - **Names next to the only folder** (TODO 1486, `env.folderNames`): when the answer names exactly one folder, a file name in inline code
 *   (`a.png`, a known extension) links into it, and a relative path (`b/x.png`) carries it as a further base (`data-link-folder`). See `answerFolder`.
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

/** Delimiters around a word, as the body of a character class. */
const DELIMITERS = String.raw`\s()（）「」『』【】、。\[\]{}<>"'\x60|`

/** A relative folder (`out/`, `src/renderer/`): starts after a delimiter and is followed by one (or by a Japanese particle). */
const RELATIVE_FOLDER = new RegExp(
  // The segment holds no delimiter, so a long sentence without spaces is not rescanned from every start.
  String.raw`(?<![^${DELIMITERS}])(?!~\/)(?:[^/${DELIMITERS}:*?$&;=,]+\/)+(?![^${DELIMITERS},;:にをはがでへとの])`,
  'u'
)

/** A file name without a folder, by a known extension only: an identifier or a version (`foo.bar`, `v1.2`) must not become a link. */
const BARE_NAME = new RegExp(
  String.raw`^(?!\.\.)[^\s/\\<>"'\x60|:*?()\[\]{}$&;=,@#%（）「」『』【】、。]+\.(?:png|jpe?g|gif|webp|svg|bmp|tiff|heic|pdf|md|markdown|txt|csv|tsv|jsonl?|ya?ml|toml|xml|html?|css|[cm]?js|tsx?|jsx|py|rb|go|rs|c|h|cpp|hpp|java|kt|swift|sh|sql|log|zip|tar|gz|docx|xlsx|pptx|mp4|mov|mp3|wav|m4a|ipynb|patch|diff)${LINE_TAIL}$`,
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

/**
 * The one folder an answer names, or null (TODO 1486). Decided by shape, and every doubt gives null:
 * - a folder is an absolute / `~/` path that ends in `/` (also one in a code block, or the target of a Markdown link);
 * - null if there are two different ones (a parent and its child count as two), if any relative folder (`out/`) appears, or if an absolute
 *   path outside code blocks has no extension and no `/` at the end (it may be a second folder, or the head of a path with spaces).
 * A path to a file with an extension does not count as a folder.
 */
export function answerFolder(tokens: readonly Token[]): string | null {
  const folders = new Map<string, string>()
  const unsure = new Set<string>()
  let relative = false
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
    if (!inBlock && RELATIVE_FOLDER.test(text)) relative = true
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
          else if (target.endsWith('/')) relative = true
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
  if (relative || folders.size !== 1) return null
  const [[key, path]] = [...folders] as [[string, string]]
  unsure.delete(key)
  return unsure.size === 0 ? path : null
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
    for (const block of state.tokens) {
      if (block.type !== 'inline' || block.children === null) continue
      const children: Token[] = []
      let depth = 0
      for (const token of block.children) {
        if (token.type === 'link_open') depth += 1
        else if (token.type === 'link_close') depth -= 1
        if (depth > 0 || token.type === 'link_close') {
          children.push(token)
          continue
        }
        if (token.type === 'code_inline') {
          let href = inlineCodeHref(token.content, (url) => md.normalizeLink(url))
          const content = token.content.trim()
          if (href === null && folder !== null && isBareFileName(content)) href = pathHref(`${folder.replace(/\/+$/, '')}/${content}`)
          if (href !== null && md.validateLink(href)) {
            const [open, close] = makeLink(href, token.level)
            // A relative path keeps its href (main resolves it as before) and names the folder as a further base.
            if (folder !== null && CODE_RELATIVE.test(content) && !CODE_ABSOLUTE.test(content) && !content.startsWith('..')) {
              open.attrPush(['data-link-folder', folder])
            }
            token.level += 1
            children.push(open, token, close)
            continue
          }
        } else if (token.type === 'text') {
          const found = findPaths(token.content)
          if (found.length > 0) {
            let at = 0
            for (const hit of found) {
              if (hit.start > at) {
                const before = new state.Token('text', '', 0)
                before.content = token.content.slice(at, hit.start)
                before.level = token.level
                children.push(before)
              }
              const [open, close] = makeLink(hit.href, token.level)
              const label = new state.Token('text', '', 0)
              label.content = token.content.slice(hit.start, hit.end)
              label.level = token.level + 1
              children.push(open, label, close)
              at = hit.end
            }
            if (at < token.content.length) {
              const after = new state.Token('text', '', 0)
              after.content = token.content.slice(at)
              after.level = token.level
              children.push(after)
            }
            continue
          }
        }
        children.push(token)
      }
      block.children = children
    }
  })
}
