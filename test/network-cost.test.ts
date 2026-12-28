/**
 * TODO 1535: reading the network cost helper (`src/main/os/network-cost.ts`). Everything that is not a clear answer is an ordinary connection.
 */
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { log } from '../src/common/logger.js'
import { networkHoldReader, parseNetworkCost, runNetworkCostHelper } from '../src/main/os/network-cost.js'
import { makeTestDir, removeTestDir } from './helpers/tmp.js'

const line = (fields: Record<string, unknown>): string => `${JSON.stringify({ ok: true, expensive: false, constrained: false, ...fields })}\n`

afterEach(() => vi.restoreAllMocks())

describe('parseNetworkCost', () => {
  it('reads expensive / constrained / ordinary, and expensive wins when both hold', () => {
    expect(parseNetworkCost(line({}))).toBeNull()
    expect(parseNetworkCost(line({ expensive: true, interfaces: ['wifi'] }))).toBe('expensive')
    expect(parseNetworkCost(line({ constrained: true }))).toBe('constrained')
    expect(parseNetworkCost(line({ expensive: true, constrained: true }))).toBe('expensive')
  })

  it('anything else is not an answer', () => {
    for (const output of ['', 'garbage', 'null', '[]', '1', '{"ok":true}', '{"error":"timeout","ok":false}', line({ expensive: 'true' }), line({ ok: false, expensive: true })]) {
      expect(parseNetworkCost(output)).toBeUndefined()
    }
  })
})

describe('networkHoldReader', () => {
  it('passes the answer on; asks the helper each time', async () => {
    const run = vi.fn(async () => line({ expensive: true }))
    const read = networkHoldReader('/x/helper', { platform: 'darwin', run })
    expect(await read()).toBe('expensive')
    run.mockResolvedValue(line({}))
    expect(await read()).toBeNull()
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('not macOS: ordinary, and the helper is not run', async () => {
    const run = vi.fn(async () => line({ expensive: true }))
    expect(await networkHoldReader('/x/helper', { platform: 'win32', run })()).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('could not run, rejected, or broken output: ordinary, with one warning until it is readable again', async () => {
    const warn = vi.spyOn(log, 'warn')
    let answer: () => Promise<string | null> = async () => null
    const read = networkHoldReader('/x/helper', { platform: 'darwin', run: () => answer() })
    expect(await read()).toBeNull()
    answer = () => Promise.reject(new Error('spawn'))
    expect(await read()).toBeNull()
    answer = async () => 'garbage'
    expect(await read()).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    answer = async () => line({ constrained: true })
    expect(await read()).toBe('constrained')
    answer = async () => null
    expect(await read()).toBeNull()
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('runNetworkCostHelper (a real child process)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) removeTestDir(dir)
  })
  const script = (body: string): string => {
    const dir = makeTestDir('network-cost')
    dirs.push(dir)
    const path = join(dir, 'helper')
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }

  it('gives stdout; a missing helper, a non-zero exit and a timeout give null', async () => {
    expect(await runNetworkCostHelper(script(`echo '{"ok":true}'`))).toBe('{"ok":true}\n')
    expect(await runNetworkCostHelper('/nonexistent/network-cost-helper')).toBeNull()
    expect(await runNetworkCostHelper(script('echo x; exit 1'))).toBeNull()
    expect(await runNetworkCostHelper(script('exec sleep 30'), 200)).toBeNull()
  })
})
