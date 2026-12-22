/**
 * TODO 1462: a call that arrives while `reloadAfterUpdate` waits for the old plugin-host to exit must not start the old version again.
 * A utility process cannot be started from vitest, so `electron` is replaced and `fork` returns a fake child (the same shape as `plugin-host-stop.test.ts`).
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Database as Db } from 'better-sqlite3-multiple-ciphers'
import { runMigrations } from '../src/common/migrations.js'
import type { CapabilityBroker } from '../src/main/capability/broker.js'

class FakeChild extends EventEmitter {
  killed = false
  readonly stderr = null
  constructor(readonly entry: string) {
    super()
  }
  postMessage(frame: { id: number; kind: string }): void {
    if (frame.kind === 'invoke') setTimeout(() => this.emit('message', { id: frame.id, kind: 'result', payload: this.entry }), 0)
  }
  kill(): void {
    this.killed = true
    setTimeout(() => this.emit('exit', 0), 30)
  }
}

const children: FakeChild[] = []

vi.mock('electron', () => ({
  utilityProcess: {
    fork: (_host: string, args: string[]) => {
      const child = new FakeChild(args[0]!)
      children.push(child)
      setTimeout(() => child.emit('message', { id: 0, kind: 'ready', payload: { commands: ['ping'], mcp: [], indexer: [] } }), 0)
      return child
    }
  }
}))

let dir: string
let db: Db

function writePlugin(root: string, version: string): string {
  mkdirSync(join(root, 'host'), { recursive: true })
  writeFileSync(
    join(root, 'manifest.json'),
    JSON.stringify({
      id: 'test.host',
      name: 'T',
      version,
      host: { entry: 'host/index.js' },
      command: { commands: [{ id: 'ping', title: 'ping' }] }
    })
  )
  writeFileSync(join(root, 'host', 'index.js'), 'export const commands = {}\n')
  return root
}

beforeEach(() => {
  children.length = 0
  dir = mkdtempSync(join(tmpdir(), 'aios-plugin-reload-'))
  writePlugin(join(dir, 'bundled', 'test.host'), '1.0.0')
  writePlugin(join(dir, 'updated'), '1.1.0')
  mkdirSync(join(dir, 'host-entry'), { recursive: true })
  db = new Database(':memory:')
  runMigrations(db)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('PluginHost.reloadAfterUpdate and calls made during it (TODO 1462)', () => {
  it('a call made while the old process is exiting is answered by the new version, and no old process is left', async () => {
    const { PluginHost } = await import('../src/main/plugin/host.js')
    let updated = false
    const host = new PluginHost({
      db,
      bundledDir: join(dir, 'bundled'),
      userDir: join(dir, 'user'),
      hostEntry: join(dir, 'host-entry', 'plugin-host.js'),
      broker: () => ({}) as unknown as CapabilityBroker,
      updated: { resolver: () => () => (updated ? { dir: join(dir, 'updated'), version: '1.1.0' } : null) },
      onChanged: () => undefined
    })
    host.load()
    expect(await host.invoke('test.host', 'ping', null)).toContain(join('bundled', 'test.host'))

    updated = true
    const reload = host.reloadAfterUpdate('test.host')
    const during = host.invoke('test.host', 'ping', null)
    await reload
    expect(await during).toContain(join('updated', 'host'))
    expect(await host.invoke('test.host', 'ping', null)).toContain(join('updated', 'host'))
    expect(children.filter((child) => !child.killed).map((child) => child.entry)).toEqual([children.at(-1)!.entry])
    expect(children).toHaveLength(2)
    await host.stop()
  })
})
