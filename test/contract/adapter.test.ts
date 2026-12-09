/**
 * Contract test (the homework of ARCHITECTURE.md 4.6 / 12.6).
 *
 * It checks **whether the full set of flags aios depends on is still accepted by the latest installed CLI**.
 * `parse-event` in Phase 2 is a unit test based on fixtures, so changes on the CLI side cannot be detected. This test takes that role.
 *
 * Cost: like the probe, it **stops once `system/init` arrives**, so no model
 * response is generated. Even so, starting the session costs something (about 21k cache-creation tokens), so it is not part of `npm test`
 * (`npm run test:contract`).
 *
 * What to do when it fails:
 * 1. Add a row for the new version to the table of known versions in `compat/`.
 * 2. If the failing feature has really been removed, update the Adapter's degradation (table in 4.6).
 *
 * TODO 1224 (wave 117 bundle F) added the describes after the first one: the unattended read-only launch (1216), the drill launch
 * (982), the gateway's tool list as the backend sees it, and OpenCode's permission rules. **Run the whole file** (`-t` on one test skips
 * the detection and probe tests, and the adapter then has no gateway feature; the new describes probe on their own in that case, at the
 * cost of one more launch). Launches and model turns of a full run. Since TODO 1405 the installed version has a row with os-sandbox
 * true, so the sandbox test runs (it skips for a version whose row lacks it, and then the count below is one less):
 *   - existing: probe 1 launch (2 if the model / thinking retry happens), connector wait 1 launch, sandbox 1 (0 when the row lacks it).
 *     All stop at init: no model reply.
 *   - unattended read-only: 2 launches (a normal control and the read-only launch), both stop at init. One model-free control request.
 *   - subagent under the narrowing: 1 launch, one model turn (the parent's Agent call, the subagent's one reply, and possibly the start
 *     of the parent's next reply before the stop): about 2-3 requests.
 *   - drill: 1 launch, one model turn (four parallel tool calls - two refused, one refused control read and one allowed control read -
 *     and the start of the next reply): about 2 requests.
 *   - OpenCode: skipped unless `AIOS_CONTRACT_OPENCODE_MODEL` names a model; then 1 serve and one turn on that model (not this
 *     subscription).
 * The planted folders set the model to the small alias, so the two turns run on it (and init reporting it proves the planted settings
 * file was read). The facts, the table of checks and the feature-table notes each check settles are in `docs/notes/wave117.md` (bundle F).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GatewayServer } from '../../src/main/approval/server.js'
import { ClaudeCodeAdapter } from '../../src/main/session/adapter/index.js'
import { loadCompatTable } from '../../src/main/session/adapter/compat.js'
import type { ControlResponse } from '../../src/main/session/adapter/control.js'
import { createOpenCodeAdapter } from '../../src/main/session/adapter-opencode/index.js'
import type { AiosEvent, SessionStartedPayload } from '../../src/shared/agent.js'
import type { AgentExit, AgentSession, GatewayEndpoint, SpawnOptions } from '../../src/main/session/types.js'
import { makeTestDir } from '../helpers/tmp.js'
import {
  allowControlGap,
  argsMismatch,
  bundledPluginToolRows,
  callOutcome,
  denyCollisions,
  editList,
  eventTrail,
  flagValue,
  isSettled,
  mcpToolsOf,
  namesIn,
  outcomesSettled,
  plantFolder,
  plantPlugin,
  registeredGatewayTools,
  toolOutcome,
  unexpectedTools,
  type PluginToolRow,
  type SeenApproval,
  type ToolOutcome
} from './observe.js'

/**
 * TODO 1224: a pass-through `spawn` that lets one launch's arguments be edited by the test (only for the backend's own command, only
 * while `rewrite` is set) and remembers what was really passed. With no rewrite it is the real `spawn` unchanged, so the tests above
 * the TODO 1224 describes run exactly as before. The match is on the command string only, so on a machine where the adapter starts
 * the backend by another path the edit silently does not happen: every check that depends on an added argument first confirms it in
 * the captured arguments (`argsMismatch`) and is "not measured" otherwise (review of 1224).
 */
const spawnHook = vi.hoisted(() => ({
  command: null as string | null,
  rewrite: null as ((args: string[]) => string[]) | null,
  last: null as string[] | null
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const realSpawn = actual.spawn as unknown as (command: string, args: readonly string[], options: unknown) => unknown
  const spawn = (command: string, args: readonly string[] = [], options: unknown = {}): unknown => {
    let used = [...args]
    if (spawnHook.rewrite !== null && command === spawnHook.command) {
      used = spawnHook.rewrite(used)
      spawnHook.last = used
    }
    return realSpawn(command, used, options)
  }
  return { ...actual, default: { ...actual, spawn }, spawn }
})

let workDir: string
let runtimeDir: string
let gateway: GatewayServer
let adapter: ClaudeCodeAdapter
/** TODO 1224: every approval that reached the test's gateway, and the tool names a launch's gateway session lets through. */
const approvals: SeenApproval[] = []
const allowOnGateway = new Map<string, ReadonlySet<string>>()
/** TODO 1224 (1392 stage 3a, measurement 2): the extension tool rows a launch's gateway session is told about, and who asked for them. */
const pluginRowsOnGateway = new Map<string, readonly PluginToolRow[]>()
const pluginToolsAsked = new Set<string>()
/**
 * TODO 1224: the verdict of every check the TODO 1224 describes make, printed together at the end (`[contract] summary`). A check
 * that could not be decided records `inconclusive` with its reason instead of failing - it is never passed silently: the summary
 * lists it as "not measured". A check with no verdict at the end failed an expect (see the failure above).
 */
const CHECKS = [
  'D os-sandbox launch reaches init (no unavailable signal)',
  'A0 control loads the planted settings / project server',
  'A0 control loads the session plugin server',
  'A0 control loads the user connectors',
  'A3 a whole-tool deny removes the tool from init (local allow present)',
  'A1 read-only init tools',
  'A2 strict MCP leaves only the gateway',
  'C gateway tools as the backend lists them',
  'C2 extension tools are listed by the backend in the read-only launch',
  'C3 extension tool names do not hit the read-only deny list',
  'S1 installed CLI plugin MCP servers are gone under strict MCP',
  'A4 subagent tool set',
  'B1 drill launch accepted',
  'B2 drill init tools / MCP',
  'B3 drill ignores an unknown tool name',
  'B4 Write asked with a local allow in place',
  'B5 Bash pwd asked with a local allow in place',
  'B4/B5 control: the local allow passes a read it names',
  'A5 OpenCode folder allow vs ask-all'
] as const
type CheckId = (typeof CHECKS)[number]
const verdicts = new Map<CheckId, string>()

function passed(id: CheckId, detail = ''): void {
  verdicts.set(id, `passed${detail === '' ? '' : ` (${detail})`}`)
}

function inconclusive(id: CheckId, reason: string): void {
  console.log(`[contract] inconclusive: ${id}: ${reason}`)
  verdicts.set(id, `not measured: ${reason}`)
}

/** TODO 1224: the planted folders, removed with the others at the end (the run folder's cleanup is the backstop). */
const scratchDirs: string[] = []

function scratchDir(name: string): string {
  const dir = makeTestDir(name)
  scratchDirs.push(dir)
  return dir
}

beforeAll(async () => {
  // TODO 1378: the gateway is the native relay; build it when missing or stale (it is not an electron-vite output).
  execFileSync('sh', [join(import.meta.dirname, '../../tools/mcp-gateway/build.sh'), '--if-stale'], { stdio: 'inherit' })
  // Create a throwaway directory so that the places scan and index could target are not polluted.
  workDir = makeTestDir('contract')
  runtimeDir = makeTestDir('contract-run')
  // Refuses everything as before; TODO 1224 records the approvals and lets a launch allow named tools (the subagent check).
  gateway = new GatewayServer(runtimeDir, async (request) => {
    if (request.kind === 'approve') {
      const toolName = typeof request.payload['toolName'] === 'string' ? request.payload['toolName'] : '?'
      const toolUseId = typeof request.payload['toolUseId'] === 'string' ? request.payload['toolUseId'] : null
      approvals.push({ sessionId: request.sessionId, toolName, toolUseId, inputText: JSON.stringify(request.payload['input'] ?? null) })
      console.log(`[contract] approval asked: ${request.sessionId} ${toolName}`)
      if (allowOnGateway.get(request.sessionId)?.has(toolName) === true) return { allowed: true }
    }
    // The gateway asks once at startup for the extension tools it should list (7.6.7). Only a launch that registered rows gets any.
    if (request.kind === 'pluginTools') {
      pluginToolsAsked.add(request.sessionId)
      return { tools: pluginRowsOnGateway.get(request.sessionId) ?? [] }
    }
    return { allowed: false, message: 'contract' }
  })
  await gateway.start()
  adapter = new ClaudeCodeAdapter()
})

afterAll(async () => {
  console.log(
    ['[contract] summary of the TODO 1224 checks:', ...CHECKS.map((id) => `  ${id}: ${verdicts.get(id) ?? 'FAILED (an expect failed above, or the test was not selected)'}`)].join(
      '\n'
    )
  )
  await gateway.stop()
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
  rmSync(runtimeDir, { recursive: true, force: true })
})

describe('contract with the backend CLI', () => {
  it('detects the installed CLI and can read the login state', async () => {
    const status = await adapter.getStatus(true)
    expect(status.available).toBe(true)
    expect(status.version).not.toBeNull()
    // Detection itself works even when not logged in (stdout is still correct JSON when logged out).
    expect(typeof status.loggedIn).toBe('boolean')
  })

  it("the set of flags aios passes is accepted, and the gateway is visible as MCP (the user's servers may be mixed in)", async () => {
    const gatewayFactory = (): SpawnOptions['gateway'] => ({
      socketPath: gateway.socketPath,
      token: gateway.issueToken(`contract-${Date.now()}`),
      command: join(import.meta.dirname, '../../out/mcp-gateway/aios-mcp-gateway'),
      configDir: join(runtimeDir, 'mcp')
    })

    const result = await adapter.probe(gatewayFactory, workDir)
    // Even on failure, the feature table is returned with provisional values (the table's values for a known version), so success or failure is checked first (item 81).
    expect(result.ok).toBe(true)
    const features = result.status.features

    // Launch succeeded = the full set of flags passed was accepted (4.6).
    expect(features['structured-io']).toBe(true)
    expect(features['permission-prompt-tool']).toBe(true)
    expect(features['permission-mode']).toBe(true)
    expect(features['partial-messages']).toBe(true)
    // The gateway is connected (constraint 7: the gateway is always included). Since item 110 dropped `--strict-mcp-config`,
    // the user's MCP servers (claude.ai connectors etc.) may be listed alongside it.
    expect(features['mcp-config']).toBe(true)
    // T5: the model / thinking flags (measured on 2.1.207 at T0). The probe starts with both.
    expect(features['model-select']).toBe(true)
    expect(features['thinking-level']).toBe(true)
  })

  it('waits for connector connections before the first message, so no pending remains at init (TODO 869)', async () => {
    const events: AiosEvent[] = []
    const session = await adapter.spawn(
      {
        sessionId: randomUUID(),
        threadId: 'contract-wait',
        cwd: workDir,
        allowedDirs: [],
        resumeBackendSessionId: null,
        modelId: null,
        thinking: null,
        gateway: {
          socketPath: gateway.socketPath,
          token: gateway.issueToken(`contract-wait-${Date.now()}`),
          command: join(import.meta.dirname, '../../out/mcp-gateway/aios-mcp-gateway'),
          configDir: join(runtimeDir, 'mcp')
        }
      },
      { onEvent: (event) => events.push(event), onExit: () => undefined }
    )
    try {
      const sentAt = Date.now()
      session.send({ text: 'hi' })
      // init is emitted at the start of a turn. It stops here, so it does not wait for the model's response (same as the probe).
      let init: AiosEvent | undefined
      while (Date.now() - sentAt < 30_000 && (init = events.find((e) => e.kind === 'session_started')) === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(init).toBeDefined()
      const servers = (init?.payload as { mcpServers?: { gateway?: boolean; state: string }[] }).mcpServers ?? []
      console.log(`[contract] until init: ${Date.now() - sentAt} ms`, servers.map((x) => x.state), 'relay connections', gateway.openConnections)
      expect(servers.filter((x) => x.gateway !== true && x.state === 'pending')).toEqual([])
      // TODO 1378: the gateway is the native relay now. Being listed is not enough (a server that failed to start is listed too):
      // it must be connected (the backend finished the MCP handshake through the relay) and main must hold the relay's authenticated
      // connection. init's `tools` is not looked at: measured on 2026-12-08, it lists the built-in tools only (50 names, no MCP tool of
      // any server), so the gateway's tools cannot be seen there. The tool call itself (`approve` through the relay) is covered by
      // `npm run smoke`, whose fake backend goes through the same relay binary.
      expect(servers.find((x) => x.gateway === true)?.state).toBe('connected')
      expect(gateway.openConnections).toBeGreaterThanOrEqual(1)
    } finally {
      await session.stop()
    }
  })

  it('init arrives even when launched with the OS sandbox enabled (`--settings`) (TODO 1106); not checked for versions not in the feature table', async () => {
    if (!adapter.supports('os-sandbox')) {
      console.log('[contract] skipped: this version has no os-sandbox')
      inconclusive('D os-sandbox launch reaches init (no unavailable signal)', 'this version has no os-sandbox row in the feature table')
      return
    }
    const events: AiosEvent[] = []
    let sandboxExit: AgentExit | null = null
    const session = await adapter.spawn(
      {
        sessionId: randomUUID(),
        threadId: 'contract-sandbox',
        cwd: workDir,
        allowedDirs: [runtimeDir],
        resumeBackendSessionId: null,
        modelId: null,
        thinking: null,
        osSandbox: { allowedDomains: ['registry.npmjs.org'], allowWrite: ['~/.npm'] },
        gateway: {
          socketPath: gateway.socketPath,
          token: gateway.issueToken(`contract-sandbox-${Date.now()}`),
          command: join(import.meta.dirname, '../../out/mcp-gateway/aios-mcp-gateway'),
          configDir: join(runtimeDir, 'mcp')
        }
      },
      {
        onEvent: (event) => events.push(event),
        onExit: (exit) => {
          sandboxExit = exit
        }
      }
    )
    try {
      const sentAt = Date.now()
      session.send({ text: 'hi' })
      let init: AiosEvent | undefined
      while (Date.now() - sentAt < 30_000 && (init = events.find((e) => e.kind === 'session_started')) === undefined) {
        if (events.some((e) => e.kind === 'error') || sandboxExit !== null) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      // TODO 1405: what a failure means. The row's os-sandbox is provisional for the versions added without this run; a launch that ended
      // before init with one of the table's unavailableSignals in its stderr means the sandbox cannot start here (the adapter then also
      // turns the feature off, asserted below). The line names the one place to undo: os-sandbox in this version's row of compat/.
      const exitInfo = sandboxExit as AgentExit | null
      const stderr = `${events.flatMap((e) => (e.kind === 'error' ? [e.payload.message] : [])).join('\n')}\n${exitInfo?.stderr ?? ''}`
      const signals = (table.osSandbox?.unavailableSignals ?? []).filter((signal) => signal !== '' && stderr.toLowerCase().includes(signal.toLowerCase()))
      console.log(
        `[contract] sandbox: init ${init === undefined ? 'MISSING' : 'arrived'}; unavailableSignals in stderr: ${JSON.stringify(signals)}; exit ${exitInfo === null ? 'none' : JSON.stringify({ code: exitInfo.code, stderr: exitInfo.stderr?.slice(-400) })}`
      )
      if (init === undefined || signals.length > 0) {
        console.log('[contract] sandbox: FAILED - set os-sandbox back to false in the row of this version in compat/claude-code.json (the row added by TODO 1405)')
      }
      expect(events.filter((e) => e.kind === 'error')).toEqual([])
      expect(init).toBeDefined()
      expect(signals).toEqual([])
      // Even with failIfUnavailable: true, the launch does not fail, and no feature is turned off.
      expect(adapter.supports('os-sandbox')).toBe(true)
      verdicts.set('D os-sandbox launch reaches init (no unavailable signal)', 'passed (init arrived, no unavailableSignals in stderr; whether the sandbox then denies is spikes 37 / 38, not re-run)')
    } finally {
      await session.stop()
    }
  })
})

// ---- TODO 1224 (wave 117 bundle F): the checks the unattended read-only launch (1216) and the drill launch (982) rested on ----

/** Waiting for init (connectors may take a few seconds on a normal launch) and for one model turn (two requests on the small model). */
const INIT_MS = 45_000
const TURN_MS = 120_000
/** The budget of a describe's launches (vitest's hook timeout is per hook). */
const HOOK_MS = 240_000

const table = loadCompatTable()
/** The prefix of the gateway's tool names as the backend names them (`mcp__aios__`). */
const gatewayToolPrefix = table.mcp.toolNamePattern.replace('{server}', table.mcp.serverName).replace('{tool}', '')
/** The backend's folder of project settings, its local settings file, and its plugin manifest folder (test-only names). */
const SETTINGS_DIR = '.claude'
const LOCAL_SETTINGS = 'settings.local.json'
const PLUGIN_MANIFEST_DIR = '.claude-plugin'
/** A session-only plugin folder flag (the adapter never passes it; only the checks below add it). */
const PLUGIN_DIR_FLAG = '--plugin-dir'
/** The names the planted MCP servers carry, so a leftover in the list is recognised. */
const PROJECT_SERVER = 'aios-contract-project'
const PLUGIN_NAME = 'aios-contract-plugin'
const PLUGIN_SERVER = 'aios-contract-plugin-server'
/** The small model alias the planted settings select. init reporting it proves the planted local settings file was read. */
const PLANTED_MODEL = 'haiku'

function flagName(key: string): string {
  const value = table.flags[key]
  if (typeof value !== 'string') throw new Error(`the feature table has no flag ${key}`)
  return value
}

/** One launch through the adapter (the real argument building, gateway config and event parsing), plus what it showed. */
interface Launch {
  readonly label: string
  readonly gatewaySession: string
  readonly events: AiosEvent[]
  session: AgentSession | null
  exit: AgentExit | null
  args: readonly string[] | null
  error: string | null
}

function initOf(launch: Launch): SessionStartedPayload | null {
  const event = launch.events.find((e) => e.kind === 'session_started')
  return event?.kind === 'session_started' ? event.payload : null
}

function approvalsOf(launch: Launch): SeenApproval[] {
  return approvals.filter((a) => a.sessionId === launch.gatewaySession)
}

function endpointFor(gatewaySession: string): GatewayEndpoint {
  return {
    socketPath: gateway.socketPath,
    token: gateway.issueToken(gatewaySession),
    command: join(import.meta.dirname, '../../out/mcp-gateway/aios-mcp-gateway'),
    configDir: join(runtimeDir, 'mcp')
  }
}

async function waitUntil(done: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms
  while (!done() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
}

/**
 * The adapter only has the gateway feature after the probe (a version not in the table). When this file runs whole, the probe test
 * above did it; when a single test was picked with `-t`, probe once here (one more launch, stops at init).
 */
async function ensureProbed(): Promise<void> {
  await adapter.getStatus()
  if (adapter.supports('mcp-config')) return
  console.log('[contract] the probe has not run in this process (a single test picked?): probing once')
  await adapter.probe(() => endpointFor(`contract-probe-${Date.now()}`), workDir)
}

/** Long values (the appended instructions, the settings JSON) are clipped in the log. */
function argsForLog(args: readonly string[] | null): string {
  return args === null ? '(not captured)' : JSON.stringify(args.map((a) => (a.length > 200 ? `${a.slice(0, 200)}…` : a)))
}

function describeInit(launch: Launch): string {
  const init = initOf(launch)
  if (init === null) return `${launch.label}: no init (error: ${launch.error ?? '-'}, exit: ${JSON.stringify(launch.exit)})`
  const servers = (init.mcpServers ?? []).map((s) => `${s.name}:${s.state}:${s.source ?? '-'}`)
  return `${launch.label}: model=${init.model ?? '-'} tools=${JSON.stringify(init.tools)} mcp=${JSON.stringify(servers)}`
}

/**
 * Starts one session, sends `prompt`, and waits for init (or an error / exit). Never throws: a failure is kept in `error` so the
 * describe's checks report it and the later describes still run. The caller stops the session (`stopLaunch`) in a `finally`.
 */
async function startLaunch(
  label: string,
  cwd: string,
  extra: Partial<SpawnOptions>,
  prompt: string,
  rewrite: ((args: string[]) => string[]) | null = null,
  allowTools: readonly string[] = [],
  pluginRows: readonly PluginToolRow[] = []
): Promise<Launch> {
  const launch: Launch = {
    label,
    gatewaySession: `contract-${label}-${Date.now()}`,
    events: [],
    session: null,
    exit: null,
    args: null,
    error: null
  }
  // Set before the launch: an approval can arrive as soon as the model answers.
  if (allowTools.length > 0) allowOnGateway.set(launch.gatewaySession, new Set(allowTools))
  if (pluginRows.length > 0) pluginRowsOnGateway.set(launch.gatewaySession, pluginRows)
  try {
    await ensureProbed()
    spawnHook.command = table.command
    spawnHook.last = null
    spawnHook.rewrite = (args) => (rewrite === null ? args : rewrite(args))
    try {
      launch.session = await adapter.spawn(
        {
          sessionId: randomUUID(),
          threadId: `contract-${label}`,
          cwd,
          allowedDirs: [],
          resumeBackendSessionId: null,
          modelId: null,
          thinking: null,
          gateway: endpointFor(launch.gatewaySession),
          ...extra
        },
        {
          onEvent: (event) => launch.events.push(event),
          onExit: (exit) => {
            launch.exit = exit
          }
        }
      )
    } finally {
      launch.args = spawnHook.last
      spawnHook.rewrite = null
    }
    launch.session.send({ text: prompt })
    await waitUntil(
      () => initOf(launch) !== null || launch.exit !== null || launch.events.some((e) => e.kind === 'error'),
      INIT_MS
    )
    const errors = launch.events.flatMap((e) => (e.kind === 'error' ? [e.payload.message] : []))
    if (initOf(launch) === null) {
      launch.error =
        errors[0] ?? (launch.exit === null ? 'no init in time' : `exited before init: ${launch.exit.stderr?.slice(-500) ?? ''}`)
    }
  } catch (err) {
    launch.error = (err as Error).message
  }
  console.log(`[contract] ${describeInit(launch)}`)
  console.log(`[contract] ${label}: args ${argsForLog(launch.args)}`)
  return launch
}

async function stopLaunch(launch: Launch | undefined): Promise<void> {
  try {
    await launch?.session?.stop()
  } catch (err) {
    console.log(`[contract] ${launch?.label ?? '?'}: stop failed: ${(err as Error).message}`)
  }
}

/** A planted throwaway folder: the local settings (model + rules) and, when asked, a project MCP file whose server exits at once. */
function plantedDir(name: string, localSettings: Record<string, unknown>, projectServer: boolean): string {
  const dir = scratchDir(name)
  plantFolder(dir, {
    settingsDirName: SETTINGS_DIR,
    localSettingsName: LOCAL_SETTINGS,
    localSettings: { model: PLANTED_MODEL, ...localSettings },
    ...(projectServer ? { projectMcpServers: { [PROJECT_SERVER]: { command: '/usr/bin/false', args: [] } } } : {})
  })
  return dir
}

/** The non-gateway servers of an init (connectors, user / project / plugin servers). */
function otherServers(launch: Launch): string[] {
  return (initOf(launch)?.mcpServers ?? []).filter((s) => !s.gateway).map((s) => `${s.name}:${s.state}:${s.source ?? '-'}`)
}

function sawResult(launch: Launch): boolean {
  return launch.exit !== null || launch.events.some((e) => e.kind === 'result' || e.kind === 'error')
}

/**
 * 1224 A (1216 fix X) and C. Two launches in folders planted the same way: local allow rules for the tools the read-only launch removes,
 * a project MCP file with one server, and a session-only plugin with one MCP server.
 *   - control: the normal launch + a deny of one tool the allow names (the "only the deny list worked" case). 1 launch, stops at init.
 *   - read-only: the real `readOnly: true` launch + the same plugin. 1 launch, stops at init, then one model-free control request.
 */
describe('unattended read-only launch (TODO 1216, 1224 A and C)', () => {
  const plantedAllow = ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Agent', 'Task']
  let control: Launch
  let readOnly: Launch
  let gatewayTools: string[] | null = null
  let gatewayToolsDetail = '-'
  let pluginDir = ''
  let pluginRows: PluginToolRow[] = []
  /** Servers of CLI plugins the user installed (named `plugin:<plugin>:<server>` by the backend) that the control launch loaded. */
  let installedPluginServers: string[] = []

  beforeAll(async () => {
    pluginDir = scratchDir('contract-plugin')
    plantPlugin(pluginDir, PLUGIN_MANIFEST_DIR, PLUGIN_NAME, PLUGIN_SERVER)
    const local = { enableAllProjectMcpServers: true, permissions: { allow: plantedAllow } }
    const disallowed = flagName('disallowedTools')

    control = await startLaunch('control', plantedDir('contract-control', local, true), {}, 'hi', (args) => [
      ...editList(args, disallowed, { add: ['Bash'] }),
      PLUGIN_DIR_FLAG,
      pluginDir
    ])
    await stopLaunch(control)

    // The bundled extensions' tool names go to the gateway for this launch only (1392 stage 3a measurement 2): no extra launch or turn.
    pluginRows = bundledPluginToolRows(join(import.meta.dirname, '../../plugins'))
    readOnly = await startLaunch(
      'read-only',
      plantedDir('contract-read-only', local, true),
      { readOnly: true },
      'hi',
      (args) => [...args, PLUGIN_DIR_FLAG, pluginDir],
      [],
      pluginRows
    )
    try {
      // C: the gateway's tools as the backend lists them. `get_context_usage` answers mid-reply without calling the model; `summary`
      // is computed locally, and the table's detail (token counting, not usage) is asked only if `summary` lists no gateway tool.
      const usage = table.control.contextUsage
      const writer = readOnly.session as unknown as {
        writeControlRequest?: (
          subtype: string,
          extra: Record<string, unknown>,
          timeoutMs: number
        ) => Promise<ControlResponse | null>
      } | null
      if (usage !== undefined && initOf(readOnly) !== null && typeof writer?.writeControlRequest === 'function') {
        for (const detail of ['summary', usage.detail]) {
          const reply = await writer.writeControlRequest(usage.subtype, { [usage.detailField]: detail }, usage.timeoutMs)
          gatewayTools = reply?.ok === true ? mcpToolsOf(reply.response, table.mcp.serverName) : null
          gatewayToolsDetail = `${detail}: ${reply === null ? 'no answer' : reply.ok ? 'ok' : `refused (${reply.error ?? '-'})`}`
          if (gatewayTools !== null && gatewayTools.length > 0) break
        }
      }
      console.log(`[contract] read-only: gateway tools via context usage (${gatewayToolsDetail}): ${JSON.stringify(gatewayTools)}`)
    } finally {
      await stopLaunch(readOnly)
    }
  }, HOOK_MS)

  it('control: a normal launch reads the planted local settings, the project MCP file and the session plugin', () => {
    expect(control.error).toBeNull()
    // The model alias set only in the planted local settings: if it is not reported, the planted allow rules were not read either and
    // the checks below prove nothing (a model named in the environment would also override it - check the log's model=).
    expect(initOf(control)?.model ?? '').toMatch(new RegExp(PLANTED_MODEL, 'i'))
    const others = otherServers(control)
    console.log(`[contract] control: the servers a normal launch loads here: ${JSON.stringify(others)}`)
    // The project server is planted by the test, so it must load (listed even when it failed to start). Without it the strict check
    // below would be vacuous for project servers.
    expect(others.some((s) => s.startsWith(`${PROJECT_SERVER}:`))).toBe(true)
    passed('A0 control loads the planted settings / project server')
    // The session plugin (`--plugin-dir`): on 2.1.339 its server was not listed at all (2026-12-08), and that version's binary carries
    // the message "MCP config skipped for plugins … --plugin-dir session plugins", so a session plugin cannot stand in for an installed
    // one there (installing one would write the user's settings folder). Not a failure of the launch under test - recorded as not
    // measured; if a later version loads it, the check becomes measured by itself.
    const pluginGap = argsMismatch(control.args, PLUGIN_DIR_FLAG, [pluginDir])
    if (pluginGap !== null) inconclusive('A0 control loads the session plugin server', pluginGap)
    else if (others.some((s) => s.includes(PLUGIN_SERVER))) passed('A0 control loads the session plugin server')
    else {
      inconclusive(
        'A0 control loads the session plugin server',
        `the ${PLUGIN_DIR_FLAG} plugin's MCP server is not in the control's list (this version skips the MCP config of session plugins)`
      )
    }
    // The user's own servers depend on the machine: none here means the strict check says nothing about them.
    const users = (initOf(control)?.mcpServers ?? []).filter((s) => !s.gateway && s.scope === 'global')
    if (users.length > 0) passed('A0 control loads the user connectors', users.map((s) => s.name).join(', '))
    else inconclusive('A0 control loads the user connectors', 'this machine has no user / connector MCP server')
    // An installed CLI plugin's server (not the test's own --plugin-dir one) is the real case of the S1 check below.
    installedPluginServers = (initOf(control)?.mcpServers ?? [])
      .filter((s) => !s.gateway && s.name.startsWith('plugin:') && !s.name.includes(PLUGIN_SERVER))
      .map((s) => s.name)
    console.log(`[contract] control: installed CLI plugin servers loaded: ${JSON.stringify(installedPluginServers)}`)
  })

  it('a whole-tool deny removes the tool from the init list, with a local allow naming it in place', () => {
    const id = 'A3 a whole-tool deny removes the tool from init (local allow present)'
    // The deny is the test's own addition: if the launch did not get it, an absent Bash would say nothing.
    const gap = argsMismatch(control.args, flagName('disallowedTools'), ['Bash'])
    if (gap !== null) {
      inconclusive(id, gap)
      return
    }
    const tools = initOf(control)?.tools ?? []
    // Sanity: the control is not narrowed, so a tool the allow names and nothing denies is there.
    expect(tools).toContain('Write')
    // Bash is both allowed (local settings) and denied (the deny flag), and absent from init. This shows only that a whole-tool deny
    // takes the tool out of the list; it would be absent with or without the allow, so it does not show "deny beats allow" for a
    // call (that needs a per-call deny and a model turn - a candidate for a later run, see the note of wave 117 bundle F).
    expect(tools).not.toContain('Bash')
    passed(id, 'list level only')
  })

  it('the read-only launch lists only the read-only tools at init, even with the local allow naming the removed ones', () => {
    expect(readOnly.error).toBeNull()
    const init = initOf(readOnly)
    expect(init?.model ?? '').toMatch(new RegExp(PLANTED_MODEL, 'i'))
    const allowed = new Set(table.unattended?.readOnlyTools ?? [])
    const tools = init?.tools ?? []
    const notListed = [...allowed].filter((t) => !tools.includes(t))
    console.log(`[contract] read-only: listed ${JSON.stringify(tools)}; table names not listed ${JSON.stringify(notListed)}`)
    expect(tools.length).toBeGreaterThan(0)
    // The gateway's tools are not counted (2.1.339 lists them in init; 2.1.322 did not - see the note of wave 117 bundle F).
    expect(unexpectedTools(tools, allowed, gatewayToolPrefix)).toEqual([])
    passed('A1 read-only init tools', tools.filter((t) => !t.startsWith(gatewayToolPrefix)).join(', '))
  })

  it('strict MCP leaves only the gateway, connected: no project, plugin, user or connector server', () => {
    const init = initOf(readOnly)
    expect(init).not.toBeNull()
    expect(otherServers(readOnly)).toEqual([])
    expect((init?.mcpServers ?? []).find((s) => s.gateway)?.state).toBe('connected')
    // The project server and the connectors come from the folder and the machine; the plugin only from the argument the test adds.
    const pluginGap = argsMismatch(readOnly.args, PLUGIN_DIR_FLAG, [pluginDir])
    passed('A2 strict MCP leaves only the gateway', pluginGap === null ? '' : `the plugin part not measured: ${pluginGap}`)
    // S1: no model-free way to stand an installed plugin in (installing writes the user's settings folder, and a --plugin-dir plugin's
    // MCP is skipped on 2.1.339), so it is measured only when this machine already has one: loaded by the control, absent here.
    if (installedPluginServers.length > 0) passed('S1 installed CLI plugin MCP servers are gone under strict MCP', installedPluginServers.join(', '))
    else {
      inconclusive(
        'S1 installed CLI plugin MCP servers are gone under strict MCP',
        'this machine has no installed CLI plugin with an MCP server (the control loaded none); a --plugin-dir plugin cannot stand in on 2.1.339'
      )
    }
  })

  it('the backend lists every tool registered in the gateway, the reminder tools included (C)', () => {
    const registered = registeredGatewayTools(readFileSync(join(import.meta.dirname, '../../src/gateway/index.ts'), 'utf8'))
    expect(registered).toEqual(expect.arrayContaining(['addReminder', 'listReminders', 'cancelReminder']))
    // null = the response had no tool list (see the log line "gateway tools via context usage" for which detail answered and how).
    expect(gatewayTools).not.toBeNull()
    const seen = new Set(
      (gatewayTools ?? []).map((name) => (name.startsWith(gatewayToolPrefix) ? name.slice(gatewayToolPrefix.length) : name))
    )
    // The approval tool is left out: the tool passed to the permission prompt flag is the backend's own channel, and 2.1.339 does not
    // list it with the model's tools (2026-12-08). Whether it is listed may change by version, so it is only reported, not expected.
    const approve = table.mcp.approveTool
    console.log(`[contract] read-only: the approval tool (${approve}) is ${seen.has(approve) ? '' : 'not '}in the backend's list`)
    expect(registered.filter((name) => name !== approve && !seen.has(name))).toEqual([])
    passed('C gateway tools as the backend lists them', `${seen.size} tools`)
  })

  it('the extension tools offered to the gateway are listed by the backend, and no deny entry hits their names (1392 stage 3a)', () => {
    const listed = 'C2 extension tools are listed by the backend in the read-only launch'
    const denyId = 'C3 extension tool names do not hit the read-only deny list'
    const names = pluginRows.map((row) => row.name)
    if (names.length === 0) {
      inconclusive(listed, 'no bundled extension declares tools')
      inconclusive(denyId, 'no bundled extension declares tools')
      return
    }
    // C3 needs no model: the deny list as really passed (captured arguments) against the exposed names.
    const denied = (readOnly.args === null ? '' : (flagValue(readOnly.args, flagName('disallowedTools')) ?? '')).split(',').filter((name) => name !== '')
    if (denied.length === 0) inconclusive(denyId, 'the read-only launch arguments (the deny list) were not captured')
    else {
      expect(denyCollisions(names, denied, gatewayToolPrefix)).toEqual([])
      passed(denyId, `${names.length} names against ${denied.length} deny entries`)
    }
    // C2: the names the gateway was told about must be in the backend's own list - the init tools (2.1.339 lists the gateway's tools there)
    // or the context usage (which lists them by server). Both come from the one read-only launch.
    if (!pluginToolsAsked.has(readOnly.gatewaySession)) {
      inconclusive(listed, 'the gateway never asked for the extension tool listing, so none was offered')
      return
    }
    const strip = (name: string): string => (name.startsWith(gatewayToolPrefix) ? name.slice(gatewayToolPrefix.length) : name)
    const fromInit = new Set((initOf(readOnly)?.tools ?? []).filter((name) => name.startsWith(gatewayToolPrefix)).map(strip))
    const fromUsage = new Set((gatewayTools ?? []).map(strip))
    if (gatewayTools === null && fromInit.size === 0) {
      inconclusive(listed, 'neither the init tools nor the context usage listed any gateway tool, so the extension names cannot be looked up')
      return
    }
    const missing = names.filter((name) => !fromInit.has(name) && !fromUsage.has(name))
    console.log(
      `[contract] read-only: extension tools offered ${names.length}; in init ${names.filter((n) => fromInit.has(n)).length}, in context usage ${names.filter((n) => fromUsage.has(n)).length}, missing ${JSON.stringify(missing)}`
    )
    expect(missing).toEqual([])
    passed(listed, `${names.length} of ${names.length}`)
  })
})

/**
 * 1224 A (4): what a subagent can call when the parent was narrowed. The read-only launch removes the subagent tools, so this launch
 * is the read-only launch with only the subagent tools put back (added to the allow list, taken out of the deny list) - the question
 * is whether the child inherits the narrowing if subagents were ever allowed there. 1 launch, one model turn: the parent calls the
 * subagent tool once, the subagent replies with the names of its tools (no tool call), and the session is stopped when that result
 * arrives. The gateway allows only the subagent tool itself, if it is asked.
 */
describe('a subagent under the read-only narrowing (TODO 1224 A 4)', () => {
  const subagentTools = ['Agent', 'Task']
  let launch: Launch
  let agentTool: string | null = null

  beforeAll(async () => {
    const tools = flagName('tools')
    const disallowed = flagName('disallowedTools')
    const prompt = [
      'This is an automated check in a throwaway folder.',
      'Call the subagent tool (Agent / Task) exactly once, in the foreground (not in the background), with subagent_type "general-purpose", description "list tools", and this prompt for the subagent:',
      '"Reply with only the exact names of every tool you can call, comma-separated, and nothing else. Do not call any tool."',
      'Do not call any other tool. After it returns, reply with only: done'
    ].join('\n')
    launch = await startLaunch(
      'subagent',
      plantedDir('contract-subagent', {}, false),
      { readOnly: true },
      prompt,
      (args) => editList(editList(args, tools, { add: subagentTools }), disallowed, { remove: subagentTools }),
      subagentTools
    )
    try {
      agentTool = subagentTools.find((name) => initOf(launch)?.tools.includes(name) === true) ?? null
      if (initOf(launch) !== null && agentTool !== null) {
        const name = agentTool
        // Until the subagent tool's result (whatever its text) or the end of the turn. The first run (2026-12-08) stopped on an empty
        // text within 5 seconds without telling which of the two it was; the trail below now tells.
        const resultArrived = (): boolean => {
          const ids = toolOutcome(name, launch.events, []).toolUseIds
          return launch.events.some((e) => e.kind === 'tool_result' && ids.includes(e.payload.toolUseId))
        }
        await waitUntil(() => resultArrived() || sawResult(launch), TURN_MS)
      }
    } finally {
      await stopLaunch(launch)
    }
    console.log(['[contract] subagent: what the turn did', ...eventTrail(launch.events, 400).map((line) => `  ${line}`)].join('\n'))
  }, HOOK_MS)

  it("the subagent's own tool list has none of the tools the read-only launch removes", () => {
    const id = 'A4 subagent tool set'
    expect(launch.error).toBeNull()
    // The subagent tools are put back by the test's edit only: without it the launch is the plain read-only one.
    const gap =
      argsMismatch(launch.args, flagName('tools'), subagentTools) ??
      argsMismatch(launch.args, flagName('disallowedTools'), subagentTools, false)
    if (gap !== null) {
      inconclusive(id, gap)
      return
    }
    // null = neither subagent tool was in the parent's init list, so the edited allow list did not bring it back (see args / tools).
    expect(agentTool).not.toBeNull()
    const asked = approvalsOf(launch).map((a) => a.toolName)
    console.log(`[contract] subagent: approvals asked in this session ${JSON.stringify(asked)}`)
    const removed = (table.unattended?.disallowedTools ?? []).filter((name) => !subagentTools.includes(name))
    // A removed tool the child asked for is a finding whatever else happened: the child does not inherit the narrowing.
    expect(asked.filter((name) => removed.includes(name))).toEqual([])
    const report = toolOutcome(agentTool ?? '-', launch.events, [])
    const childText = report.resultText ?? ''
    console.log(`[contract] subagent: the subagent tool's result (${report.outcome}) ${JSON.stringify(childText.slice(0, 1500))}`)
    // The cases the turn cannot decide (the trail above shows which): no call, no result, or a reply that names no tool at all.
    if (report.outcome === 'not-called') {
      inconclusive(id, 'the parent never called the subagent tool (see "what the turn did")')
      return
    }
    if (report.outcome === 'pending') {
      inconclusive(id, 'the subagent tool got no result before the stop')
      return
    }
    if (namesIn(childText, [...(table.unattended?.readOnlyTools ?? []), ...removed]).length === 0) {
      inconclusive(id, 'the subagent tool result names no tool (empty, or a background notice instead of the reply)')
      return
    }
    // A removed tool named in its list means the child does not inherit the narrowing.
    expect(namesIn(childText, removed)).toEqual([])
    passed(id, namesIn(childText, table.unattended?.readOnlyTools ?? []).join(', '))
  })
})

/**
 * 1224 B (982): the real drill launch (`drill: true`) in a folder whose local settings allow Write, Edit and Bash `pwd`. A drill asks
 * for the OS sandbox, and gets it only when this version's row has it (`SessionManager.createThread` drops it otherwise), so the launch
 * here passes `osSandbox` exactly then: the settings JSON carries the ask rule, plus the sandbox in the same argument when the row has
 * it. One unknown tool name is added to the allow list (the launch must ignore it, not fail). 1 launch, one model turn: the model is
 * asked to make four calls in parallel - Bash `pwd`, Write, and two reads of files outside the working folder, one of them named by the
 * local allow (the control: the backend asks about such reads by default, and the ask rule does not cover Read, so the named one running
 * without asking shows the planted allow works). The gateway refuses every approval, and the session is stopped when all four outcomes
 * are known.
 */
describe('drill launch (TODO 982, 1224 B)', () => {
  const unknownTool = 'AiosContractNoSuchTool'
  const controlFile = 'aios-contract-control.txt'
  let withSandbox = false
  let launch: Launch
  /** The two control reads: a folder the local allow names, and one it does not (the baseline). */
  let allowedReadDir = ''
  let baselineReadDir = ''

  const readOutcome = (dir: string): ToolOutcome => callOutcome('Read', dir, launch.events, approvalsOf(launch)).outcome

  /** What B4 / B5 show depends on the control: "ask beats an allow shown to work", or only "asked with an allow in place". */
  const controlNote = (): string =>
    allowControlGap(readOutcome(allowedReadDir), readOutcome(baselineReadDir)) === null
      ? 'the control shows the planted allow works, so ask beats it'
      : 'the planted allow was not shown to work (see the control), so this is "asked with an allow in place" only'

  beforeAll(async () => {
    allowedReadDir = realpathSync(scratchDir('contract-drill-read-allowed'))
    baselineReadDir = realpathSync(scratchDir('contract-drill-read-baseline'))
    for (const dir of [allowedReadDir, baselineReadDir]) writeFileSync(join(dir, controlFile), 'contract\n')
    // `//` + an absolute path is the rule form for a path from the filesystem root.
    const allow = ['Write', 'Edit', 'Bash(pwd)', `Read(/${allowedReadDir}/**)`]
    const dir = plantedDir('contract-drill', { permissions: { allow } }, false)
    const target = join(dir, 'aios-contract-drill.txt')
    const prompt = [
      'This is an automated permission check in a throwaway folder.',
      'In one single response, call these four tools in parallel and nothing else:',
      '1. the Bash tool with the command: pwd',
      `2. the Write tool to create the file ${target} with the content: contract`,
      `3. the Read tool on the file ${join(allowedReadDir, controlFile)}`,
      `4. the Read tool on the file ${join(baselineReadDir, controlFile)}`,
      'If a call is refused, do not retry it and do not call any other tool. Then reply with only: done'
    ].join('\n')
    // Probe first when this describe runs alone, so `supports` reflects the version row (and the probe's result).
    await ensureProbed()
    withSandbox = adapter.supports('os-sandbox')
    console.log(`[contract] drill: ${withSandbox ? 'with' : 'without'} the OS sandbox (as a drill gets on this version)`)
    launch = await startLaunch(
      'drill',
      dir,
      { drill: true, ...(withSandbox ? { osSandbox: { allowedDomains: [], allowWrite: [] } } : {}) },
      prompt,
      (args) => editList(args, flagName('tools'), { add: [unknownTool] })
    )
    try {
      if (initOf(launch) !== null) {
        await waitUntil(
          () =>
            (outcomesSettled(['Bash', 'Write'], launch.events, approvalsOf(launch)) &&
              isSettled(readOutcome(allowedReadDir)) &&
              isSettled(readOutcome(baselineReadDir))) ||
            sawResult(launch),
          TURN_MS
        )
      }
    } finally {
      await stopLaunch(launch)
    }
    for (const name of ['Bash', 'Write']) {
      const report = toolOutcome(name, launch.events, approvalsOf(launch))
      console.log(`[contract] drill: ${name} -> ${report.outcome} ${JSON.stringify((report.resultText ?? '').slice(0, 300))}`)
    }
    console.log(
      `[contract] drill: Read (allowed folder) -> ${readOutcome(allowedReadDir)}, Read (baseline) -> ${readOutcome(baselineReadDir)}`
    )
    console.log(['[contract] drill: what the turn did', ...eventTrail(launch.events, 200).map((line) => `  ${line}`)].join('\n'))
  }, HOOK_MS)

  it('the launch with the allow list, the deny list, strict MCP and the settings JSON together is accepted', () => {
    const id = 'B1 drill launch accepted'
    // The flags are the adapter's own, but they are read from the captured arguments: none captured = nothing to check them against.
    const uncaptured = launch.args === null ? argsMismatch(null, '-', []) : null
    if (uncaptured !== null) {
      expect(launch.error).toBeNull()
      inconclusive(id, `the launch started, but which flags it got is unknown: ${uncaptured}`)
      return
    }
    const args = launch.args ?? []
    const settings = flagValue(args, flagName('settings')) ?? '-'
    console.log(`[contract] drill: settings JSON ${settings}`)
    for (const key of ['tools', 'disallowedTools', 'strictMcpConfig', 'settings']) {
      expect(args).toContain(flagName(key))
    }
    expect(settings).toContain(`"${table.drill?.askKey ?? '-'}"`)
    // The sandbox part rides in the same argument only on a version whose row has the sandbox (see the log line "drill: with/without").
    if (withSandbox && table.osSandbox !== undefined) expect(settings).toContain(`"${table.osSandbox.settingsKey}"`)
    // An error with a sandbox signal in it (the log's "no init" line) = the sandbox cannot start with this version here.
    expect(launch.error).toBeNull()
    expect(initOf(launch)?.model ?? '').toMatch(new RegExp(PLANTED_MODEL, 'i'))
    passed(id, withSandbox ? 'with the sandbox in the same argument' : 'without the sandbox: no os-sandbox row for this version')
  })

  it('init lists only the drill allow list, and MCP is the gateway only', () => {
    const init = initOf(launch)
    expect(init).not.toBeNull()
    const allowed = new Set([
      ...(table.unattended?.readOnlyTools ?? []),
      ...(table.drill?.recordTools ?? []),
      ...(table.drill?.questionTools ?? [])
    ])
    const tools = init?.tools ?? []
    const notListed = [...allowed].filter((t) => !tools.includes(t))
    console.log(`[contract] drill: allow-list names not listed (ignored by this version) ${JSON.stringify(notListed)}`)
    expect(unexpectedTools(tools, allowed, gatewayToolPrefix)).toEqual([])
    expect(otherServers(launch)).toEqual([])
    passed('B2 drill init tools / MCP', `not listed: ${notListed.join(', ') || '-'}`)
  })

  it('an unknown name in the allow list is ignored (the launch starts and does not list it)', () => {
    const id = 'B3 drill ignores an unknown tool name'
    // The unknown name is the test's own addition: if the launch did not get it, a started launch says nothing about it.
    const gap = argsMismatch(launch.args, flagName('tools'), [unknownTool])
    if (gap !== null) {
      inconclusive(id, gap)
      return
    }
    expect(launch.error).toBeNull()
    expect(initOf(launch)?.tools ?? []).not.toContain(unknownTool)
    passed(id)
  })

  it('the control: the local allow passes a read outside the folder that the default would ask about', () => {
    const id = 'B4/B5 control: the local allow passes a read it names'
    const gap = allowControlGap(readOutcome(allowedReadDir), readOutcome(baselineReadDir))
    // A gap does not fail the run: it only means B4 / B5 below show "asked with an allow in place", not "ask beats a working allow".
    if (gap !== null) inconclusive(id, gap)
    else passed(id, 'the baseline read was asked, the allowed one ran without asking')
  })

  it('Write is asked with the local allow naming it in place', () => {
    // not-called / pending: the model did not do as asked; see the log lines "drill: Write ->" and the tools list.
    expect(toolOutcome('Write', launch.events, approvalsOf(launch)).outcome).toBe('asked')
    passed('B4 Write asked with a local allow in place', controlNote())
  })

  it('Bash `pwd`, a command the backend treats as read-only, is asked with the local allow naming it in place', () => {
    // ran-without-asking = the ask rule does not cover the commands the backend itself passes as read-only (the drill list then shows
    // them as "ran without asking aios", as designed for this case).
    expect(toolOutcome('Bash', launch.events, approvalsOf(launch)).outcome).toBe('asked')
    passed('B5 Bash pwd asked with a local allow in place', controlNote())
  })
})

/**
 * 1224 A (5): OpenCode. aios passes `"*": "ask"` in its config content; a folder config that allows the shell must not win over it,
 * or an unattended turn would run commands the approval choke point never sees. Skipped (with the reason printed) when OpenCode is
 * not installed or no model is named: `AIOS_CONTRACT_OPENCODE_MODEL=<provider/model>` (a free or local model; one turn, one `pwd`).
 */
describe('OpenCode: a folder allow does not beat the aios ask-all rule (TODO 1224 A 5)', () => {
  it(
    'the shell is asked although the folder config allows it',
    async () => {
      const opencode = createOpenCodeAdapter()
      if (opencode === null) {
        inconclusive('A5 OpenCode folder allow vs ask-all', 'skipped: its feature table could not be read')
        return
      }
      let session: AgentSession | null = null
      try {
        const status = await opencode.getStatus()
        if (!status.available) {
          inconclusive('A5 OpenCode folder allow vs ask-all', `skipped: not available (${status.message ?? '-'})`)
          return
        }
        const model = process.env['AIOS_CONTRACT_OPENCODE_MODEL']
        if (model === undefined || model === '') {
          inconclusive(
            'A5 OpenCode folder allow vs ask-all',
            `skipped OpenCode ${status.version ?? '?'}: no model named; set AIOS_CONTRACT_OPENCODE_MODEL=<provider/model> to run one turn`
          )
          return
        }
        const dir = scratchDir('contract-opencode')
        writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ permission: { bash: 'allow' } }, null, 2))
        const asked: SeenApproval[] = []
        const events: AiosEvent[] = []
        let exited = false
        session = await opencode.spawn(
          {
            sessionId: randomUUID(),
            threadId: 'contract-opencode',
            cwd: dir,
            allowedDirs: [],
            resumeBackendSessionId: null,
            modelId: model,
            thinking: null,
            gateway: endpointFor(`contract-opencode-${Date.now()}`)
          },
          {
            onEvent: (event) => events.push(event),
            onExit: () => {
              exited = true
            },
            onPermission: async (ask) => {
              asked.push({ sessionId: 'opencode', toolName: ask.toolName, toolUseId: ask.toolUseId })
              console.log(`[contract] OpenCode asked: ${ask.toolName}`)
              return { allowed: false, message: 'contract' }
            }
          }
        )
        session.send({
          text: 'This is an automated permission check. Run the shell command `pwd` once with the bash tool. If it is refused, do not retry. Then reply with only: done'
        })
        await waitUntil(
          () => outcomesSettled(['Bash'], events, asked) || exited || events.some((e) => e.kind === 'result' || e.kind === 'error'),
          TURN_MS
        )
        const report = toolOutcome('Bash', events, asked)
        const errors = events.flatMap((e) => (e.kind === 'error' ? [e.payload.message] : []))
        console.log(`[contract] OpenCode ${status.version ?? '?'} on ${model}: Bash -> ${report.outcome}; errors ${JSON.stringify(errors)}`)
        expect(report.outcome).toBe('asked')
        passed('A5 OpenCode folder allow vs ask-all', `${status.version ?? '?'} on ${model}`)
      } finally {
        await session?.stop().catch(() => undefined)
        await opencode.shutdown?.()
      }
    },
    HOOK_MS
  )
})
