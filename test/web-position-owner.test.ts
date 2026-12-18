// @vitest-environment jsdom
/**
 * TODO 1427 item 10, review R1 / R3 (ARCHITECTURE 5.3.2): the renderer's half of a Web page's display position, outside the component.
 * R1: a restore instruction is sent to main once, even when `WebViewerPane` is mounted again while the store still holds it.
 * R3: a position main read when a page was left, answered after a conversation switch, goes to the conversation that showed the page.
 * No model, no electron.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useStore } from '../src/renderer/src/store.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { EMPTY_HISTORY, recordVisit } from '../src/renderer/src/viewer-history.js'
import { recordViewerPosition, viewerGenerationFor } from '../src/renderer/src/viewerHistory.js'
import { noteWebShown, resetWebPositionForTest, takeWebRestore, webPositionOwner } from '../src/renderer/src/web-position.js'
import type { ViewerRestoreRequest } from '../src/renderer/src/viewer-line.js'

const P = 'https://example.com/p'
const Q = 'https://example.com/q'

function restoreOf(uri: string, nonce: number): ViewerRestoreRequest {
  return { uri, position: { kind: 'offset', value: 900 }, nonce }
}

beforeEach(() => resetWebPositionForTest())

describe('takeWebRestore (review R1)', () => {
  it('hands an instruction over once: a remount that sees the same store value sends nothing', () => {
    const request = restoreOf(P, 7)
    expect(takeWebRestore(request, P)).toEqual({ kind: 'offset', value: 900 })
    // The pane was folded and opened again: the store still holds the same instruction.
    expect(takeWebRestore(request, P)).toBeNull()
    expect(takeWebRestore(restoreOf(P, 8), P)).toEqual({ kind: 'offset', value: 900 })
  })

  it('nothing for another URL, a line instruction or no instruction', () => {
    expect(takeWebRestore(restoreOf(P, 3), Q)).toBeNull()
    expect(takeWebRestore({ uri: P, line: 3, column: null, nonce: 4 }, P)).toBeNull()
    expect(takeWebRestore(null, P)).toBeNull()
  })
})

describe('owner of a late Web position (review R3)', () => {
  it('a read answered after the switch goes to the conversation that showed the page, not the one on screen', () => {
    const visit = (uri: string) => recordVisit(EMPTY_HISTORY, { uri, highlight: null, now: 0, byKeys: false })
    useStore.setState({ selectedUri: Q, viewerHistories: { t1: visit(P), t2: recordVisit(visit(P), { uri: Q, highlight: null, now: 10_000, byKeys: false }) } })
    noteWebShown(P, 't1')
    // Switched to t2, which shows Q; the read of P (taken when P was hidden) arrives now.
    useThreads.setState({ activeThreadId: 't2' })
    noteWebShown(Q, 't2')
    const owner = webPositionOwner(P)
    expect(owner).toBe('t1')
    recordViewerPosition(P, { kind: 'offset', value: 1500 }, viewerGenerationFor(owner!))
    const histories = useStore.getState().viewerHistories
    expect(histories['t1']?.positions?.[P]).toEqual({ kind: 'offset', value: 1500 })
    expect(histories['t2']?.positions?.[P]).toBeUndefined()
  })

  it('a page never shown in this window has no owner', () => {
    expect(webPositionOwner('https://never.example/')).toBeNull()
  })
})
