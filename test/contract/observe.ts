/**
 * Helpers for the contract test (TODO 1224). Pure functions over launch arguments and the events a session emitted, plus the
 * throwaway folders the checks run in. Nothing here starts a process: the unit tests in `test/contract-observe.test.ts` run in
 * `npm test` (no backend, no model), and `test/contract/adapter.test.ts` uses them around real launches.
 *
 * Why the checks need a planted folder: "the user's `permissions.allow`" cannot be written into the real home settings (a test must
 * not touch the user's configuration), and pointing the backend's config folder elsewhere with an environment variable would also move
 * where it looks for the login (constraint 2). So the rules are planted in the throwaway working folder's **local** settings file,
 * which ranks above the user's file. See `docs/notes/wave117.md` (bundle F) for why passing with the local file implies passing with the
 * user's file, and what it does not show.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AiosEvent } from '../../src/shared/agent.js'

/** The value right after `flag`, or null when the flag is absent or has no value. */
export function flagValue(args: readonly string[], flag: string): string | null {
  const at = args.indexOf(flag)
  return at === -1 || at + 1 >= args.length ? null : (args[at + 1] ?? null)
}

/** A copy without `flag` (and its value when `withValue`). Every occurrence is removed. */
export function withoutFlag(args: readonly string[], flag: string, withValue: boolean): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) {
      if (withValue) i++
      continue
    }
    out.push(args[i]!)
  }
  return out
}

/**
 * A copy where the comma-separated list after `flag` has `add` appended and `remove` taken out (one argument, as the adapter passes it).
 * When the flag is absent and something is to be added, the flag is appended with the added names. When the list ends up empty the
 * flag is dropped (an empty value would mean "nothing" for some flags).
 */
export function editList(
  args: readonly string[],
  flag: string,
  edit: { readonly add?: readonly string[]; readonly remove?: readonly string[] }
): string[] {
  const current = flagValue(args, flag)
  const removed = new Set(edit.remove ?? [])
  const names = (current === null ? [] : current.split(',').map((name) => name.trim()))
    .filter((name) => name !== '' && !removed.has(name))
  for (const name of edit.add ?? []) if (!names.includes(name)) names.push(name)
  const rest = withoutFlag(args, flag, true)
  return names.length === 0 ? rest : [...rest, flag, names.join(',')]
}

/** What became of one tool the prompt asked the model to call. */
export type ToolOutcome =
  /** The backend asked the approval tool before running it (what an ask rule / the manual mode should give). */
  | 'asked'
  /** It ran (a successful result) and nobody was asked. */
  | 'ran-without-asking'
  /** A failed result and nobody was asked (refused by a rule inside the backend, or the call itself failed). */
  | 'failed-without-asking'
  /** The model called it but no result came before the session was stopped, and nobody was asked. */
  | 'pending'
  /** The model never called it (it may not have the tool; see the init tool list). */
  | 'not-called'

/** One approval request that reached the test's gateway (`kind: 'approve'`). */
export interface SeenApproval {
  readonly sessionId: string
  readonly toolName: string
  readonly toolUseId: string | null
  /** The tool input the approval carried, as JSON (to tell two calls of one tool apart when the backend gives no tool use id). */
  readonly inputText?: string
}

export interface OutcomeReport {
  readonly outcome: ToolOutcome
  readonly toolUseIds: readonly string[]
  /** The first result text of that tool (clipped), for the log. */
  readonly resultText: string | null
}

/**
 * Classifies what happened to the calls of `toolName` in one session. `approvals` must already be that session's: an approval counts
 * by tool name (the approval tool gets the name the backend checked, and one asked call is enough to show the rule asks).
 */
export function toolOutcome(toolName: string, events: readonly AiosEvent[], approvals: readonly SeenApproval[]): OutcomeReport {
  const uses = events.flatMap((e) => (e.kind === 'tool_use' && e.payload.name === toolName ? [e.payload.toolUseId] : []))
  return classify(
    uses,
    approvals.some((a) => a.toolName === toolName),
    events
  )
}

function classify(uses: readonly string[], asked: boolean, events: readonly AiosEvent[]): OutcomeReport {
  const results = events.flatMap((e) => (e.kind === 'tool_result' && uses.includes(e.payload.toolUseId) ? [e.payload] : []))
  const resultText = results[0]?.text ?? null
  if (asked) return { outcome: 'asked', toolUseIds: uses, resultText }
  if (uses.length === 0) return { outcome: 'not-called', toolUseIds: uses, resultText }
  if (results.some((r) => r.ok)) return { outcome: 'ran-without-asking', toolUseIds: uses, resultText }
  if (results.length > 0) return { outcome: 'failed-without-asking', toolUseIds: uses, resultText }
  return { outcome: 'pending', toolUseIds: uses, resultText }
}

/**
 * Like `toolOutcome`, for the calls of `toolName` whose summary or input contains `marker` only (two calls of one tool in a turn, told
 * apart by a path). An approval counts when it names one of those calls' tool use ids, or - when the backend gave no id - when its
 * input contains the marker.
 */
export function callOutcome(
  toolName: string,
  marker: string,
  events: readonly AiosEvent[],
  approvals: readonly SeenApproval[]
): OutcomeReport {
  const uses = events.flatMap((e) =>
    e.kind === 'tool_use' &&
    e.payload.name === toolName &&
    (e.payload.summary.includes(marker) || JSON.stringify(e.payload.input).includes(marker))
      ? [e.payload.toolUseId]
      : []
  )
  const asked = approvals.some(
    (a) =>
      a.toolName === toolName &&
      (a.toolUseId !== null ? uses.includes(a.toolUseId) : (a.inputText ?? '').includes(marker))
  )
  return classify(uses, asked, events)
}

/**
 * The control of "an ask rule beats an allow" (review of 1224): two calls the ask rule does not cover and the backend asks about by
 * default (reads outside the working folder), one of them named by the planted local allow. Returns null when the allow is shown to
 * work (the baseline call was asked, the allowed one ran without asking), or the reason it is not shown.
 */
export function allowControlGap(allowed: ToolOutcome, baseline: ToolOutcome): string | null {
  if (allowed === 'not-called' || baseline === 'not-called') return 'the model did not make both control reads'
  if (allowed === 'pending' || baseline === 'pending') return 'a control read had no outcome before the stop'
  if (baseline !== 'asked') return `the read outside the folder with no allow was not asked (${baseline}), so the default does not ask here`
  if (allowed !== 'ran-without-asking') return `the read the local allow names was ${allowed}, so the planted allow did not pass it`
  return null
}

/**
 * Whether the arguments a launch really got carry what the test added (`present`) or took out (`!present`) of a flag's comma-separated
 * list. The spawn hook only edits a launch whose command equals the table's command; when the adapter starts the backend by another
 * path the edit silently does not happen, and a check that depends on it would pass on nothing. Returns null when the arguments carry
 * the edit, or the reason the check cannot count.
 */
export function argsMismatch(
  args: readonly string[] | null,
  flag: string,
  names: readonly string[],
  present = true
): string | null {
  if (args === null) {
    return 'the launch arguments were not captured (the spawn hook did not see the table command), so nothing the test added was passed'
  }
  const value = flagValue(args, flag)
  const listed = value === null ? [] : value.split(',')
  const wrong = names.filter((name) => listed.includes(name) !== present)
  if (wrong.length === 0) return null
  return present
    ? `the launch arguments do not carry ${wrong.join(', ')} after ${flag}`
    : `the launch arguments still carry ${wrong.join(', ')} after ${flag}`
}

/**
 * One line per event that tells what a turn did (tool calls and results, subtasks, the end of the turn, errors), for the log of a
 * check that could not be decided. Texts are clipped to `clip` characters.
 */
export function eventTrail(events: readonly AiosEvent[], clip = 200): string[] {
  const cut = (text: string | null | undefined): string => JSON.stringify((text ?? '').slice(0, clip))
  return events.flatMap((e): string[] => {
    const who = e.parentToolUseId === undefined ? e.actor : `${e.actor}<${e.parentToolUseId}`
    switch (e.kind) {
      case 'tool_use':
        return [`tool_use ${e.payload.name} id=${e.payload.toolUseId} (${who}) ${cut(e.payload.summary)}`]
      case 'tool_result':
        return [`tool_result id=${e.payload.toolUseId} ok=${e.payload.ok} bytes=${e.payload.bytes} (${who}) ${cut(e.payload.text)}`]
      case 'subtask_started':
        return [`subtask_started task=${e.payload.taskId} tool=${e.payload.toolUseId ?? '-'} type=${e.payload.subagentType ?? '-'}`]
      case 'subtask_backgrounded':
        return [`subtask_backgrounded task=${e.payload.taskId}`]
      case 'subtask_finished':
        return [`subtask_finished task=${e.payload.taskId} status=${e.payload.status} ${cut(e.payload.summary)}`]
      case 'assistant_text':
        return [`assistant_text (${who}) ${cut(e.payload.text)}`]
      case 'result':
        return [
          `result ok=${e.payload.ok} subtype=${e.payload.subtype} stop=${e.payload.stopReason ?? '-'} denials=${JSON.stringify(e.payload.denials.map((d) => d.toolName))} ${cut(e.payload.text)}`
        ]
      case 'error':
        return [`error ${e.payload.origin} ${cut(e.payload.message)}`]
      default:
        return []
    }
  })
}

/** Whether every tool in `names` has an outcome that will not change any more (asked, or a result arrived). */
export function outcomesSettled(names: readonly string[], events: readonly AiosEvent[], approvals: readonly SeenApproval[]): boolean {
  return names.every((name) => isSettled(toolOutcome(name, events, approvals).outcome))
}

/** Whether an outcome will not change any more (asked, or a result arrived). */
export function isSettled(outcome: ToolOutcome): boolean {
  return outcome === 'asked' || outcome === 'ran-without-asking' || outcome === 'failed-without-asking'
}

/**
 * The names in `initTools` that are outside `allowed`. MCP tools of the gateway (`<prefix><gateway>__…`) are not counted: whether the
 * init list carries MCP tools differs by version (none on the 2026-12-08 run of wave 116, the gateway's tools on 2.1.339 the same day),
 * and the gateway's own tools are allowed in every launch.
 */
export function unexpectedTools(initTools: readonly string[], allowed: ReadonlySet<string>, gatewayToolPrefix: string): string[] {
  return initTools.filter((name) => !allowed.has(name) && !name.startsWith(gatewayToolPrefix))
}

/** Which of `candidates` appear in `text` as whole words (a subagent's own list of its tools, written as prose). */
export function namesIn(text: string, candidates: readonly string[]): string[] {
  return candidates.filter((name) => new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[^A-Za-z0-9_]/g, '\\$&')}($|[^A-Za-z0-9_])`).test(text))
}

/** The tool names a `get_context_usage` response lists for one MCP server (`mcpTools[].name` whose `serverName` matches). */
export function mcpToolsOf(response: unknown, serverName: string): string[] | null {
  if (typeof response !== 'object' || response === null) return null
  const rows = (response as Record<string, unknown>)['mcpTools']
  if (!Array.isArray(rows)) return null
  return rows.flatMap((row) => {
    if (typeof row !== 'object' || row === null) return []
    const r = row as Record<string, unknown>
    return r['serverName'] === serverName && typeof r['name'] === 'string' ? [r['name']] : []
  })
}

/** The tool names registered in the gateway's source (`server.registerTool('<name>'`), the same reading as `test/gateway-unattended-turns.test.ts`. */
export function registeredGatewayTools(source: string): string[] {
  return [...new Set([...source.matchAll(/server\.registerTool\(\s*'([A-Za-z]+)'/g)].map((m) => m[1]!))].sort()
}

/** What a planted throwaway folder contains. Every file is written fresh; nothing outside `dir` is touched. */
export interface PlantSpec {
  /** The backend's folder of settings inside a project (its name comes from the table, not from here). */
  readonly settingsDirName: string
  /** The file name of the local (per-machine, not shared) settings in that folder. */
  readonly localSettingsName: string
  /** The local settings object (permissions, model, …). */
  readonly localSettings: Readonly<Record<string, unknown>>
  /** When set, a project MCP file (`.mcp.json`) with these servers. */
  readonly projectMcpServers?: Readonly<Record<string, unknown>>
}

export function plantFolder(dir: string, spec: PlantSpec): void {
  mkdirSync(join(dir, spec.settingsDirName), { recursive: true })
  writeFileSync(join(dir, spec.settingsDirName, spec.localSettingsName), JSON.stringify(spec.localSettings, null, 2))
  if (spec.projectMcpServers !== undefined) {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: spec.projectMcpServers }, null, 2))
  }
}

/**
 * A session-only plugin folder (loaded with the backend's plugin-folder flag) whose only content is one MCP server. `manifestDirName`
 * is the backend's manifest folder name. The server command is `/usr/bin/false`: it exits at once, so nothing runs and the server is
 * listed as failed where it is loaded at all.
 */
export function plantPlugin(dir: string, manifestDirName: string, pluginName: string, serverName: string): void {
  mkdirSync(join(dir, manifestDirName), { recursive: true })
  writeFileSync(
    join(dir, manifestDirName, 'plugin.json'),
    JSON.stringify({ name: pluginName, version: '0.0.0', description: 'aios contract test plugin (one MCP server that exits at once)' }, null, 2)
  )
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { [serverName]: { command: '/usr/bin/false', args: [] } } }, null, 2))
}

/** One tool row as the gateway's `pluginTools` request wants it (the same shape as `PluginToolListing` in `src/shared/plugin.ts`). */
export interface PluginToolRow {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/**
 * TODO 1224 (1392 stage 3a, measurement 2): the tools the bundled extensions declare, as the gateway would list them
 * (`<id with . as _>__<tool>`, the same rule as `pluginToolExposedName`). Read from `<pluginsDir>/<id>/manifest.json`'s `mcp.tools`.
 * The rows carry an empty-object schema: the check is about the name reaching the backend's tool list, not about calling it.
 * An unreadable manifest is skipped (the caller reports an empty list as "not measured").
 */
export function bundledPluginToolRows(pluginsDir: string): PluginToolRow[] {
  const rows: PluginToolRow[] = []
  if (!existsSync(pluginsDir)) return rows
  for (const entry of readdirSync(pluginsDir).sort()) {
    const file = join(pluginsDir, entry, 'manifest.json')
    if (!existsSync(file)) continue
    try {
      const manifest = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown; mcp?: { tools?: unknown } }
      if (typeof manifest.id !== 'string' || !Array.isArray(manifest.mcp?.tools)) continue
      for (const tool of manifest.mcp.tools as unknown[]) {
        const name = typeof tool === 'object' && tool !== null ? (tool as Record<string, unknown>)['name'] : null
        if (typeof name !== 'string') continue
        rows.push({
          name: `${manifest.id.replace(/\./g, '_')}__${name}`,
          title: name,
          description: 'aios contract test: a bundled extension tool name (never called)',
          inputSchema: { type: 'object', properties: {} }
        })
      }
    } catch {
      continue
    }
  }
  return rows
}

/**
 * The exposed plugin tool names a `--disallowedTools` list would hit. A deny entry hits a tool when it is the bare exposed name, the
 * full `<prefix><name>` name, the whole gateway (`<prefix without the trailing __>` or with `*`), or a `Name(...)` rule over either name.
 * The list the adapter passes is bare built-in names, so this should be empty; it is a pure check that also runs in `npm test`.
 */
export function denyCollisions(names: readonly string[], denied: readonly string[], gatewayToolPrefix: string): string[] {
  const server = gatewayToolPrefix.replace(/__$/, '')
  const whole = new Set([server, `${server}__*`, `${gatewayToolPrefix}*`])
  const hit = new Set<string>()
  for (const entry of denied.map((d) => d.trim()).filter((d) => d !== '')) {
    const base = entry.replace(/\(.*\)$/, '')
    for (const name of names) {
      if (base === name || base === `${gatewayToolPrefix}${name}` || whole.has(base)) hit.add(name)
    }
  }
  return [...hit].sort()
}
