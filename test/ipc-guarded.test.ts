/**
 * TODO 572: one wrapper that makes IPC handler exceptions use the same reason codes (`guarded` / `toIpcError`).
 */
import { describe, expect, it } from 'vitest'
import { guarded, SLOW_HANDLER_MS, toIpcError, type SlowHandlerProbe } from '../src/main/ipc/handlers.js'
import { PathDenied } from '../src/common/fs-policy.js'
import { parseReason, reasonError } from '../src/shared/reason.js'

async function reasonOf(promise: Promise<unknown>): Promise<ReturnType<typeof parseReason>> {
  try {
    await promise
  } catch (err) {
    return parseReason(err instanceof Error ? err.message : String(err))
  }
  throw new Error('did not throw')
}

describe('guarded (TODO 572)', () => {
  it('PathDenied becomes a path-* reason code (what threadAllowDir / searchBuildScope missed)', async () => {
    const handler = guarded('aios:test', () => {
      throw new PathDenied('excluded')
    })
    expect(await reasonOf(handler())).toEqual({ code: 'path-excluded', params: {} })
  })

  it('an exception that is already a reason code is left as is (params also remain)', async () => {
    const handler = guarded('aios:test', async () => {
      throw reasonError('invalid-value', { field: 'uris' })
    })
    expect(await reasonOf(handler())).toEqual({ code: 'invalid-value', params: { field: 'uris' } })
    const bare = guarded('aios:test', () => {
      throw new Error('index-busy')
    })
    expect((await reasonOf(bare()))?.code).toBe('index-busy')
  })

  it('any other Error is internal-error (the raw text is not passed)', async () => {
    const handler = guarded('aios:test', () => {
      throw new Error('ENOENT: /secret/path')
    })
    let message = ''
    try {
      await handler()
    } catch (err) {
      message = (err as Error).message
    }
    expect(parseReason(message)?.code).toBe('internal-error')
    expect(message).not.toContain('/secret/path')
  })

  it('success is returned as is (sync and async)', async () => {
    await expect(guarded('aios:test', (n: number) => n + 1)(1)).resolves.toBe(2)
    await expect(guarded('aios:test', async () => 'ok')()).resolves.toBe('ok')
  })

  it('toIpcError also turns a non-Error value into internal-error', () => {
    expect(parseReason(toIpcError('aios:test', 'boom').message)?.code).toBe('internal-error')
  })
})

describe('guarded times the synchronous part of a handler (TODO 1415)', () => {
  /** A clock the handler advances itself, and the lines `guarded` reported. */
  function probe(): { probe: SlowHandlerProbe; advance: (ms: number) => void; lines: Array<{ channel: string; ms: number }> } {
    let t = 0
    const lines: Array<{ channel: string; ms: number }> = []
    return {
      probe: { now: () => t, report: (channel, ms) => lines.push({ channel, ms }) },
      advance: (ms) => {
        t += ms
      },
      lines
    }
  }

  it('reports a handler that held the thread for the threshold or longer, by channel and length only', async () => {
    const p = probe()
    const handler = guarded('aios:slow', (secret: string) => (p.advance(SLOW_HANDLER_MS), secret.length), p.probe)
    await expect(handler('do-not-log-me')).resolves.toBe(13)
    expect(p.lines).toEqual([{ channel: 'aios:slow', ms: SLOW_HANDLER_MS }])
  })

  it('reports nothing below the threshold', async () => {
    const p = probe()
    await guarded('aios:quick', () => p.advance(SLOW_HANDLER_MS - 1), p.probe)()
    expect(p.lines).toEqual([])
  })

  it('does not count the time an async handler spends waiting', async () => {
    const p = probe()
    const handler = guarded(
      'aios:waits',
      async () => {
        await Promise.resolve()
        p.advance(5000) // the wait: the loop was free
        return 'ok'
      },
      p.probe
    )
    await expect(handler()).resolves.toBe('ok')
    expect(p.lines).toEqual([])
  })

  it('still reports when the slow handler throws, and the exception keeps its reason code', async () => {
    const p = probe()
    const handler = guarded(
      'aios:slow-throw',
      () => {
        p.advance(900)
        throw reasonError('invalid-value', { field: 'x' })
      },
      p.probe
    )
    expect(await reasonOf(handler())).toEqual({ code: 'invalid-value', params: { field: 'x' } })
    expect(p.lines).toEqual([{ channel: 'aios:slow-throw', ms: 900 }])
  })

  it('a failing report does not change the answer', async () => {
    const p = probe()
    const failing: SlowHandlerProbe = {
      now: p.probe.now,
      report: () => {
        throw new Error('log is closed')
      }
    }
    await expect(guarded('aios:slow', () => (p.advance(300), 7), failing)()).resolves.toBe(7)
  })
})
