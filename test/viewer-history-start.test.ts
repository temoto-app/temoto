// @vitest-environment jsdom
/**
 * TODO 1521: the start page is the step under every conversation's back / forward history, and Cmd+T pushes one.
 * Driven through what ViewerPane and the key handlers call (`select`, `navigateViewer`, `closeShownView`, `runWebTabShortcut`,
 * `useViewerHistory`), and saved through main's validation (`sanitizeViewerHistory`). Neither the model nor main is run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { START_PAGE_URI } from '../src/shared/viewer-history.js'
import {
  HISTORY_LIMIT,
  EMPTY_HISTORY,
  adoptStored,
  fromSnapshot,
  recordVisit,
  setPosition,
  toSnapshot,
  type ViewerHistory
} from '../src/renderer/src/viewer-history.js'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { closeShownView, navigateViewer, useViewerHistory } from '../src/renderer/src/viewerHistory.js'
import { closeTabOrWindow, registerViewerCloser, runWebTabShortcut } from '../src/renderer/src/shortcut-actions.js'
import { withNavigating } from '../src/renderer/src/navigating.js'
import { sanitizeViewerHistory } from '../src/main/session/viewer-history.js'
import { recentChange } from '../src/main/session/viewer-recents.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fsGate = { isReferenceable: () => true, isViewable: () => true }
const file = (n: number): string => `file:///work/${n}.ts`
const uris = (history: ViewerHistory): string[] => history.entries.map((entry) => entry.uri)

/** What a restart does to a list: the renderer's form, JSON, main's validation, and back. */
function reload(history: ViewerHistory): ViewerHistory {
  const sent: unknown = JSON.parse(JSON.stringify(toSnapshot(history)))
  const stored = sanitizeViewerHistory(sent, fsGate)
  return stored === null ? EMPTY_HISTORY : fromSnapshot(stored)
}

let root: Root
let container: HTMLDivElement
let closeWindow: ReturnType<typeof vi.spyOn>
let unregister: () => void

beforeEach(async () => {
  const noop = (): (() => void) => () => undefined
  ;(window as unknown as { aios: unknown }).aios = {
    app: { onMenuCommand: noop },
    threads: {
      viewerHistory: async () => null,
      setViewerHistory: async () => undefined,
      clearViewerHistory: async () => undefined,
      onViewerHistoryCleared: noop
    }
  }
  container = document.createElement('div')
  root = createRoot(container)
  const Harness = (): null => {
    useViewerHistory()
    return null
  }
  await act(async () => root.render(createElement(Harness)))
  closeWindow = vi.spyOn(window, 'close').mockImplementation(() => undefined)
  // As ViewerPane does for a file with no unsaved edits.
  unregister = registerViewerCloser(closeShownView)
})

afterEach(async () => {
  // Send what waits for the 300 ms throttle now: a timer that fires after the environment is torn down is an unhandled error (exit 1 under load).
  window.dispatchEvent(new Event('pagehide'))
  await act(async () => root.unmount())
  unregister()
  closeWindow.mockRestore()
  useStore.setState({ selectedUri: null, viewerHistories: {}, highlightQuery: null, transient: null })
  useThreads.setState({ activeThreadId: null })
})

async function conversation(id: string): Promise<void> {
  await act(async () => {
    withNavigating(() => useStore.getState().select(null))
    useThreads.setState({ activeThreadId: id })
  })
}

const history = (id: string): ViewerHistory => useStore.getState().viewerHistories[id] ?? EMPTY_HISTORY
const shown = (): string | null => useStore.getState().selectedUri
const open = (uri: string): void => useStore.getState().select(uri)

describe('the start page under the history', () => {
  it('back keeps going until the start page and stops there; forward returns', async () => {
    await conversation('a')
    open(file(1))
    open(file(2))
    expect(navigateViewer('back')).toBe(true)
    expect(shown()).toBe(file(1))
    expect(navigateViewer('back')).toBe(true)
    expect(shown()).toBeNull()
    expect(navigateViewer('back')).toBe(false)
    expect(navigateViewer('forward')).toBe(true)
    expect(shown()).toBe(file(1))
    expect(navigateViewer('forward')).toBe(true)
    expect(shown()).toBe(file(2))
  })

  it('survives more steps than the limit', async () => {
    await conversation('limit')
    for (let i = 0; i < HISTORY_LIMIT + 20; i++) open(file(i))
    let presses = 0
    while (navigateViewer('back')) presses += 1
    expect(shown()).toBeNull()
    expect(presses).toBe(HISTORY_LIMIT)
    expect(history('limit').entries).toHaveLength(HISTORY_LIMIT)
  })

  it('Cmd+T is one step from a file, none on the start page, and no other emptying adds one', async () => {
    await conversation('t')
    runWebTabShortcut('webNewTab')
    expect(history('t')).toEqual(EMPTY_HISTORY)
    open(file(1))
    useStore.getState().select(null) // closed by the AI / the file is gone
    expect(uris(history('t'))).toEqual([file(1)])
    open(file(2))
    runWebTabShortcut('webNewTab')
    runWebTabShortcut('webNewTab')
    expect(shown()).toBeNull()
    expect(uris(history('t'))).toEqual([file(1), file(2), START_PAGE_URI])
    navigateViewer('back')
    expect(shown()).toBe(file(2))
    navigateViewer('forward')
    expect(shown()).toBeNull()
  })

  it('closing the last view lands on the start page; a Cmd+T step stays', async () => {
    await conversation('c')
    open(file(1))
    closeShownView()
    expect(shown()).toBeNull()
    expect(history('c')).toMatchObject({ entries: [], index: -1 })

    open(file(2))
    runWebTabShortcut('webNewTab')
    open(file(3))
    closeShownView()
    expect(shown()).toBeNull()
    expect(uris(history('c'))).toEqual([file(2), START_PAGE_URI])
    expect(history('c').index).toBe(1)
    navigateViewer('back')
    closeShownView()
    // The only step left would be the start step, which is the bottom itself.
    expect(shown()).toBeNull()
    expect(history('c')).toMatchObject({ entries: [], index: -1 })
  })

  it('closing still prefers a later view over the start page at the bottom', async () => {
    await conversation('later')
    open(file(1))
    open(file(2))
    navigateViewer('back')
    closeShownView()
    expect(shown()).toBe(file(2))
  })

  it('a list saved before this has the start page too, also after a restart while on it', () => {
    const old = fromSnapshot({ entries: [{ uri: file(1), highlight: null }, { uri: file(2), highlight: null }], index: 1 })
    expect(uris(old)).toEqual([file(1), file(2)])
    const adopted = adoptStored(EMPTY_HISTORY, toSnapshot({ ...old, index: -1 }))
    expect(adopted?.index).toBe(-1)
    expect(reload({ ...old, index: -1 }).index).toBe(-1)
  })

  it('tidies a damaged list: no start step first or doubled, and the position follows', () => {
    const step = (uri: string) => ({ uri, highlight: null })
    const tidy = fromSnapshot({
      entries: [START_PAGE_URI, START_PAGE_URI, file(1), START_PAGE_URI, START_PAGE_URI, file(2)].map(step),
      index: 4
    })
    expect(uris(tidy)).toEqual([file(1), START_PAGE_URI, file(2)])
    expect(tidy.index).toBe(1)
    expect(fromSnapshot({ entries: [step(START_PAGE_URI)], index: 0 })).toMatchObject({ entries: [], index: -1 })
  })

  it('remembers no display position for the start page', () => {
    const list = recordVisit(recordVisit(EMPTY_HISTORY, { uri: file(1), highlight: null, now: 0, byKeys: false }), {
      uri: START_PAGE_URI,
      highlight: null,
      now: 0,
      byKeys: false
    })
    expect(setPosition(list, START_PAGE_URI, { kind: 'line', value: 3 })).toBe(list)
  })
})

describe('Cmd+W (closeTabOrWindow)', () => {
  it('closes the file in front, lands on the start page after the last one, and closes the window from there', async () => {
    await conversation('w')
    open(file(1))
    open(file(2))
    closeTabOrWindow()
    expect(shown()).toBe(file(1))
    closeTabOrWindow()
    expect(shown()).toBeNull()
    expect(history('w')).toMatchObject({ entries: [], index: -1 })
    expect(closeWindow).not.toHaveBeenCalled()
    closeTabOrWindow()
    expect(closeWindow).toHaveBeenCalledTimes(1)
  })

  it('closes the window on the start page at the bottom, also with steps ahead', async () => {
    await conversation('bottom')
    open(file(1))
    navigateViewer('back')
    closeTabOrWindow()
    expect(closeWindow).toHaveBeenCalledTimes(1)
    expect(uris(history('bottom'))).toEqual([file(1)])
  })
})

describe('Cmd+W on a Cmd+T step', () => {
  it('goes back to the view before it and drops the step, instead of closing the window', async () => {
    await conversation('tw')
    open(file(1))
    open(file(2))
    runWebTabShortcut('webNewTab')
    closeTabOrWindow()
    expect(shown()).toBe(file(2))
    expect(uris(history('tw'))).toEqual([file(1), file(2)])
    expect(history('tw').index).toBe(1)
    expect(closeWindow).not.toHaveBeenCalled()
  })

  it('drops only that step: an earlier Cmd+T step and the steps ahead stay', async () => {
    await conversation('tw2')
    open(file(1))
    runWebTabShortcut('webNewTab')
    open(file(2))
    runWebTabShortcut('webNewTab')
    open(file(3))
    navigateViewer('back')
    closeTabOrWindow()
    expect(shown()).toBe(file(2))
    expect(uris(history('tw2'))).toEqual([file(1), START_PAGE_URI, file(2), file(3)])
    navigateViewer('forward')
    expect(shown()).toBe(file(3))
  })

  it('lands on the start page at the bottom when nothing before it can be shown', async () => {
    await conversation('tw3')
    // A Web page whose tab is gone cannot be shown.
    useStore.getState().setViewerHistory('tw3', fromSnapshot({ entries: ['https://gone.example/', START_PAGE_URI].map((uri) => ({ uri, highlight: null })), index: 1 }))
    closeTabOrWindow()
    expect(shown()).toBeNull()
    expect(history('tw3').index).toBe(-1)
    expect(uris(history('tw3'))).not.toContain(START_PAGE_URI)
    expect(closeWindow).not.toHaveBeenCalled()
  })
})

describe('main: saving and listing', () => {
  const step = (uri: string) => ({ uri, highlight: 'x' })

  it('keeps exactly the start page marker, and -1; other schemes are still refused', () => {
    const saved = sanitizeViewerHistory(
      {
        entries: [step(file(1)), step(START_PAGE_URI), step('aios-start:/etc'), step('aios-other:'), step('AIOS-START:')],
        index: -1,
        positions: { [START_PAGE_URI]: { kind: 'line', value: 3 } }
      },
      fsGate
    )
    expect(saved).toEqual({
      entries: [{ uri: file(1), highlight: 'x' }, { uri: START_PAGE_URI, highlight: null }],
      index: -1
    })
    expect(sanitizeViewerHistory({ entries: [step(START_PAGE_URI)], index: 0 }, fsGate)).toBeNull()
  })

  it('never counts the start page as opened, and going back to it opens nothing', () => {
    const list = (entries: string[], index: number) => ({ entries: entries.map((uri) => ({ uri, highlight: null })), index })
    expect(recentChange(list([file(1)], 0), list([file(1), START_PAGE_URI], 1))).toEqual({ opened: [], replaced: null })
    expect(recentChange(list([file(1), file(2)], 1), list([file(1), file(2)], -1))).toEqual({ opened: [], replaced: null })
  })
})

describe('random operation sequences', () => {
  /** mulberry32: the same sequence for the same seed. */
  function random(seed: number): () => number {
    let a = seed
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  /** Puts the screen and the list back without recording anything. */
  function restore(id: string, uri: string | null, list: ViewerHistory): void {
    withNavigating(() => {
      useStore.getState().setViewerHistory(id, list)
      useStore.setState({ selectedUri: uri })
    })
  }

  function check(id: string, cmdT: number, trace: string): void {
    const list = history(id)
    const all = uris(list)
    expect(all[0], trace).not.toBe(START_PAGE_URI)
    all.forEach((uri, i) => expect(uri === START_PAGE_URI && all[i - 1] === START_PAGE_URI, trace).toBe(false))
    expect(all.filter((uri) => uri === START_PAGE_URI).length, trace).toBeLessThanOrEqual(cmdT)
    expect(list.index >= -1 && list.index < Math.max(all.length, 0), trace).toBe(true)
    expect(all.length, trace).toBeLessThanOrEqual(HISTORY_LIMIT)

    const again = reload(list)
    expect({ uris: uris(again), index: again.index }, trace).toEqual({ uris: all, index: list.index })

    // Back, pressed until it stops, ends on the start page at the bottom.
    const uri = shown()
    let presses = 0
    while (navigateViewer('back')) expect((presses += 1), trace).toBeLessThanOrEqual(HISTORY_LIMIT + 1)
    if (uri !== null || presses > 0) {
      expect(shown(), trace).toBeNull()
      expect(history(id).index, trace).toBe(-1)
    }
    restore(id, uri, list)
  }

  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`keeps the invariants (seed ${seed})`, async () => {
      const next = random(seed)
      const id = `seed-${seed}`
      await conversation(id)
      // Few files make repeats and merges; many make the list reach the limit.
      const files = seed % 2 === 0 ? 5 : 200
      let cmdT = 0
      let onStep = 0
      const trace: string[] = []
      for (let i = 0; i < 300; i++) {
        const roll = next()
        if (roll < 0.45) {
          const uri = file(Math.floor(next() * files))
          const byKeys = next() < 0.2
          trace.push(`open ${uri}${byKeys ? ' by keys' : ''}`)
          useStore.getState().select(uri, { byKeys })
        } else if (roll < 0.6) {
          trace.push('back')
          navigateViewer('back')
        } else if (roll < 0.7) {
          trace.push('forward')
          navigateViewer('forward')
        } else if (roll < 0.8) {
          trace.push('cmd+w')
          const closed = shown()
          const before = history(id)
          // Nothing shown off a Cmd+T step would close the window, which changes nothing in the list.
          closeTabOrWindow()
          if (closed !== null) expect(uris(history(id)), trace.join('\n')).not.toContain(closed)
          else if (before.entries[before.index]?.uri === START_PAGE_URI) {
            onStep += 1
            expect(history(id).entries, trace.join('\n')).not.toContain(before.entries[before.index])
            expect(shown() !== null || history(id).index < before.index, trace.join('\n')).toBe(true)
          } else expect(history(id), trace.join('\n')).toBe(before)
        } else if (roll < 0.9) {
          trace.push('cmd+t')
          cmdT += 1
          runWebTabShortcut('webNewTab')
          expect(shown()).toBeNull()
          // Often closed right away, as "open and close" is typed.
          if (next() < 0.4) {
            const step = history(id).entries[history(id).index]
            if (step?.uri === START_PAGE_URI) {
              trace.push('cmd+w at once')
              const windows = closeWindow.mock.calls.length
              closeTabOrWindow()
              onStep += 1
              expect(closeWindow.mock.calls.length, trace.join('\n')).toBe(windows)
              expect(history(id).entries, trace.join('\n')).not.toContain(step)
            }
          }
        } else if (roll < 0.95) {
          trace.push('empty')
          useStore.getState().select(null)
        } else {
          trace.push('reload')
          restore(id, shown(), reload(history(id)))
        }
        check(id, cmdT, `seed ${seed}:\n${trace.join('\n')}`)
      }
      expect(onStep).toBeGreaterThan(0)
    })
  }
})
