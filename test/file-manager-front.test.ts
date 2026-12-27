/**
 * TODO 1500: Finder's window came up behind our own, because `shell.showItemInFolder` does not activate Finder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ show: vi.fn(), getUserDefault: vi.fn(), execFile: vi.fn(), mac: true }))
vi.mock('electron', () => ({
  shell: { showItemInFolder: mocks.show },
  systemPreferences: { getUserDefault: mocks.getUserDefault }
}))
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }))
vi.mock('../src/common/os/platform.js', () => ({ isMac: () => mocks.mac, hostPlatform: () => (mocks.mac ? 'darwin' : 'win32') }))

import { showInFileManager } from '../src/main/os/file-manager.js'

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  mocks.getUserDefault.mockReturnValue('')
  mocks.mac = true
})
afterEach(() => vi.useRealTimers())

describe('TODO 1500: showInFileManager', () => {
  it('asks for the file first, then brings Finder forward', () => {
    showInFileManager('/a/b.md')
    expect(mocks.show).toHaveBeenCalledWith('/a/b.md')
    expect(mocks.execFile).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(mocks.execFile).toHaveBeenCalledTimes(1)
    expect(mocks.execFile.mock.calls[0]!.slice(0, 2)).toEqual(['open', ['-b', 'com.apple.finder']])
  })

  it('brings forward the file manager the user chose instead of Finder', () => {
    mocks.getUserDefault.mockReturnValue('com.example.files')
    showInFileManager('/a/b.md')
    vi.runAllTimers()
    expect(mocks.execFile.mock.calls[0]![1]).toEqual(['-b', 'com.example.files'])
  })

  it('only shows the file on other OSes', () => {
    mocks.mac = false
    showInFileManager('/a/b.md')
    vi.runAllTimers()
    expect(mocks.show).toHaveBeenCalledTimes(1)
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('a failure to bring it forward does not throw', () => {
    mocks.execFile.mockImplementation(() => {
      throw new Error('spawn')
    })
    showInFileManager('/a/b.md')
    expect(() => vi.runAllTimers()).not.toThrow()
  })
})
