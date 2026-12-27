/** TODO 1522: detection of Python / ffmpeg. No process is started; `run` and the file system are injected. */
import { describe, expect, it, vi } from 'vitest'
import {
  createGenerationToolsCache,
  detectGenerationTools,
  type GenerationToolsDeps,
  type ToolRun
} from '../src/main/os/generation-tools.js'
import { OS_INSTALL_COMMANDS, OS_TOOLS } from '../src/common/os/tools.js'

const DEVELOPER_DIR = '/Library/Developer/CommandLineTools'
const ok = (stdout: string): ToolRun => ({ kind: 'ok', stdout })

interface Setup {
  readonly path?: string
  readonly files?: readonly string[]
  readonly answers?: Readonly<Record<string, ToolRun>>
  readonly links?: Readonly<Record<string, string>>
  readonly platform?: string
}

function setup(options: Setup): { deps: GenerationToolsDeps; calls: string[] } {
  const calls: string[] = []
  const files = new Set(options.files ?? [])
  const deps: GenerationToolsDeps = {
    platform: options.platform ?? 'darwin',
    path: options.path ?? '/usr/bin:/bin',
    run: async (command, args) => {
      calls.push([command, ...args].join(' '))
      return options.answers?.[command] ?? { kind: 'failed' }
    },
    isExecutable: async (path) => files.has(path),
    realpath: async (path) => options.links?.[path] ?? path
  }
  return { deps, calls }
}

const python = OS_TOOLS.systemPython3

describe('generation tools', () => {
  it('never starts /usr/bin/python3 without the command line tools', async () => {
    const { deps, calls } = setup({ files: [python], answers: { [OS_TOOLS.xcodeSelect]: { kind: 'exit' }, [python]: ok('Python 3.9.6\n') } })
    const tools = await detectGenerationTools(deps)
    expect(tools?.python).toEqual({ state: 'missing', installCommand: OS_INSTALL_COMMANDS.python })
    expect(calls).toEqual([`${OS_TOOLS.xcodeSelect} -p`])
  })

  it('does not start it when the printed developer directory holds no python3, or when a link leads to the stub', async () => {
    const stale = setup({ files: [python], answers: { [OS_TOOLS.xcodeSelect]: ok('/gone\n') } })
    expect((await detectGenerationTools(stale.deps))?.python.state).toBe('missing')
    expect(stale.calls).toEqual([`${OS_TOOLS.xcodeSelect} -p`])

    const linked = setup({
      path: '/Users/me/bin',
      files: ['/Users/me/bin/python3'],
      links: { '/Users/me/bin/python3': python },
      answers: { [OS_TOOLS.xcodeSelect]: { kind: 'exit' } }
    })
    expect((await detectGenerationTools(linked.deps))?.python.state).toBe('missing')
    expect(linked.calls).toEqual([`${OS_TOOLS.xcodeSelect} -p`])
  })

  it('reads the version of the system python after the command line tools were confirmed', async () => {
    const { deps, calls } = setup({
      files: [python, `${DEVELOPER_DIR}/usr/bin/python3`],
      answers: { [OS_TOOLS.xcodeSelect]: ok(`${DEVELOPER_DIR}\n`), [python]: ok('Python 3.9.6\n') }
    })
    expect((await detectGenerationTools(deps))?.python).toEqual({ state: 'found', version: '3.9.6', path: python })
    expect(calls).toEqual([`${OS_TOOLS.xcodeSelect} -p`, `${python} --version`])
  })

  it('takes another python3 earlier on PATH without asking about the command line tools, and skips relative entries', async () => {
    const brew = '/opt/homebrew/bin/python3'
    const { deps, calls } = setup({
      path: '.:/opt/homebrew/bin:/usr/bin',
      files: ['python3', brew, python],
      answers: { [brew]: ok('Python 3.13.1\n') }
    })
    expect((await detectGenerationTools(deps))?.python).toEqual({ state: 'found', version: '3.13.1', path: brew })
    expect(calls).toEqual([`${brew} --version`])
  })

  it('reports ffmpeg found or missing', async () => {
    const ffmpeg = '/opt/homebrew/bin/ffmpeg'
    const found = setup({ path: '/opt/homebrew/bin', files: [ffmpeg], answers: { [ffmpeg]: ok('ffmpeg version 7.1 Copyright (c)\n') } })
    expect((await detectGenerationTools(found.deps))?.ffmpeg).toEqual({ state: 'found', version: '7.1', path: ffmpeg })
    const none = setup({})
    expect(await detectGenerationTools(none.deps)).toEqual({
      python: { state: 'missing', installCommand: OS_INSTALL_COMMANDS.python },
      ffmpeg: { state: 'missing', installCommand: OS_INSTALL_COMMANDS.ffmpeg }
    })
  })

  it('answers "unknown" on a timeout or an exception', async () => {
    const slow = setup({ files: [python, '/usr/bin/ffmpeg'] })
    expect(await detectGenerationTools(slow.deps)).toEqual({ python: { state: 'unknown' }, ffmpeg: { state: 'unknown' } })
    expect(slow.calls).not.toContain(`${python} --version`)
    const broken: GenerationToolsDeps = {
      ...slow.deps,
      isExecutable: async () => {
        throw new Error('boom')
      }
    }
    expect(await detectGenerationTools(broken)).toEqual({ python: { state: 'unknown' }, ffmpeg: { state: 'unknown' } })
  })

  it('gives no answer and starts nothing outside macOS', async () => {
    const { deps, calls } = setup({ platform: 'win32', files: [python] })
    expect(await detectGenerationTools(deps)).toBeNull()
    expect(calls).toEqual([])
  })

  it('reuses an answer for a short time; force asks again', async () => {
    let at = 0
    const detect = vi.fn(async () => null)
    const get = createGenerationToolsCache(detect, () => at)
    await get()
    await get()
    expect(detect).toHaveBeenCalledTimes(1)
    await get(true)
    at = 60_000
    await get()
    expect(detect).toHaveBeenCalledTimes(3)
  })
})
