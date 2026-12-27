/**
 * OS layer (TODO 1522): whether Python and ffmpeg can be used by a conversation's child process.
 *
 * - They are looked up on the `PATH` handed to child processes (`process.env.PATH`, after `widenPathForGuiLaunch`), not on a fixed list.
 * - **The system `python3` is never started before the command line tools are known to be there**: without them it opens the OS install
 *   dialog. The check is `xcode-select -p` plus the presence of `python3` in the directory it prints (a stale directory would also prompt).
 * - A failure or timeout is "unknown"; nothing throws. Only macOS is answered (null elsewhere; the Windows version is TODO 899).
 */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import type { GenerationToolStatus, GenerationTools } from '@shared/generation-tools.js'
import { hostPlatform, isMac } from '../../common/os/platform.js'
import { OS_INSTALL_COMMANDS, OS_TOOLS } from '../../common/os/tools.js'

const RUN_TIMEOUT_MS = 5000
/** How long one answer is reused (opening settings again must not start the processes again). */
const CACHE_MS = 30_000

export type ToolRun =
  | { readonly kind: 'ok'; readonly stdout: string }
  /** The command ran and exited with a non-zero status. */
  | { readonly kind: 'exit' }
  /** It could not be started, or it was cut off. */
  | { readonly kind: 'failed' }

export interface GenerationToolsDeps {
  readonly platform: string
  /** The `PATH` of the child processes. */
  readonly path: string
  run(command: string, args: readonly string[]): Promise<ToolRun>
  isExecutable(path: string): Promise<boolean>
  realpath(path: string): Promise<string>
}

function runTool(command: string, args: readonly string[]): Promise<ToolRun> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 64 },
      (err, stdout) => {
        if (err === null) resolve({ kind: 'ok', stdout: String(stdout) })
        else resolve(typeof err.code === 'number' ? { kind: 'exit' } : { kind: 'failed' })
      }
    )
  })
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultDeps(): GenerationToolsDeps {
  return {
    platform: hostPlatform(),
    path: process.env['PATH'] ?? '',
    run: runTool,
    isExecutable: isExecutableFile,
    realpath: (path) => realpath(path)
  }
}

/** The first executable of that name on `PATH`. Relative entries are skipped (they would resolve against the app's own cwd). */
async function findOnPath(name: string, deps: GenerationToolsDeps): Promise<string | null> {
  for (const dir of deps.path.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (await deps.isExecutable(candidate)) return candidate
  }
  return null
}

async function readVersion(
  path: string,
  flag: string,
  pattern: RegExp,
  deps: GenerationToolsDeps
): Promise<GenerationToolStatus> {
  const result = await deps.run(path, [flag])
  if (result.kind !== 'ok') return { state: 'unknown' }
  return { state: 'found', version: pattern.exec(result.stdout)?.[1] ?? null, path }
}

async function detectPython(deps: GenerationToolsDeps): Promise<GenerationToolStatus> {
  const missing: GenerationToolStatus = { state: 'missing', installCommand: OS_INSTALL_COMMANDS.python }
  const path = await findOnPath('python3', deps)
  if (path === null) return missing
  // A link to the system stub is the system stub.
  if ((await deps.realpath(path)) === OS_TOOLS.systemPython3) {
    const selected = await deps.run(OS_TOOLS.xcodeSelect, ['-p'])
    if (selected.kind === 'failed') return { state: 'unknown' }
    if (selected.kind === 'exit') return missing
    const developerDir = selected.stdout.trim()
    if (developerDir === '' || !(await deps.isExecutable(join(developerDir, 'usr', 'bin', 'python3')))) return missing
  }
  return readVersion(path, '--version', /^Python (\S+)/, deps)
}

async function detectFfmpeg(deps: GenerationToolsDeps): Promise<GenerationToolStatus> {
  const path = await findOnPath('ffmpeg', deps)
  if (path === null) return { state: 'missing', installCommand: OS_INSTALL_COMMANDS.ffmpeg }
  return readVersion(path, '-version', /^ffmpeg version (\S+)/, deps)
}

/** Null where the answer is not known for this OS. */
export async function detectGenerationTools(deps: GenerationToolsDeps = defaultDeps()): Promise<GenerationTools | null> {
  if (!isMac(deps.platform)) return null
  const unknown = (): GenerationToolStatus => ({ state: 'unknown' })
  const [python, ffmpeg] = await Promise.all([detectPython(deps).catch(unknown), detectFfmpeg(deps).catch(unknown)])
  return { python, ffmpeg }
}

/** Reuses one answer for a short time; `force` ("detect again") asks anew. */
export function createGenerationToolsCache(
  detect: () => Promise<GenerationTools | null> = () => detectGenerationTools(),
  now: () => number = Date.now
): (force?: boolean) => Promise<GenerationTools | null> {
  let cached: { readonly at: number; readonly value: Promise<GenerationTools | null> } | null = null
  return (force = false) => {
    if (cached === null || force || now() - cached.at >= CACHE_MS) cached = { at: now(), value: detect() }
    return cached.value
  }
}

export const generationTools = createGenerationToolsCache()
