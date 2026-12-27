/**
 * TODO 1513: two commands with the same key are the same command to the shell. The key is what "Always allow" rules and the rows of "this conversation" / "this
 * job" are matched by, so everything here goes through the real Broker, or compares the key with a real shell and with the keys it replaced.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ApprovalBroker, type ApprovalRequestInput } from '../src/main/approval/broker.js'
import { commandHash, commandKey, matchDenyPattern, normalizeCommand, storedCommandText } from '../src/main/approval/policy.js'
import { matchGrant, type RoleGrantRow } from '../src/main/approval/grants.js'
import type { RoleGrantPersistence } from '../src/main/approval/grant-store.js'
import { DEFAULT_APPROVAL_POLICY, type ApprovalDecision, type ApprovalPolicy, type ApprovalRule } from '../src/shared/thread.js'

/** A seeded generator (mulberry32): a failure can be run again. */
const seeded = (seed: number) => {
  let a = seed
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, pick: <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!, int: (max: number): number => Math.floor(next() * max) }
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
/** The keys before TODO 1513, copied: the rule's (wave 139), the grant row's, and the one of every version before wave 139. */
const OLD_KEYS = {
  rule: (command: string): string =>
    command.split(/([\n\r\v\f\u2028\u2029])/).map((part, index) => (index % 2 === 1 ? part : normalizeCommand(part))).join('').trim(),
  grant: (command: string): string => command.replace(/\r\n?/g, '\n').split('\n').map(normalizeCommand).join('\n').trim(),
  oldest: normalizeCommand
}

const PIECES = [' ', '  ', '\t', '\u00a0', '\u3000', '\\', '\\\\', "'", '"', '\n', '\r', '\v', '\n  ', '<<E\n', '\nE\n', ';', '|', '&&', '$(', ')', '(', '${x:-', '}', '[[', ']]', '#', '`', 'a', 'b', 'foo', 'x=1', 'あ']
const randomCommand = (r: ReturnType<typeof seeded>): string => Array.from({ length: 1 + r.int(9) }, () => r.pick(PIECES)).join('')
/** The same command with one blank-like thing changed: the pairs a coarse key confuses. */
const variant = (r: ReturnType<typeof seeded>, command: string): string => {
  const at = [...command.matchAll(/\s|\\/g)].map((m) => m.index)
  if (at.length === 0) return ` ${command}  `
  const i = r.pick(at)
  return command.slice(0, i) + r.pick(['', ' ', '  ', '\t', '\n', '\u00a0', ' \n', '\\ ', '\\\n', '\r\n']) + command.slice(i + (r.next() < 0.7 ? 1 : 0))
}

describe('commandKey (TODO 1513)', () => {
  it('never matches a pair the keys before it did not match, stored hashes included', () => {
    const r = seeded(1513)
    let same = 0
    let narrower = 0
    for (let i = 0; i < 60_000; i += 1) {
      const a = randomCommand(r)
      const b = r.next() < 0.8 ? variant(r, a) : randomCommand(r)
      const name = JSON.stringify([a, b])
      for (const old of Object.values(OLD_KEYS)) {
        const now = commandKey(a) === commandKey(b)
        if (now && old(a) !== old(b)) throw new Error(`newly the same: ${name}`)
        // A hash stored by an earlier version, looked up with the new key.
        if (commandKey(b) === old(a) && old(b) !== old(a)) throw new Error(`newly matches a stored hash: ${name}`)
        if (now && a !== b) same += 1
        if (!now && old(a) === old(b)) narrower += 1
      }
    }
    // The generator does reach both sides.
    expect(same).toBeGreaterThan(500)
    expect(narrower).toBeGreaterThan(5_000)
  })

  it('keeps the hash of one line of ASCII without quotes and backslashes, and of any line with single spaces', () => {
    const r = seeded(7)
    const words = ['git', 'terraform', '-out=a', '--x', '|', '&&', ';', '>', 'a.txt', '$HOME', '$(date', ')', '*.ts', '{a,b}', '2>&1', '`id`', '#', '!']
    for (let i = 0; i < 20_000; i += 1) {
      const parts = Array.from({ length: 1 + r.int(8) }, () => r.pick(words))
      const command = parts.map((part) => part + r.pick([' ', '  ', '\t', ' \t '])).join('')
      expect(commandHash(command)).toBe(sha(OLD_KEYS.rule(command)))
      const quoted = [...parts, `'a b'`, '"c"', '\\;', '${x}', '[[', '(a)'].join(' ')
      expect(commandHash(quoted)).toBe(sha(OLD_KEYS.rule(quoted)))
    }
  })

  // A real shell with builtins only: what it prints (the words it saw, bodies of heredocs, errors) must be the same for two commands of one key.
  it.skipIf(!existsSync('/bin/bash'))('commands with the same key do the same in a real shell', () => {
    const r = seeded(99)
    const pairs: [string, string][] = [
      ['a ${x:=q  r}', 'a ${x:=q r}'],
      ['[[ "q  r" =~ (q  r) ]] && a', '[[ "q  r" =~ (q r) ]] && a']
    ]
    for (let tries = 0; pairs.length < 402 && tries < 400_000; tries += 1) {
      const a = `a ${randomCommand(r)}`
      const b = variant(r, a)
      if (a !== b && commandKey(a) === commandKey(b)) pairs.push([a, b])
    }
    expect(pairs.length).toBe(402)
    // One shell for all: each command is evaluated in a subshell without any program to run.
    const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`
    const script = [
      'PATH=/nonexistent; a() { printf "<%s>" "$@"; printf "[%s]\\n" "$x"; }; b() { a b "$@"; }; foo() { a foo "$@"; }; E() { a E; }',
      ...pairs.flat().map((command) => `( eval ${quote(command)} ) </dev/null 2>/dev/null; printf '(%s)\\0' $?`)
    ].join('\n')
    const run = spawnSync('/bin/bash', ['--norc', '--noprofile'], { input: script, encoding: 'utf8', env: { LC_ALL: 'en_US.UTF-8' }, cwd: '/', timeout: 30_000 })
    const out = run.stdout.split('\0')
    expect(out.length).toBe(pairs.length * 2 + 1)
    pairs.forEach(([a, b], i) => {
      if (commandKey(a) === commandKey(b)) expect(out[i * 2 + 1], JSON.stringify([a, b])).toBe(out[i * 2])
      // The two written by hand are why `${` and `[[` count: the shell does tell them apart.
      else expect(out[i * 2 + 1], JSON.stringify([a, b])).not.toBe(out[i * 2])
    })
  })

  it('stop patterns still fold every blank: they match what they matched', () => {
    for (const command of ['rm\u00a0-rf x', 'rm \t -rf x', "echo 'a'\nrm   -rf x", 'x=1;\u3000rm -rf x']) expect(matchDenyPattern(command, ['rm -rf']), JSON.stringify(command)).toBe('rm -rf')
  })
})

const PYTHON = "python3 - <<'E'\nif x:\n    for p in q:\n        os.remove(p)\nE"
/** [what was allowed, a different command that used to pass with it]. */
const PAIRS: readonly (readonly [string, string])[] = [
  [PYTHON, PYTHON.replace('        os', '    os')],
  ['kubectl apply -f - <<E\na:\n  b: 1\nE', 'kubectl apply -f - <<E\na:\nb: 1\nE'],
  ['foo a\u00a0b', 'foo a b'],
  ['foo a\u3000b', 'foo a b'],
  ['foo a\ufeffb', 'foo a b'],
  ['foo \\\nrm x', 'foo \\ \nrm x'],
  ['foo a\\  b', 'foo a\\ b'],
  ["foo 'a  b'", "foo 'a b'"],
  ['foo "a\tb"', 'foo "a b"'],
  ['foo ${x:=a  b}', 'foo ${x:=a b}'],
  ['foo x(a|b  c)', 'foo x(a|b c)'],
  ['foo a\nbar b', 'foo a\rbar b']
]

class Grants implements RoleGrantPersistence {
  rows: RoleGrantRow[] = []
  loadRoleGrants = (): readonly RoleGrantRow[] => this.rows
  addRoleGrants = (rows: readonly RoleGrantRow[]): void => void this.rows.push(...rows)
  removeRoleGrants = (): void => {}
  touchRoleGrants = (): void => {}
}

describe('what the real Broker passes after a press (TODO 1513)', () => {
  const setup = (over: Partial<ApprovalRequestInput> = {}, policy: ApprovalPolicy = DEFAULT_APPROVAL_POLICY) => {
    const store = {
      rules: [] as readonly ApprovalRule[],
      loadApprovalRules: (): readonly ApprovalRule[] => store.rules,
      saveApprovalRules: (rules: readonly ApprovalRule[]): void => {
        store.rules = [...rules]
      }
    }
    const grants = new Grants()
    const make = (): ApprovalBroker => new ApprovalBroker({ onChanged: () => {}, onDecided: () => {} }, policy, store, grants)
    const input = (command: string): ApprovalRequestInput => ({
      threadId: 't1',
      threadTitle: 'T',
      toolName: 'Bash',
      summary: command.slice(0, 200),
      input: { command },
      strict: true,
      grantSubject: { kind: 'command', command },
      ...over
    })
    let broker = make()
    return {
      store,
      grants,
      restart: (): void => void (broker = make()),
      list: () => broker.listRules(),
      press: async (command: string, decision: ApprovalDecision): Promise<void> => {
        const asked = broker.request(input(command))
        broker.decide(broker.list()[0]!.id, decision)
        await asked
      },
      passes: async (command: string): Promise<boolean> => {
        const asked = broker.request(input(command))
        const waiting = broker.list()[0]
        if (waiting !== undefined) broker.decide(waiting.id, { kind: 'deny' })
        await asked
        return waiting === undefined
      }
    }
  }
  const ways: readonly (readonly [string, ApprovalDecision, Partial<ApprovalRequestInput>])[] = [
    ['"Always allow"', { kind: 'allow-always' }, {}],
    ['"in this conversation"', { kind: 'allow-thread' }, {}],
    ['"for this job"', { kind: 'allow-role', scope: 'forever' }, { role: { key: 'job:A', name: 'J' } }]
  ]
  for (const [name, decision, over] of ways) {
    it(`${name}: the command passes, the one that only looks like it is asked about, both ways round`, async () => {
      for (const [a, b] of PAIRS) {
        for (const [allowed, other] of [[a, b], [b, a]] as const) {
          const s = setup(over)
          await s.press(allowed, decision)
          expect(await s.passes(allowed), JSON.stringify(allowed)).toBe(true)
          expect(await s.passes(other), JSON.stringify([allowed, other])).toBe(false)
        }
      }
    })
  }

  it('a rule and a job row keep their lines in storage and across a restart; the secret stays masked', async () => {
    const secret = 'S3cretValue99'
    const s = setup()
    await s.press('terraform plan\n  terraform apply', { kind: 'allow-always' })
    await s.press(`foo --password=${secret}\nbar`, { kind: 'allow-always' })
    // Found across the line continuation (TODO 1530), so the lines stay here too.
    await s.press(`mysql -u root \\\n    -p${secret} db`, { kind: 'allow-always' })
    // Found only on one line (a plain line break ends the command): then the one-line form is what is kept.
    await s.press(`mysql -u root\n    -p${secret} db`, { kind: 'allow-always' })
    s.restart()
    expect(s.list().map((rule) => rule.command)).toEqual(['terraform plan\n  terraform apply', 'foo --password=[redacted]\nbar', 'mysql -u root \\\n    -p[redacted] db', 'mysql -u root -p[redacted] db'])
    expect(JSON.stringify(s.store.rules)).not.toContain(secret)
    expect(await s.passes(`mysql -u root \\\n    -p${secret} db`)).toBe(true)

    const job = setup({ role: { key: 'job:A', name: 'J' } })
    await job.press('terraform plan\nterraform apply', { kind: 'allow-role', scope: 'forever' })
    expect(job.grants.rows.map((row) => row.subject)).toEqual(['terraform plan\nterraform apply'])
  })

  it('nothing a stored text shows is a secret that one of its forms gives away', () => {
    const r = seeded(4)
    for (let i = 0; i < 5_000; i += 1) {
      const gap = (): string => r.pick([' ', '  ', '\n', ' \\\n  ', '\t', '\n\n   '])
      const secret = `S3c${r.int(1e9)}Zq`
      const command = `foo${gap()}${r.pick([`mysql${gap()}-u${gap()}root${gap()}-p${secret}`, `password=${gap()}${secret}`, `Bearer${gap()}${secret}${'x'.repeat(12)}`, `token:${gap()}${secret}abcdef`])}${gap()}bar`
      const folded = normalizeCommand(command)
      // What was stored before this change masked it; so does what is stored now.
      if (!storedCommandText(folded).includes(secret)) expect(storedCommandText(command), JSON.stringify(command)).not.toContain(secret)
    }
  })

  it('a part of a compound command is still matched by its own row', () => {
    const row: RoleGrantRow = { id: 'r', roleKey: 'k', toolName: 'Bash', subjectKind: 'command-exact', subject: 'foo -x', subjectHash: commandHash('foo -x'), access: null, scope: 'forever', threadId: null, expiresAt: null, source: 'approval', createdAt: 1, lastUsedAt: null, useCount: 0 }
    const context = { roleKey: 'k', toolName: 'Bash', threadId: 't', now: 1, quietSegment: () => false, home: '/h' }
    expect(matchGrant({ kind: 'command', command: 'foo   -x && foo -x' }, [row], context)).toEqual([row])
    expect(matchGrant({ kind: 'command', command: 'foo\u00a0-x && foo -x' }, [row], context)).toBeNull()
  })
})
