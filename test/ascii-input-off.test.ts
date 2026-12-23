/**
 * TODO 1488: `registerAsciiInput` runs the input-source helper only while the setting is ON. electron and the child process are fakes, so the
 * real input source is never touched.
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'

const fake = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, value: unknown) => void>(),
  children: [] as { written: string[]; ended: boolean }[]
}))

vi.mock('electron', () => ({
  app: { on: () => undefined },
  ipcMain: {
    on: (channel: string, listener: (event: unknown, value: unknown) => void) => fake.listeners.set(channel, listener),
    handle: () => undefined
  }
}))
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: () => {
    const child = { written: [] as string[], ended: false }
    fake.children.push(child)
    return Object.assign(new EventEmitter(), {
      stdin: { write: (chunk: string) => child.written.push(chunk), end: () => (child.ended = true), on: () => undefined },
      stdout: { on: () => undefined },
      kill: () => true
    })
  }
}))
vi.mock('../src/common/os/platform.js', async (original) => ({
  ...(await original<typeof import('../src/common/os/platform.js')>()),
  hostPlatform: () => 'darwin'
}))

import { runMigrations } from '../src/common/migrations.js'
import { AppSettingsStore } from '../src/common/settings.js'
import { INPUT_ASCII_FOR_SEARCH } from '../src/common/settings-keys.js'
import { registerAsciiInput } from '../src/main/input/register.js'
import { IpcChannel } from '../src/shared/ipc.js'

describe('registerAsciiInput (TODO 1488)', () => {
  let db: InstanceType<typeof Database>
  let settings: AppSettingsStore
  const sender = Object.assign(new EventEmitter(), { id: 1 })
  const focus = (focused: boolean): void => fake.listeners.get(IpcChannel.inputAsciiForSearch)?.({ sender }, focused)

  beforeEach(() => {
    fake.children.length = 0
    db = new Database(':memory:')
    runMigrations(db)
    settings = new AppSettingsStore(db)
  })
  afterEach(() => db.close())

  it('by default no helper is started, not even when a search field gets focus', () => {
    // This file stands in for the helper: it only has to exist.
    registerAsciiInput(settings, __filename)
    focus(true)
    focus(false)
    expect(fake.children).toHaveLength(0)
  })

  it('a user who had chosen ON keeps it: the helper starts at launch', () => {
    settings.writeTyped(INPUT_ASCII_FOR_SEARCH, true)
    registerAsciiInput(settings, __filename)
    expect(fake.children).toHaveLength(1)
  })

  it('turning it ON starts the helper, turning it OFF restores first and then closes it', () => {
    const preference = registerAsciiInput(settings, __filename)
    preference.set(true)
    expect(fake.children).toHaveLength(1)
    focus(true)
    preference.set(false)
    expect(fake.children[0]).toEqual({ written: ['ascii\n', 'restore\n'], ended: true })
    focus(false)
    focus(true)
    expect(fake.children).toHaveLength(1)
  })
})
