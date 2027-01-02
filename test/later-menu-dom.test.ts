// @vitest-environment jsdom
/**
 * TODO 989: the Composer's "send later" (`LaterMenu` / `LaterList`) and the time calculation (`thread/later.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LaterList, LaterMenu, toLaterAttachments } from '../src/renderer/src/components/LaterMenu.js'
import { useLocale } from '../src/renderer/src/localeStore.js'
import { useThreads } from '../src/renderer/src/threadStore.js'
import { useUsage } from '../src/renderer/src/usageStore.js'
import { useSchedule, resetScheduleForTest } from '../src/renderer/src/scheduleStore.js'
import {
  LATER_LIMIT_DELAY_MS,
  laterAfterFiveHour,
  laterAfterHours,
  laterAfterLimit,
  laterAtTimeOfDay,
  laterTimeLabel
} from '../src/renderer/src/thread/later.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLDivElement
const reserveLater = vi.fn(async (threadId: string, input: { at: number; text: string }) => ({
  id: 'l1',
  threadId,
  at: input.at,
  preview: input.text,
  attachments: 0,
  failed: false,
  error: null
}))
const remove = vi.fn(async () => ({ jobs: [], autoRun: true, resumeReservations: [], laterSends: [] }))

beforeEach(() => {
  reserveLater.mockClear()
  remove.mockClear()
  useLocale.setState({ resolved: 'ja' })
  useUsage.setState({ snapshot: null })
  useThreads.setState({ drafts: {}, attachments: {} })
  resetScheduleForTest()
  ;(window as unknown as { aios: unknown }).aios = {
    schedule: { reserveLater, remove, onChanged: () => () => undefined, list: async () => undefined }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const openMenu = (): void => {
  act(() => host.querySelector<HTMLButtonElement>('button.composer-later')!.click())
}

describe('LaterMenu', () => {
  it('the open position resets on close and it closes on scroll (fix for TODO 1041)', () => {
    useThreads.setState({ drafts: { t1: 'body text' }, attachments: {} })
    act(() => root.render(createElement(LaterMenu, { threadId: 't1' })))
    openMenu()
    const first = document.querySelector<HTMLElement>('.menu-popover.above')!
    expect(first).not.toBeNull()
    // Close (Esc) → the first paint right after reopening starts from visibility: hidden, not from the previous coordinates.
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector('.menu-popover')).toBeNull()
    openMenu()
    expect(document.querySelector('.menu-popover.above')).not.toBeNull()
    // Close it if the inside of the composer scrolls while it is open.
    act(() => {
      host.dispatchEvent(new Event('scroll'))
      window.dispatchEvent(new Event('resize'))
    })
    expect(document.querySelector('.menu-popover')).toBeNull()
    openMenu()
    act(() => {
      const el = document.createElement('div')
      document.body.append(el)
      el.dispatchEvent(new Event('scroll'))
      el.remove()
    })
    expect(document.querySelector('.menu-popover')).toBeNull()
  })

  it('cannot be pressed when empty', () => {
    act(() => root.render(createElement(LaterMenu, { threadId: 't1' })))
    expect(host.querySelector<HTMLButtonElement>('button.composer-later')!.disabled).toBe(true)
  })

  it('choosing N hours later queues the body and attachments as a reservation and empties the input', async () => {
    useThreads.setState({
      drafts: { t1: 'please continue' },
      attachments: {
        t1: [{ uri: 'file:///tmp/a.txt', name: 'a.txt', kind: 'reference', mediaType: null, bytes: 3 }]
      }
    })
    act(() => root.render(createElement(LaterMenu, { threadId: 't1' })))
    openMenu()
    const before = Date.now()
    const item = [...document.querySelectorAll<HTMLButtonElement>('button.later-item')].find((b) => b.textContent === '2 時間後')!
    await act(async () => item.click())
    expect(reserveLater).toHaveBeenCalledTimes(1)
    const [threadId, input] = reserveLater.mock.calls[0] as unknown as [string, { text: string; at: number; attachments: unknown[] }]
    expect(threadId).toBe('t1')
    expect(input.text).toBe('please continue')
    expect(input.attachments).toHaveLength(1)
    expect(input.at).toBeGreaterThanOrEqual(before + 2 * 3_600_000)
    expect(useThreads.getState().drafts['t1']).toBe('')
    expect(useThreads.getState().attachments['t1']).toEqual([])
  })

  it('"after the 5-hour window resets" follows the 5-hour window, not the 7-day one (TODO 1505)', async () => {
    useThreads.setState({ drafts: { t1: 'x' } })
    act(() => root.render(createElement(LaterMenu, { threadId: 't1' })))
    openMenu()
    const item = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('button.later-five-hour')!
    expect(item().disabled).toBe(true)
    expect(item().textContent).toBe('5 時間枠の解除後 (時刻が不明)')
    const fiveHour = Math.floor(Date.now() / 1000) + 3600
    const snapshot = { status: 'allowed', usingOverage: false, receivedAt: 0 }
    act(() =>
      useUsage.setState({
        snapshot: {
          ...snapshot,
          fiveHour: { utilization: 0.3, resetsAt: fiveHour },
          sevenDay: { utilization: 0.1, resetsAt: fiveHour + 86_400 }
        }
      })
    )
    await act(async () => item().click())
    expect((reserveLater.mock.calls[0]![1] as unknown as { at: number }).at).toBe(fiveHour * 1000 + LATER_LIMIT_DELAY_MS)
    // A stale value (already passed) cannot be chosen.
    act(() => useThreads.setState({ drafts: { t1: 'y' } }))
    act(() => useUsage.setState({ snapshot: { ...snapshot, fiveHour: { utilization: 1, resetsAt: fiveHour - 7200 } } }))
    openMenu()
    expect(item().disabled).toBe(true)
  })

  it('if the release time is unknown "after the limit is lifted" cannot be chosen, and if known it reserves at release + 5 minutes', async () => {
    useThreads.setState({ drafts: { t1: 'x' } })
    act(() => root.render(createElement(LaterMenu, { threadId: 't1' })))
    openMenu()
    expect(document.querySelector<HTMLButtonElement>('button.later-limit')!.disabled).toBe(true)
    const resetsAt = Math.floor(Date.now() / 1000) + 3600
    act(() => useUsage.setState({ snapshot: { status: 'rejected', usingOverage: false, receivedAt: 0, fiveHour: { utilization: 1, resetsAt } } }))
    const button = document.querySelector<HTMLButtonElement>('button.later-limit')!
    expect(button.disabled).toBe(false)
    await act(async () => button.click())
    const input = reserveLater.mock.calls[0]![1] as unknown as { at: number }
    expect(input.at).toBe(resetsAt * 1000 + LATER_LIMIT_DELAY_MS)
  })
})

describe('LaterList', () => {
  it("shows that thread's reservations with times, and cancels with x", async () => {
    const at = new Date().setHours(23, 30, 0, 0)
    act(() =>
      useSchedule.setState({
        overview: {
          jobs: [],
          autoRun: true,
          resumeReservations: [],
          laterSends: [
            { id: 'l1', threadId: 't1', at, preview: 'first preview', attachments: 2, failed: false, error: null },
            { id: 'l2', threadId: 't2', at, preview: 'second preview', attachments: 0, failed: false, error: null }
          ]
        }
      })
    )
    act(() => root.render(createElement(LaterList, { threadId: 't1' })))
    expect(host.textContent).toContain('first preview')
    expect(host.textContent).not.toContain('second preview')
    expect(host.textContent).toContain('23:30')
    await act(async () => host.querySelector<HTMLButtonElement>('button.reservation-action')!.click())
    expect(remove).toHaveBeenCalledWith('l1')
  })

  it('TODO 989 (review): a reservation that could not be sent remains as "failed" (ja locale), and can be sent again / returned to the input', async () => {
    const retryLater = vi.fn(async () => undefined)
    const takeLater = vi.fn(async () => ({ text: 'returned body', attachments: [] }))
    ;(window as unknown as { aios: { schedule: object } }).aios.schedule = {
      ...(window as unknown as { aios: { schedule: object } }).aios.schedule,
      retryLater,
      takeLater
    }
    act(() =>
      useSchedule.setState({
        overview: {
          jobs: [],
          autoRun: true,
          resumeReservations: [],
          laterSends: [{ id: 'f1', threadId: 't1', at: Date.now(), preview: 'failed preview', attachments: 0, failed: true, error: 'x' }]
        }
      })
    )
    act(() => root.render(createElement(LaterList, { threadId: 't1' })))
    expect(host.textContent).toContain('送れませんでした')
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button.reservation-action')]
    await act(async () => buttons.find((b) => b.textContent === 'もう一度送る')!.click())
    expect(retryLater).toHaveBeenCalledWith('f1')
    useThreads.setState({ drafts: { t1: 'current draft' } })
    await act(async () => buttons.find((b) => b.textContent === '入力欄へ戻す')!.click())
    expect(takeLater).toHaveBeenCalledWith('f1')
    expect(useThreads.getState().drafts['t1']).toBe('returned body\ncurrent draft')
  })

  it('TODO 1573: a recovered one is not listed; its text and attachments go into the input box once, a missing file dropped alone', async () => {
    const image = { uri: 'aios-clipboard:1', name: 'p.png', kind: 'image', mediaType: 'image/png', bytes: 3, base64: 'AAAA' }
    const gone = { uri: 'file:///tmp/gone.txt', name: 'gone.txt', kind: 'reference', mediaType: null, bytes: 1 }
    const kept = { ...gone, uri: 'file:///tmp/kept.txt', name: 'kept.txt' }
    // Like main: handed out once.
    const takeLater = vi.fn<() => Promise<unknown>>(async () => null).mockResolvedValueOnce({ text: 'the lost message', attachments: [gone, image, kept] })
    const aios = (window as unknown as { aios: { schedule: object; threads?: object } }).aios
    aios.schedule = { ...aios.schedule, takeLater }
    aios.threads = {
      resolveAttachment: async (_id: string, uri: string) =>
        uri === gone.uri ? { ok: false, reason: 'attach-not-found' } : { ok: true, attachment: kept, keepsThumbnail: false, outsideAllowed: false }
    }
    const overview = {
      jobs: [],
      autoRun: true,
      resumeReservations: [],
      laterSends: [{ id: 'r1', threadId: 't1', at: 0, preview: 'the lost', attachments: 3, failed: true, error: null, recovered: true as const }]
    }
    act(() => useSchedule.setState({ overview }))
    await act(async () => root.render(createElement(LaterList, { threadId: 'other' })))
    expect(takeLater).not.toHaveBeenCalled()
    await act(async () => root.render(createElement(LaterList, { threadId: 't1' })))
    expect(takeLater).toHaveBeenCalledWith('r1')
    expect(host.querySelector('.later-list')).toBeNull()
    // Main sends the list again before the row is gone from it, and the conversation is shown again.
    act(() => useSchedule.setState({ overview: { ...overview } }))
    expect(takeLater).toHaveBeenCalledTimes(1)
    await act(async () => root.render(createElement(LaterList, { threadId: 'other' })))
    await act(async () => root.render(createElement(LaterList, { threadId: 't1' })))
    expect(useThreads.getState().drafts['t1']).toBe('the lost message')
    expect(useThreads.getState().attachments['t1']?.map((a) => a.name)).toEqual(['p.png', 'kept.txt'])
  })
})

describe('thread/later.ts', () => {
  it('after the 5-hour window resets: + 5 minutes; null without a value or once the reset has passed (TODO 1505)', () => {
    const now = 1_000_000_000
    const at = (resetsAt: number | null) => laterAfterFiveHour({ fiveHour: { utilization: 0.2, resetsAt } }, now)
    expect(at(now / 1000 + 60)).toBe(now + 60_000 + LATER_LIMIT_DELAY_MS)
    expect(at(now / 1000)).toBeNull()
    expect(at(now / 1000 - 60)).toBeNull()
    expect(at(null)).toBeNull()
    expect(laterAfterFiveHour(null, now)).toBeNull()
    expect(laterAfterFiveHour({}, now)).toBeNull()
  })

  it('N hours later, time, after release, display', () => {
    const now = new Date(2026, 9, 25, 10, 0, 0, 0).getTime()
    expect(laterAfterHours(now, 2)).toBe(now + 7_200_000)
    expect(laterAfterHours(now, 0)).toBeNull()
    expect(laterAfterHours(now, Number.NaN)).toBeNull()
    expect(laterAfterHours(now, 1000)).toBeNull()
    expect(laterAtTimeOfDay(now, '11:30')).toBe(new Date(2026, 9, 25, 11, 30).getTime())
    // A time already past means tomorrow.
    expect(laterAtTimeOfDay(now, '09:00')).toBe(new Date(2026, 9, 26, 9, 0).getTime())
    expect(laterAtTimeOfDay(now, '25:00')).toBeNull()
    expect(laterAfterLimit(null)).toBeNull()
    expect(laterTimeLabel(new Date(2026, 9, 25, 9, 5).getTime(), now)).toBe('09:05')
    expect(laterTimeLabel(new Date(2026, 9, 26, 9, 5).getTime(), now)).toBe('10/26 09:05')
  })

  it('attachments drop the thumbnail, and only pasted images keep base64', () => {
    const result = toLaterAttachments([
      { uri: 'file:///a.png', name: 'a.png', kind: 'image', mediaType: 'image/png', bytes: 1, base64: 'AA', thumbnail: 'data:x' },
      { uri: 'aios-clipboard:1', name: 'p.png', kind: 'image', mediaType: 'image/png', bytes: 1, base64: 'BB' }
    ])
    expect(result.map((a) => a.base64)).toEqual([undefined, 'BB'])
    expect(result.map((a) => a.thumbnail)).toEqual(['data:x', undefined])
  })
})
