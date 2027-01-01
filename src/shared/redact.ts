/**
 * Secret redaction before saving (ARCHITECTURE.md 4.3.1 / constraint 10 / 8.1).
 *
 * Even when `tool_result` is not saved, secrets can get into tool arguments (`curl -H "Authorization: Bearer …"`,
 * `mysql -pPASSWORD`), answer bodies and **user messages**.
 * Known patterns are masked before writing to the DB.
 *
 * Placement (item 286, wave 16 bundle A): the renderer also passes tool arguments through it while they are still being received (unsaved), so it lives in `src/shared/`.
 * Pure functions only, independent of the DOM and node. `src/common/redact.ts` re-exports from here (the imports on the main / index side stay as they are).
 *
 * Premise: **regex redaction misses things.** It only means something together with
 * whole-DB encryption (chapter 8). This is a layer to "reduce the accumulated amount";
 * do not treat it alone as the basis of protection.
 */

/** The mask. The original length is not kept (the length is information too). */
const MASK = '[redacted]'
/** The mask (counted inside the body the gateway's `respond` cut, TODO 855). */
export const REDACTION_MASK = MASK

/**
 * The maximum number of bytes by which, per mask, the masked body can be **longer** than before masking (TODO 855).
 * For patterns whose value minimum is 1 character (`password` / `cli-password-flag` and its continued form / those of TODO 1531) it is `[redacted]` (10) - 1 = 9,
 * and `private-key` goes from the shortest key (only the BEGIN/END lines, 52) to the replacement (64), so 12. Others have a value minimum of 8 or more, so 2 or less.
 * Used when the gateway cuts a body containing masks, to underestimate the bytes advanced in the canonical copy.
 * **Revisit it when a pattern is added** (`test/gateway-respond.test.ts` checks every pattern).
 */
export const REDACTION_MAX_GROWTH = 12

interface Pattern {
  readonly name: string
  readonly re: RegExp
  /** Builds the replacement string. The captured "parts that may be shown" are kept. The first argument is the whole match (`_m`). */
  readonly replace: (...groups: string[]) => string
}

/**
 * TODO 752 (owner decision (a), 2026-10-12): if the value is a type name or an expression, treat it as code shape and do not
 * apply redaction. E.g. `string` in `password: string`, `str` in `def login(password: str)`.
 */
const CODE_TYPE_NAMES = new Set([
  'string',
  'str',
  'number',
  'int',
  'bool',
  'boolean',
  'String',
  'None',
  'null',
  'undefined'
])

/**
 * TODO 761 (fix to 752, 2026-10-12): only a value whose `.`-separated chain of identifiers **ends** in a call `(...)` or
 * an index `[...]` is treated as code shape (`process.cwd()` / `z.string().min(8)` /
 * `os.environ[...]`). The original implementation matched on just "an identifier followed by one `.`",
 * and let genuine tokens such as `access_token=ya29.a0AfH6SMBx...` (dot-separated but not
 * a call) through as "code shape" (it relied on the value's character class excluding `(`, so the call's
 * own `(` never entered the captured value). Now the call / index itself is included in the value
 * before judging (paired with the value capture of the form `(?:[^\s(){}\[\],;]|\(...\)|\[...\])+` just before CODE_SHAPE_RE -
 * part of the same fix as TODO 752 (b)).
 */
const CODE_SHAPE_RE =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\([^\s()]*\)|\[[^\s[\]]*\])*(?:\([^\s()]*\)|\[[^\s[\]]*\])$/

/**
 * Known heads of environment variable references. A reference that does not end in a call or index (`process.env.SECRET_VALUE`,
 * a bare `os.environ`) is also treated as code shape if the head matches.
 */
const ENV_REF_PREFIX_RE = /^(?:process\.env\.|os\.environ(?:\.|\[|\b)|import\.meta\.env\.|getenv\()/

/** True if the value looks like "code shape" (TODO 752 (a)). When it matches, redaction is not applied. */
function isCodeLikeValue(value: string): boolean {
  return CODE_TYPE_NAMES.has(value) || CODE_SHAPE_RE.test(value) || ENV_REF_PREFIX_RE.test(value)
}

/**
 * TODO 761 (fix to 752 (b), 2026-10-12): **paired** `()` `[]` `{}` inside a value are included in the value, and
 * it stops at an unpaired closing bracket (such as the `)` of the calling statement). The original implementation removed brackets wholesale from the value's
 * character class, so `password=Pa(ss)w0rd!` was split into `[redacted](ss)w0rd!` and
 * `mysql -pS3cr[et]99` into `-p[redacted][et]99` (paired brackets are part of the real value
 * but were cut in the middle). `excludeExtra` takes characters such as `"` `'` that only the caller wants to stop at
 * additionally (password stops before quotes, `,` and `;`. mysql's `-p` allows quotes).
 */
function balancedValuePattern(excludeExtra: string): string {
  const single = `[^\\s(){}\\[\\]${excludeExtra}]`
  return `(?:${single}|\\([^\\s()]*\\)|\\[[^\\s[\\]]*\\]|\\{[^\\s{}]*\\})+`
}

/**
 * TODO 858: just before a key name. `\b` treats `_` as a word character, so it does not hold for environment variable forms such as `DB_PASSWORD=` / `GITHUB_TOKEN=`.
 * Starting is fine as long as the preceding character is not alphanumeric (= even right after `_`).
 */
const KEY_START = '(?<![A-Za-z0-9])'

/**
 * TODO 1530: what stands before a word that is run as a command (used in a lookbehind that ends at the word). Every count is bounded, because it is
 * read again for each candidate word. In the pieces, `gap` is the blank between two words, a line continuation included.
 * `plain` is a command of its own; `quoted` is one inside a string that opened just before it (`sh -c "mysql …`), where the next quote ends the command.
 */
const COMMAND_POSITION = ((): { readonly plain: string; readonly quoted: string } => {
  const gap = String.raw`(?:[^\S\n]|\\\r?\n)`
  const word = String.raw`[^\s|;&]{1,100}`
  const name = String.raw`[^\s|;&-][^\s|;&]{0,99}`
  // Options before the command. One of the `valued` letters at the end of a short option takes the next word with it, so that word is not the command.
  const options = (valued: string): string =>
    String.raw`(?:${gap}+-(?:\w{0,8}[${valued}]${gap}+${word}|(?!\w{0,8}[${valued}]${gap})${word})){0,6}`
  // The start of a line that does not continue the one before it, with the marks of a diff, a quotation, a list and a prompt, and the keys whose
  // value is a command (a Dockerfile's `RUN`, YAML's `run:` / `command:`).
  const line =
    String.raw`(?<![^\n])(?<!\\\r?\n)[^\S\n]*(?:[+-][^\S\n]*)?(?:>[^\S\n]*){0,3}(?:-[^\S\n]+)?` +
    String.raw`(?:(?:RUN(?:${gap}+--${word}){0,4}|run:|command:)${gap}+)?(?:[$#][^\S\n]+)?`
  const yaml = String.raw`(?<![^\n])[^\S\n]*(?:[+-][^\S\n]*)?(?:-[^\S\n]+)?(?:run|command):[^\S\n]+`
  // After an operator (`&&`, `||` and `$(` end in one of these), or after an opening backquote.
  const operator = String.raw`[|;&(\x60]${gap}*`
  // Words that are followed by a command. An option that takes a value is read with it: in `sudo -u mysql` the word is a user.
  const sudo = String.raw`sudo(?:${gap}+(?:-[AbEHiKklnPSsV]+|-[CDghpRrTtUu]${gap}+${word}|--${word})){0,4}`
  const runners = String.raw`xargs${options('adEILnPs')}|nice${options('n')}|ionice${options('cnpPu')}|watch${options('nq')}|stdbuf${options('ioe')}`
  const leading = String.raw`(?:(?:${sudo}|${runners}|env|time|exec|command|nohup|timeout${gap}+${word}|then|do|else|if|while|until|!|\{|[A-Za-z_]\w{0,99}=[^\s|;&]{0,100})${gap}+){0,6}`
  // A command given to another one: in a running container, in a new one (after the image), in a pod (after `--`), on a host, or to a shell.
  const engine = String.raw`\b(?:docker|podman|nerdctl|docker-compose)(?:${gap}+${word}){0,8}${gap}+`
  const container = String.raw`${engine}exec(?:${gap}+(?:-[diTt]+|-[euw]${gap}+${word}|--(?:env|user|workdir|index)${gap}+${word}|--${word})){0,8}${gap}+${name}${gap}+`
  // The options of `run` are read strictly: a long one that is not known to stand alone takes the next word. A wrong guess must not turn
  // the value of `--name`, or the image itself, into the command.
  const alone = 'rm|init|privileged|read-only|interactive|tty|detach|publish-all|no-healthcheck|no-deps|service-ports|use-aliases|replace'
  const runOption = String.raw`-[diqtPT]+|-[diqtPT]{0,5}[acehlmpuvw](?:${gap}+${word}|${word})|--[\w-]{1,40}=${word}|--(?:${alone})|--(?!(?:${alone})${gap})[\w-]{1,40}${gap}+${word}`
  const image = String.raw`${engine}run(?:${gap}+(?:${runOption})){0,12}${gap}+${name}${gap}+`
  const pod = String.raw`\b(?:exec|(?:kubectl|oc)(?:${gap}+${word}){0,4}${gap}+run)${gap}(?:[^\n|;&]|\\\r?\n){1,200}${gap}--${gap}+`
  const host = String.raw`\bssh(?:${gap}+(?:-[46AaCfGgKkMNnqsTtVvXxYy]+|-[BbcDEeFIiJLlmOopQRSWw]${gap}*${word})){0,8}${gap}+${name}${gap}+`
  const shell = String.raw`\b(?:ba|da|z|k)?sh${gap}+-[a-z]{0,5}c${gap}+`
  // The command may be given by its path.
  const rest = String.raw`${leading}(?:[^\s"'|;&()=\x60]{0,200}\/)?`
  return {
    plain: String.raw`(?:${line}|${operator}|${container}|${image}|${pod}|${host})${rest}`,
    quoted: String.raw`(?:${shell}|${host}|${yaml})["']${rest}`
  }
})()

/**
 * TODO 1530: what may stand between `mysql` and a `-p` that is not on the same line, as steps. Each step reads one character, one escape, or one
 * continuation with its whole indentation (counted as one, so that indented options stay within reach), and stops at a line's end, `|`, `;` and `&&`.
 * At any position only one step can go on, so there is nothing to retry (linear).
 */
const CONTINUED_STEPS = ((): { readonly plain: string; readonly quoted: string } => {
  const other = String.raw`&(?!&)|\\\r?\n[^\S\n]*(?![^\S\n])|\\[^\n]`
  // A string that closes is one step, whatever is in it (`-e "a; b"`). A quote that does not close is an ordinary character.
  const string = String.raw`(?:"(?:[^"\\\n]|\\(?:\r?\n|[^\n])){0,400}"|'[^'\n]{0,400}')`
  return {
    plain: String.raw`(?:[^\n\\|;&"']|${string}|(?!${string})["']|${other}){0,80}?`,
    quoted: String.raw`(?:[^\n\\|;&]|${other}){0,80}?`
  }
})()

/**
 * TODO 1531: one word of a command line that holds a secret, for the patterns below, read as a shell reads it: closed strings, a backslash with
 * the character after it, a command substitution and plain characters, one after the other, up to a blank or a separator (`user:"a b"c`).
 * - A quote that is followed by a blank, the end or the punctuation of a list closes a string opened before the word (`-e "PGPASSWORD=x" -e …`,
 *   `'PGPASSWORD=' + pw + ' psql'`): the word ends there. Any other quote that is never closed is a character (a text may be cut there).
 * - `\"…\"` and `\'…\'` are strings inside an outer one (`bash -c "PGPASSWORD=\"a b\" psql"`).
 * Every count is bounded or stands where nothing after it can fail, so there is nothing to retry (linear).
 */
const WORD_PIECES = ((): { readonly strings: string; readonly escaping: string; readonly plain: string; readonly substitution: string } => {
  // TODO 1547: a single-quoted string as JS, Python and libpq write it, where `\'` does not end it (`'it\'s a secret'`); in a shell it does. Which one is
  // meant shows only in what follows the first `\'`: a character that goes on, or a blank or a separator. After the latter the string is taken to
  // go on only when the next quote looks like the end of one: not the opening quote of the next word (`'C:\d\' --user 'bob'`), not an apostrophe.
  // `\\'` ends it for all of them, but in a line of JSON (the log of a problem report) it is the same `\'`: it counts when a letter follows.
  const rest = String.raw`(?:[^'\\\n]|\\\\'(?=\w)|\\[^\n]){0,400}`
  const separator = String.raw`[\s,;)\]}|&<>]`
  const escaping =
    String.raw`'(?:[^'\\\n]|\\[^'\n]){0,400}(?:\\'(?!${separator}|$)${rest}'|\\'(?=${separator})${rest}(?<![\s=:,;([{|&])'(?=[\s,;:.)\]}|&<>+"\x60?!]|$)|(?<=\\\\)'(?=\w)${rest}')`
  const substitution = String.raw`\$\([^()\n]{0,200}\)`
  return {
    substitution,
    escaping,
    strings:
      String.raw`"(?:${substitution}|(?!${substitution})[^"\\\n]|\\[^\n]){0,400}"|'[^'\n]{0,400}'|` +
      String.raw`\\"(?:[^"\\\n]|\\\\\\"|(?!\\\\\\")\\[^"\n]){0,400}\\"|\\'[^'\\\n]{0,400}\\'`,
    // A `,` before a blank, a quote or the end belongs to the list around the word.
    plain:
      String.raw`(?:[^\s(){}\[\]"'\\&;|\x60,$]|\$(?!\([^()\n]{0,200}\))|,(?![\s"'\\]|$)|\([^\s()]*\)|\[[^\s\[\]]*\]|\{[^\s{}]*\})+`
  }
})()
const secretWord = (strings: string, pieces: number): string => {
  const { plain, substitution } = WORD_PIECES
  const closing = String.raw`(?:\s|$|[,;)\]}|&<>+:](?:[\s,;)\]}"'\\<]|$)|\/>)`
  return String.raw`((?:(?!\\?["']${closing})(?:${strings}|\\?["'])|${substitution}|\\[^"'\r\n]|${plain}){1,${pieces}})`
}
const SECRET_WORD = secretWord(WORD_PIECES.strings, 400)
/** An unquoted secret does not begin with a redirection or Japanese text (prose about the option). */
const NOT_A_VALUE = String.raw`[<>\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]`
const NOT_A_VALUE_RE = new RegExp(`^${NOT_A_VALUE}`)

/**
 * TODO 1531: a value that only refers to the secret (`$PASS`, `${PASS}`, `$(…)`, `${{ secrets.X }}`, `{pass}`, `%s`). `${PASS:-value}` is not one: it
 * holds a value.
 */
const REFERENCE_RE =
  /^(?:\$[A-Za-z_]\w*|\$env:\w+|\$\d|\$\{[\w.]+(?:\[\w+\])?\}|\$\{\{[^{}]*\}\}|\$\([^()]*(?:\)|$)|`[^`]*`)+$|^(?:\$|\{[\w.]*\}|%s|%\w+%)$/
/** TODO 1531: a stand-in in a description (`<password>`, `[password]`, `...`) or a redirection. */
const STAND_IN_RE = /^(?:<.*>|\[[^\]]*\]|[\s.,:=/#\u2026-]+|\d?>.*)$/

interface WordPiece {
  readonly text: string
  /** The quote of a closed string (`"`, `'`, `\"`, `\'`), or '' for anything else. */
  readonly quote: string
}

const wordPieceRe = (strings: string): RegExp =>
  new RegExp(String.raw`(${strings})|(?:${WORD_PIECES.substitution}|\\[^"'\r\n]|\\(?!["'])|${WORD_PIECES.plain})+|\\?["']|[\s\S]`, 'g')

const WORD_PIECE_RE = wordPieceRe(WORD_PIECES.strings)

function splitWord(word: string, re = WORD_PIECE_RE): WordPiece[] {
  return [...word.matchAll(re)].map((m) => ({
    text: m[0],
    quote: m[1] === undefined ? '' : m[1].startsWith('\\') ? m[1].slice(0, 2) : m[1].slice(0, 1)
  }))
}

const bodyOf = (piece: WordPiece): string => piece.text.slice(piece.quote.length, piece.text.length - piece.quote.length)

/** Whether the pieces of a value hold something to hide. What stands in single quotes is the value itself, whatever it looks like. */
function holdsSecret(value: readonly WordPiece[]): boolean {
  const parts = value.filter((piece) => bodyOf(piece) !== '' && !/^\\?["']$/.test(piece.text))
  if (parts.length === 0) return false
  if (value[0]!.quote === '' && NOT_A_VALUE_RE.test(value[0]!.text)) return false
  const literal = (piece: WordPiece): boolean => piece.quote.endsWith("'")
  // Only references: each piece is judged alone, because `"$X"abc` is a reference and a text.
  if (parts.every((piece) => !literal(piece) && REFERENCE_RE.test(bodyOf(piece)))) return false
  if (parts.length > 1 || literal(parts[0]!)) return true
  const only = bodyOf(parts[0]!)
  return !STAND_IN_RE.test(only) && !isCodeLikeValue(only)
}

/**
 * TODO 1531: masks the secret of a word read by `SECRET_WORD`: all of it, or with `afterColon` what follows the user name (`"user":"a b"`). The
 * quotes around the secret stay when they are a pair. Null when there is nothing to hide.
 */
function maskWord(word: string, afterColon = false): string | null {
  let shown = ''
  let tail = ''
  let value = splitWord(word)
  if (afterColon) {
    const at = /^(?:\$env:\w+|\$\{\w+:[-?][^}]*\}|[^:])*:/.exec(word)?.[0].length ?? 0
    if (at === 0) return null
    let start = 0
    const index = value.findIndex((piece) => (start += piece.text.length) >= at)
    const piece = value[index]!
    const rest = value.slice(index + 1)
    const inside = piece.text.slice(piece.text.length - (start - at), piece.text.length - piece.quote.length)
    if (piece.quote === '') {
      shown = word.slice(0, at)
      value = inside === '' ? rest : [{ text: inside, quote: '' }, ...rest]
    } else if (inside === '') {
      shown = word.slice(0, at) + piece.quote
      value = rest
    } else {
      // The colon stands inside a string. When more follows the string, no pair of quotes would be left around the user name: nothing of the word is kept.
      value = [{ text: `${piece.quote}${inside}${piece.quote}`, quote: piece.quote }, ...rest]
      if (!holdsSecret(value)) return null
      return rest.length > 0 ? MASK : `${word.slice(0, at)}${MASK}${piece.quote}`
    }
  }
  if (!holdsSecret(value)) return null
  const kept = quotesKept(value, word.slice(shown.length))
  shown += kept.open
  tail = kept.close
  return `${shown}${MASK}${tail}`
}

/** The quotes around a masked value that stay: a pair, or an opening one that nothing in the value answers. */
function quotesKept(value: readonly WordPiece[], text: string): { readonly open: string; readonly close: string } {
  const first = value[0]!
  if (first.quote !== '' && first.quote === value[value.length - 1]!.quote) return { open: first.quote, close: first.quote }
  const alone = /^\\?["']$/.test(first.text) && !text.slice(first.text.length).includes(first.text.slice(-1))
  return { open: alone ? first.text : '', close: '' }
}

/** The blank between two words of one command, with line continuations. In a folded line a continuation is `\` + a blank. */
const WORD_GAP = String.raw`(?:[^\S\n]|\\\r?\n|\\(?=[^\S\n]))`

/**
 * TODO 1531: what may stand between `curl` and its `-u`: the rest of the same command, over line continuations and whole strings (a body or a
 * header may hold separators and line breaks). It stops at a separator, a backquote and at the next `curl`, so two searches rarely read the same
 * stretch. Quotes that do not pair up can hide the next `curl` (`curl '\''` repeated), so the number of steps is bounded as well.
 */
const CURL_STEPS = ((): string => {
  const string = String.raw`(?:"(?:[^"\\]|\\[\s\S]){0,1000}"|'[^']{0,1000}')`
  return String.raw`(?:(?!\bcurl[\s\\])[^\n\\|;&"'\x60]|${string}|(?!${string})["']|&(?![&\s])|\\(?:\r?\n|(?!curl[\s\\])[^\r\n])){0,1000}?`
})()

/** TODO 1531: words that follow `--password` in a sentence or in a usage text, where it is not a command being run. */
const PROSE_AFTER_OPTION = new Set(
  (
    'a an the to is are was were be will would can could must should may might does do did has have had and or but nor not so if then than when while where which that this it ' +
    'as at by for from in into of on onto via with without instead before after because only also already always never now here ' +
    'flag flags option options argument arguments arg args parameter parameters param switch field value values takes accepts requires expects needs sets reads prompts asks means support supports given set used handling again works mandatory twice entirely interactively whenever safe optional'
  ).split(' ')
)
const USAGE_NAMES = new Set(['PASSWORD', 'Password', 'PASS', 'PASSWD', 'VALUE', 'STRING', 'TEXT'])

const PASSWORD_KEY = 'pass(?:wd|word)?|pwd'
const PASSWORD_VALUE = balancedValuePattern('"\'&;,')
/** The keys of the `api-key` pattern. */
const API_KEY = 'api[_-]?key|apikey|secret[_-]?key|access[_-]?key|private[_-]?key|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token'
/** The shortest value that `authorization-header` and `api-key` mask, and the one of `token`. Below it `secret=` and `token=` are mostly not about a secret. */
const API_KEY_MIN = 8
const TOKEN_MIN = 12

/**
 * Patterns crush only "the key's value" and keep the surrounding context.
 * Erasing the context makes the conversation unreadable and defeats the storage purpose of 4.3.1 (restore and search).
 */
const PATTERNS: readonly Pattern[] = [
  // Authorization: Bearer xxx / Authorization: Basic xxx
  {
    name: 'authorization-header',
    re: /(authorization["']?\s*[:=]\s*["']?)(bearer\s+|basic\s+|token\s+)?([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (_m, head = '', scheme = '') => `${head}${scheme}${MASK}`
  },
  // A bare Bearer token
  {
    name: 'bearer',
    re: /\b(bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: (_m, head = '') => `${head}${MASK}`
  },
  // AWS access key ID and secret
  {
    name: 'aws-access-key-id',
    re: /\b((?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16})\b/g,
    replace: () => MASK
  },
  {
    name: 'aws-env',
    re: /\b(AWS_(?:SECRET_ACCESS_KEY|ACCESS_KEY_ID|SESSION_TOKEN)\s*[:=]\s*["']?)([^\s"'&(){}[\]]{8,})/g,
    replace: (m, head = '', value = '') => (isCodeLikeValue(value) ? m : `${head}${MASK}`)
  },
  // PEM private key. Dropped together with the body.
  // Without an END the match runs to the end of the text and is returned unchanged (TODO 1516): no later BEGIN can have an END either, and
  // failing instead would search the rest again from every BEGIN (quadratic).
  {
    name: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: (m, end = '') => (end === '' ? m : `-----BEGIN PRIVATE KEY----- ${MASK} -----END PRIVATE KEY-----`)
  },
  // password= / passwd= / pwd=. How far a value with quotes or escapes goes is read by `passwordWords` (TODO 1544).
  // TODO 752 (b)/761: remove unpaired ( ) , ; { } [ ] from the value's character class, keep paired brackets
  // (`Pa(ss)w0rd!`) as part of the value, and still stop at the closing bracket of the calling statement (the `)` of `password: str)`)
  // (`balancedValuePattern`). (a): do not apply when the captured value is a type name or an expression (code shape,
  // `isCodeLikeValue`) (`password: string` / `password: str`).
  {
    name: 'password',
    re: new RegExp(`${KEY_START}(${PASSWORD_KEY})(["']?\\s*[:=]\\s*["']?)(${PASSWORD_VALUE})`, 'gi'),
    replace: (m, key = '', sep = '', value = '') => (isCodeLikeValue(value) ? m : `${key}${sep}${MASK}`)
  },
  // -p<password> of the mysql family. Crushing `-p` unconditionally would also catch `git log -p` and
  // `--pretty=`, so it is limited by command name.
  {
    name: 'cli-password-flag',
    re: new RegExp(`\\b(mysql|mysqldump|mariadb)\\b([^\\n]{0,80}?\\s-p)(${balancedValuePattern('')})`, 'g'),
    replace: (m, cmd = '', head = '', value = '') => (isCodeLikeValue(value) ? m : `${cmd}${head}${MASK}`)
  },
  // api_key= / apikey= / api-key= / secret= / client_secret=
  {
    name: 'api-key',
    re: new RegExp(`${KEY_START}((?:${API_KEY})["']?\\s*[:=]\\s*["']?)([^\\s"'&;,(){}[\\]]{${API_KEY_MIN},})`, 'gi'),
    replace: (m, head = '', value = '') => (isCodeLikeValue(value) ? m : `${head}${MASK}`)
  },
  // token= (it also catches short values, so it is a separate pattern from api-key)
  {
    name: 'token',
    re: new RegExp(`${KEY_START}(token["']?\\s*[:=]\\s*["']?)([A-Za-z0-9._~+/=-]{${TOKEN_MIN},})`, 'gi'),
    replace: (m, head = '', value = '') => (isCodeLikeValue(value) ? m : `${head}${MASK}`)
  },
  // TODO 858: credentials in URLs (`postgres://user:pass@host`, `mongodb+srv://admin:pass@…`).
  // Not applied when the value is a placeholder symbol such as `${PASS}` / `<password>`.
  // The scheme is a lookbehind from `://` (TODO 1516): searching forward, every word of `a-a-a-…` starts a scheme that reads to the end of the
  // run (quadratic). The runs before two `://` never overlap, so this reads each once (it stands after the `://` so that it runs only there).
  {
    name: 'url-credentials',
    re: /(:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:)([^\s/@]+)(@)/gi,
    replace: (m, head = '', value = '', at = '') =>
      /^(?:\$|<.*>$|\{\{|%[0-9A-Fa-f]{2}$)/.test(value) ? m : `${head}${MASK}${at}`
  },
  // TODO 858: the signature of a signed URL (`?sig=…` / `&signature=…` / `X-Amz-Signature=…`)
  {
    name: 'url-signature',
    re: /([?&](?:sig|signature|x-amz-signature|x-amz-security-token|x-goog-signature)=)([^\s&#"']{8,})/gi,
    replace: (_m, head = '') => `${head}${MASK}`
  },
  // Key formats of major services (those identifiable by a prefix)
  {
    name: 'service-key',
    re: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g,
    replace: () => MASK
  },
  {
    name: 'github-token',
    re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replace: () => MASK
  },
  {
    name: 'slack-token',
    re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => MASK
  },
  {
    name: 'google-api-key',
    re: /\bAIza[A-Za-z0-9_-]{35}\b/g,
    replace: () => MASK
  },
  // JSON Web Token. The second and third parts are optional in the match, and a match without them is returned unchanged (TODO 1516): a later
  // `eyJ` of the same run is followed by the same text, so it cannot succeed either, and trying each one is quadratic (`eyJ-eyJ-…`).
  {
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)?/g,
    replace: (m, rest = '') => (rest === '' ? m : MASK)
  },
  // TODO 1530: `cli-password-flag` when the command continues on the next line (`mysql \` + newline + `  -p…`; CRLF too). A newline without
  // the backslash ends the command, and so do `\\` + newline (an escaped backslash), `|`, `;` and `&&`.
  // Only for a word that is the command itself (`COMMAND_POSITION`): a whole script is far wider than one line, and in
  // `docker run --name mysql \` + `-p3306:3306` or `find /var/lib/mysql \` + `-print` the `-p…` is another command's.
  // Separate from `cli-password-flag` and **last**, so that every other pattern sees the same text as before and this one only hides more.
  // The lookbehinds stand after the word they look back from, so that they run only there. A match within one line is `cli-password-flag`'s
  // business and is left as it is.
  {
    name: 'cli-password-flag-continued',
    re: new RegExp(
      String.raw`\b(mysql|mysqldump|mariadb|mysqladmin)\b(?=[\s\\<>])((?:` +
        String.raw`(?<=(?:${COMMAND_POSITION.plain})(?:mysql|mysqldump|mariadb|mysqladmin))${CONTINUED_STEPS.plain}|` +
        String.raw`(?<=(?:${COMMAND_POSITION.quoted})(?:mysql|mysqldump|mariadb|mysqladmin))${CONTINUED_STEPS.quoted}` +
        String.raw`)-p(?<=\s-p))(${balancedValuePattern('')})`,
      'g'
    ),
    replace: (m, cmd = '', head = '', value = '') =>
      !head.includes('\n') || isCodeLikeValue(value) || /^\d+:\d+$/.test(value) ? m : `${cmd}${head}${MASK}`
  },
  // The ones of TODO 1531 come after all the older ones, so that those see the same text as before and these only hide more.
  // `mysqladmin … -p<password>` on one line. Apart from `cli-password-flag`, because it is held to its own command: no separator before the `-p`,
  // and a `-p` that is a port (`-p3306:3306`) or an option of `find` / `mkdir` (`find / -name mysqladmin -print`) is passed over.
  {
    name: 'cli-password-flag-admin',
    re: new RegExp(
      String.raw`\b(mysqladmin\b[^\n|;&]{0,80}?\s-p(?!(?:(?:[\d.]+:)?\d+:\d+(?:\/\w+)?|rint[0f]?|rune|ath|erm|arents)(?!\S))(?=[^\s|;&]))` +
        String.raw`(${balancedValuePattern('')})`,
      'g'
    ),
    replace: (m, head = '', value = '') => (isCodeLikeValue(value) ? m : `${head}${MASK}`)
  },
  // `PGPASSWORD=…`, which `password` does not see (a letter stands before the key). With `:`, or with blanks around the sign, it is a setting in a
  // file or in code: the value is quoted, or the only word up to the end of the entry (else it is a sentence about the variable).
  {
    name: 'pg-password',
    re: new RegExp(
      String.raw`(?<![A-Za-z0-9$])(PGPASSWORD(?:=|["']?[^\S\n]*(?:=>|[:=])[^\S\n]*(?=\\?["'])|` +
        String.raw`["']?:[^\S\n]+(?=[^\s"'\x60&;|,(){}<>]{1,400}[^\S\n]*(?:[,}#\r\n]|[\w-]{1,60}:(?:\s|$)|$))))(?!${NOT_A_VALUE})${SECRET_WORD}`,
      'gi'
    ),
    replace: (m, head = '', word = '') => {
      const masked = maskWord(word)
      return masked === null ? m : `${head}${masked}`
    }
  },
  // `curl -u user:…` / `--user user:…`. The user name stays. `1000:1000` is a user and group id (`docker run --name curl -u 1000:1000`).
  {
    name: 'curl-user',
    re: new RegExp(
      String.raw`(?<![\w-])(curl(?=[\s\\])${CURL_STEPS}(?<=\s)(?:-[#0-46fgGiIjJkLlnNOpqRsSvZ]{0,10}u|--user(?=[\s=\\])=?)${WORD_GAP}{0,200})` +
        // A word with a colon in it; else the search goes on to a later `-u`.
        String.raw`(?!-)(?=(?:[^\s:"'\\\x60|;&]|\\[^\n]|"[^":\n]{0,200}(?:"|(?=:))|'[^':\n]{0,200}(?:'|(?=:))){0,200}:)${SECRET_WORD}`,
      'g'
    ),
    replace: (m, head = '', word = '') => {
      if (/^(?:(["']?)\d+:\d+\1|"?<.*>"?)$|^["']?[a-z]+:\/\//.test(word)) return m
      const masked = maskWord(word, true)
      return masked === null ? m : `${head}${masked}`
    }
  },
  // `--password …` with a blank (`password` needs `=` or `:`). The PostgreSQL clients take no value here: what follows is the database.
  // A word there does not end in a backslash: that one belongs to the gap, and with two readings of it every step would double the work.
  {
    name: 'cli-password-option',
    re: new RegExp(
      String.raw`(?<![\w-])(--password(?<!\b(?:psql|pg_dump|pg_dumpall|pg_restore|pg_basebackup|createdb|dropdb|createuser|dropuser|vacuumdb|reindexdb)` +
        String.raw`(?:${WORD_GAP}{1,20}-[^\s|;&]{1,100}(?<!\\)(?:${WORD_GAP}{1,20}[^\s|;&\\-][^\s|;&]{0,100}(?<!\\))?){0,10}${WORD_GAP}{1,20}--password)` +
        // The text to look for, not an option (`grep -rn -- --password src`, `git log -S --password`).
        String.raw`(?<!\b(?:(?:grep|rg|ag|ack)(?:[^\S\n]+-[^\s|;&]{1,100}){0,6}[^\S\n]+(?:--|-e)|git[^\S\n]+(?:log|diff|show|grep)(?:[^\S\n]+-[^\s|;&]{1,100}){0,6}[^\S\n]+-[SGe])[^\S\n]+--password)` +
        // What follows the word tells a sentence (`--password a)`) from a value that goes on.
        String.raw`${WORD_GAP}{1,200})(?![-\u2013\u2014(]|${NOT_A_VALUE})${SECRET_WORD}(?=(\S{0,4}))`,
      'g'
    ),
    replace: (m, head = '', word = '', next = '') => {
      if (USAGE_NAMES.has(word) || (/^[)\].,:;!?"'`]*$/.test(next) && PROSE_AFTER_OPTION.has(word.replace(/[.,:!?]+$/, '').toLowerCase()))) return m
      const masked = maskWord(word)
      return masked === null ? m : `${head}${masked}`
    }
  }
]

/** The key and the sign of `password`. In a JSON text inside a string the quote of the key is escaped (`{\\"password\\":\\"…\\"}`). */
const PASSWORD_HEAD_RE = new RegExp(String.raw`${KEY_START}(?:${PASSWORD_KEY})(?:\\?["'])?\s*[:=]\s*`, 'gi')
const PASSWORD_VALUE_AT_RE = new RegExp(`["']?(${PASSWORD_VALUE})`, 'iy')
const PASSWORD_REST_RE = new RegExp(PASSWORD_VALUE, 'iy')
const SECRET_WORD_AT_RE = new RegExp(SECRET_WORD, 'y')
/**
 * What ends the value right after a closed string, though a shell would read on: markup (`<a password="…">text`), a method call, a sentence in
 * another script (no blank would end it), and punctuation before a blank.
 */
const AFTER_STRING_RE = /\/?>|<|[\u0080-\uffff]|\.[A-Za-z_]\w*\(|[.:!?*/=~-]+(?=[\s"']|$)/y
/** An unquoted part up to a `,`: it separates entries here, as in the `password` pattern (`connect(password="a b",user="c")`). */
const UP_TO_COMMA_RE = /^(?:\$\([^()\n]{0,200}\)|\\[\s\S]|[^,])*/

/**
 * The part of a word (`SECRET_WORD`) at `at` that is the value of `password=`. With `program` it is a string of a program (TODO 1547): only strings and
 * letters right behind it belong to it, an operator does not (`f"a b"+t+"c d"`).
 */
function passwordPieces(input: string, at: number, pieces: readonly WordPiece[], program = false): WordPiece[] {
  const out: WordPiece[] = []
  let end = at
  for (const piece of pieces) {
    const before = out[out.length - 1]
    const inside = piece.quote !== '' || /^\\?["']$/.test(piece.text)
    if (before !== undefined) {
      // Only a value that begins with a closed string goes on over quotes: elsewhere the next quote mostly closes one around the word.
      if (inside && out[0]!.quote === '') break
      AFTER_STRING_RE.lastIndex = end
      if (before.quote !== '' && AFTER_STRING_RE.test(input)) break
      if (program && !inside && !/^\w+$/.test(piece.text)) break
    }
    const text = inside ? piece.text : UP_TO_COMMA_RE.exec(piece.text)![0]
    if (text !== '') out.push({ text, quote: piece.quote })
    if (text !== piece.text) break
    end += text.length
  }
  return out
}

/**
 * TODO 1544: the values of `password=` that go on after what the `password` pattern takes, which stops at the first blank or quote (`password="a b"`,
 * `password='a b'"c d"`, `password=a\ b`). A value is one word, read as in the patterns of TODO 1531.
 * Whether a value is masked is mostly the pattern's decision, and this one says how far. On its own it adds quoted values the pattern does not see
 * or takes for code by their first word (`password="string theory"`), unless they are references, stand-ins or the seam of a concatenation.
 */
function passwordWords(input: string, from = 0): RedactionRange[] {
  const out: RedactionRange[] = []
  PASSWORD_HEAD_RE.lastIndex = from
  for (let head = PASSWORD_HEAD_RE.exec(input); head !== null; head = PASSWORD_HEAD_RE.exec(input)) {
    const at = PASSWORD_HEAD_RE.lastIndex
    SECRET_WORD_AT_RE.lastIndex = at
    const word = SECRET_WORD_AT_RE.exec(input)?.[0]
    // `\` and a blank right after the sign is a line continuation in a folded line: what follows is the next word, as it is in the unfolded one.
    if (word === undefined || /^\\\s/.test(word)) continue
    PASSWORD_VALUE_AT_RE.lastIndex = at
    const value = PASSWORD_VALUE_AT_RE.exec(input)
    // Everything read is passed over, whatever comes of it (linear).
    PASSWORD_HEAD_RE.lastIndex = at + Math.max(word.length, value?.[0].length ?? 0)
    const pieces = passwordPieces(input, at, splitWord(word))
    if (!pieces.some((piece) => bodyOf(piece) !== '' && !/^\\?["']$/.test(piece.text))) continue
    const text = pieces.map((piece) => piece.text).join('')
    // With an escaped quote after the key the pattern does not match at all.
    const seen = /\\["']\s*[:=]\s*$/.test(head[0]) ? undefined : value?.[1]
    const masked = seen !== undefined && !isCodeLikeValue(seen)
    const quoted = pieces[0]!.quote !== ''
    if (!quoted && (!masked || REFERENCE_RE.test(text))) continue
    if (!masked && (!holdsSecret(pieces) || /^(?:\\?["']|\{\{.*\}\}$)/.test(bodyOf(pieces[0]!)))) continue

    // The pattern has taken the backslash of a `\\"` for the value: the quotes go with it, or half of a pair would be left.
    const kept = masked && seen!.startsWith('\\') ? { open: '', close: '' } : quotesKept(pieces, text)
    let end = at + text.length
    if (kept.close === '') {
      // Without a closing quote the pattern would read on after the mask the next time.
      PASSWORD_REST_RE.lastIndex = end
      end += PASSWORD_REST_RE.exec(input)?.[0].length ?? 0
    }
    out.push({ start: at + kept.open.length, end: end - kept.close.length })
    PASSWORD_HEAD_RE.lastIndex = Math.max(PASSWORD_HEAD_RE.lastIndex, end)
  }
  return out
}

/**
 * TODO 1547: the words where `\'` stays inside a single-quoted string. Few pieces: every key is read, also one inside the value of another, so the same
 * stretch may be read again.
 */
const PROGRAM_STRINGS = `${WORD_PIECES.escaping}|${WORD_PIECES.strings}`
const PROGRAM_WORD_AT_RE = new RegExp(secretWord(PROGRAM_STRINGS, 5), 'y')
const PROGRAM_PIECE_RE = wordPieceRe(PROGRAM_STRINGS)

/** TODO 1547: what may stand right before the quote of a string: the prefixes of Python (`rb"…"`), and `$` (`$'…'` of a shell, `$"…"`). */
const STRING_PREFIX_RE = /^(?:[rbfu]|br|rb|fr|rf|\$)$/i
/** Whether it can be a string of a program at all: most values are not, and reading the word is the expensive part. */
const PROGRAM_STRING_AT_RE = /(?:[a-z$]|[a-z]{2})\\?["']|'[^'\n]{0,800}\\'/iy
/** What follows a string that ends (`"?password=f">Text "y"`, `"password=f"+x+"y"`, `get("?password=f").done("y")`), where the text up to the next quote would pass for a string. */
const SEAM_RE = /^(?:\/?>|[+%,)\]}]|\.[A-Za-z_]\w*\()/

/** Whether the quote after `password=f` closes a string that was opened before the key on the same line, rather than opening one. */
function closesOuter(input: string, at: number, string: WordPiece): boolean {
  if (!SEAM_RE.test(bodyOf(string))) return false
  const before = input.slice(Math.max(0, at - 200), at)
  return before.slice(before.lastIndexOf('\n') + 1).split(string.quote).length % 2 === 0
}

/** Whether a string after a prefix holds nothing but a reference (`f"{pw}"`, `$"$PW"`). After the other prefixes nothing is replaced in it. */
function onlyRefers(prefix: string, piece: WordPiece): boolean {
  const body = bodyOf(piece)
  if (body === '') return true
  if (prefix === '$') return !piece.quote.endsWith("'") && REFERENCE_RE.test(body)
  return /f/i.test(prefix) && /^\{[\w.]*\}$/.test(body)
}

interface ProgramString {
  /** What stands before the first quote (`b`, `$`), or ''. */
  readonly prefix: string
  readonly start: number
  readonly pieces: readonly WordPiece[]
}

/** TODO 1547: the string of a program at `at`, right after the key and the sign (`head`). Null for any other value, also for a string that both readings end at the same place. */
function programStringAt(input: string, head: string, at: number): ProgramString | null {
  PROGRAM_STRING_AT_RE.lastIndex = at
  if (!PROGRAM_STRING_AT_RE.test(input)) return null
  PROGRAM_WORD_AT_RE.lastIndex = at
  const read = splitWord(PROGRAM_WORD_AT_RE.exec(input)?.[0] ?? '', PROGRAM_PIECE_RE)
  const [first, string] = read
  if (first === undefined) return null
  if (first.quote === "'") {
    if (!bodyOf(first).includes("'") || /^\{\{.*\}\}$/.test(bodyOf(first))) return null
    return { prefix: '', start: at, pieces: passwordPieces(input, at, read, true) }
  }
  if (!STRING_PREFIX_RE.test(first.text) || string === undefined || string.quote === '') return null
  // Inside a string (`"{\\"password\\":b\\"…\\"}"`) the quotes of the value are escaped like the ones of the key.
  if (ESCAPED_HEAD_RE.test(head) && !string.quote.startsWith('\\')) return null
  const start = at + first.text.length
  return { prefix: first.text, start, pieces: passwordPieces(input, start, read.slice(1), true) }
}

/**
 * TODO 1547: the values of `password=` that are a string of a program and go on after what the reading of a shell takes: a string with a prefix
 * (`b"…"`, `$'…'`), where that reading stops at the quote, and one with a `\'` in it (`'it\'s a secret'`), where it stops at the first blank after that.
 * They are kept apart from the ranges of `passwordWords` (`words`), because they are masked after everything else (`redactText`). A key inside one of
 * those is passed over: the quote after it is more likely the end of that value (`password='x password=f' y`).
 */
function passwordStrings(input: string, words: readonly RedactionRange[], from = 0): RedactionRange[] {
  const out: RedactionRange[] = []
  let next = 0
  PASSWORD_HEAD_RE.lastIndex = from
  for (let head = PASSWORD_HEAD_RE.exec(input); head !== null; head = PASSWORD_HEAD_RE.exec(input)) {
    const at = PASSWORD_HEAD_RE.lastIndex
    while (next < words.length && words[next]!.end < at) next += 1
    if (next < words.length && words[next]!.start <= head.index) continue
    const read = programStringAt(input, head[0], at)
    if (read === null) continue
    const { prefix, start, pieces } = read
    if (prefix !== '' && (closesOuter(input, at, pieces[0]!) || pieces.every((piece) => onlyRefers(prefix, piece)))) continue
    const text = pieces.map((piece) => piece.text).join('')
    let end = start + text.length
    const { open, close } = quotesKept(pieces, text)
    if (start > at && open.length === 1) {
      // The `password` pattern masks the prefix. The string gets a mask of its own between its quotes, and what follows it stays as it is.
      out.push({ start: start + 1, end: end - 1 })
      continue
    }
    // The quote before the value may be gone with the part the other reading took, so the closing one goes too. It stays where the `password`
    // pattern would go on reading after the mask (`'it\'s'.encode()`).
    if (close.length === 1 && !/^(?:[\s"'&;,)\]}]|$)/.test(input.slice(end, end + 1))) end -= 1
    else {
      PASSWORD_REST_RE.lastIndex = end
      end += PASSWORD_REST_RE.exec(input)?.[0].length ?? 0
    }
    out.push({ start: at, end })
  }
  return mergeRanges(out)
}

/**
 * TODO 1547: the sign between a key other than `password` and a value that is a string, with the blanks after it. The head (group 1) is
 * one of `authorization-header` (group 2), `api-key` or `token` (group 3, last: `access_token` is one of `api-key`), or a subscript of `password` (group 4).
 * `AWS_ACCESS_KEY_ID` is not one: what it holds is masked by its form, and the other two of `aws-env` end in a key of this list.
 * The keys are common words and few of them have such a value, so the search is for the sign and the quote, and the key is looked back for only there.
 */
const SECRET_SIGN_RE = new RegExp(
  String.raw`[:=]\s*(?=(?:[rbfu$]|[rbfu]{2})?\\?["'])(?<=(` +
    String.raw`(?:(?:(authorization)|${KEY_START}(?:${API_KEY}|(token)))(?:\\?["'](?:\s{0,20}\])?)?|${KEY_START}(${PASSWORD_KEY})\\?["']\s{0,20}\])\s*[:=]\s*))`,
  'gi'
)
/** A head that no pattern of `PATTERNS` matches: they allow one plain quote after the key and nothing else. */
const UNSEEN_HEAD_RE = /(?:\\["']|\])\s*[:=]\s*$/
const ESCAPED_HEAD_RE = /\\["'](?:\s*\])?\s*[:=]\s*$/
/** A subscript (`os.environ["TOKEN"] = …`, TODO 1547 (14)). Only here `password` is a key of this list, because its own readers do not take the bracket. */
const SUBSCRIPT_HEAD_RE = /\]\s*[:=]\s*$/
/** The scheme in front of the value of `authorization`, which stays as in its pattern. */
const SCHEME_RE = /^(?:bearer|basic|token)\s+/i
/** An apostrophe inside a word (`don't`) opens no string. */
const APOSTROPHE_RE = /(?<=[A-Za-z])'(?=[A-Za-z])/g

/** A range with the name of the pattern whose key stands before it. */
interface SecretString extends RedactionRange {
  readonly name: string
  /** A string without a prefix, or after a subscript (TODO 1547 (14)): masked after the others, so that nothing those hide is lost. */
  readonly added: boolean
  /** An `added` one that was taken for a message or a reference before TODO 1571: masked after all the others have settled (`settle`). */
  readonly late: boolean
}

/**
 * TODO 1547: `passwordStrings` for the other keys. Their patterns stop before a quote, so nothing of `b"…"` was masked, and never read on after a mask:
 * the prefix and both quotes can stay (`b"[redacted]"`). A key inside a value of `password=` (`passwords`) or of another key is passed over, but a string
 * that is not closed reads up to the quote of the next one, so in the value of an `added` one the keys of the others are still read. The ranges are in
 * order; an `added` one may overlap others. A `late` one hides no key after it: the strings found without it are all found with it.
 */
function secretStrings(input: string, passwords: readonly RedactionRange[]): SecretString[] {
  const out: SecretString[] = []
  // The end of the last string with a prefix or a `\'`, and of the last one of any kind.
  let programEnd = 0
  let lastEnd = 0
  // Finding a character is far cheaper than the search below.
  if (!input.includes("'") && !input.includes('"')) return out
  let next = 0
  const openQuotes = quoteReader(input)
  SECRET_SIGN_RE.lastIndex = 0
  for (let sign = SECRET_SIGN_RE.exec(input); sign !== null; sign = SECRET_SIGN_RE.exec(input)) {
    const at = SECRET_SIGN_RE.lastIndex
    const head = sign[1]!
    const key = at - head.length
    while (next < passwords.length && passwords[next]!.end < at) next += 1
    if (next < passwords.length && passwords[next]!.start <= key) continue
    if (key < programEnd) continue
    const name = sign[4] !== undefined ? 'password' : sign[3] !== undefined ? 'token' : sign[2] !== undefined ? 'authorization-header' : 'api-key'
    const min = name === 'password' ? 1 : name === 'token' ? TOKEN_MIN : API_KEY_MIN
    const program = programStringAt(input, head, at)
    const added = program === null || SUBSCRIPT_HEAD_RE.test(head)
    if (added && key < lastEnd) continue
    const read = program ?? plainStringAt(input, head, at)
    if (read === null) continue
    const { prefix, start } = read
    let pieces = read.pieces
    if (prefix !== '' && closesOuterOfKey(input, at, pieces[0]!)) continue
    if (program === null) {
      const open = openQuotes(at)
      const first = pieces[0]!
      const prefixed = first.quote === "'" && PREFIXED_KEY_RE.test(input.slice(Math.max(0, key - 80), key))
      const behind = (open.rest.get(first.quote) ?? 0) - (countQuotes(input, start, start + first.text.length).get(first.quote) ?? 0)
      if (endsOutside(head, first, open, prefixed, behind)) continue
      // The string around the key ends right behind the value (`"Bad token: 'a b'","c"`). One in three quotes is three pieces.
      const own = open.outer === first.quote && bodyOf(first) === '' ? 2 : 0
      const end = pieces.findIndex((piece, index) => index > own && open.outer !== '' && piece.text.startsWith(open.outer))
      if (end > 0) pieces = pieces.slice(0, end)
    }
    const plain = program === null ? secretInPlain(head, pieces, min, name) : null
    const scheme = program === null ? (plain?.scheme ?? null) : secretInString(prefix, pieces, min, name === 'authorization-header')
    if (scheme === null) continue
    const late = plain?.late === true
    const text = pieces.map((piece) => piece.text).join('')
    const { open, close } = quotesKept(pieces, text)
    const range = { start: open === '' ? at : start + open.length + scheme, end: start + text.length - close.length, name, added, late }
    out.push(range)
    if (late) continue
    lastEnd = Math.max(lastEnd, range.end)
    if (!added) programEnd = range.end
  }
  return out
}

/**
 * `closesOuter` for the keys other than `password`. They are common words, and nothing of `"token=$" --include "…"` was masked before: a blank or a
 * separator after the quote counts as well, and an apostrophe in the sentence before does not.
 */
function closesOuterOfKey(input: string, at: number, string: WordPiece): boolean {
  if (!SEAM_RE.test(bodyOf(string)) && !/^[\s;:|&]/.test(bodyOf(string))) return false
  const before = input.slice(Math.max(0, at - 200), at)
  return before.slice(before.lastIndexOf('\n') + 1).replace(APOSTROPHE_RE, '').split(string.quote).length % 2 === 0
}

/**
 * A string without what is filled in: `{…}` with one level of braces inside (`{value:>{width}}`). `{{` and `}}` are braces of the text. In a string of a
 * shell (`dollar`) `${PASS:-value}` holds a value and stays.
 */
function withoutFields(text: string, dollar: boolean): string {
  const fields = dollar ? /\{\{|\}\}|(?<!\$)\{(?:[^{}]|\{[^{}]*\})*\}/g : /\{\{|\}\}|\{(?:[^{}]|\{[^{}]*\})*\}/g
  const rest = text.replace(fields, (part) => (part === '{{' || part === '}}' ? part : ''))
  // A quote inside a field (`f"{data["a b"]}"`, Python 3.12 and C# 11) ends the string for our reading: from a `{` that is left open on it is code. After
  // `$` only when it looks like one, because in a shell a `{` is a character.
  return rest.replace(dollar ? /(?<![{$])\{[A-Za-z_][\w.]*[[(].*$/ : /(?<!\{)\{(?!\{).*$/, '')
}

/**
 * Whether a string after a key other than `password` holds a secret: at least as much text as the pattern of the key asks for, without what is only
 * filled in (`f"Bearer {token}"`, `$"$A:$B"`) or masked already. Null when it does not, else the length of the scheme that stays.
 */
function secretInString(prefix: string, pieces: readonly WordPiece[], min: number, authorization: boolean): number | null {
  const body = pieces.map((piece) => (/^\\?["']$/.test(piece.text) ? '' : bodyOf(piece))).join('')
  const scheme = authorization ? (SCHEME_RE.exec(body)?.[0].length ?? 0) : 0
  let literal = body.slice(scheme).replaceAll(MASK, '')
  if (prefix === '$' && !pieces[0]!.quote.endsWith("'")) literal = withoutFields(literal.replace(/\$\{[\w.]+\}|\$[A-Za-z_]\w*|\$\([^()]*\)/g, ''), true)
  else if (/f/i.test(prefix)) literal = withoutFields(literal, false)
  return literal.length < min ? null : scheme
}

/** TODO 1547 (14): a string without a prefix at `at` (`"…"`, `'…'`, `\"…\"`), read like the ones of `programStringAt`. */
function plainStringAt(input: string, head: string, at: number): ProgramString | null {
  PROGRAM_WORD_AT_RE.lastIndex = at
  const read = splitWord(PROGRAM_WORD_AT_RE.exec(input)?.[0] ?? '', PROGRAM_PIECE_RE)
  const first = read[0]
  if (first === undefined || first.quote === '') return null
  if (ESCAPED_HEAD_RE.test(head) && !first.quote.startsWith('\\')) return null
  return { prefix: '', start: at, pieces: passwordPieces(input, at, read, true) }
}

/** The quotes that are open at a place of a line: one around everything (`outer`), and one inside it, escaped or of the other kind (`inner`). */
interface OpenQuotes {
  /** The line is long and has quotes before the place, as in a minified file: one in a regular expression or a comment may have turned the count over. */
  readonly unsure: boolean
  readonly outer: string
  readonly inner: string
  /** How many quotes of each kind stand from the place to the end of the line. */
  readonly rest: ReadonlyMap<string, number>
}

const QUOTE_RE = /\\?["']|\\[^\n]|\n/g
/** The start of a string with a prefix, right before a key (`f'token:'`, `r'?token='`). The `'` in it reads like an apostrophe, so the count leaves it out. */
const PREFIXED_KEY_RE = /(?<![A-Za-z0-9_])(?:[rbfu]|br|rb|fr|rf)'[^'"\s]*$/i

/** Whether a `'` is an apostrophe inside a word: that one opens and closes nothing. */
function isApostrophe(input: string, start: number, end: number): boolean {
  return input[end - 1] === "'" && /[A-Za-z]/.test(input.charAt(start - 1)) && /[A-Za-z]/.test(input.charAt(end))
}

/** Counts the quotes of `text[from, to)`, each kind (`"`, `\"`, `'`, `\'`) for itself. */
function countQuotes(text: string, from: number, to: number): Map<string, number> {
  const counts = new Map<string, number>()
  const re = new RegExp(QUOTE_RE.source, 'g')
  re.lastIndex = from
  for (let m = re.exec(text); m !== null && m.index < to; m = re.exec(text)) {
    if (!/["']$/.test(m[0]) || isApostrophe(text, m.index, re.lastIndex)) continue
    counts.set(m[0], (counts.get(m[0]) ?? 0) + 1)
  }
  return counts
}

/**
 * Reads which quotes are open at a position. It goes on from the position of the call before, so the calls have to come in order (linear in total,
 * however long the line is).
 */
function quoteReader(input: string): (at: number) => OpenQuotes {
  let cursor = 0
  let outer = ''
  let inner = ''
  let line = 0
  let any = false
  /** The quotes of the line from the cursor to its end, counted when the first place of it is asked for. */
  let rest: Map<string, number> | null = null
  return (at) => {
    QUOTE_RE.lastIndex = cursor
    for (let m = QUOTE_RE.exec(input); m !== null && m.index < at; m = QUOTE_RE.exec(input)) {
      const quote = m[0]
      cursor = QUOTE_RE.lastIndex
      if (quote === '\n') {
        outer = inner = ''
        line = cursor
        any = false
        rest = null
      }
      if (!/["']$/.test(quote)) continue
      if (isApostrophe(input, m.index, cursor)) continue
      rest?.set(quote, (rest.get(quote) ?? 0) - 1)
      any = true
      if (quote === outer) outer = inner = ''
      else if (quote === inner) inner = ''
      else if (outer === '' && quote.length === 1) outer = quote
      else if (inner === '') inner = quote
    }
    cursor = Math.max(cursor, at)
    if (rest === null) {
      const end = input.indexOf('\n', cursor)
      rest = countQuotes(input, cursor, end < 0 ? input.length : end)
    }
    return { outer, inner, unsure: any && at - line > 200, rest }
  }
}

/** What goes on after a string that ends: an operator, a separator or a method call. */
const PLAIN_SEAM_RE = /^\s*(?:[+,;:?&|)\]}>]|\.[A-Za-z_]\w*\()/

/**
 * Whether what was read as a string after a key is the text between two others: its quote closes one that is open (`"token=" + x + "…"`), or that one
 * ends inside it. `prefixed` is for a key in a string with a prefix. The count of the quotes may be wrong (`/"/g`, `5" wide`), so the text has to look
 * like code between strings as well, and the string that would begin with its last quote has to end: `behind` is how many such quotes follow on the
 * line. If not, it is a value.
 */
function endsOutside(head: string, string: WordPiece, open: OpenQuotes, prefixed: boolean, behind: number): boolean {
  const body = bodyOf(string)
  const quote = string.quote
  // The quote of the key was closed just before, so this one opens the value.
  const keyed = /["'](?:\s*\])?\s*[:=]\s*$/.test(head)
  if (!keyed && (open.unsure || prefixed || open.outer === quote || open.inner === quote) && PLAIN_SEAM_RE.test(body) && behind % 2 === 1) return true
  if (open.outer === '' || open.outer === quote) return false
  return body.replace(/\\[\s\S]/g, '').includes(open.outer)
}

/** A value that stands for another one, or nothing but signs: `<your token>`, `[token]`, `{{ token }}`, `****`. */
const PLAIN_STAND_IN_RE = /^(?:<.*>|\[.*\]|\{\{.*\}\}|[\W_]+)$/
/**
 * What is filled in later in a string in single quotes without a prefix: `${A}`, `$(a)`, `{a}`, `{a(b)}`, `{{ a }}`, `%s`, `%(a)s`, `<a>`. `${A:-value}` holds
 * a value. So does `$A` (TODO 1571): nothing is filled in there, and the `$` is a character of the value (`'HW~$OrMfr}|1umsQ'`).
 */
const QUOTED_FIELD_RE = /\$\{[\w.]+\}|\$\([^()]*\)|\{\{[^{}]*\}\}|\{[\w.]*\}|\{[A-Za-z_][\w.]*[[(][^{}]*\}|%(?:\([\w.]+\))?[sdr](?!\w)|<[\w -]+>/g
/** The same for a string in double quotes, where `$A` is a field as well. */
const PLAIN_FIELD_RE = new RegExp(String.raw`\$[A-Za-z_]\w*|${QUOTED_FIELD_RE.source}`, 'g')
/** References with brackets or backticks around them. A `$` and a name or a digit anywhere else is the value itself in single quotes. */
const ENCLOSED_REFERENCE_RE = /\$\{[^{}]*\}|\$\{\{[^{}]*\}\}|\$\([^()]*\)|`[^`]*`/g
/** A regular expression. */
const REGEXP_RE = /^\[\^|\[\^?[^\]]*(?:a-z|A-Z|0-9|\\[wds])[^\]]*\]|\\[wdsWDS][+*{]|\(\?[:=!<]/
/** A word of a sentence, or a short abbreviation or number in one. */
const TEXT_WORD_RE = /^(?:\p{Lu}?[\p{Ll}\p{Lo}\p{M}]{1,18}|\p{Lu}{1,5}s?|\d{1,4})?$/u
/** Names with capitals inside them that messages about a key use. Only these: the form alone would let random letters through. */
const NAME_WORDS = new Set(
  (
    'GitHub GitLab OAuth OpenAI OpenID OpenAPI JavaScript TypeScript LinkedIn DevOps YouTube WordPress PayPal HubSpot DocuSign ChatGPT iOS macOS iPhone iCloud ' +
    'GraphQL PostgreSQL MySQL SQLite MongoDB DynamoDB BigQuery WebSocket FastAPI'
  ).split(' ')
)
/** A word that tells a message about a key. Beside such a word a name is taken for one. */
const ABOUT_KEY_RE = /\b(?:tokens?|keys?|secrets?|identifiers?|credentials?|keychain|invalid|missing|expired|required)\b/i
const CJK_RE = /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/

/**
 * Whether a string is a label or a message: several words, each of them an ordinary one. With `names` it may also hold `NAME_WORDS`, when it is about a
 * key. A passphrase of ordinary words looks the same.
 */
function looksLikeText(body: string, names: boolean): boolean {
  if (CJK_RE.test(body)) return true
  const words = body.trim().split(/\s+/)
  const named = names && ABOUT_KEY_RE.test(body)
  return words.length > 1 && words.every((word) => partsOf(word).every((part) => TEXT_WORD_RE.test(part) || (named && NAME_WORDS.has(part))))
}

/** The words of a compound (`read-only`, `don't`), without the signs around it. */
const partsOf = (word: string): string[] => word.replace(/^\W+|\W+$/g, '').split(WORD_JOINT_RE)
const WORD_JOINT_RE = /[-./'\u2019]/

/** Letters of any script stay: a message in Russian with a number in it is no group of numbers. */
const AROUND_WORD_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu

/**
 * TODO 1571: whether what `looksLikeText` takes for a message is a value in groups: numbers alone (`1234 5678`), or four groups or more of one length, as an
 * app password is shown (`abcd efgh ijkl mnop`). A message with such words is rare enough to be masked.
 */
function looksGrouped(body: string): boolean {
  if (CJK_RE.test(body)) return false
  const parts = body.trim().split(/\s+/).flatMap((word) => word.replace(AROUND_WORD_RE, '').split(WORD_JOINT_RE)).filter((part) => part !== '')
  if (parts.length === 0) return false
  return parts.every((part) => /^\d+$/.test(part)) || (parts.length >= 4 && parts.every((part) => part.length === parts[0]!.length))
}

/** The part of a value that the pattern of its key takes. */
const SEEN_RE: Readonly<Record<string, RegExp>> = {
  'authorization-header': new RegExp(`^[A-Za-z0-9._~+/=-]{${API_KEY_MIN},}`),
  'api-key': new RegExp(`^[^\\s"'&;,(){}[\\]]{${API_KEY_MIN},}`),
  token: new RegExp(`^[A-Za-z0-9._~+/=-]{${TOKEN_MIN},}`),
  password: new RegExp(`^${PASSWORD_VALUE}`)
}

/**
 * `secretInString` for a string without a prefix. A label or a message is left to the pattern of the key (`name`). Any other value
 * that the pattern begins to mask goes on to the closing quote. For the rest the keys are too common: a stand-in, an expression or a regular expression is left as it is.
 * `late` when it is a secret only by the closer look of TODO 1571.
 */
function secretInPlain(head: string, pieces: readonly WordPiece[], min: number, name: string): { readonly scheme: number; readonly late: boolean } | null {
  const scheme = secretInString('', pieces, min, name === 'authorization-header')
  if (scheme === null) return null
  // `"""a b"""` is an empty string, the text and another empty one.
  const triple = bodyOf(pieces[0]!) === '' && pieces[1]?.quote === pieces[0]!.quote
  const body = bodyOf(pieces[triple ? 1 : 0]!).slice(scheme)
  const seen = pieces.length === 1 && pieces[0]!.quote.length === 1 && !UNSEEN_HEAD_RE.test(head)
  if (isPlainSecret(body, seen, min, name, false, false)) return { scheme, late: false }
  // A `$name` in single quotes is neither a reference nor a word of a message, except in a sentence in Japanese and the like.
  const dollar = pieces[0]!.quote.endsWith("'") && !CJK_RE.test(body) && /\$\w/.test(body.replace(ENCLOSED_REFERENCE_RE, ''))
  return isPlainSecret(body, seen, min, name, true, dollar) ? { scheme, late: true } : null
}

/** `seen`: the pattern of the key reads the value as well. `closer`: groups are no message (`looksGrouped`). `dollar`: a `$name` is part of the value. */
function isPlainSecret(body: string, seen: boolean, min: number, name: string, closer: boolean, dollar: boolean): boolean {
  // The pattern may mask its first word; the rest of a message stays readable.
  const isText = (text: string): boolean => !dollar && looksLikeText(text, name !== 'password') && !(closer && looksGrouped(text))
  if (isText(body)) return false
  const refers = (!dollar && REFERENCE_RE.test(body)) || PLAIN_STAND_IN_RE.test(body)
  if (refers && !seen) return false
  const taken = SEEN_RE[name]!.exec(body)?.[0] ?? ''
  // Nothing is left of it after the pattern.
  if (taken !== '' && !isCodeLikeValue(taken)) return !seen || taken !== body.trimEnd()
  if (refers || isCodeLikeValue(body) || REGEXP_RE.test(body)) return false
  const literal = body.replace(dollar ? QUOTED_FIELD_RE : PLAIN_FIELD_RE, ' ')
  return literal.replace(/\s+/g, ' ').trim().length >= min && !isText(literal)
}

/** The part of a match that its replacement hides, from the start of the match: without the head and the tail it keeps. `maskAt` is where the mask is. */
function hiddenPart(whole: string, replaced: string, maskAt: number): RedactionRange {
  if (maskAt >= 0) {
    const tail = replaced.slice(maskAt + MASK.length)
    if (whole.startsWith(replaced.slice(0, maskAt)) && whole.endsWith(tail) && maskAt + tail.length < whole.length) {
      return { start: maskAt, end: whole.length - tail.length }
    }
  }
  return { start: 0, end: whole.length }
}

interface Edit extends RedactionRange {
  /** The length of what now stands there. */
  readonly length: number
}

const asEdit = (range: RedactionRange): Edit => ({ start: range.start, end: range.end, length: MASK.length })

/** Where `ranges` are after `edits` (both in order). An end inside an edited part moves to the edge of it, so the range covers all of it. */
function moveRanges(ranges: readonly RedactionRange[], edits: readonly Edit[]): RedactionRange[] {
  let next = 0
  let shift = 0
  const move = (at: number, isStart: boolean): number => {
    for (; next < edits.length && edits[next]!.end <= at; next += 1) shift += edits[next]!.length - (edits[next]!.end - edits[next]!.start)
    const edit = edits[next]
    if (edit === undefined || at <= edit.start) return at + shift
    return edit.start + shift + (isStart ? 0 : edit.length)
  }
  return mergeRanges(ranges.map((range) => ({ start: move(range.start, true), end: move(range.end, false) })))
}

export interface RedactionResult {
  readonly text: string
  /** Names of the patterns that matched. Used for the log and the UI's "N items masked". The values themselves are not kept. */
  readonly hits: readonly string[]
}

/** How often `redactText` reads its own result again. Real texts are settled by the second reading; the limit is for made-up ones. */
const MAX_ROUNDS = 8

/**
 * Applies redaction to one string.
 * The strings of `secretStrings` are only carried along and masked at the end, for the reason given at `redactPasswords`: nothing that is masked without
 * them is lost. The `added` ones come last of all (the others in `redactPrograms`). When one was masked, or shows up only in the result, the text is read
 * again until nothing changes: a mask between two quotes can bring out a value of another pattern, whose own mask may let it read on once more.
 */
export function redactText(input: string): RedactionResult {
  const hits = new Set<string>()
  return { text: settle(input, [], hits), hits: [...hits] }
}

/**
 * `redactText`, in two steps. The first does without the `late` strings (`carried`, and those of `input`): one of them may take the key of the next string
 * with it, whose value would no longer be recognised. They are masked in its result, which is then read with everything, so nothing the first step hid
 * comes back.
 */
function settle(input: string, carried: readonly RedactionRange[], hits: Set<string>): string {
  const first = settleStep(input, carried, hits, false)
  if (first.late.length === 0 && !secretStrings(first.text, []).some((secret) => secret.late)) return first.text
  return settleStep(maskAdded(first.text, first.late).text, [], hits, true).text
}

/** One of the steps of `settle`. Without `all` the `late` strings are only carried along and returned where they are afterwards. */
function settleStep(
  input: string,
  carried: readonly RedactionRange[],
  hits: Set<string>,
  all: boolean
): { readonly text: string; readonly late: readonly RedactionRange[] } {
  let text = input
  let late = carried
  let masked = all
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const found = passwordValues(text)
    const strings = secretStrings(text, allPasswords(found))
    if (round === 0 && !all) {
      const own = strings.filter((secret) => secret.late)
      if (own.length > 0) late = mergeRanges([...late, ...own])
      for (const secret of own) hits.add(secret.name)
    }
    // A string with a prefix may be recognised only now, by the masks before it. Like an `added` one it must not let the others read on.
    const secrets = strings.filter((secret) => all || !secret.late).map((secret) => (masked ? { ...secret, added: true } : secret))
    const added = secrets.filter((secret) => secret.added)
    const settled = redactPrograms(text, found, secrets, hits, late)
    const before = text
    const shown = maskAdded(settled.text, settled.added)
    late = settled.carried.length === 0 ? settled.carried : moveRanges(settled.carried, shown.edits)
    text = shown.text
    if (text !== settled.text) {
      masked = true
      for (const secret of added) hits.add(secret.name)
    } else if (text === before || (!masked && !secretStrings(text, []).some((secret) => !secret.late))) break
  }
  return { text, late }
}

/**
 * Masks the `added` strings of a text that `redactPrograms` has settled. Most of them hold a blank, and the mask does not: `password={'token':'a b'}` would
 * become a value without blanks, which the next reading takes as a whole, often with a quote or a brace of the line of JSON around it. A mask that lets
 * the others read on like that gets a blank of its own (`{'token':'[redacted] '}`), so that they go on seeing what they saw before.
 */
function maskAdded(text: string, ranges: readonly RedactionRange[]): { readonly text: string; readonly edits: readonly Edit[] } {
  const wide = new Set<number>()
  for (let round = 0; ; round += 1) {
    let out = ''
    let cursor = 0
    const masks: RedactionRange[] = []
    const edits: Edit[] = []
    ranges.forEach((range, index) => {
      out += text.slice(cursor, range.start)
      masks.push({ start: out.length, end: out.length + MASK.length })
      const mask = wide.has(index) ? `${MASK} ` : MASK
      edits.push({ start: range.start, end: range.end, length: mask.length })
      out += mask
      cursor = range.end
    })
    out += text.slice(cursor)
    if (ranges.length === 0 || wide.size === ranges.length) return { text: out, edits }
    const next = redactPrograms(out, passwordValues(out), [], new Set()).text
    if (next === out) return { text: out, edits }
    // The part that changed, and the masks in it or next to it.
    let from = 0
    while (from < next.length && out[from] === next[from]) from += 1
    let to = 0
    while (to < next.length - from && to < out.length - from && out[out.length - 1 - to] === next[next.length - 1 - to]) to += 1
    const before = wide.size
    masks.forEach((mask, index) => {
      if (mask.end >= from && mask.start <= out.length - to) wide.add(index)
    })
    if (wide.size === before) return { text: out, edits }
    if (round >= MAX_ROUNDS) ranges.forEach((_range, index) => wide.add(index))
  }
}

/** `redactText` without the `added` ones of `secrets` (all found in `input`, as `passwords`): those are returned where they are afterwards, and so is `late`. */
function redactPrograms(
  input: string,
  passwords: PasswordValues,
  secrets: readonly SecretString[],
  hits: Set<string>,
  late: readonly RedactionRange[] = []
): { readonly text: string; readonly added: readonly RedactionRange[]; readonly carried: readonly RedactionRange[] } {
  let text = input
  let { words, strings } = passwords
  let programs = secrets.filter((secret) => !secret.added)
  let added: readonly RedactionRange[] = mergeRanges(secrets.filter((secret) => secret.added))
  let carried = late
  let masked = false
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const settled = redactPasswords(text, words, strings, [programs, added, carried], hits)
    const before = text
    const ranges = settled.carried[0]!
    text = maskRanges(settled.text, ranges)
    added = moveRanges(settled.carried[1]!, ranges.map(asEdit))
    carried = moveRanges(settled.carried[2]!, ranges.map(asEdit))
    if (text !== settled.text) {
      masked = true
      for (const secret of programs) hits.add(secret.name)
    } else if (text === before || (!masked && !holdsProgramSecret(text))) break
    const found = passwordValues(text)
    words = found.words
    strings = found.strings
    programs = secretStrings(text, allPasswords(found)).filter((secret) => !secret.added)
  }
  return { text, added, carried }
}

interface PasswordValues {
  readonly words: readonly RedactionRange[]
  readonly strings: readonly RedactionRange[]
}

const allPasswords = ({ words, strings }: PasswordValues): readonly RedactionRange[] => (strings.length === 0 ? words : mergeRanges([...words, ...strings]))

/** `passwordWords` and `passwordStrings` of a text. The first key is looked for once, for both: most texts have none. */
function passwordValues(input: string): PasswordValues {
  PASSWORD_HEAD_RE.lastIndex = 0
  const first = PASSWORD_HEAD_RE.exec(input)?.index
  if (first === undefined) return { words: [], strings: [] }
  const words = passwordWords(input, first)
  return { words, strings: passwordStrings(input, words, first) }
}

/** Whether another reading of a masked text could find something: `secretStrings` without the values of `password=`, so it says yes too often at most. */
const holdsProgramSecret = (text: string): boolean => secretStrings(text, []).some((secret) => !secret.added)

/**
 * All the patterns, and the values of `password=` (`words` and `strings`, found in `input`).
 * A mask can take half of a pair of quotes, or bring a `-p` closer to its command, so when a value of `passwordWords` was masked, or shows up only
 * now, the result is read again until nothing changes: what is stored may be masked once more and has to stay the same.
 * The strings of `passwordStrings` are only carried along and masked at the end (TODO 1547), so that every reading before that sees what it would see
 * without them, and nothing it masks is lost. After that the text is read once more from the start.
 * `carried` are lists of ranges that are not masked here: they are returned where they are afterwards.
 */
function redactPasswords(
  input: string,
  foundWords: readonly RedactionRange[],
  foundStrings: readonly RedactionRange[],
  foundCarried: readonly (readonly RedactionRange[])[],
  hits: Set<string>
): { readonly text: string; readonly carried: readonly (readonly RedactionRange[])[] } {
  let text = input
  let words = foundWords
  let strings = foundStrings
  let carried = foundCarried
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const settled = redactRounds(text, words, [strings, ...carried], hits)
    const before = text
    const masked = settled.carried[0]!
    carried = settled.carried.slice(1)
    text = maskRanges(settled.text, masked)
    if (masked.length > 0) {
      const edits = masked.map(asEdit)
      carried = carried.map((list) => moveRanges(list, edits))
    }
    if (text === before) break
    words = text === settled.text ? settled.words : passwordWords(text)
    strings = passwordStrings(text, words)
    if (text !== settled.text) hits.add('password')
    else if (strings.length === 0) break
  }
  return { text, carried }
}

/**
 * Reads `input` until nothing changes. `found` are its `passwordWords`, and those of the result are returned. `lists` are lists of
 * ranges that are not masked here: they are returned (`carried`) where they are afterwards.
 */
function redactRounds(
  input: string,
  found: readonly RedactionRange[],
  lists: readonly (readonly RedactionRange[])[],
  hits: Set<string>
): { readonly text: string; readonly words: readonly RedactionRange[]; readonly carried: readonly (readonly RedactionRange[])[] } {
  let text = input
  let carried = lists
  let words = found
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const result = redactOnce(text, words, carried)
    carried = result.carried
    for (const hit of result.hits) hits.add(hit)
    if (result.text === text) break
    text = result.text
    words = passwordWords(text)
    if (!result.extended && words.every((range) => text.slice(range.start, range.end) === MASK)) break
  }
  return { text, words, carried }
}

function maskRanges(text: string, ranges: readonly RedactionRange[]): string {
  let out = ''
  let cursor = 0
  for (const range of ranges) {
    out += text.slice(cursor, range.start) + MASK
    cursor = range.end
  }
  return out + text.slice(cursor)
}

/**
 * One reading. `found` are the ranges of `passwordWords`, found in the text as it came, and masked after all the patterns: those see the same text
 * as without them, so they only hide more. `lists` are moved along and not masked.
 */
function redactOnce(
  input: string,
  found: readonly RedactionRange[],
  lists: readonly (readonly RedactionRange[])[]
): RedactionResult & { readonly extended: boolean; readonly carried: readonly (readonly RedactionRange[])[] } {
  let text = input
  let words = found
  let carried = lists
  const follows = words.length > 0 || lists.some((list) => list.length > 0)
  let extended = false
  const hits: string[] = []
  for (const pattern of PATTERNS) {
    pattern.re.lastIndex = 0
    if (!pattern.re.test(text)) continue
    pattern.re.lastIndex = 0
    const before = text
    const edits: Edit[] = []
    text = text.replace(pattern.re, (...args) => {
      const groups = args.slice(0, -2).map((g) => (typeof g === 'string' ? g : ''))
      const whole = groups[0]!
      const replaced = pattern.replace(...groups)
      if (follows && replaced !== whole) {
        // The last one: the head may hold the mask of an earlier pattern.
        const part = hiddenPart(whole, replaced, replaced.lastIndexOf(MASK))
        const at = Number(args[args.length - 2])
        edits.push({ start: at + part.start, end: at + part.end, length: replaced.length - (whole.length - (part.end - part.start)) })
      }
      return replaced
    })
    if (edits.length > 0) {
      words = moveRanges(words, edits)
      carried = carried.map((list) => moveRanges(list, edits))
    }
    // TODO 752: when code shape (isCodeLikeValue) is hit, replace returns the original whole match
    // unchanged. It looks like a match but nothing was actually masked, so it is not counted as a hit.
    if (text !== before) hits.push(pattern.name)
  }
  if (words.length > 0) {
    const out = maskRanges(text, words)
    const edits = words.map(asEdit)
    carried = carried.map((list) => moveRanges(list, edits))
    extended = out !== text
    if (extended && !hits.includes('password')) hits.push('password')
    text = out
  }
  return { text, hits, extended, carried }
}

/** The range of a hit of `redactionRanges` (UTF-16 positions, `[start, end)`). */
export interface RedactionRange {
  readonly start: number
  readonly end: number
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g

/**
 * Returns the **ranges** that redaction masks inside `input` (wave 42 code-review bundle X). Overlaps are merged and sorted by position.
 * When the gateway hands part of the canonical copy (a page, a chunk) to the AI, applying `redactText` to only that part
 * misses a secret split at the boundary (`…DB_PA` | `SSWORD=hunter2secret`), which slips through. The caller computes this on a window with
 * context added before and after the returned range, and masks the hits that intersect the returned range (`redactSlice`).
 *
 * - Each pattern is applied to `input` **separately** (`redactText` applies them in order and searches on top of the previous replacement, but
 *   a replacement only shortens the value, so hits found separately cover the union of those).
 * - A range is the value part, excluding the head (`password=`) and tail (the `@` of `url-credentials`) that the replacement keeps.
 * - `private-key` is BEGIN to END as a whole. With `opts.openStart` / `opts.openEnd` (the canonical copy continues before / after
 *   the window), an unpaired END is masked from the window's start and an unpaired BEGIN to the window's end (the window cut the key in the middle).
 *
 * The behavior of `redactText` does not depend on this (the storage gate stays as before).
 */
export function redactionRanges(
  input: string,
  opts: { readonly openStart?: boolean; readonly openEnd?: boolean } = {}
): RedactionRange[] {
  const { ranges, secrets } = splitRanges(input, opts)
  return mergeRanges([...ranges, ...secrets])
}

/** `redactionRanges` with those of `secretStrings` apart, for a caller that has to mask them after everything else. */
function splitRanges(
  input: string,
  opts: { readonly openStart?: boolean; readonly openEnd?: boolean }
): { readonly ranges: readonly RedactionRange[]; readonly secrets: readonly SecretString[] } {
  const { words, strings } = passwordValues(input)
  const passwords = mergeRanges([...words, ...strings])
  const ranges: RedactionRange[] = [...passwords]
  for (const pattern of PATTERNS) {
    if (pattern.name === 'private-key') continue
    for (const m of input.matchAll(pattern.re)) {
      const whole = m[0]
      const groups = [...m].map((g) => (typeof g === 'string' ? g : ''))
      const replaced = pattern.replace(...groups)
      if (replaced === whole) continue
      const at = m.index ?? 0
      const part = hiddenPart(whole, replaced, replaced.indexOf(MASK))
      ranges.push({ start: at + part.start, end: at + part.end })
    }
  }
  // PEM private key: pair BEGIN and END in position order (the same pairing as `redactText`'s shortest match).
  const markers: { at: number; end: number; begin: boolean }[] = []
  for (const m of input.matchAll(PEM_BEGIN_RE)) markers.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, begin: true })
  for (const m of input.matchAll(PEM_END_RE)) markers.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, begin: false })
  markers.sort((a, b) => a.at - b.at)
  let open: number | null = null
  for (const marker of markers) {
    if (marker.begin) {
      open ??= marker.at
    } else if (open !== null) {
      ranges.push({ start: open, end: marker.end })
      open = null
    } else if (opts.openStart === true) {
      ranges.push({ start: 0, end: marker.end })
    }
  }
  if (open !== null && opts.openEnd === true) ranges.push({ start: open, end: input.length })
  return { ranges: mergeRanges(ranges), secrets: secretStrings(input, passwords) }
}

function mergeRanges(ranges: RedactionRange[]): RedactionRange[] {
  const sorted = ranges.filter((r) => r.end > r.start).sort((a, b) => a.start - b.start)
  const out: { start: number; end: number }[] = []
  for (const range of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else out.push({ start: range.start, end: range.end })
  }
  return out
}

/** The context of `redactSlice`. */
export interface RedactionContext {
  /** The canonical copy just before the returned body (hundreds of bytes to a few KiB). */
  readonly before: string
  /** The canonical copy just after the returned body. */
  readonly after: string
  /** The canonical copy also continues before `before` (= `before` does not reach the start of the canonical copy). */
  readonly moreBefore: boolean
  /** The canonical copy also continues after `after`. */
  readonly moreAfter: boolean
}

/**
 * Applies redaction to a part `text` of the canonical copy, using a window with context added before and after (wave 42 code-review bundle X).
 * Computes `redactionRanges` on the window (`before + text + after`) and replaces each hit that intersects `text` with a single `[redacted]`.
 * As a finish, `redactText` is also applied to `text` alone (insurance against hits the window missed).
 * The strings of `secretStrings` are carried along and masked after a first finish without them, as in `redactText`: one of them can take the next key
 * with it, and the value of that key would not be recognised any more.
 * The growth per mask is at most 9 bytes since the intersection is at least 1 character (<= `REDACTION_MAX_GROWTH`).
 */
export function redactSlice(text: string, context: RedactionContext): RedactionResult {
  const window = context.before + text + context.after
  const offset = context.before.length
  const { ranges, secrets } = splitRanges(window, {
    openStart: context.moreBefore,
    openEnd: context.moreAfter
  })
  let out = ''
  let cursor = 0
  let masked = false
  const edits: Edit[] = []
  for (const range of ranges) {
    const start = Math.max(range.start - offset, 0)
    const end = Math.min(range.end - offset, text.length)
    if (end <= start || end <= cursor) continue
    const from = Math.max(start, cursor)
    out += text.slice(cursor, from) + MASK
    edits.push(asEdit({ start: from, end }))
    cursor = end
    masked = true
  }
  out += text.slice(cursor)
  const hits = new Set<string>()
  const inside = secrets
    .map((secret) => ({ ...secret, start: Math.max(secret.start - offset, 0), end: Math.min(secret.end - offset, text.length) }))
    .filter((secret) => secret.end > secret.start)
  // The late ones may overlap each other.
  let late: readonly RedactionRange[] = moveRanges(mergeRanges(inside.filter((secret) => secret.late)), edits)
  if (inside.length > 0) masked = true
  if (inside.some((secret) => !secret.late)) {
    const moved = [false, true].flatMap((added) =>
      moveRanges(inside.filter((secret) => !secret.late && secret.added === added), edits).map((range) => ({ ...range, name: 'window', added, late: false }))
    )
    const settled = redactPrograms(out, passwordValues(out), moved, hits, late)
    const shown = maskAdded(settled.text, settled.added)
    out = shown.text
    late = moveRanges(settled.carried, shown.edits)
  }
  out = settle(out, late, hits)
  return { text: out, hits: masked ? ['window', ...hits] : [...hits] }
}

/** TODO 858: whether a key name is sensitive. Remove `_` `-`, lowercase it, and judge by the end (`max_tokens` / `tokenizer` do not match). */
const SENSITIVE_KEY_SUFFIXES = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'authorization',
  'credential',
  'credentials',
  'privatekey',
  'accesskey',
  'secretkey'
]
function isSensitiveKey(key: string): boolean {
  const k = key.replace(/[_\-\s]/g, '').toLowerCase()
  return SENSITIVE_KEY_SUFFIXES.some((s) => k === s || k.endsWith(s))
}

/** Applies redaction recursively to strings only, keeping the JSON structure. */
export function redactJson<T>(value: T): { value: T; hits: readonly string[] } {
  const hits = new Set<string>()
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const result = redactText(node)
      for (const hit of result.hits) hits.add(hit)
      return result.text
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(node)) {
        // TODO 858: if the key name is sensitive, mask the whole value (strings and numbers) regardless of its shape.
        if ((typeof child === 'string' && child !== '') || typeof child === 'number') {
          if (isSensitiveKey(key)) {
            hits.add('json-key')
            out[key] = MASK
            continue
          }
        }
        out[key] = walk(child)
      }
      return out
    }
    return node
  }
  return { value: walk(value) as T, hits: [...hits] }
}

/** One line: every run of whitespace becomes a space. */
export const foldLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * A tool argument as one line for a stored summary (TODO 1516 / 1530): masked together with its key and **not cut yet**. The caller cuts, because
 * from a cut line a secret that crossed the cut can no longer be recognised.
 * The line is folded first, as the store has always seen it: masking the raw lines first can swallow the word a later form
 * needs (`token=mysql`, a line break, `-p…`). The second pass is the one the store makes, taken before the cut: a mask can bring a form
 * within reach of its pattern (`mysql … -p…`), and it only ever hides more.
 */
export function redactLine(key: string, value: string): string {
  // Not a string when the key is `__proto__`: `redactJson` does not carry it over, and reading it back gives `Object.prototype`.
  const masked: unknown = redactJson({ [key]: foldLine(value) }).value[key]
  return typeof masked === 'string' ? redactText(masked).text : ''
}

/** How much of a text is masked beyond what is kept of it (TODO 844). A width that comfortably holds one PEM key (~3.3 KB). */
export const PRE_REDACT_CHARS = 64 * 1024

/** The longest front of one secret that a cut can leave unrecognised (TODO 1530). An RSA 16384 key in PEM is about 13 KB; the other forms are far shorter. */
const MAX_UNFINISHED_CHARS = 16 * 1024

/**
 * The masked beginning of a long text, at least `max` characters of it (the caller cuts there), reading `first` characters to begin with (TODO 1530).
 * Unless the whole text was read, the last stretch of what was masked is left out (it may end inside a secret).
 * A secret that crosses the end of what is read is not recognised, and when much before it is masked, its front moves up into what is kept. So
 * the reading is doubled until the masked text is longer than `max` by more than such a front, or the text ends (linear in total).
 */
export function redactHead(text: string, max: number, first: number): string {
  for (let size = Math.max(first, 1); size < text.length; size *= 2) {
    const masked = redactText(text.slice(0, size)).text
    // The end of what was read may hold the unrecognised front of a secret: it is not handed out, so a caller that folds, trims or does not cut never sees it.
    if (masked.length >= max + MAX_UNFINISHED_CHARS) return masked.slice(0, masked.length - MAX_UNFINISHED_CHARS)
  }
  return redactText(text).text
}

/**
 * For a text that is about to be cut at `max` and masked only later, by the store (TODO 1530): masks it first when the cut will really remove something.
 * A text that fits is returned as it is, so what the running conversation shows of it does not change.
 */
export function redactBeforeCut(text: string, max: number): string {
  return text.length <= max ? text : redactHead(text, max, max + PRE_REDACT_CHARS)
}

/** The list of redaction pattern names (for the settings screen's description and for tests). */
export const REDACTION_PATTERN_NAMES: readonly string[] = PATTERNS.map((p) => p.name)
