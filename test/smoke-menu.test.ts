import { describe, expect, it } from 'vitest'
import { SMOKE_MENU_COMMANDS, parseSmokeAction, parseSmokeMenuCommand, smokeMenuEnabled } from '../src/main/smoke-menu.js'

describe('smoke menu command (TODO 1391)', () => {
  it('is on only off the default userData and only with the variable set to 1', () => {
    expect(smokeMenuEnabled({ AIOS_SMOKE_MENU: '1' }, false)).toBe(true)
    expect(smokeMenuEnabled({ AIOS_SMOKE_MENU: '1' }, true)).toBe(false)
    expect(smokeMenuEnabled({}, false)).toBe(false)
    expect(smokeMenuEnabled({ AIOS_SMOKE_MENU: 'true' }, false)).toBe(false)
  })

  it('accepts only the allowed command names, with surrounding whitespace ignored', () => {
    expect(SMOKE_MENU_COMMANDS).toEqual(['closeTabOrWindow', 'toggleViewerMaximized', 'openSettings'])
    expect(parseSmokeMenuCommand('closeTabOrWindow\n')).toBe('closeTabOrWindow')
    expect(parseSmokeMenuCommand('toggleSidebar')).toBeNull()
    expect(parseSmokeMenuCommand('')).toBeNull()
  })

  it('names the new window as its own action and nothing else beyond the menu commands', () => {
    expect(parseSmokeAction('newWindow')).toEqual({ kind: 'newWindow' })
    expect(parseSmokeAction('toggleViewerMaximized\n')).toEqual({ kind: 'menu', command: 'toggleViewerMaximized' })
    expect(parseSmokeAction('quit')).toBeNull()
  })
})
