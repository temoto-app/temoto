/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10): the sites the person let the AI operate in its own browser tabs (the gateway's `browser*` tools).
 * Types and the sanitizer only (the renderer's settings list imports them; computing the key of a URL is in main, `src/main/web/agent-hosts.ts`,
 * because it needs `tldts`).
 *
 * A consent is remembered for the whole app (owner decision 2026-12-09) under `web.agentHosts` (owner main) and is revoked from Settings.
 * Its key is the registrable domain (`mail.google.com` and `accounts.google.com` are one key, `foo.github.io` and `bar.github.io` are two);
 * an IP address, `localhost` and a single-label host keep the exact host with its port (a consent to a public domain never covers them).
 */

/**
 * TODO 1407 (3) (owner decision 2026-12-11): a consent has two levels. `read` lets the AI read, capture, scroll and move its tab on the
 * site (stage 1); `operate` also lets it press and type (stage 2). An entry stored before the levels existed has no `operate` and is a
 * `read` consent: an old consent never silently allows pressing or typing.
 */
export type AgentHostLevel = 'read' | 'operate'

/** One site the AI may operate in its own tabs. */
export interface AgentHostConsent {
  /** The key (`example.com`, `192.168.1.10:8080`, `localhost:3000`). */
  readonly domain: string
  /** When the person allowed it (epoch ms). */
  readonly grantedAt: number
  /** TODO 1407 (3): the person also allowed pressing and typing on this site (absent = reading only). */
  readonly operate?: true
  /**
   * TODO 1388 (owner decision 2026-12-11): the person answered the card for this key. Main requires it of a key inside the network
   * (`isInnerAgentHostKey`): full delegation passed the reading card on its own before that decision, and such an entry cannot be told
   * from one a person allowed, so an inner key stored without it (and without `operate`, which was always asked) is asked again.
   */
  readonly asked?: true
}

/** The level of a stored consent. */
export function agentHostLevelOf(entry: AgentHostConsent): AgentHostLevel {
  return entry.operate === true ? 'operate' : 'read'
}

/** At most this many sites are kept (the oldest are dropped first). */
export const MAX_AGENT_HOSTS = 200

/** The shape of a key: lowercase host characters, an optional bracketed IPv6 address and an optional port. */
const KEY_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?::\d{1,5})?$/

/** Whether `value` has the shape of a key (`agentHostKeyOf` only ever makes this shape). */
export function isAgentHostKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && KEY_RE.test(value)
}

/** The stored list, cleaned: well-formed entries only, one per key (the latest wins), at most `MAX_AGENT_HOSTS`. */
export function sanitizeAgentHostConsents(raw: unknown): readonly AgentHostConsent[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, AgentHostConsent>()
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    const domain = record['domain']
    const grantedAt = record['grantedAt']
    if (!isAgentHostKey(domain)) continue
    if (typeof grantedAt !== 'number' || !Number.isFinite(grantedAt)) continue
    byKey.delete(domain)
    // Only a literal `true` is the operate level (anything else, including a missing field of an old entry, is reading only), and only
    // a literal `true` is the person's answer.
    byKey.set(domain, {
      domain,
      grantedAt,
      ...(record['operate'] === true ? { operate: true as const } : {}),
      ...(record['asked'] === true ? { asked: true as const } : {})
    })
  }
  return [...byKey.values()].slice(-MAX_AGENT_HOSTS)
}
