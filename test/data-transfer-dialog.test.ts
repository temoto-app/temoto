/**
 * The export / import dialogs (TODO 1545): a new file is `temoto-data-*.temotodata`, and the import dialog offers the former
 * `.aiosdata` as well. electron is a fake; both dialogs are cancelled, so nothing is read or written.
 */
import { describe, expect, it, vi } from 'vitest'
import { IpcChannel } from '../src/shared/ipc.js'
import { registerDataTransferHandlers, type DataTransferIpcDeps } from '../src/main/data-transfer/ipc.js'

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, passphrase: unknown) => Promise<unknown>>(),
  save: [] as { defaultPath: string; filters: { extensions: string[] }[] }[],
  open: [] as { filters: { extensions: string[] }[] }[]
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: {
    showSaveDialog: async (options: (typeof fake.save)[number]) => {
      fake.save.push(options)
      return { canceled: true }
    },
    showOpenDialog: async (options: (typeof fake.open)[number]) => {
      fake.open.push(options)
      return { canceled: true, filePaths: [] }
    }
  },
  ipcMain: { handle: (channel: string, handler: never) => void fake.handlers.set(channel, handler) }
}))
vi.mock('../src/main/ipc/handlers.js', () => ({ guarded: (_channel: string, handler: unknown) => handler }))

describe('export / import dialogs', () => {
  registerDataTransferHandlers({ locale: () => 'en', defaultDir: () => '/tmp' } as unknown as DataTransferIpcDeps)
  const call = (channel: string): Promise<unknown> => fake.handlers.get(channel)!({ sender: null }, 'correct horse battery')

  it('a new export is temoto-data-<date>.temotodata', async () => {
    expect(await call(IpcChannel.dataExport)).toEqual({ kind: 'canceled' })
    expect(fake.save[0]!.defaultPath).toMatch(/^\/tmp\/temoto-data-\d{4}-\d{2}-\d{2}\.temotodata$/)
    expect(fake.save[0]!.filters.map((f) => f.extensions)).toEqual([['temotodata']])
  })

  it('the import dialog offers both extensions in one filter', async () => {
    expect(await call(IpcChannel.dataImport)).toEqual({ kind: 'canceled' })
    expect(fake.open[0]!.filters.map((f) => f.extensions)).toEqual([['temotodata', 'aiosdata']])
  })
})
