/**
 * TODO 1388 stage 1 (ARCHITECTURE 7.6.10): the sites the person let the AI operate in its own browser tabs (the gateway's `browser*` tools).
 * Types and the sanitizer only (the renderer's settings list imports them; computing the key of a URL is in main, `src/main/web/agent-hosts.ts`,
 * because it needs `tldts`).
 *
 * A consent is remembered for the whole app (owner decision 2026-12-09) under `web.agentHosts` (owner main) and is revoked from Settings.
 * Its key is the registrable domain (`mail.google.com` and `accounts.google.com` are one key, `foo.github.io` and `bar.github.io` are two);
 * an IP address, `localhost` and a single-label host keep the exact host with its port (a consent to a public domain never covers them).
 */

/** One site the AI may operate in its own tabs. */
export interface AgentHostConsent {
  /** The key (`example.com`, `192.168.1.10:8080`, `localhost:3000`). */
  readonly domain: string
  /** When the person allowed it (epoch ms). */
  readonly grantedAt: number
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
    byKey.set(domain, { domain, grantedAt })
  }
  return [...byKey.values()].slice(-MAX_AGENT_HOSTS)
}
