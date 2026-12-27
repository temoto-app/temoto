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
  redactSlice,
  redactText,
  redactionRanges
} from '../src/common/redact.js'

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
  for (const head of ['', 'https://u:', '-----BEGIN PRIVATE KEY-----', 'mysql \\\n']) {
    it(`after ${JSON.stringify(head)}`, () => {
      for (const unit of UNITS) {
        const text = head + unit.repeat(Math.ceil(SIZE / unit.length))
        const start = performance.now()
        redactText(text)
        expect(performance.now() - start, unit).toBeLessThan(LIMIT_MS)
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

describe('TODO 1530: -p after a line continuation', () => {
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
    // Last, so the other patterns see the text they saw before it existed.
    expect(REDACTION_PATTERN_NAMES.at(-1)).toBe('cli-password-flag-continued')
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
