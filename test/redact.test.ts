/**
 * Secret redaction (ARCHITECTURE.md 4.3.1 / constraint 10).
 *
 * Premise: **some things are missed.** It only has meaning in combination with whole-DB encryption (chapter 8).
 * What is checked here is both that "common shapes get masked" and that "false positives do not make the conversation unreadable".
 */
import { describe, expect, it } from 'vitest'
import {
  PRE_REDACT_CHARS,
  REDACTION_MAX_GROWTH,
  REDACTION_PATTERN_NAMES,
  redactBeforeCut,
  redactHead,
  redactJson,
  redactLine,
  redactSlice,
  redactText,
  redactionRanges
} from '../src/common/redact.js'
import { sanitizeLogLine } from '../src/common/problem-report.js'

describe('redactText: known patterns', () => {
  const cases: [string, string, string][] = [
    ['Authorization header', 'curl -H "Authorization: Bearer sk-abc123DEF456ghi789"', 'sk-abc123DEF456ghi789'],
    ['bare Bearer', 'token is Bearer abcdefghij0123456789', 'abcdefghij0123456789'],
    ['AWS access key ID', 'key AKIAIOSFODNN7EXAMPLE here', 'AKIAIOSFODNN7EXAMPLE'],
    ['AWS secret', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG', 'wJalrXUtnFEMI/K7MDENG'],
    ['password=', 'psql "password=hunter2secret"', 'hunter2secret'],
    ['api_key=', 'api_key=abcd1234efgh5678', 'abcd1234efgh5678'],
    ['token=', 'token=abcdef0123456789xyz', 'abcdef0123456789xyz'],
    ['GitHub token', 'ghp_0123456789abcdefghijABCDEFGHIJ', 'ghp_0123456789abcdefghijABCDEFGHIJ'],
    ['Slack token', 'xoxb-1234567890-abcdefg', 'xoxb-1234567890-abcdefg'],
    ['Google API key', 'AIzaSyA0123456789abcdefghijklmnopqrstuv', 'AIzaSyA0123456789abcdefghijklmnopqrstuv'],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N', 'eyJhbGciOiJIUzI1NiJ9'],
    ['mysql -p', 'mysql -u root -phunter2 mydb', 'hunter2'],
    // TODO 761 (fix of 752, 2026-10-12): a single `.` after an identifier was taken as a code shape, so real dot-separated tokens passed through unmasked.
    ['Google OAuth access token', 'access_token=ya29.a0AfH6SMBxFAKEFAKEFAKE', 'ya29.a0AfH6SMBxFAKEFAKEFAKE'],
    ['Discord token', 'token=MTk4NjIyMzQ1Njc4OTAxMjM0.Cl2FMQ.ZnCjm1XVfakefakefake', 'ZnCjm1XVfakefakefake'],
    ['password= (a real value with a dot)', 'password=hunter2.prod', 'hunter2.prod']
  ]

  for (const [name, input, secret] of cases) {
    it(`redacts ${name}`, () => {
      const result = redactText(input)
      expect(result.text).not.toContain(secret)
      expect(result.text).toContain('[redacted]')
      expect(result.hits.length).toBeGreaterThan(0)
    })
  }

  it('a PEM private key is dropped along with its body', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF0qN',
      '-----END RSA PRIVATE KEY-----'
    ].join('\n')
    const result = redactText(`the key:\n${pem}\nend`)
    expect(result.text).not.toContain('MIIEowIBAAKCAQEA')
    expect(result.text).toContain('the key:')
    expect(result.text).toContain('end')
  })

  it('keeps the context (the conversation stays readable)', () => {
    const result = redactText('curl -H "Authorization: Bearer sk-abc123DEF456ghi789" https://a.test')
    expect(result.text).toContain('curl')
    expect(result.text).toContain('https://a.test')
    expect(result.text).toContain('Authorization')
  })
})

describe('redactText: no false positives', () => {
  const safe = [
    'git log -p HEAD~3',
    'git log --pretty=oneline',
    'この機能の設計は ARCHITECTURE.md 4.2 に書いてある',
    'password の入力欄を追加する',
    'ls -la /Users/tester/work',
    // TODO 752 (a)+(b), 2026-10-12: code shapes are not masked (type names, values where an identifier is followed by ( . [, and environment variable references).
    'interface User { password: string; token: string }',
    'def login(password: str) -> bool:',
    'const pwd = process.cwd()',
    'password: z.string().min(8),',
    'secret: process.env.SECRET_VALUE'
  ]
  const safeExact: [string, string][] = [
    // TODO 761 (fix of 752 (b), 2026-10-12): a matched pair of brackets is part of the value, and an unpaired closing bracket ends the value. The former is masked whole; the latter stays outside the mask.
    ['password=Pa(ss)w0rd!', 'password=[redacted]'],
    ['mysql -pS3cr[et]99', 'mysql -p[redacted]']
  ]
  for (const text of safe) {
    it(`leaves as it is: ${text}`, () => {
      expect(redactText(text).text).toBe(text)
      expect(redactText(text).hits).toEqual([])
    })
  }
  for (const [input, expected] of safeExact) {
    it(`a paired bracket is redacted along with its value, and an unpaired bracket stays outside: ${input}`, () => {
      expect(redactText(input).text).toBe(expected)
    })
  }
})

describe('redactJson', () => {
  it('redacts only strings while keeping the structure', () => {
    const input = {
      command: 'curl -H "Authorization: Bearer sk-abc123DEF456ghi789"',
      timeout: 1000,
      nested: { flag: true, list: ['api_key=abcd1234efgh5678', 'ok'] },
      nothing: null
    }
    const { value, hits } = redactJson(input)
    expect(value.timeout).toBe(1000)
    expect(value.nested.flag).toBe(true)
    expect(value.nothing).toBeNull()
    expect(value.nested.list[1]).toBe('ok')
    expect(JSON.stringify(value)).not.toContain('sk-abc123DEF456ghi789')
    expect(JSON.stringify(value)).not.toContain('abcd1234efgh5678')
    expect(hits.length).toBeGreaterThan(0)
  })

  it('unchanged when nothing matches', () => {
    const input = { a: 'hello', b: [1, 2, 3] }
    const { value, hits } = redactJson(input)
    expect(value).toEqual(input)
    expect(hits).toEqual([])
  })
})

describe('TODO 858: environment variable shapes, JSON, URL credentials, key names', () => {
  const hidden: Array<[string, string]> = [
    ['DB_PASSWORD=hunter2secret', 'hunter2secret'],
    ['GITHUB_TOKEN=abcdef0123456789xyz', 'abcdef0123456789xyz'],
    ['export ANTHROPIC_API_KEY=abcd1234efgh5678ijkl', 'abcd1234efgh5678ijkl'],
    ['STRIPE_SECRET=abcd1234efgh5678', 'abcd1234efgh5678'],
    ['{"api_key":"abcd1234efgh5678"}', 'abcd1234efgh5678'],
    ['"password": "hunter2secret"', 'hunter2secret'],
    ['DATABASE_URL=postgres://user:hunter2secret@db:5432/x', 'hunter2secret'],
    ['mongodb+srv://admin:hunter2secret@cluster0.x.net', 'hunter2secret'],
    ['https://x.blob.core.windows.net/a?sv=1&sig=abcdEFGH1234%2Bxyz', 'abcdEFGH1234'],
    ['SECRET_KEY=abcd1234efgh5678', 'abcd1234efgh5678']
  ]
  for (const [input, secret] of hidden) {
    it(`redacts: ${input}`, () => {
      const out = redactText(input)
      expect(out.text).not.toContain(secret)
      expect(out.hits.length).toBeGreaterThan(0)
    })
  }

  const kept = [
    'MAX_TOKENS=4096',
    'PASSWORD_MIN_LENGTH=12',
    'tokenizer=kuromoji',
    'TOKEN_SPLIT = /\\s+/',
    'password: string',
    'const t = process.env.GITHUB_TOKEN',
    'DATABASE_URL=postgres://user:${DB_PASS}@db:5432/x',
    'http://localhost:3000/path'
  ]
  for (const input of kept) {
    it(`does not redact: ${input}`, () => {
      expect(redactText(input).text).toBe(input)
    })
  }

  it('redactJson redacts the value regardless of shape when the parent key is sensitive', () => {
    const { value, hits } = redactJson({
      password: 'hunter2secret',
      api_key: 'abcd1234efgh5678',
      env: { GITHUB_TOKEN: 'abcdef0123456789xyz', max_tokens: 4096, tokenizer: 'kuromoji' },
      accessToken: 'x',
      password_min_length: 12
    })
    const s = JSON.stringify(value)
    expect(s).not.toMatch(/hunter2secret|abcd1234efgh5678|abcdef0123456789xyz/)
    expect(value.accessToken).toBe('[redacted]')
    expect(value.env.max_tokens).toBe(4096)
    expect(value.env.tokenizer).toBe('kuromoji')
    expect(value.password_min_length).toBe(12)
    expect(hits).toContain('json-key')
  })
})

describe('redactSlice: matching by window (wave 42 code-review bundle X)', () => {
  const none = { before: '', after: '', moreBefore: false, moreAfter: false }

  it('even if a key name is split at the boundary, the value is redacted using the context window', () => {
    const doc = 'config\nDB_PASSWORD=hunter2secret\nnext line\n'
    const cut = doc.indexOf('SSWORD')
    const slice = doc.slice(cut)
    // Not matched by the body alone (this is the hole before the fix)
    expect(redactText(slice).text).toContain('hunter2secret')
    const result = redactSlice(slice, { ...none, before: doc.slice(0, cut) })
    expect(result.text).not.toContain('hunter2')
    expect(result.text).toBe('SSWORD=[redacted]\nnext line\n')
  })

  it('a page that starts or ends in the middle of a value also redacts only the intersecting part', () => {
    const doc = 'a\napi_key=abcdefgh12345678\nb\n'
    const mid = doc.indexOf('12345678')
    const head = redactSlice(doc.slice(0, mid), { ...none, after: doc.slice(mid) })
    expect(head.text).toBe('a\napi_key=[redacted]')
    const tail = redactSlice(doc.slice(mid), { ...none, before: doc.slice(0, mid) })
    expect(tail.text).toBe('[redacted]\nb\n')
  })

  it('when a PEM private key continues beyond the window, redacts from the unpaired BEGIN / END to the window edge', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n'.repeat(4)
    const begin = 'x\n-----BEGIN RSA PRIVATE KEY-----\n'
    const end = '-----END RSA PRIVATE KEY-----\ny\n'
    // Only BEGIN is in the window, and the canonical copy continues after it
    expect(redactSlice(begin + body.slice(0, 40), { ...none, moreAfter: true }).text).toBe('x\n[redacted]')
    // Only END is in the window, and the canonical copy continues before it
    expect(redactSlice(body.slice(40) + end, { ...none, moreBefore: true }).text).toBe('[redacted]\ny\n')
    // In a window that reaches both ends of the canonical copy, an unpaired marker is not masked (same as redactText)
    expect(redactSlice('-----BEGIN RSA PRIVATE KEY----- only a header', none).text).toContain('BEGIN')
  })

  it('the growth of one redaction mark is at most REDACTION_MAX_GROWTH', () => {
    const doc = 'password=x\n'
    const result = redactSlice(doc.slice(9), { ...none, before: doc.slice(0, 9) })
    expect(result.text).toBe('[redacted]\n')
    expect(Buffer.byteLength(result.text) - Buffer.byteLength(doc.slice(9))).toBeLessThanOrEqual(
      REDACTION_MAX_GROWTH
    )
  })

  it('redactionRanges covers the range of values that redactText redacts', () => {
    const doc = 'token: ghp_A1b2C3d4E5A1b2C3d4E5A1b2C3d4E5 and postgres://u:pw1234@h/db'
    const masked = redactionRanges(doc).map((r) => doc.slice(r.start, r.end))
    expect(masked.join(' ')).toContain('ghp_A1b2C3d4E5')
    expect(masked).toContain('pw1234')
  })
})

describe('TODO 1516: long inputs stay linear', () => {
  // 400,000 characters. Quadratic patterns took about 1 s for 60,000 (so about 40 s here); linear ones take milliseconds. The limit is loose for a loaded machine.
  const SIZE = 400_000
  const LIMIT_MS = 5_000
  const UNITS = [
    'a-', 'a.', 'a+', 'A', 'eyJ', 'eyJ-', 'eyJaaaaaaaa.', 'eyJ-aaaaaaa.aaaaaaaa.', 'a://', 'a://b:', 'a-://b', '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', '-----END PRIVATE KEY-----',
    'password=', 'password=(', 'password ', 'mysql ', 'mysql -p(', 'mysql \\\n', 'mysql \\\n ', 'mysql \\\r\n  -p', 'mysql \\\n -p(', `mysql \\\n${' '.repeat(5000)}`, 'mysql\\', '\\\n', '\\\n ', ' ',
    '\nmysql \\\n', '| mysql \\\n', 'sudo ', 'sudo mysql ', 'sudo -u mysql ', 'A=b mysql ', 'a/mysql ', '/mysql', 'docker exec a mysql ', 'docker mysql ', 'exec -- mysql ', 'ssh -p mysql ', 'sh -c "mysql ', '\n + $ mysql ',
    'docker run -e mysql ', 'docker run --a mysql ', 'xargs -n mysql ', '\n> - run: # mysql ', '\nRUN --a mysql ',
    '\nmysql "', "\nmysql '", '\nmysql " \\" \\" ', `;mysql ${'" '.repeat(81)}`, `;mysql "${"'".repeat(399)}`, `;mysql '${'"\\'.repeat(200)}`, `\\\n${' '.repeat(3000)}mysql `, 'token=', 'token ', 'api_key=a(', 'authorization: ', 'bearer ', 'sk--', 'xoxb-', '?sig=', 'process.env.'
  ]
  // TODO 1531
  const UNITS_1531 = [
    'mysqladmin ', 'mysqladmin -p', 'mysqladmin -p1:1 ', 'mysqladmin \\\n -p', '\nmysqladmin \\\n',
    "curl '\\''", "'\\''curl ", "curl {'\\''", `"curl " '${'x'.repeat(600)}' '${'x'.repeat(600)}' `, "curl '\\'' -u a:",
    'PGPASSWORD', 'PGPASSWORD=', 'PGPASSWORD="', 'PGPASSWORD="\\', 'PGPASSWORD=\\"', "PGPASSWORD='a'\\''", 'PGPASSWORD=(', 'PGPASSWORD: a', 'PGPASSWORD: ', `PGPASSWORD: ${'a'.repeat(390)} `, 'PGPASSWORD=a[',
    'curl ', 'curl "\\', 'curl \\\n', 'curl "', "curl '", 'curl "\\', "curl '\"", 'curl -u ', 'curl -u a', 'curl -u a:', 'curl -u "a:', 'curl -u"', ' -u', ' -u a:$b', 'curl\\', '-curl ', `curl ${'"\\'.repeat(300)}`, `curl ${' -u a'.repeat(300)}`,
    '--password', '--password ', '--password\\ ', ' --password\\', 'curl\\curl ', '--password \\\n', '--password "', "--password 'a'\\''", '--password (', '--password "\\', 'psql -a b --password ', 'psql ', ' -a', 'psql -a --password '
  ]
  // TODO 1544
  const UNITS_1544 = [
    'password="', "password='", 'password="a b" ', "password='a", 'password="a ', 'password=\\"', 'password="\\', '\\"password\\":\\"', '\\', '\\\\', '"', "'", "'a'", '"a"b', 'password=$`', 'password=$(a)`', '"password": ")$(', '(password=\\"',
    'password: string$(', 'password="$(', 'password=\\"mysql ', 'password="password="', 'password="a",', 'password="a"<', 'password="a b"c`', 'password=a\\ '
  ]
  // TODO 1547
  const UNITS_1547 = [
    'password=b"', 'password=b"a b" ', 'password=b"a b"', 'password=f">', 'password=b\\"', 'password=b"\\', 'password=b""', "it's password=f\">a ", "password=$'", "password=$'\\'", "password=b'\\' ",
    "password='it\\'s a' ", "password='\\'", "password='a\\' ", "password='a\\' b ", "password='a\\\\'b", "password='\\'a'b", "b'\\'", "\\'", "\\\\'a"
  ]
  const HEADS: [string, string[]][] = [
    ...['', 'https://u:', '-----BEGIN PRIVATE KEY-----', 'mysql \\\n'].map((head): [string, string[]] => [head, UNITS]),
    ...['', 'curl ', 'PGPASSWORD="', '--password "'].map((head): [string, string[]] => [head, UNITS_1531]),
    ...['', 'password="', "password='", 'password=\\"'].map((head): [string, string[]] => [head, UNITS_1544]),
    ...['', "password='", 'password=b"'].map((head): [string, string[]] => [head, UNITS_1547])
  ]
  for (const [head, units] of HEADS) {
    it(`after ${JSON.stringify(head)} (${units === UNITS ? 'older forms' : units === UNITS_1531 ? 'TODO 1531' : units === UNITS_1544 ? 'TODO 1544' : 'TODO 1547'})`, async () => {
      for (const unit of units) {
        const text = head + unit.repeat(Math.ceil(SIZE / unit.length))
        const start = performance.now()
        redactText(text)
        expect(performance.now() - start, unit).toBeLessThan(LIMIT_MS)
        // The worker has to answer the runner in between: a minute without a turn of the event loop is an error of the whole run.
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }, 120_000)
  }

  it('what is masked is as before', () => {
    const jwt = 'eyJhbGciOiJI.eyJzdWIiOiIx.dozjgNryP4J3'
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'
    const cases: [string, string][] = [
      ['x-http://u:p4ss@h', 'x-http://u:[redacted]@h'],
      ['mongodb+srv://admin:p4ss@h, 2.a://u:p4ss@h', 'mongodb+srv://admin:[redacted]@h, 2.a://u:[redacted]@h'],
      ['a://b:c@d://e:f@', 'a://b:[redacted]@d://e:[redacted]@'],
      ['1http://u:p4ss@h ://u:p4ss@h', '1http://u:p4ss@h ://u:p4ss@h'],
      [`a-${jwt}-- ${jwt}`, 'a-[redacted]-- [redacted]'],
      [`eyJaaaaaaaa.${jwt}`, '[redacted].dozjgNryP4J3'],
      [`eyJaaaaaaaa.b ${jwt}`, 'eyJaaaaaaaa.b [redacted]'],
      [`${pem} x ${pem} -----BEGIN PRIVATE KEY-----\nabc`, '-----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY----- x -----BEGIN PRIVATE KEY----- [redacted] -----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----\nabc']
    ]
    for (const [input, expected] of cases) expect(redactText(input).text).toBe(expected)
    // Matching without masking anything is not a hit.
    expect(redactText('eyJaaaaaaaa -----BEGIN PRIVATE KEY-----').hits).toEqual([])
  })
})

/** What the ranges mask, written like `redactText` writes it. */
const byRanges = (input: string): string => {
  let out = ''
  let at = 0
  for (const range of redactionRanges(input)) {
    out += `${input.slice(at, range.start)}[redacted]`
    at = range.end
  }
  return out + input.slice(at)
}

describe('TODO 1530: -p after a line continuation', () => {
  const hidden: [string, string][] = [
    ['mysql \\\n  -phunter2 db', 'mysql \\\n  -p[redacted] db'],
    ['mysql \\\r\n\t-phunter2 db', 'mysql \\\r\n\t-p[redacted] db'],
    ['mysqldump\\\n -phunter2', 'mysqldump\\\n -p[redacted]'],
    ['mysql -p \\\n -phunter2', 'mysql -p \\\n -p[redacted]'],
    // The indentation does not use up the reach: the folded line of the same command is masked too.
    [`mariadb${' \\\n                -h host'.repeat(6)} \\\n                -phunter2 db`, `mariadb${' \\\n                -h host'.repeat(6)} \\\n                -p[redacted] db`]
  ]
  for (const [input, expected] of hidden) {
    it(`redacts: ${JSON.stringify(input.slice(0, 40))}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(byRanges(input)).toBe(expected)
    })
  }

  const kept = [
    'mysql -u root\n  git log -pfoo',
    'mysql\n  -pfoo',
    'mysql -u root \\\n  db\ngit log -pfoo',
    'mysql \\\\\n  -pfoo',
    'mysql \\\n  \n  -pfoo',
    'mysql \\\n  --port 3306 --protocol=tcp',
    'mkdir mysql \\\n  -p dir',
    'git log \\\n  -pfoo'
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(input)
      expect(byRanges(input)).toBe(input)
    })
  }

  // What runs `mysql` as the command (review): the reach over a continuation is for these only.
  const commands = [
    'sudo mysql -u root \\\n -p', 'sudo -u postgres -E mysql \\\n -p', 'cat x | mysql \\\n -p', 'cd a && \\\n  mysql \\\n -p', 'a; mysql \\\n -p', 'a || mysql \\\n -p',
    'x=$(mysql \\\n -p', 'x=`mysql \\\n -p', 'env A=b mysql \\\n -p', 'LANG=C mysql \\\n -p', 'time mysql \\\n -p', 'exec mysql \\\n -p', 'timeout 30 mysqldump \\\n -p',
    '+mysql \\\n+  -p', '-  mysql \\\n-  -p', '$ mysql \\\n -p', '/usr/local/bin/mysql \\\n -p', 'echo hi\nmysql \\\n -p', 'ls /var/lib/mysql && mysql \\\n -p', 'mysql -e "a" 2>&1 \\\n -p',
    'docker exec db mysql \\\n -p', 'docker exec -it --user root db \\\n mysql \\\n -p', 'docker compose -f x.yml exec -T db mysql \\\n -p', 'docker exec mysql mysql \\\n -p',
    'kubectl exec -it pod -c c \\\n  -- mysql \\\n -p', 'ssh -p 22 me@host mysql \\\n -p', 'ssh host "mysql \\\n -p', "docker exec db sh -c 'mysql \\\n -p",
    // Words that only start another command, marks before a command, a new container (security review).
    'cat l | xargs -0 -n 1 -I {} mysql \\\n -p', 'nice -n 5 mysqldump \\\n -p', 'sudo ionice -c3 nice mysqldump \\\n -p', 'watch -n 5 mysql \\\n -p', 'stdbuf -oL mysql \\\n -p',
    'RUN mysql \\\n -p', 'RUN --mount=type=cache mysql \\\n -p', '      - run: mysql \\\n -p', 'command: "mysql \\\n -p', '  - mysql \\\n -p', '# mysql \\\n -p', '> mysql \\\n>  -p', '> $ mysql \\\n -p',
    'docker run --rm mysql:8 mysql \\\n -p', 'docker run --rm -it mysql mysql \\\n -p', 'docker run -it --network n -e A=b --name db \\\n mysql:8 \\\n mysqldump \\\n -p', 'docker compose run --rm -T db mysql \\\n -p',
    'kubectl run c --rm -it --image=mysql:8 -- mysql \\\n -p',
    // A separator inside a string is not one.
    'mysql -e "a; b" \\\n -p', "mysql -e 'a | b && c' \\\n -p", 'mysql -e "a \\"x\\"; it\'s" \\\n -p', "mysql don't \\\n -p"
  ]
  for (const head of commands) {
    it(`redacts: ${JSON.stringify(head)}`, () => {
      expect(redactText(`${head}hunter2 db`).text).toBe(`${head}[redacted] db`)
      expect(byRanges(`${head}hunter2 db`)).toBe(`${head}[redacted] db`)
    })
  }

  const others = [
    'docker run -d --name mysql \\\n  -p3306:3306 \\\n  mysql:8',
    '+docker run -d --name mysql \\\n+  -p3306:3306 \\\n+  mysql:8',
    'find /var/lib/mysql \\\n  -name "*.ibd" \\\n  -print',
    'find /var/lib/mysql \\\n  -prune',
    'gcc -I/usr/include/mysql \\\n  -pthread a.c',
    'brew install mysql \\\n  postgresql && \\\n  cp -pr a b',
    'brew install \\\n  mysql \\\n  -pfoo',
    'mysqldump db \\\n  | git log -p1',
    'mysql db \\\n  && cp -pr a b',
    'mysql db \\\n  || cp -pr a b',
    'mysql db \\\n  ; cp -pr a b',
    'docker exec mysql \\\n  psql -p5432',
    'sudo -u mysql \\\n  psql -p5432',
    'mkdir mysql \\\n  -parents',
    'mysql \\\n  -p3306:3306',
    'docker run -d mysql \\\n  --name x \\\n  -pfoo',
    'docker run -d --name db mysql \\\n  -pfoo',
    'docker run -d --name db bitnami/mysql \\\n  -pfoo',
    'docker run -dp 80:80 -e MYSQL_X=1 mysql \\\n  -pfoo',
    'docker run --network mysql \\\n  -pfoo img',
    'docker run --unknown mysql \\\n  -pfoo',
    'docker run -d mysql:8 \\\n  -p3306:3306',
    'docker compose run --rm mysql \\\n  -pfoo',
    'kubectl run mysql --image=mysql \\\n  -pfoo',
    'xargs grep mysql \\\n  -print',
    'xargs -I mysql \\\n  -pfoo',
    'RUN apt install mysql \\\n  -pfoo',
    '- name: mysql \\\n  -pfoo',
    '> brew install mysql \\\n>  -pfoo',
    'mysql -e "a; b" \\\n  | git log -p1',
    'mysql "a \\\n  ; git log -p1',
    'ssh host "mysql -e x" \\\n  && cp "a" -pr b'
  ]
  for (const input of others) {
    it(`does not redact the option of another command: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(input)
      expect(byRanges(input)).toBe(input)
    })
  }

  it('only adds: whatever is masked without the new pattern is still masked (random)', () => {
    // After the older patterns, so they see the text they saw before it existed. The ones of TODO 1531 come after it for the same reason.
    expect(REDACTION_PATTERN_NAMES.slice(-5)).toEqual(['cli-password-flag-continued', 'cli-password-flag-admin', 'pg-password', 'curl-user', 'cli-password-option'])
    let seed = 1530
    const int = (max: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return (seed >>> 8) % max
    }
    const PIECES = [
      'secret: ', 'token=', 'password=', 'x-secret= ', 'authorization: ', 'bearer ', 'mysql ', 'mysql', '\nmysql \\\n', '| mysql ', ' \\\n', '\\\r\n', ' -p', ' -p', '\n -p', 'postgres://u:', '@h ',
      '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', 'eyJ', '.', '\n', ' ', '\t', '"', "'", '(', ')', '[', ']', ';', ',', 'git log'
    ]
    let before = 0
    let added = 0
    for (let i = 0; i < 20_000; i += 1) {
      const values: string[] = []
      let command = ''
      for (let n = 2 + int(9); n > 0; n -= 1) {
        command += PIECES[int(PIECES.length)]!
        if (int(2) === 0) {
          values.push(`V${i}q${n}Zz0123456789`.slice(0, 16))
          command += values.at(-1)!
        }
      }
      const now = redactText(command).text
      // The same text with every continuation escaped (`\\\\` + newline): only the new pattern reads the two differently.
      const without = redactText(command.replace(/\\(?=\r?\n)/g, '\\\\')).text
      for (const value of values) {
        if (!without.includes(value)) {
          before += 1
          if (now.includes(value)) throw new Error(JSON.stringify([command, without, now]))
        } else if (!now.includes(value)) added += 1
      }
    }
    expect(before).toBeGreaterThan(5_000)
    expect(added).toBeGreaterThan(50)
  })
})

describe('TODO 1531: PGPASSWORD, curl -u and --password with a space', () => {
  const hidden: [string, string][] = [
    ['PGPASSWORD=SEC psql -h db', 'PGPASSWORD=[redacted] psql -h db'],
    ['export PGPASSWORD=SEC', 'export PGPASSWORD=[redacted]'],
    ['env PGPASSWORD=SEC psql', 'env PGPASSWORD=[redacted] psql'],
    ["PGPASSWORD='a b' psql", "PGPASSWORD='[redacted]' psql"],
    ['PGPASSWORD="a \\"b" psql', 'PGPASSWORD="[redacted]" psql'],
    ["PGPASSWORD='it'\\''s me' psql", "PGPASSWORD='[redacted]' psql"],
    ['PGPASSWORD="a b', 'PGPASSWORD="[redacted] b'],
    ['PGPASSWORD=Pa(ss)w0rd! psql', 'PGPASSWORD=[redacted] psql'],
    ['x=$(PGPASSWORD=SEC psql)', 'x=$(PGPASSWORD=[redacted] psql)'],
    ['docker run -e "PGPASSWORD=SEC" -e "A=b" img', 'docker run -e "PGPASSWORD=[redacted]" -e "A=b" img'],
    ['["PGPASSWORD=SEC", "A=b"]', '["PGPASSWORD=[redacted]", "A=b"]'],
    ['bash -c "PGPASSWORD=\\"a b\\" psql"', 'bash -c "PGPASSWORD=\\"[redacted]\\" psql"'],
    ['cd a &&\\\n  PGPASSWORD=SEC \\\n  psql', 'cd a &&\\\n  PGPASSWORD=[redacted] \\\n  psql'],
    ['  PGPASSWORD: SEC\n  A: b', '  PGPASSWORD: [redacted]\n  A: b'],
    ['environment: PGPASSWORD: SEC A: b', 'environment: PGPASSWORD: [redacted] A: b'],
    ['{"PGPASSWORD": "a b", "x": 1}', '{"PGPASSWORD": "[redacted]", "x": 1}'],
    ["env = { PGPASSWORD: 'SEC' }", "env = { PGPASSWORD: '[redacted]' }"],
    ['PGPASSWORD = "SEC"', 'PGPASSWORD = "[redacted]"'],
    // Single quotes and a default: the text is the value itself.
    ["PGPASSWORD='$ecret' psql", "PGPASSWORD='[redacted]' psql"],
    ['PGPASSWORD=${PGPASSWORD:-SEC} psql', 'PGPASSWORD=[redacted] psql'],
    ['PGPASSWORD=pa$word psql', 'PGPASSWORD=[redacted] psql'],

    ['curl -u user:SEC https://a.test', 'curl -u user:[redacted] https://a.test'],
    ['curl -uuser:SEC https://a.test', 'curl -uuser:[redacted] https://a.test'],
    ['curl -sSu user:SEC https://a.test', 'curl -sSu user:[redacted] https://a.test'],
    ['curl --user user:SEC https://a.test', 'curl --user user:[redacted] https://a.test'],
    ['\\curl -u user:SEC', '\\curl -u user:[redacted]'],
    ['curl --user=user:SEC', 'curl --user=user:[redacted]'],
    ['curl -u "me@a.test:S E:C" https://a.test', 'curl -u "me@a.test:[redacted]" https://a.test'],
    ["curl -u 'user:S E' https://a.test", "curl -u 'user:[redacted]' https://a.test"],
    ['curl -u "user:SEC', 'curl -u "user:[redacted]'],
    ['curl -u :SEC https://a.test', 'curl -u :[redacted] https://a.test'],
    ['curl -u "$USER:SEC" https://a.test', 'curl -u "$USER:[redacted]" https://a.test'],
    ['/usr/bin/curl -s "https://a.test/?a=1&b=2" -H "A: b; c" -u user:SEC', '/usr/bin/curl -s "https://a.test/?a=1&b=2" -H "A: b; c" -u user:[redacted]'],
    ['curl https://a.test/?a=1&b=2 -u user:SEC', 'curl https://a.test/?a=1&b=2 -u user:[redacted]'],
    ["curl -d '{\n  \"a\": 1\n}' -u user:SEC", "curl -d '{\n  \"a\": 1\n}' -u user:[redacted]"],
    ['curl -s \\\n  -u user:SEC \\\n  https://a.test', 'curl -s \\\n  -u user:[redacted] \\\n  https://a.test'],
    ['curl \\\r\n  --user \\\r\n  user:SEC', 'curl \\\r\n  --user \\\r\n  user:[redacted]'],
    ['curl -u a:SEC x; curl -u b:SEC y', 'curl -u a:[redacted] x; curl -u b:[redacted] y'],
    [`curl ${'-H "X-Long: value" '.repeat(40)}-u user:SEC`, `curl ${'-H "X-Long: value" '.repeat(40)}-u user:[redacted]`],

    ['login --password SEC --host x', 'login --password [redacted] --host x'],
    ['login --password "S E C" --host x', 'login --password "[redacted]" --host x'],
    ["login --password 'S E C'", "login --password '[redacted]'"],
    ['login --password "S E C', 'login --password "[redacted] E C'],
    ['login --password \\\n  SEC \\\n  --host x', 'login --password \\\n  [redacted] \\\n  --host x'],
    ['login --password \\ SEC \\ --host x', 'login --password \\ [redacted] \\ --host x'],
    ['login --password "-SEC"', 'login --password "[redacted]"'],
    ['login --password SEC; ls', 'login --password [redacted]; ls'],
    // Not a value for this client, but typed by mistake it is the password.
    ['mysql -u root --password SEC db', 'mysql -u root --password [redacted] db'],
    // Another command after a folded line break.
    ['psql --version az login --password SEC', 'psql --version az login --password [redacted]']
  ]
  for (const [input, expected] of hidden) {
    it(`redacts: ${JSON.stringify(input.slice(0, 80))}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(byRanges(input)).toBe(expected)
      // What is stored may be masked again.
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    'PGPASSWORD=$PGPASSWORD psql', 'PGPASSWORD="$DB_PASS" psql', 'PGPASSWORD=${DB_PASS} psql', 'PGPASSWORD=$(cat /run/secret) psql', 'PGPASSWORD="$(jq -r ".pw" a.json)" psql', 'PGPASSWORD=`cat f` psql',
    'PGPASSWORD= psql', 'PGPASSWORD="" psql "x y"', 'PGPASSWORD=<password> psql', 'PGPASSWORD=... psql', 'PGPASSFILE=/a/b psql', 'PGPASSWORD_FILE=/a/b', 'unset PGPASSWORD; psql', '[ "$PGPASSWORD" = "x" ]',
    'PGPASSWORD= \u3092\u8a2d\u5b9a\u3059\u308b', 'PGPASSWORD=\u5024 \u306e\u5f62', 'PGPASSWORD: \u63a5\u7d9a\u7528', 'PGPASSWORD: the variable psql reads', 'interface Env { PGPASSWORD: string }', 'PGPASSWORD: process.env.PGPASSWORD,',
    "const c = 'PGPASSWORD=' + pw + ' psql'", 'docker run -e "PGPASSWORD=" -e "A=b"', '["PGPASSWORD=", "A=b"]', 'docker run -e PGPASSWORD img',

    'curl -u user https://a.test', 'curl -u "$USER:$PASS" https://a.test', 'curl -u ${U}:${P} https://a.test', 'curl -u user:$(pass show a) https://a.test', 'curl -u "user:$(pass show a)" https://a.test', 'curl -u user: https://a.test',
    'curl -u <user:password> https://a.test', 'curl --user-agent a:b https://a.test', 'curl http://host:8080 -v', 'curl -u http://host:8080', 'curl -s https://a.test | sort -u file:name', 'curl a && rsync -u a:b c', 'curl a & rsync -u a:b c',
    'curl a; rsync -u a:b c', 'curl a\nrsync -u a:b c', 'rsync -u a:b c', 'sort -u file:name', 'git log -u', 'du -u', 'git push -u origin a:b', 'docker run -u 1000:1000 img', 'docker run --name curl -u 1000:1000 img', 'docker run -u app:app curlimages/curl a',
    'curl -u \u306f user:pass \u3092\u6e21\u3059', 'libcurl -u a:b', '`curl -s` and `rsync -u a:b`', 'curl-config -u a:b', 'curl.sh -u a:b',

    'login --password --host x', 'login --password', 'login --password\nls', 'login --password-file path', 'login --password-stdin', 'login --password $PW', 'login --password "${PW}"', 'login --password $(cat f)', 'login --password $1',
    'login --password < f', 'login --password 2>&1', 'login --password | tee a', 'login --password && ls', 'login --password <password>', '  --password PASSWORD  the password', '  -p, --password string   Password', 'login --password [password]',
    'Use --password to log in.', 'The --password flag, if any', 'option --password requires an argument', 'pass --password or --token', '`--password` SEC', "add_argument('--password', help='x')", '--password \u30aa\u30d7\u30b7\u30e7\u30f3',
    "run('login --password ' + pw + ' -h x')", 'x---password SEC', 'login --password={{ pw }}',
    // These only ask for a prompt.
    'psql -U me --password mydb', 'pg_dump -h db \\\n  --password mydb', 'psql --no-password mydb'
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(input)
      expect(byRanges(input)).toBe(input)
    })
  }
})

describe('TODO 1544: a quoted value of password= is masked to its end', () => {
  const raw = String.raw
  const hidden: [string, string][] = [
    ['login --password="S E C" -h x', 'login --password="[redacted]" -h x'],
    ["password='a b'", "password='[redacted]'"],
    ['PASSWORD="a b"', 'PASSWORD="[redacted]"'],
    ['db_password = "a b"', 'db_password = "[redacted]"'],
    ["DB_PASSWORD='a b'\nX=\"y z\"", "DB_PASSWORD='[redacted]'\nX=\"y z\""],
    ["password: 'a b'\nuser: \"c d\"", "password: '[redacted]'\nuser: \"c d\""],
    ['{"password": "a b", "user": "c d"}', '{"password": "[redacted]", "user": "c d"}'],
    ['{"password":"a b","user":"c d"}', '{"password":"[redacted]","user":"c d"}'],
    ['connect(password="a b",user="c d")', 'connect(password="[redacted]",user="c d")'],
    ['--password "S E C"', '--password "[redacted]"'],
    ['https://h/?password=a%20b&x=1', 'https://h/?password=[redacted]&x=1'],
    // One word made of several pieces.
    ['--password="a b"c x', '--password=[redacted] x'],
    [raw`password="a\" b" x`, 'password="[redacted]" x'],
    [`password='a b'"c d" x`, 'password=[redacted] x'],
    [raw`password='it'\''s me' x`, "password='[redacted]' x"],
    [`password=''"a b" x`, 'password=[redacted] x'],
    [raw`password=a\ b x`, 'password=[redacted] x'],
    ['password=$(cat f)SEC x', 'password=[redacted] x'],
    // Inside another string.
    [raw`bash -c "password=\"a b\" psql"`, 'bash -c "password=[redacted] psql"'],
    [raw`bash -c "password=\"SEC\" psql"`, 'bash -c "password=[redacted] psql"'],
    [raw`curl -d "{\"password\":\"a b\",\"u\":\"c d\"}"`, raw`curl -d "{\"password\":\"[redacted]\",\"u\":\"c d\"}"`],
    // The first word looks like code, the value does not.
    ['password="string theory"', 'password="[redacted]"'],
    ['password="(abc d"', 'password="[redacted]"'],
    // What the pattern masked in part before: a reference, a stand-in.
    ['password="$(cat f)" x', 'password="[redacted]" x'],
    ['password="<your password>"', 'password="[redacted]"'],
    // The text around the value stays.
    ['<ds password="a b">text "c d"</ds>', '<ds password="[redacted]">text "c d"</ds>'],
    ['<ds password="a b"/>', '<ds password="[redacted]"/>'],
    ['password="a b"\u3092\u4f7f\u3046', 'password="[redacted]"\u3092\u4f7f\u3046'],
    ['password="a b".encode() x', 'password="[redacted]".encode() x'],
    ['**password="a b"** and password="c d".', '**password="[redacted]"** and password="[redacted]".'],
    // A quote that does not close on its line: the first word, as before.
    ['password="a b', 'password="[redacted] b'],
    ['password="a\nb"', 'password="[redacted]\nb"'],
    ['password=\\"SEC TAIL', 'password=[redacted] TAIL'],
    // The other patterns see the text as it was: `mysql` inside the value still leads to the `-p`.
    ['x password="a mysql " -pSEC', 'x password="[redacted]" -p[redacted]']
  ]
  for (const [input, expected] of hidden) {
    it(`redacts: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(input).hits).toContain(input.startsWith('--password ') ? 'cli-password-option' : 'password')
      expect(byRanges(input)).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  // As before this change, whatever that was.
  const same: [string, string][] = [
    ['the password="\u2026" example "x y"', 'the password="[redacted]" example "x y"'],
    ['password="$DB_PASS" x', 'password="[redacted]" x'],
    ['password="${X}" x', 'password="[redacted]" x'],
    ['password=$(cat f) x', 'password=[redacted](cat f) x'],
    ['"x password=SEC".format("a b")', '"x password=[redacted]".format("a b")'],
    ['<a href="?password=x">Text "y z"</a>', '<a href="?password=[redacted]">Text "y z"</a>'],
    ['password=ab"c d"', 'password=[redacted]"c d"'],
    // A line continuation after the sign, and the same command folded to one line: the two are masked alike.
    ['x password= \\\n  cmd', 'x password= [redacted]\n  cmd'],
    ['x password= \\ cmd', 'x password= [redacted] cmd']
  ]
  for (const [input, expected] of same) {
    it(`redacts no more than before: ${input}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    'password="[redacted]"', "password='[redacted]' x", 'password=[redacted] "x y"', 'password=""', 'password="" x="a b"', "password=''", 'password="{{ db_password }}"', 'password="string"', 'password: string; x: "a b"',
    `'password="' + pw + '"'`, `"password='" + pw + "'"`, `'password=' + pw + ' x'`, `'password="'.$pw.'"'`, 'password: os.environ.get("DB PASS")', '<input type="password" id="x y">', 'password "a b"',
    raw`{\"password\":\"$PW\"}`, raw`{\"password\":\"\"}`
  ]
  for (const input of kept) {
    it(`does not redact: ${input}`, () => {
      expect(redactText(input)).toEqual({ text: input, hits: [] })
      expect(byRanges(input).replaceAll('[redacted]', '')).toBe(input.replaceAll('[redacted]', ''))
    })
  }

  it('also in a page of a document that begins or ends inside the value', () => {
    const doc = 'a\npassword="first second third"\nb\n'
    const at = doc.indexOf('second') + 3
    const none = { before: '', after: '', moreBefore: false, moreAfter: false }
    expect(redactSlice(doc.slice(0, at), { ...none, after: doc.slice(at) }).text).toBe('a\npassword="[redacted]')
    expect(redactSlice(doc.slice(at), { ...none, before: doc.slice(0, at) }).text).toBe('[redacted]"\nb\n')
  })

  it('only adds to the pattern alone, and is stable when masked again (random)', () => {
    // The pattern as it was before, on its own. (Against the whole older file: `docs/notes/wave149.md`.)
    const before = /(?<![A-Za-z0-9])(pass(?:wd|word)?|pwd)(["']?\s*[:=]\s*["']?)((?:[^\s(){}[\]"'&;,]|\([^\s()]*\)|\[[^\s[\]]*\]|\{[^\s{}]*\})+)/gi
    // The type names, and what ends in a call or an index.
    const code = /^(?:string|None)$|[)\]]$/
    let seed = 1544
    const int = (max: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return (seed >>> 8) % max
    }
    const PIECES = [
      'password=', 'password="', "password='", '"password": "', 'pwd: ', 'password=\\"', '\\"password\\":\\"', '--password ', '"', '"', "'", "'", '\\"', '\\', '$(', ')', '(', '[', ']', '{', '}', '`', ',', ';', '&', '<', '>', '.f(', '+', ':',
      ' ', ' ', '\n', '$X', 'string', 'None', 'token=', 'mysql ', ' -p', 'curl -u u:', '[redacted]', '\u3067\u3059'
    ]
    let masked = 0
    let added = 0
    for (let i = 0; i < 20_000; i += 1) {
      const values: string[] = []
      let text = ''
      for (let n = 2 + int(8); n > 0; n -= 1) {
        text += PIECES[int(PIECES.length)]!
        if (int(2) === 0) {
          values.push(`V${i}q${n}Z`)
          text += values.at(-1)!
        }
      }
      const now = redactText(text).text
      const alone = text.replace(before, (m, key: string, sep: string, value: string) => (code.test(value) ? m : `${key}${sep}[redacted]`))
      for (const value of values) {
        if (!alone.includes(value)) {
          masked += 1
          if (now.includes(value)) throw new Error(JSON.stringify([text, alone, now]))
        } else if (!now.includes(value)) added += 1
      }
      if (redactText(now).text !== now) throw new Error(JSON.stringify([text, now, redactText(now).text]))
    }
    expect(masked).toBeGreaterThan(5_000)
    expect(added).toBeGreaterThan(1_000)
  })
})

describe('TODO 1547: the value of password= is a string of a program', () => {
  const raw = String.raw
  // A prefix before the quote: the pattern masks the prefix, and the string has a mask of its own.
  const prefixed: [string, string][] = [
    ['password = b"SECRET"', 'password = [redacted]"[redacted]"'],
    ['password = b"SEC two" x', 'password = [redacted]"[redacted]" x'],
    ['password = f"SEC {x} two"', 'password = [redacted]"[redacted]"'],
    ["password: r'SEC two'", "password: [redacted]'[redacted]'"],
    ['password=u"SEC two"', 'password=[redacted]"[redacted]"'],
    ['PASSWORD=B"SEC two"', 'PASSWORD=[redacted]"[redacted]"'],
    ['password=Rb"SEC two"', 'password=[redacted]"[redacted]"'],
    ["password=bR'SEC two'", "password=[redacted]'[redacted]'"],
    ["PASSWORD=$'SECRET two' cmd", "PASSWORD=[redacted]'[redacted]' cmd"],
    ['PASSWORD=$"SECRET two" cmd', 'PASSWORD=[redacted]"[redacted]" cmd'],
    ['{"password": b"a b", "u": b"c d"}', '{"password": [redacted]"[redacted]", "u": b"c d"}'],
    ['connect(password=b"a b",user=b"c d")', 'connect(password=[redacted]"[redacted]",user=b"c d")'],
    ['password=b"""SEC two""" x', 'password=[redacted]"[redacted]" x'],
    [raw`password = b'it\'s a b' x`, "password = [redacted]'[redacted]' x"],
    [raw`PASSWORD=$'it\'s a b' cmd`, "PASSWORD=[redacted]'[redacted]' cmd"],
    [raw`bash -c "password=b\"a b\" x"`, 'bash -c "password=[redacted] x"'],
    ['password=b"<your password>"', 'password=[redacted]"[redacted]"'],
    ['password=b"$PW x"', 'password=[redacted]"[redacted]"'],
    // Only what is right behind the string goes with it: another string or letters, no operator or call.
    [`password=f"a b"'c d' x`, 'password=[redacted] x'],
    ["password=$'a b'TAIL x", 'password=[redacted] x'],
    [raw`password=$'a'\''b c' x`, "password=[redacted]'[redacted]' x"],
    [`sed 's/password=b"[^"]*"/password=b"x"/'`, `sed 's/password=[redacted]"[redacted]"]*"/password=[redacted]"[redacted]"/'`],
    ['password=f"a b"+t+"c d"', 'password=[redacted]"[redacted]"+t+"c d"'],
    ['password=b"SEC two".decode("a b") x', 'password=[redacted]"[redacted]".decode("a b") x'],
    // An odd quote or a sign alone does not make it the end of an outer string.
    ['password=b">a b"', 'password=[redacted]"[redacted]"'],
    ["it's password=b'SEC two'", "it's password=[redacted]'[redacted]'"]
  ]
  // `\'` inside a single-quoted string.
  const escaped: [string, string][] = [
    [raw`password = 'it\'s a secret' x`, 'password = [redacted] x'],
    [raw`password='dogs\' secret' x`, 'password=[redacted] x'],
    [raw`password='a\'; b c' x`, 'password=[redacted] x'],
    [raw`password='a\'b\'c d' x`, 'password=[redacted] x'],
    [raw`password='a\\\'b c' x`, 'password=[redacted] x'],
    [raw`{'password': 'it\'s a b', 'user': 'c d'}`, "{'password': [redacted], 'user': 'c d'}"],
    [raw`connect("host=h password='it\'s a b' user=u")`, 'connect("host=h password=[redacted] user=u")'],
    [raw`password='it\'s a b'TAIL x`, 'password=[redacted] x'],
    [raw`password='it\'s a b'.encode() x`, "password=[redacted]'.encode() x"],
    [raw`password='it\'s a b'+t+'c d'`, "password=[redacted]'+t+'c d'"],
    // As it stands in a line of JSON.
    [raw`{"m":"password='it\\'s don\\'t b' x"}`, '{"m":"password=[redacted] x"}'],
    // Hidden too, though a shell would end the value before `the`: the text does not tell the two apart.
    [raw`password='a\' the dogs' bowl`, 'password=[redacted] bowl'],
    // The string that ends right before the quote of an outer one (a connection string), a backquote or the end of a sentence.
    [raw`psql "host=h password='dogs\' SEC two'"`, 'psql "host=h password=[redacted]"'],
    [raw`psycopg2.connect("dbname=x password='dogs\' SEC two'")`, 'psycopg2.connect("dbname=x password=[redacted]")'],
    [raw`set password='dogs\' SEC two'?`, "set password=[redacted]'?"]
  ]
  for (const [input, expected] of [...prefixed, ...escaped]) {
    it(`redacts: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(input).hits).toContain('password')
      expect(byRanges(input)).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  // As before this change, whatever that was.
  const same: [string, string][] = [
    // Not a prefix.
    ['password=$PW"a b"', 'password=[redacted]"a b"'],
    ['password=bob "x y"', 'password=[redacted] "x y"'],
    ['password=pdf"a b"', 'password=[redacted]"a b"'],
    ['password=ab"c d"', 'password=[redacted]"c d"'],
    ['password=ff"a b"', 'password=[redacted]"a b"'],
    ['password=b "x y"', 'password=[redacted] "x y"'],
    ['password=b"a b', 'password=[redacted]"a b'],
    // Nothing to hide in the string.
    ['password=f"{pw}"', 'password=[redacted]"{pw}"'],
    ['password=$"$PW"', 'password=[redacted]"$PW"'],
    ['password=$"${PW}" x', 'password=[redacted]"${PW}" x'],
    ['password=b"" x="a b"', 'password=[redacted]"" x="a b"'],
    // The quote ends a string around the value.
    ['"password=f" + x + "a b"', '"password=[redacted]" + x + "a b"'],
    ['"password=f"+x+"a b"', '"password=[redacted]"+x+"a b"'],
    ['"x password=f".format("a b")', '"x password=[redacted]".format("a b")'],
    ['<a href="?password=f">Text "y z"</a>', '<a href="?password=[redacted]">Text "y z"</a>'],
    ['{"q":"password=f","x":"a b"}', '{"q":"password=[redacted]","x":"a b"}'],
    ['$.get("/x?password=b").done(function(){ alert("keep it") })', '$.get("/x?password=[redacted]").done(function(){ alert("keep it") })'],
    ['fetch("/login?password=f").then(r => show("all done"))', 'fetch("/login?password=[redacted]").then(r => show("all done"))'],
    ['["?password=f"].concat(["keep x"])', '["?password=[redacted]"].concat(["keep x"])'],
    ['{"u": "?password=f"} and "keep x"', '{"u": "?password=[redacted]"} and "keep x"'],
    // What is masked too far stays as it was (TODO 1547, 3).
    ['x.password="a b"+t+"c d"', 'x.password="[redacted]"'],
    [`sed 's/password="[^"]*"/password="x"/'`, `sed 's/password="[redacted]"/'`],
    ['password="a b"user="c d"', 'password="[redacted]"'],
    ['Password: "at least 8 characters" and "x y"', 'Password: "[redacted]" and "x y"'],
    // The string of a shell ends at `\'`: what follows is not a part of it.
    [raw`password='a\' x and the rest`, "password='[redacted]' x and the rest"],
    [raw`password='a\' and don't stop`, "password='[redacted]' and don't stop"],
    [raw`password='C:\d\' --user 'bob b'`, "password='[redacted]' --user 'bob b'"],
    [raw`password='a\'; echo 'done it'`, "password='[redacted]'; echo 'done it'"],
    [raw`password='a\'&&echo 'b c'`, "password='[redacted]'&&echo 'b c'"],
    [raw`password='a\', 'b c', 'd'`, "password='[redacted]', 'b c', 'd'"],
    [raw`password='a\' x='' y`, "password='[redacted]' x='' y"],
    [raw`password='a\' user=' b' y`, "password='[redacted]' user=' b' y"],
    [raw`password='a\'`, "password='[redacted]'"],
    [`password='a\\'\nnext 'b c' x`, "password='[redacted]'\nnext 'b c' x"],
    [raw`password='a\\' x 'c d'`, "password='[redacted]' x 'c d'"],
    [raw`password='a\'b no close`, 'password=[redacted] no close'],
    [raw`password='it'\''s me' x 'y'`, "password='[redacted]' x 'y'"],
    [raw`'password=\'a b\' x' y`, "'password=[redacted] x' y"],
    [raw`curl -u 'u:a\' -d 'x y' h`, "curl -u 'u:[redacted]' -d 'x y' h"]
  ]
  for (const [input, expected] of same) {
    it(`redacts no more than before: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    'q = f"SEC two"; w = b"x y"', "echo $'a b'", 'pass(f"a b")', raw`x = 'it\'s a b' y`, 'password=[redacted]"[redacted]"', 'password=[redacted]"[redacted]".decode()', "password=[redacted]'+t+'c d'",
    'password f"a b"', raw`{\"password\":f\"{pw}\"}`
  ]
  for (const input of kept) {
    it(`does not redact: ${input}`, () => {
      expect(redactText(input)).toEqual({ text: input, hits: [] })
    })
  }

  it('is stable when masked again, and hides at least what the ranges hide (random)', () => {
    // Against the file as it was before: `docs/notes/wave151.md`.
    let seed = 1547
    const int = (max: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % max
    }
    const PIECES = [
      'password=', "password='", "password = '", 'password=b"', "password=$'", "password: f'", '"password": "', "'", "'", "'", "\\'", "\\'", "\\'", '"', '\\', '\\"', ' ', ' ', ' ', '+t+', ',', ';', '=', '.f(', ')', '>', 'x', 's a', '\n',
      '-u ', '[redacted]', 'f'
    ]
    let masked = 0
    for (let i = 0; i < 20_000; i += 1) {
      const values: string[] = []
      let text = ''
      for (let n = 2 + int(8); n > 0; n -= 1) {
        text += PIECES[int(PIECES.length)]!
        if (int(2) === 0) {
          values.push(`V${i}q${n}Z`)
          text += values.at(-1)!
        }
      }
      const now = redactText(text).text
      const ranges = byRanges(text)
      for (const value of values) {
        if (ranges.includes(value)) continue
        masked += 1
        if (now.includes(value)) throw new Error(JSON.stringify([text, ranges, now]))
      }
      if (redactText(now).text !== now) throw new Error(JSON.stringify([text, now, redactText(now).text]))
    }
    expect(masked).toBeGreaterThan(10_000)
  })
})

describe('TODO 1547: the value of another key is a string of a program', () => {
  const raw = String.raw
  const long = '\u2026'
  const hidden: [string, string, string][] = [
    ["SECRET_KEY = b'SECSECSEC two'", "SECRET_KEY = b'[redacted]'", 'api-key'],
    [raw`DJANGO_SECRET_KEY = r'SEC$SEC #two' # x`, "DJANGO_SECRET_KEY = r'[redacted]' # x", 'api-key'],
    ['api_key=f"SECSEC {x} two"', 'api_key=f"[redacted]"', 'api-key'],
    ['secret = b"SECSECSEC two"', 'secret = b"[redacted]"', 'api-key'],
    ['token = b"SECSECSEC two"', 'token = b"[redacted]"', 'token'],
    ['API-KEY: u"SECSECSEC"', 'API-KEY: u"[redacted]"', 'api-key'],
    ['x.accessToken = Rb"SECSECSEC two"', 'x.accessToken = Rb"[redacted]"', 'api-key'],
    // The pattern of `access_token` asks for 8 characters, the one of `token` for 12.
    ["access_token=$'SEC two3' cmd", "access_token=$'[redacted]' cmd", 'api-key'],
    ['CLIENT_SECRET=$"SECSEC two" cmd', 'CLIENT_SECRET=$"[redacted]" cmd', 'api-key'],
    ['private_key = bR"SECSEC two"', 'private_key = bR"[redacted]"', 'api-key'],
    ['AWS_SECRET_ACCESS_KEY = b"SECSEC two"', 'AWS_SECRET_ACCESS_KEY = b"[redacted]"', 'api-key'],
    ['AWS_SESSION_TOKEN = b"SECSECSEC two"', 'AWS_SESSION_TOKEN = b"[redacted]"', 'token'],
    ['{"secret": b"SECSEC two", "u": b"c d"}', '{"secret": b"[redacted]", "u": b"c d"}', 'api-key'],
    ['connect(token=b"SECSECSEC two",user=b"c d")', 'connect(token=b"[redacted]",user=b"c d")', 'token'],
    ['secret=b"""SECSEC two""" x', 'secret=b"[redacted]" x', 'api-key'],
    ['secret=b"SECSEC two".decode("a b") x', 'secret=b"[redacted]".decode("a b") x', 'api-key'],
    ['secret=f"SECSEC two"+t+"c d"', 'secret=f"[redacted]"+t+"c d"', 'api-key'],
    [`secret=f"SECSEC"'c d' x`, 'secret=[redacted] x', 'api-key'],
    ["secret=$'SECSEC two'TAIL x", 'secret=[redacted] x', 'api-key'],
    [raw`bash -c "token=b\"SECSECSEC two\" x"`, raw`bash -c "token=b\"[redacted]\" x"`, 'token'],
    [raw`{\"secret\":b\"SECSEC two\"}`, raw`{\"secret\":b\"[redacted]\"}`, 'api-key'],
    // The scheme stays, as in the pattern of the key.
    ['{"Authorization": f"Bearer SEC {x} SECtwo"}', '{"Authorization": f"Bearer [redacted]"}', 'authorization-header'],
    ['Authorization: b"SECSEC two"', 'Authorization: b"[redacted]"', 'authorization-header'],
    // `\'` inside a single-quoted string.
    [raw`secret = 'it\'s a secret' x`, "secret = '[redacted]' x", 'api-key'],
    [raw`token='dogs\' SECSEC two' x`, "token='[redacted]' x", 'token'],
    [raw`api_key='SECSECSEC\'x two' y`, "api_key='[redacted]' y", 'api-key'],
    [raw`secret='it\'s a b c'.encode() x`, "secret='[redacted]'.encode() x", 'api-key'],
    [raw`secret='it\'s a b'TAIL x`, 'secret=[redacted] x', 'api-key'],
    // An apostrophe before the key opens no string.
    ["it's secret = b'SECSEC two'", "it's secret = b'[redacted]'", 'api-key'],
    ["Don't log SECRET=$'+SECSEC two' cmd", "Don't log SECRET=$'[redacted]' cmd", 'api-key'],
    // Text between what is filled in.
    ['secret = f"SEC{x}SECSEC two"', 'secret = f"[redacted]"', 'api-key'],
    ['API_KEY=$"${PASS:-SECSECSEC two}"', 'API_KEY=$"[redacted]"', 'api-key'],
    ['secret = f"{{SECSECSEC two}}"', 'secret = f"[redacted]"', 'api-key'],
    // A list of values, each with its key.
    ['secret=b"SECSEC two" password=b"a b" token=b"SECSECSEC two"', 'secret=b"[redacted]" password=[redacted]"[redacted]" token=b"[redacted]"', 'token']
  ]
  for (const [input, expected, hit] of hidden) {
    it(`redacts: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(input).hits).toContain(hit)
      expect(byRanges(input)).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    // Not a prefix, not closed, or no string right behind it.
    'secret=pdf"SECSEC two"', 'secret=$PW"SECSEC two"', 'secret=b"SECSEC two', 'secret=b "SECSEC two"', 'api_key = b"" or "a b c d e f"',
    // Nothing but what is filled in.
    'secret=f"{key}"', 'token=f"{user}:{key}"', 'token = f"{prefix:{width}}{value:>{width}}"', 'token = f"${price_of_the_item}"',
    // The same quotes inside a field.
    'token = f"{data["access_token"]}"', '{"Authorization": f"Bearer {data["access_token"]}"}', 'SECRET_KEY = f"{os.environ["SECRET_KEY"]}"', 'Authorization: $"Bearer {_config["Jwt:Token"]}"', 'token = f"{data["access token of it"]}"',
    `f'Basic {base64.b64encode(f"{username}:{password}".encode()).decode()}'`, `{'authorization': f'Basic {base64.b64encode(f"{username}:{password}".encode()).decode()}'}`, 'token=$"$TOKEN"', 'secret=$"${A}:$B"', '{"Authorization": f"Bearer {token}"}', `{"Authorization": f"token {os.environ['GITHUB_TOKEN']}"}`,
    // The quote closes a string around the key.
    '"token=f" + x + "a b c d e f g h"', '"token=f"+x+"a b c d e f g h"', 'get("?token=b").done("keep this text")', '<a href="?token=f">Text of it "y z"</a>', '{"q":"token=f","x":"a b c d e f g"}', 'grep "token=$" --include "x y"',
    // Not a key.
    'tokenize(b"a b c d e f g h")', 'secretary = b"a b c d e f g"', 'tokens = b"a b c d e f g h"', 'tokenizer: r"a b c d e f g h"', 'monkey = b"a b c d e f g"', 'key = b"SECSEC two three"', 'the secret is b"a b c d e f"', 'headers = f"Bearer {token} and more"',
    // Shorter than what the pattern of the key masks.
    `# token: b"${long}" is the format`, 'token = b"("', 'secret = b"x y"', 'token = b"SECSEC two"', raw`secret = 'it\'s'`,
    // A comparison and a type are not read (as before).
    'token == b"SECSEC two three"', 'secret: bytes = b"SECSEC two"',
    // Masked already.
    'token = b"[redacted]"', '{"Authorization": f"Bearer [redacted]"}', "secret=$'[redacted]'.x"
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input)).toEqual({ text: input, hits: [] })
      expect(byRanges(input)).toBe(input)
    })
  }

  it('goes through the other entries too', () => {
    const input = 'x SECRET_KEY = b"S3cret two three" y'
    const expected = 'x SECRET_KEY = b"[redacted]" y'
    expect(redactJson({ command: [input] }).value).toEqual({ command: [expected] })
    expect(redactLine('command', input)).toBe(expected)
    expect(redactHead(input, 10, 5)).toBe(expected)
    // The part handed out begins inside the string.
    const cut = input.indexOf(' two')
    expect(redactSlice(input.slice(cut), { before: input.slice(0, cut), after: '', moreBefore: false, moreAfter: false }).text).toBe('[redacted]" y')
  })

  it('is stable at once when the mask brings out a value of another pattern', () => {
    // A value of `curl -u`, whose mask lets it read on once more.
    const once = redactText(String.raw`curl -u'token=B'Qzz0yyyZ}}\\'{:}}`).text
    expect(once).toBe("curl -u'token=B'[redacted]'{:[redacted]")
    expect(redactText(once).text).toBe(once)
  })

  it('does not lose a value of password= in a part of a text (redactSlice)', () => {
    // The string after `access_token` takes the key `password` with it: masked first, the value of `password` is left.
    const input = String.raw`'secret'=\"\'\"it's access_token='$\"\"\"\'\"'"password"="x\"QSECRETQ0Z\"}`
    const slice = redactSlice(input.slice(8), { before: input.slice(0, 8), after: '', moreBefore: false, moreAfter: false })
    expect(slice.text).toBe(String.raw`=\"\'\"it's access_token=[redacted]=[redacted]"}`)
    expect(slice.hits[0]).toBe('window')
  })

  it('leaves password= with the same quotes inside a field as it was', () => {
    expect(redactText('password = f"{data["password"]}"').text).toBe('password = [redacted]"]}"')
    expect(redactText('password = $"{cfg["Db:Password"]}"').text).toBe('password = [redacted]"[redacted]"Db:Password"]}"')
  })

  it('does not lose a value of password= that is read only after a mask', () => {
    // Masking the string of `secret` before the readings of `password=` are over would leave V3Z.
    const input = ` and passwd:f\\"V0Z\\";mysql -p[redacted]'''\u00e9$(V1Z),$(V2Z)'''it's secret=$'"password"="[redacted]\\'pwd='B\\"+\u00e9\\"Authorization=b$(V3Z)>$(V4Z)''V5Z\\\\'\\','''&`
    expect(redactText(input).text).not.toContain('V3Z')
  })

  it('takes time in proportion to the length', () => {
    for (const unit of ['token=b"', 'token=b"SECSECSEC two" ', "secret='\\'", "token=$'", 'secret=f"{x}{', 'authorization: b"Bearer ', 'secret=$"$(a', 'token=b\\"', 'token   ', '=   ', "secret='"]) {
      const text = unit.repeat(Math.ceil(1_000_000 / unit.length))
      const start = performance.now()
      redactText(text)
      expect(performance.now() - start, unit).toBeLessThan(5_000)
    }
  })

  it('is stable when masked again, and hides at least what the ranges hide (random)', () => {
    // Against the file as it was before: `docs/notes/wave152.md`.
    let seed = 152
    const int = (max: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % max
    }
    // No `>` or `+`: the `api-key` pattern takes them, and the key after them, for the value (`secret=a>token=…`, as before).
    const PIECES = [
      'token=', "secret='", "SECRET_KEY = b'", 'api_key=f"', "token=$'", '"secret": "', 'Authorization: b"Bearer ', 'password=b"', "'", "'", "\\'", "\\'", '"', '"', '\\"', ' ', ' ', ',', ';', '(', ')', 's a', '\n', '{x}', '[redacted]', 'f'
    ]
    let masked = 0
    for (let i = 0; i < 20_000; i += 1) {
      const values: string[] = []
      let text = ''
      for (let n = 2 + int(8); n > 0; n -= 1) {
        text += PIECES[int(PIECES.length)]!
        if (int(2) === 0) {
          values.push(`V${i}q${n}Zzzzz`)
          text += values.at(-1)!
        }
      }
      const now = redactText(text).text
      const ranges = byRanges(text)
      for (const value of values) {
        if (ranges.includes(value)) continue
        masked += 1
        if (now.includes(value)) throw new Error(JSON.stringify([text, ranges, now]))
      }
      if (redactText(now).text !== now) throw new Error(JSON.stringify([text, now, redactText(now).text]))
    }
    expect(masked).toBeGreaterThan(10_000)
  })
})

describe('TODO 1547 (14): a string without a prefix, and a key in a subscript', () => {
  const raw = String.raw
  const hidden: [string, string, string][] = [
    ['token = "SECSECSEC two"', 'token = "[redacted]"', 'token'],
    ['secret="SECSECSEC two"', 'secret="[redacted]"', 'api-key'],
    ["api_key: 'SECSEC two', x", "api_key: '[redacted]', x", 'api-key'],
    ['SECRET_KEY = "a(b)c$d&e;f{g}h"', 'SECRET_KEY = "[redacted]"', 'api-key'],
    ['"secret": "SECSEC two", "u": "c d"', '"secret": "[redacted]", "u": "c d"', 'api-key'],
    ['Authorization: "Bearer SEC;SEC two"', 'Authorization: "Bearer [redacted]"', 'authorization-header'],
    ['token="""SECSECSEC two""" x', 'token="[redacted]" x', 'token'],
    ['secret="SECSECSEC two"+t+"c d"', 'secret="[redacted]"+t+"c d"', 'api-key'],
    ['password="a b" token="SECSECSEC two"', 'password="[redacted]" token="[redacted]"', 'token'],
    // The value begins with a sign, and the quotes before it on the line are all closed.
    ['A="x" SECRET_KEY="&k3(fQ9z$Lm7"', 'A="x" SECRET_KEY="[redacted]"', 'api-key'],
    [`f('a'); token = "?abc(def ghi1"`, `f('a'); token = "[redacted]"`, 'token'],
    [`print("it's"); secret = ",a1 b c d e"`, `print("it's"); secret = "[redacted]"`, 'api-key'],
    // The same after a path, an address, a glob or a comment, and after a long start of a line without a quote.
    ...[
      '/usr/local/etc "x" ', 'cp "/a/b" /c/d; ', 'https://example.com/a?b=c "x" ', '"https://example.com/a/b", ', 'src/*.js "a" lib/**/*.ts ', 'ls "src/*.js" */x; ',
      '/* "q" */ ', '/* note */ ', '"/*" + "a" */ ', "f('/*', '*/'); ", 'a = b / c; d("x") / 2; ', 'x '.repeat(150), `it's ${'x '.repeat(150)}`, `/a/b/*.js ${'word '.repeat(60)}`, `"a b"\n${'x '.repeat(150)}`
    ].map((lead): [string, string, string] => [`${lead}SECRET_KEY = "&k3(fQ9z$Lm7"`, `${lead}SECRET_KEY = "[redacted]"`, 'api-key']),
    // The count of the quotes before the key is off: the string that would begin behind the value does not end.
    [`x.replace(/"/g, ""); token = ")abc(def ghi1"`, `x.replace(/"/g, ""); token = "[redacted]"`, 'token'],
    [`/* 5" wide */ token = "+abc(def ghi1"`, `/* 5" wide */ token = "[redacted]"`, 'token'],
    [`'5" wide' + "a", secret = "%a1 b c d e"`, `'5" wide' + "a", secret = "[redacted]"`, 'api-key'],
    [`A="x" ${'x '.repeat(150)}SECRET_KEY="&k3(fQ9z$Lm7"`, `A="x" ${'x '.repeat(150)}SECRET_KEY="[redacted]"`, 'api-key'],
    ['5" e["token"] = """SECSECSEC two"""', '5" e["token"] = "[redacted]"', 'token'],
    // A string with a prefix, and letters that only look like one.
    ["x = b'abc'; token = '?abc(def ghi1'", "x = b'abc'; token = '[redacted]'", 'token'],
    ["# b'day party; token = '?abc(def ghi1'", "# b'day party; token = '[redacted]'", 'token'],
    // Letters with capitals among them that are no known name, a name beside no word about a key, and any name after `password`.
    ...['TrusTno hunter', 'CorrectHorse battery staple', 'SunFlower token', 'GitHub horse battery', 'GitHubX token is'].map((value): [string, string, string] => [`token = "${value}"`, 'token = "[redacted]"', 'token']),
    ['cfg["password"] = "my GitHub key"', 'cfg["password"] = "[redacted]"', 'password'],
    ...['aBcXkQzLmw two', 'XkQzLmwRtP two', 'gHyTrWqZxC the two', 'qWeRtYuIoPaS two', 'TmV2ZXIgZ29u two', 'aB3xK9 two words', 'RmFrZVNlY3JldA the', 'AbcDef GhiJkl two'].map((value): [string, string, string] => [`token = "${value}"`, 'token = "[redacted]"', 'token']),
    // Quotes of the same or the other kind before the key that open nothing.
    ["Don't token = 'SECSECSEC two'", "Don't token = '[redacted]'", 'token'],
    ['the 5" token = "SECSECSEC two"', 'the 5" token = "[redacted]"', 'token'],
    // JSON inside a string: no pattern takes the escaped quote of the key, so a value without a blank was left as well.
    [raw`{\"token\":\"SECSECSEC two\"}`, raw`{\"token\":\"[redacted]\"}`, 'token'],
    [raw`{\"secret\":\"SECSECSEC\"}`, raw`{\"secret\":\"[redacted]\"}`, 'api-key'],
    ['os.environ["TOKEN"] = "SECSECSEC two"', 'os.environ["TOKEN"] = "[redacted]"', 'token'],
    ["config['SECRET_KEY'] = 'SECSECSEC'", "config['SECRET_KEY'] = '[redacted]'", 'api-key'],
    ['headers["Authorization"] = f"Bearer SECSECSEC {x}"', 'headers["Authorization"] = f"Bearer [redacted]"', 'authorization-header'],
    ['headers["Authorization"] = "Bearer SECSECSEC"', 'headers["Authorization"] = "Bearer [redacted]"', 'authorization-header'],
    [raw`e[\"api_key\"] = \"SECSECSEC\"`, raw`e[\"api_key\"] = \"[redacted]\"`, 'api-key'],
    ['cfg["DB_PASSWORD"] = "hunter2"', 'cfg["DB_PASSWORD"] = "[redacted]"', 'password'],
    ["cfg['password'] = b'x y1'", "cfg['password'] = b'[redacted]'", 'password']
  ]
  for (const [input, expected, hit] of hidden) {
    it(`redacts: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(input).hits).toContain(hit)
      expect(byRanges(input)).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    // A label, a message, a description of a type.
    'token = "Invalid token provided"', 'token: "Access Token"', 'token: "string | undefined"', 'secret = "Enter a new one (e.g. from the API)."', "token: 'トークンが無効です。もう一度サインインしてください'", 'errors["password"] = "Password is required"', 'token = "YOUR TOKEN HERE"',
    // Names with capitals inside them.
    'token: "Paste your GitHub token"', 'errors["token"] = "Invalid OAuth token"', '"secret": "The OAuth client secret."', '"api_key": "OpenAI API key"', '"token": "JavaScript identifier"', 'token: "Your LinkedIn token"', 'token: "DevOps access token"', 'token: "Use the macOS keychain"', 'token: "An iOS device token"', 'token: "TypeScript identifier"',
    // An expression, a reference, a stand-in, a regular expression, a separator.
    'token = next_token("a b c d e f1 g")', 'token = other', 'env["TOKEN"] = os.environ["OTHER_TOKEN"]', 'token="$(gh auth token --user x1)"', 'token = "${A}:${B}"', 'token = "{user} and {key}"', 'token = "%s and %(key)s"', 'token = "<your token here>"',
    'env["TOKEN"] = "<your-token-here>"', 'env["TOKEN"] = "$MY_LONG_TOKEN"', 'token = "{{ secrets.MY_TOKEN }}"', 'headers["Authorization"] = f"Bearer {token}"', "headers['Authorization'] = 'token ' + t", 'token: "^[a-z0-9]{8,} x1$"', raw`token = "\w+ (\d+) x1"`, 'token = "************ ***"',
    // Too short, or empty.
    'token = "SECSEC two"', 'secret = "a1 b2"', 'cfg["password"] = ""', 'token = "("',
    // The quote closes a string around the key.
    '"token=" + x + "a1 b c d e f g h"', "'token=' + x + 'a1 b c d e f g h'", '{"q":"token=","x":"a1 b c d e f g"}', `'<a token="' + t1 + '" class="x">'`, raw`{"m":"\"token=\" + x + \"a1 b c d e f\""}`, `"Bad token: 'an escaped word'","Other1 words"`,
    // The same after the prefix of a string.
    "re.sub(r'token=',lambda m:m[0]+'x',s)", "print('a', f'token:',user.id_1,tok[:8],'done')", "h=b'Authorization: '+auth1(u)+b'\\r\\n'", "h=Rb'secret='+auth1(u)+b'x y1'",
    // Not an assignment to the key.
    'if (a["token"] === "SECSECSEC two")', 'tokens["x"] = "SECSECSEC two"', 'a["token"]["x"] = "SECSECSEC two"', '<input name="token" value="SECSECSEC two">'
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input)).toEqual({ text: input, hits: [] })
      expect(byRanges(input)).toBe(input)
    })
  }

  it('leaves the rest of a message whose first word the pattern masks', () => {
    expect(redactText("'x.secret': 'Contains a secret'").text).toBe("'x.secret': '[redacted] a secret'")
  })

  it('masks the code after a string that ends in a key when the count of the quotes is off (rather too much than too little)', () => {
    const input = 's.replace(/"/g,"");u="?token="+encodeURIComponent(t1)+"&b=c"'
    expect(redactText(input).text).toBe('s.replace(/"/g,"");u="?token="[redacted]"&b=c"')
  })

  it('a value may begin with a sign when no quote stands before it', () => {
    expect(redactText('SECRET_KEY = "+x(a$b)&c1"').text).toBe('SECRET_KEY = "[redacted]"')
  })

  it('leaves code alone in a long line, where the quotes cannot be counted', () => {
    const input = `${'x=/"/;'.repeat(50)}p.push("access_token="+(z.TOKEN1||"")),q("a b1")`
    expect(redactText(input).text).toBe(input)
  })

  it('goes through the other entries too', () => {
    const input = 'x os.environ["TOKEN"] = "S3cret two three" y'
    const expected = 'x os.environ["TOKEN"] = "[redacted]" y'
    expect(redactJson({ command: [input] }).value).toEqual({ command: [expected] })
    expect(redactLine('command', input)).toBe(expected)
    expect(redactHead(input, 10, 5)).toBe(expected)
    const cut = input.indexOf(' two')
    expect(redactSlice(input.slice(cut), { before: input.slice(0, cut), after: '', moreBefore: false, moreAfter: false }).text).toBe('[redacted]" y')
  })

  it('keeps a line of the log valid JSON (problem report)', () => {
    const values = ['token = "SECSECSEC two"', "e['secret'] = 'SECSEC two'", '{"api_key":"SECSEC two"}', 'cfg["password"] = b"SEC two"', "token='SECSECSEC two", "it's token='SECSECSEC two"]
    for (const value of values) {
      const line = sanitizeLogLine(JSON.stringify({ event: 'a', m: value, n: "it's" }), '/Users/someone', 'someone')!.line
      const row = JSON.parse(line) as Record<string, string>
      expect(row['n'], value).toBe("it's")
      if (/["'}]$/.test(value)) expect(row['m'], value).not.toContain('SEC')
    }
  })

  it('a masked string does not let password= or mysql -p read on over the quotes and braces around it (review)', () => {
    const values: [string, string][] = [
      [`f("password={'token':'SEC1SECSEC two'}")`, `f("password={'token':'[redacted] '}")`],
      [`x = "password=vault(token='SEC1SECSEC two')"`, `x = "password=[redacted](token='[redacted] ')"`],
      [`f("password=(secret='SEC1SEC two')")`, `f("password=(secret='[redacted] ')")`],
      ['password:,password:[secret="K4k]en a"', 'password:,password:[redacted] "'],
      [`"password={e['secret']=b"SEC1SEC it's }"`, `"password={e['secret']=b"[redacted] "`],
      ['mysql -pe["token"]="SEC1SECSEC two",', 'mysql -p[redacted] ",']
    ]
    for (const [value, expected] of values) {
      const text = JSON.stringify({ event: 'a', m: value, n: "it's", k: 1 })
      const line = sanitizeLogLine(text, '/Users/someone', 'someone')!.line
      expect(JSON.parse(line), value).toEqual({ event: 'a', m: expected, n: "it's", k: 1 })
      expect(redactText(line).text, value).toBe(line)
    }
  })

  it('does not lose what was masked without these strings', () => {
    // The string after `private_key` is not closed: it reads over the next key.
    const input = `e['private_key']= 'V8q0Zyyyy,'Authorization': b'<V8q1Zyyyyyyyy$(z)' x`
    expect(redactText(input).text).not.toContain('V8q1Z')
    const late = raw`"secret" = 'V71q0Zyyyyyyyy(>V71q1Zyyyyyyyy+)e[\"api_key\"]= \'V71q2Zyyyy;V71q3Zyyyyyyyy-\',"DB_PASSWORD"==f\'V71q4Zyyyy +  `
    expect(redactText(late).text).not.toMatch(/V71q\dZ/)
  })

  it('takes time in proportion to the length', () => {
    for (const unit of ['token="', "secret='", 'secret="a b ', 'token="SECSECSEC two" ', 'e["token"] = "', 'secret="]', 'secret=\\"', 'secret="{a[', '"token=" + "x" ', "password={'token':'a1 b c d e f g'}\"", 'mysql -pe["token"]="SECSECSEC two",', '"]', 'token"]', "password']="]) {
      const text = unit.repeat(Math.ceil(1_000_000 / unit.length))
      const start = performance.now()
      redactText(text)
      expect(performance.now() - start, unit).toBeLessThan(5_000)
    }
  })

  it('is stable when masked again, and hides at least what the ranges hide (random)', () => {
    // Against the file as it was before: `docs/notes/wave154.md`.
    let seed = 154
    const int = (max: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % max
    }
    // No `password=`: its value can take the next key with it, which the ranges still read (as before).
    const PIECES = [
      'token="', "secret = '", 'e["TOKEN"] = "', "e['secret']='", 'c["password"] = "', '"api_key": "', raw`{\"token\":\"`, 'Authorization: "Bearer ', 'token=f"', '"', '"', "'", "'", '\\"', "\\'", ' ', ' ', ',', ';', '(', ')', ']', 's a', '\n', '{x}', '[redacted]'
    ]
    let masked = 0
    for (let i = 0; i < 20_000; i += 1) {
      const values: string[] = []
      let text = ''
      for (let n = 2 + int(8); n > 0; n -= 1) {
        text += PIECES[int(PIECES.length)]!
        if (int(2) === 0) {
          values.push(`V${i}q${n}Zzzzz`)
          text += values.at(-1)!
        }
      }
      const now = redactText(text).text
      const ranges = byRanges(text)
      for (const value of values) {
        if (ranges.includes(value)) continue
        masked += 1
        if (now.includes(value)) throw new Error(JSON.stringify([text, ranges, now]))
      }
      if (redactText(now).text !== now) throw new Error(JSON.stringify([text, now, redactText(now).text]))
    }
    expect(masked).toBeGreaterThan(10_000)
  })
})

describe('TODO 1571: groups of letters or digits and a $name in single quotes are no message', () => {
  const hidden: [string, string, string][] = [
    // Four groups or more of one length, as an app password is shown.
    ['app.config["MAIL_PASSWORD"] = "abcd efgh ijkl mnop"', 'app.config["MAIL_PASSWORD"] = "[redacted]"', 'password'],
    ['secret = "ABCD EFGH IJKL MNOP"', 'secret = "[redacted]"', 'api-key'],
    ["token: 'abcd efgh ijkl mnop', x", "token: '[redacted]', x", 'token'],
    ['secret = "ABCDE FGHIJ KLMNO PQRST"', 'secret = "[redacted]"', 'api-key'],
    ['secret = "ABCD 1234 EFGH 5678"', 'secret = "[redacted]"', 'api-key'],
    ['{\\"secret\\":\\"abcd efgh ijkl mnop\\"}', '{\\"secret\\":\\"[redacted]\\"}', 'api-key'],
    // Numbers alone.
    ['secret = "1234 5678 9012 3456"', 'secret = "[redacted]"', 'api-key'],
    ['cfg["password"] = "1234 5678"', 'cfg["password"] = "[redacted]"', 'password'],
    ['token = "1234 - 5678 - 90"', 'token = "[redacted]"', 'token'],
    // In single quotes `$name` is not filled in.
    ["token = 'HW~$OrMfr}|1umsQ'", "token = '[redacted]'", 'token'],
    ["cfg['password'] = '$ecret'", "cfg['password'] = '[redacted]'", 'password'],
    ["cfg['password'] = '$ecret word'", "cfg['password'] = '[redacted]'", 'password'],
    ["cfg['password'] = '$5'", "cfg['password'] = '[redacted]'", 'password'],
    ["secret = '$ecret$auce'", "secret = '[redacted]'", 'api-key'],
    // Masked rather than left, although it is likely a name.
    ["env['TOKEN'] = '$MY_LONG_TOKEN'", "env['TOKEN'] = '[redacted]'", 'token'],
    ['token = "This must have text"', 'token = "[redacted]"', 'token']
  ]
  for (const [input, expected, hit] of hidden) {
    it(`redacts: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(redactText(input).hits).toContain(hit)
      expect(byRanges(input)).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    // Messages, also with a number, a `$name` in double quotes, or letters of another script.
    '"token": "Paste your GitHub token"', 'token = "Use at most 4 words"', 'errors["password"] = "At least 8 characters"', 'token = "Your new test code"', 'token = "Ещё 5 попыток"', "token = '残り 5 回 $count'", 'token = "Missing $TOKEN here"',
    'env["TOKEN"] = "$MY_LONG_TOKEN"', 'token = "$A:$B and $C"',
    // References with brackets, in single quotes too.
    "env['TOKEN'] = '${MY_LONG_TOKEN}'", "token = '$(gh auth token --user $X)'", "token = '${{ secrets.MY_TOKEN }}'", "token = '{{ $json.token_value }}'", "token = '%s and %(key)s'",
    // Shorter than the pattern of the key asks for.
    'secret = "12 34"', "token = '$ecret'"
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input)).toEqual({ text: input, hits: [] })
      expect(byRanges(input)).toBe(input)
    })
  }

  it('does not take the key of the next string with it', () => {
    // Without a blank between them the first value reads over the next key, whose value was masked before.
    const inputs: [string, string][] = [
      [String.raw`--api_key = \"8788 7588 0502 2195\"'--access_token = \'Bearer V1Zcgjzbmb4f\' + `, 'V1Z'],
      [`--access_token:'<qpvdq)$djjtt'"client-secret": """V2ZC~FQWB&VCKq#gfwr}"""`, 'V2Z'],
      [`--password = "x" e['secret']='{{ cvjkb>$fghff'"SECRET_KEY":"V3Z-8722-11"'`, 'V3Z']
    ]
    for (const [input, value] of inputs) {
      const text = redactText(input).text
      expect(text, input).not.toContain(value)
      expect(byRanges(input), input).not.toContain(value)
      expect(redactText(text).text, input).toBe(text)
      for (const cut of [5, 15, 25]) {
        const slice = redactSlice(input.slice(cut), { before: input.slice(0, cut), after: '', moreBefore: false, moreAfter: false }).text
        expect(slice, input).not.toContain(value)
      }
    }
  })

  it('goes through the other entries too', () => {
    for (const value of ['abcd efgh ijkl mnop', '1234 5678 9012', '$ecret$auce$alt']) {
      const input = `x os.environ['TOKEN'] = '${value}' y`
      const expected = "x os.environ['TOKEN'] = '[redacted]' y"
      expect(redactJson({ command: [input] }).value).toEqual({ command: [expected] })
      expect(redactLine('command', input)).toBe(expected)
      expect(redactHead(input, 10, 5)).toBe(expected)
      const cut = input.indexOf(value) + 6
      expect(redactSlice(input.slice(cut), { before: input.slice(0, cut), after: '', moreBefore: false, moreAfter: false }).text).toBe("[redacted]' y")
      const row = JSON.stringify({ event: 'a', m: input, n: "it's" })
      expect(JSON.parse(sanitizeLogLine(row, '/Users/someone', 'someone')!.line)).toEqual({ event: 'a', m: expected, n: "it's" })
      // The line stays valid JSON when `password=` stands around the value. (It never did around one without a blank.)
      if (!value.includes(' ')) continue
      const around = JSON.stringify({ event: 'a', m: `f("password={'token':'${value}'}")`, n: "it's" })
      const line = sanitizeLogLine(around, '/Users/someone', 'someone')!.line
      expect(JSON.parse(line)).toMatchObject({ n: "it's" })
      expect(line).not.toContain(value.slice(0, 4))
    }
  })

  it('an excerpt does not repeat its text when two of these strings overlap (review)', () => {
    const before = `cfg['password']='$ecret'"token='12`
    const text = `34 5678 9012', password="9ecymfH8i2qHMnq6", x`
    expect(redactSlice(text, { before, after: '', moreBefore: false, moreAfter: false }).text).toBe('[redacted]", x')
  })

  it('what an excerpt shows is its own text in its own order, and grows by the masks only (random)', () => {
    let seed = 1571
    const int = (max: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) % max
    }
    const pick = <T>(list: readonly T[]): T => list[int(list.length)]!
    const KEYS = ["cfg['password']=", 'token=', 'secret=', 'password=']
    const VALUES = [(n: number) => `$ecret${n}`, (n: number) => `${1000 + n} 5678 9012`, (n: number) => `V${n}Zyyyyyyyy`]
    let masked = 0
    for (let i = 0; i < 40_000; i += 1) {
      let input = ''
      // Mostly without a blank between them, so that one string reads on into the next.
      for (let n = 3 + int(2); n > 0; n -= 1) {
        const quote = pick(['"', "'"])
        input += pick(KEYS) + quote + pick(VALUES)(int(1000)) + quote + pick(['', '"', "'", ', '])
      }
      const from = int(input.length)
      const to = int(2) === 0 ? input.length : from + 1 + int(input.length - from)
      const text = input.slice(from, to)
      const shown = redactSlice(text, { before: input.slice(0, from), after: input.slice(to), moreBefore: false, moreAfter: false }).text
      // A mask may have a blank of its own behind it.
      const parts = shown.split(/\[redacted\] ?/)
      if (parts.length > 1) masked += 1
      let at = 0
      for (const part of parts) {
        const found = text.indexOf(part, at)
        if (found < 0) throw new Error(JSON.stringify([input, from, to, shown, part]))
        at = found + part.length
      }
      if (shown.length > text.length + (parts.length - 1) * REDACTION_MAX_GROWTH) throw new Error(JSON.stringify([input, from, to, shown]))
    }
    expect(masked).toBeGreaterThan(10_000)
    // About 1 s alone; the full check runs every file at once, and it then passed the default 5 s.
  }, 30_000)

  it('takes time in proportion to the length', () => {
    for (const unit of ['secret="1234 5678" ', 'token="abcd efgh ijkl mnop"', "token='$ecret$auce$alt' ", "e['token']='$", 'secret="1234 ', "password={'token':'1234 5678 9012'}\""]) {
      const text = unit.repeat(Math.ceil(1_000_000 / unit.length))
      const start = performance.now()
      redactText(text)
      expect(performance.now() - start, unit).toBeLessThan(5_000)
    }
  })
})

describe('TODO 1531: a value is one word of the command line (review)', () => {
  const raw = String.raw
  // Every form with each of the three heads: [word, what is left of it].
  const words: [string, string][] = [
    [raw`a\ SEC`, '[redacted]'], [raw`a\&SEC`, '[redacted]'], [raw`a\;SEC`, '[redacted]'], [raw`a\|SEC`, '[redacted]'], [raw`a\"SEC`, '[redacted]'], [raw`a\'SEC`, '[redacted]'], [raw`a\(SEC`, '[redacted]'],
    ['"ab"SEC', '[redacted]'], ["'ab'SEC", '[redacted]'], ['ab"S EC"', '[redacted]'], [`"ab"'S EC'`, '[redacted]'], ['"$X"SEC', '[redacted]'], ['$X"SEC"', '[redacted]'], ['$(cat f)SEC', '[redacted]'],
    ['"SEC"', '"[redacted]"'], ["'S EC'", "'[redacted]'"], [raw`\"SEC\$TAIL\"`, raw`\"[redacted]\"`], [raw`\"SE\\\"C TAIL\"`, raw`\"[redacted]\"`], [raw`\'SEC TAIL\'`, raw`\'[redacted]\'`],
    // In single quotes a stand-in or a reference is the value itself.
    ["'<SEC>'", "'[redacted]'"], ["'[SEC]'", "'[redacted]'"], ["'{SEC}'", "'[redacted]'"], ["'>SEC'", "'[redacted]'"], ["'$SEC'", "'[redacted]'"]
  ]
  const hidden: [string, string][] = ['PGPASSWORD=', 'curl -u user:', 'curl -u "$USER":', "curl --user 'user':", 'login --password '].flatMap((head) =>
    words.map(([word, left]): [string, string] => [`${head}${word} -h x`, `${head}${left} -h x`])
  )
  hidden.push(
    ['curl -u "user:"SEC https://a.test', 'curl -u "user:"[redacted] https://a.test'],
    ['curl --user=user:"SEC" https://a.test', 'curl --user=user:"[redacted]" https://a.test'],
    // No pair of quotes would be left around the user name.
    ['curl -u "user:SEC"TAIL https://a.test', 'curl -u [redacted] https://a.test'],
    ['curl -u user -u a:SEC x', 'curl -u user -u a:[redacted] x'],
    [raw`bash -c "PGPASSWORD=\"SEC\$TAIL\" psql"`, raw`bash -c "PGPASSWORD=\"[redacted]\" psql"`],
    [raw`bash -c "curl -u \"user:SE\$C TAIL\" x"`, raw`bash -c "curl -u \"user:[redacted]\" x"`],
    [raw`bash -c "curl -u \"user:SEC TAIL`, raw`bash -c "curl -u \"user:[redacted] TAIL`],
    [raw`PGPASSWORD=\"SEC psql`, raw`PGPASSWORD=\"[redacted] psql`],
    [raw`bash -c 'PGPASSWORD='\''S EC'\'' psql'`, raw`bash -c 'PGPASSWORD=[redacted]' psql'`],
    // The list or the string around the word stays.
    ['{"cmd":"PGPASSWORD=SEC","x":"y"}', '{"cmd":"PGPASSWORD=[redacted]","x":"y"}'],
    ['{"PGPASSWORD":"S EC","x":"y"}', '{"PGPASSWORD":"[redacted]","x":"y"}'],
    ['<x cmd="PGPASSWORD=SEC"/><a b="c">', '<x cmd="PGPASSWORD=[redacted]"/><a b="c">'],
    [raw`"docker run -e \"PGPASSWORD=SEC\" -e \"A=b\""`, raw`"docker run -e \"PGPASSWORD=[redacted]\" -e \"A=b\""`],
    ['{ PGPASSWORD: opts.password, PGUSER: u }', '{ PGPASSWORD: [redacted], PGUSER: u }'],
    // After a `--` of another tool it is an option; `a` is a word of a sentence only when it ends there.
    ['npm run x -- --password SEC', 'npm run x -- --password [redacted]'],
    ['login --password a)b', 'login --password [redacted])b']
  )
  for (const [input, expected] of hidden) {
    it(`redacts: ${input}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(byRanges(input)).toBe(expected)
      expect(redactText(expected)).toEqual({ text: expected, hits: [] })
    })
  }

  const kept = [
    'Make --password optional', 'the --password handling', 'use --password again.', '--password works.', 'is --password safe?', '--password is mandatory', 'type --password twice', '(or --password again)', '--password \u2014 the', '--password \u2013 the', '--password (optional)',
    'grep -rn -- --password src', 'rg -e --password src', 'git log -S --password src/main.ts',
    'login --password "<password>"', 'login --password %s', 'login --password %PW%', 'login --password {pass}', 'login --password $env:PW', 'curl -u $env:U:$env:P x', 'login --password "${{ secrets.X }}"', 'PGPASSWORD=${cfg.pw} psql', 'PGPASSWORD="${A[0]}" psql',
    'curl -u "${USER}:${this.pass}" x', 'curl -u "$A":"$B" x', 'PGPASSWORD="$A"$B psql', 'dropdb -U me --password mydb', 'vacuumdb --password mydb', "'curl -u user:' + pw + ' x'", '["PGPASSWORD=","A=b"]'
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(input)
      expect(byRanges(input)).toBe(input)
    })
  }
})

describe('TODO 1531: mysqladmin -p', () => {
  const hidden: [string, string][] = [
    ['mysqladmin -pSEC status', 'mysqladmin -p[redacted] status'],
    ['mysqladmin -u root -h db -pS3cr[et]99 ping', 'mysqladmin -u root -h db -p[redacted] ping'],
    ["/usr/bin/mysqladmin -u root -p'S;E&C' ping", '/usr/bin/mysqladmin -u root -p[redacted] ping'],
    ['mysqladmin ping; mysqladmin -pSEC status', 'mysqladmin ping; mysqladmin -p[redacted] status'],
    ['mysqladmin \\\n  -u root \\\n  -pSEC \\\n  ping', 'mysqladmin \\\n  -u root \\\n  -p[redacted] \\\n  ping'],
    ['docker exec db mysqladmin \\\n  -pSEC ping', 'docker exec db mysqladmin \\\n  -p[redacted] ping'],
    // Each `-p` is judged by itself.
    ['mysqladmin -p3306:3306 -pSEC x', 'mysqladmin -p3306:3306 -p[redacted] x'],
    ['cd a mysqladmin \\ -u root \\ -pSEC', 'cd a mysqladmin \\ -u root \\ -p[redacted]']
  ]
  for (const [input, expected] of hidden) {
    it(`redacts: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(expected)
      expect(byRanges(input)).toBe(expected)
    })
  }
  const kept = [
    'mysqladmin -u root -p ping', 'mysqladmin -u root -p; ls', 'mysqladmin -P3306 --protocol=tcp ping', 'mysqladmin ping && mkdir -pv a', 'mysqladmin ping; git log -p1', 'mysqladmin ping | git log -pfoo', 'mysqladmin\n  -pfoo',
    'docker run --name mysqladmin -p3306:3306 img', 'docker run --name mysqladmin \\\n  -p3306:3306 img', 'find / -name mysqladmin -print', 'find / -name mysqladmin -print0 | xargs ls', 'find / -name mysqladmin \\\n  -print', 'phpmyadmin -pfoo',
    'mysqladmin -p3306:3306/tcp x', 'mysqladmin -p127.0.0.1:3306:3306 x', "find / -name mysqladmin -printf '%p'", 'find / -name mysqladmin -prune', 'find / -name mysqladmin -path a', 'find / -name mysqladmin -perm 755', 'mkdir mysqladmin -parents'
  ]
  for (const input of kept) {
    it(`does not redact: ${JSON.stringify(input)}`, () => {
      expect(redactText(input).text).toBe(input)
      expect(byRanges(input)).toBe(input)
    })
  }
})

describe('TODO 1530: masking only the beginning of a long text', () => {
  const pem = (length: number): string => {
    const begin = '-----BEGIN PRIVATE KEY-----\n'
    const end = '\n-----END PRIVATE KEY-----'
    return `${begin}${'A'.repeat(length - begin.length - end.length)}${end}`
  }
  const MAX = 300
  /** Where the first reading of `redactBeforeCut` ends. */
  const EDGE = MAX + PRE_REDACT_CHARS
  const secrets: [string, string][] = [
    ['a PEM key', `-----BEGIN PRIVATE KEY-----\n${'S3cretSeed'.repeat(300)}\n-----END PRIVATE KEY-----`],
    ['a password in a URL', `postgres://user:${'S3cretSeed'.repeat(12)}@db.example/app`]
  ]
  for (const [name, secret] of secrets) {
    it(`much is masked before the end of the first reading, and ${name} crosses it`, () => {
      // Three keys that fill the reading but for 60 characters: masked, they take 200, so what follows them moves into the kept part.
      const third = Math.floor((EDGE - 63) / 3)
      const text = `${pem(third)} ${pem(third)} ${pem(third)} ${secret} ${'tail '.repeat(20_000)}`
      expect(redactText(text.slice(0, EDGE)).text.slice(0, MAX)).toContain('S3cret')
      const head = redactBeforeCut(text, MAX).slice(0, MAX)
      expect(head).not.toContain('S3cret')
      expect(head).toBe(redactText(text).text.slice(0, MAX))
    })
  }

  it('a long text with nothing to mask is what it was', () => {
    const text = 'word '.repeat(100_000)
    expect(redactBeforeCut(text, MAX).slice(0, MAX)).toBe(text.slice(0, MAX))
    // The last 16 KB of what was read is not handed out (it may end inside a secret).
    expect(redactBeforeCut(text, MAX).length).toBe(EDGE - 16 * 1024)
  })

  it('stays linear when everything is masked and the reading has to go on', () => {
    for (const unit of [`${pem(3_000)}\n`, `token=${'a'.repeat(3_000)} `, 'password=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx ', '-----BEGIN PRIVATE KEY-----']) {
      const text = unit.repeat(Math.ceil(800_000 / unit.length))
      const start = performance.now()
      const head = redactHead(text, MAX, 1_024)
      expect(performance.now() - start, unit.slice(0, 20)).toBeLessThan(5_000)
      expect(head.slice(0, MAX)).toBe(redactText(text).text.slice(0, MAX))
    }
  })
})

describe('redactHead does not hand out the end of what it read (TODO 1530, security review)', () => {
  it('leaves out the front of a secret that crosses the end of the reading, also for a caller that does not cut', async () => {
    const { redactHead, redactText } = await import('../src/shared/redact.js')
    const secret = 'postgres://user:S3CRETPASSWORDVALUE0123456789@db.example.com/app'
    // The reading doubles from 1,000 and stops at 32,000 (the first size whose masked text is 10 + 16 KB long): the secret starts 20 characters before that.
    const text = 'word '.repeat(6396) + secret + ' tail'.repeat(20_000)
    expect(text.indexOf(secret)).toBe(31_980)
    const head = redactHead(text, 10, 1000)
    expect(head).not.toContain('S3CRET')
    expect(head).not.toContain('postgres://user:')
    expect(head.length).toBeGreaterThanOrEqual(10)
    expect(redactText(text).text.startsWith(head)).toBe(true)
  })

  it('returns the whole masked text when the text ends within the reading', async () => {
    const { redactHead, redactText } = await import('../src/shared/redact.js')
    const text = 'a postgres://user:S3CRETPASSWORDVALUE@h/db b'
    expect(redactHead(text, 10, 1000)).toBe(redactText(text).text)
  })
})
