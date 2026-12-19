/**
 * TODO 1449: the `aios-res://` / `aios-plugin://` handlers are registered before the first window (a document only gets loaders for the
 * schemes handled when it commits), and their sources (the Broker, the plugin host) come later through a `LateSource`.
 *
 * - a request that comes before the source waits for it and is then served by it
 * - a request after the shutdown began (or one that waited past the limit) gets 503 and never reaches the source
 * - `bootstrap` registers both handlers before it opens the first window (read from the source of `index.ts`)
 *
 * Electron's `protocol` is a fake (it only picks up the function passed to handle). The model is not called.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const handlers = vi.hoisted(() => new Map<string, (request: Request) => Promise<Response>>())
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  protocol: { handle: (scheme: string, fn: (request: Request) => Promise<Response>) => handlers.set(scheme, fn) }
}))

const { handlePluginScheme, handleResourceScheme } = await import('../src/main/protocol.js')
const { LateSource } = await import('../src/main/late-source.js')

/** Resource tokens are 32 hex digits (`RESOURCE_TOKEN_PATTERN`). */
const TOKEN_A = 'a'.repeat(32)
const TOKEN_B = 'b'.repeat(32)

interface FakeTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  fire(): void
}

function fakeTimers(): FakeTimers {
  const pending = new Map<number, () => void>()
  let next = 0
  return {
    setTimeout: (callback) => {
      const id = ++next
      pending.set(id, callback)
      return id
    },
    clearTimeout: (handle) => {
      pending.delete(handle as number)
    },
    fire: () => {
      for (const [id, callback] of [...pending]) {
        pending.delete(id)
        callback()
      }
    }
  }
}

function handlerOf(scheme: string): (request: Request) => Promise<Response> {
  const handler = handlers.get(scheme)
  if (handler === undefined) throw new Error(`${scheme} is not registered`)
  return handler
}

describe('LateSource (TODO 1449)', () => {
  it('a get before set waits and receives the value; a get after set answers at once', async () => {
    const late = new LateSource<string>(fakeTimers())
    const early = late.get()
    late.set('broker')
    await expect(early).resolves.toBe('broker')
    await expect(late.get()).resolves.toBe('broker')
  })

  it('close answers the waiters with null, and a set after close is ignored', async () => {
    const late = new LateSource<string>(fakeTimers())
    const waiting = late.get()
    late.close()
    await expect(waiting).resolves.toBeNull()
    late.set('broker')
    await expect(late.get()).resolves.toBeNull()
  })

  it('close after set stops handing out the value (the shutdown began)', async () => {
    const late = new LateSource<string>(fakeTimers())
    late.set('broker')
    late.close()
    await expect(late.get()).resolves.toBeNull()
  })

  it('a wait that runs out answers null, and a later set does not reach it', async () => {
    const timers = fakeTimers()
    const late = new LateSource<string>(timers)
    const waiting = late.get(10)
    timers.fire()
    await expect(waiting).resolves.toBeNull()
    late.set('broker')
    await expect(late.get()).resolves.toBe('broker')
  })
})

describe('the scheme handlers wait for their late sources (TODO 1449)', () => {
  it('aios-res: a request before the Broker is served by it once set; after close it is 503 and the Broker is not asked', async () => {
    const late = new LateSource<{ openResource(token: string): never }>(fakeTimers())
    handleResourceScheme(late as never)
    const openResource = vi.fn((): never => {
      throw new Error('denied')
    })
    const early = handlerOf('aios-res')(new Request(`aios-res://local/${TOKEN_A}/x.png`))
    late.set({ openResource })
    const answered = await early
    // The Broker decided (its denial is the usual 403), not the missing source.
    expect(answered.status).toBe(403)
    expect(openResource).toHaveBeenCalledWith(TOKEN_A)
    late.close()
    const after = await handlerOf('aios-res')(new Request(`aios-res://local/${TOKEN_B}/x.png`))
    expect(after.status).toBe(503)
    expect(openResource).toHaveBeenCalledTimes(1)
  })

  it('aios-plugin: a request before the plugin host waits for it; after close it is 503 and the host is not asked', async () => {
    const late = new LateSource<{ servingDirectoryOf(id: string): string | null }>(fakeTimers())
    handlePluginScheme(late as never)
    const servingDirectoryOf = vi.fn(() => null)
    const early = handlerOf('aios-plugin')(new Request('aios-plugin://aios.text/viewer/index.html'))
    late.set({ servingDirectoryOf })
    expect((await early).status).toBe(404)
    expect(servingDirectoryOf).toHaveBeenCalledTimes(1)
    late.close()
    expect((await handlerOf('aios-plugin')(new Request('aios-plugin://aios.text/viewer/index.html'))).status).toBe(503)
    expect(servingDirectoryOf).toHaveBeenCalledTimes(1)
  })

  it('bootstrap registers both handlers before it opens the first window', () => {
    const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
    const start = source.indexOf('async function bootstrap(')
    expect(start).toBeGreaterThan(0)
    const body = source.slice(start)
    const resource = body.indexOf('handleResourceScheme(resourceSource)')
    const plugin = body.indexOf('handlePluginScheme(pluginDirectorySource)')
    const firstWindow = body.indexOf('openFirstWindow(')
    expect(resource).toBeGreaterThan(0)
    expect(plugin).toBeGreaterThan(0)
    expect(firstWindow).toBeGreaterThan(0)
    expect(resource).toBeLessThan(firstWindow)
    expect(plugin).toBeLessThan(firstWindow)
    // Registered once: the old place after the Broker now only hands the sources over.
    expect(source.match(/handleResourceScheme\(/g)?.length).toBe(1)
    expect(source).toContain('resourceSource.set(broker)')
    expect(source).toContain('pluginDirectorySource.set(pluginHost)')
  })
})
