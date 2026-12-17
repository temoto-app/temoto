// @vitest-environment jsdom
/**
 * TODO 1393: the Files tree row's hover bubble. Fake timers drive the 500 ms wait; `window.aios.fs.describe` is a fake
 * (the model and the file system are never touched).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileDescribeResult } from '../src/shared/file-detail.js'
import { FILE_DETAIL_DELAY_MS, FileRowTip, skipsDetailFetch } from '../src/renderer/src/components/FileDetailTip.js'
import { beginFilesDrag, endFilesDrag } from '../src/renderer/src/files-drag.js'
import { useLocale } from '../src/renderer/src/localeStore.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OK: FileDescribeResult = {
  status: 'ok',
  sizeBytes: 176444,
  mtimeMs: Date.UTC(2026, 11, 8),
  birthtimeMs: null,
  detail: { kind: 'wav', audio: { codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16, durationMs: 1000 } }
}

let root: Root
let host: HTMLDivElement
let describe_: ReturnType<typeof vi.fn>

let clockShift = 0
beforeEach(() => {
  vi.useFakeTimers()
  // The scroll clock is module state: start every test well after the previous one's last scroll.
  clockShift += 3_600_000
  vi.setSystemTime(Date.now() + clockShift)
  describe_ = vi.fn(async () => OK)
  ;(window as unknown as { aios: unknown }).aios = { fs: { describe: describe_ } }
  useLocale.setState({ resolved: 'en' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  endFilesDrag()
})

function mount(props: { uri?: string; isDirectory?: boolean; keyboardActive?: boolean } = {}): HTMLElement {
  act(() =>
    root.render(
      createElement(
        FileRowTip,
        { uri: props.uri ?? 'file:///Users/me/a.wav', name: 'a.wav', isDirectory: props.isDirectory ?? false, keyboardActive: props.keyboardActive ?? false, children: createElement('div', { className: 'row', id: 'row' }, 'a.wav') }
      )
    )
  )
  return host.querySelector('#row') as HTMLElement
}

const enter = (el: Element): void => void act(() => el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })))
const leave = (el: Element): void => void act(() => el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })))
const advance = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}
const tip = (): HTMLElement | null => document.body.querySelector('[role="tooltip"]')

describe('Files row hover detail', () => {
  it('waits 500 ms before fetching and showing, then shows the name, kind and the values', async () => {
    const row = mount()
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS - 50)
    expect(tip()).toBeNull()
    expect(describe_).not.toHaveBeenCalled()
    await advance(100)
    expect(describe_).toHaveBeenCalledTimes(1)
    expect(describe_).toHaveBeenCalledWith('file:///Users/me/a.wav')
    const text = tip()?.textContent ?? ''
    expect(text).toContain('a.wav')
    expect(text).toContain('WAV audio')
    expect(text).toContain('44.1 kHz')
    expect(text).toContain('Stereo')
    expect(text).toContain('16-bit')
    expect(row.getAttribute('aria-describedby')).toBe(tip()?.id)
  })

  it('does not fetch when the pointer leaves before 500 ms, and drops the bubble when it leaves after', async () => {
    const row = mount()
    enter(row)
    await advance(300)
    leave(row)
    await advance(1000)
    expect(describe_).not.toHaveBeenCalled()
    expect(tip()).toBeNull()
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    expect(tip()).not.toBeNull()
    leave(row)
    await advance(200)
    expect(tip()).toBeNull()
  })

  it('does not open while a Files drag is under way, nor right after a scroll', async () => {
    const row = mount()
    beginFilesDrag(['file:///Users/me/a.wav'])
    enter(row)
    await advance(700)
    expect(tip()).toBeNull()
    endFilesDrag()
    leave(row)
    await advance(200)
    // A scroll 210 ms before the wait ends: the pointer is only passing over rows.
    enter(row)
    await advance(300)
    act(() => void window.dispatchEvent(new Event('scroll')))
    await advance(210)
    expect(tip()).toBeNull()
    leave(row)
    await advance(200)
    await advance(400)
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    expect(tip()).not.toBeNull()
  })

  it('closes when something scrolls', async () => {
    const row = mount()
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    expect(tip()).not.toBeNull()
    act(() => void document.body.dispatchEvent(new Event('scroll')))
    await advance(10)
    expect(tip()).toBeNull()
  })

  it('shows only the name for a folder and for an external volume, without asking main', async () => {
    expect(skipsDetailFetch('file:///Users/me/dir', true)).toBe(true)
    expect(skipsDetailFetch('file:///Volumes/Disk/a.mp4', false)).toBe(true)
    expect(skipsDetailFetch('file:///Users/me/a.mp4', false)).toBe(false)
    const row = mount({ uri: 'file:///Volumes/Disk/a.mp4' })
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    expect(tip()?.textContent).toBe('a.wav')
    expect(describe_).not.toHaveBeenCalled()
  })

  it('shows only the name when main says skipped or throws, and never an error', async () => {
    describe_.mockResolvedValueOnce({ status: 'skipped' })
    const row = mount()
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    expect(tip()?.textContent).toBe('a.wav')
    leave(row)
    await advance(200)
    describe_.mockRejectedValueOnce(new Error('boom'))
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    expect(tip()?.textContent).toBe('a.wav')
  })

  it('shows for the row the keyboard cursor rests on, after the same wait, and hides when the cursor moves on', async () => {
    mount({ keyboardActive: false })
    await advance(700)
    expect(tip()).toBeNull()
    mount({ keyboardActive: true })
    await advance(FILE_DETAIL_DELAY_MS - 50)
    expect(tip()).toBeNull()
    await advance(100)
    expect(tip()?.textContent).toContain('WAV audio')
    expect((host.querySelector('#row') as HTMLElement).getAttribute('aria-describedby')).toBe(tip()?.id)
    mount({ keyboardActive: false })
    await advance(10)
    expect(tip()).toBeNull()
  })
})

describe('Files row hover preview (TODO 1414)', () => {
  const IMAGE_OK: FileDescribeResult = {
    status: 'ok',
    sizeBytes: 5000,
    mtimeMs: Date.UTC(2026, 11, 8),
    birthtimeMs: null,
    detail: { kind: 'png', image: { width: 4000, height: 2000 } }
  }
  const VIDEO_OK: FileDescribeResult = {
    status: 'ok',
    sizeBytes: 5000,
    mtimeMs: Date.UTC(2026, 11, 8),
    birthtimeMs: null,
    detail: { kind: 'mp4', video: { codec: 'h264', width: 1280, height: 720, audioTracks: 0 } }
  }
  const FRAME = { dataUrl: 'data:image/png;base64,AAAA', width: 480, height: 240 }
  let preview_: ReturnType<typeof vi.fn>

  function setup(describeResult: FileDescribeResult, previewResult: unknown): void {
    preview_ = vi.fn(async () => previewResult)
    describe_.mockImplementation(async () => describeResult)
    ;(window as unknown as { aios: unknown }).aios = { fs: { describe: describe_, preview: preview_ } }
  }

  async function open(uri: string): Promise<HTMLElement> {
    const row = mount({ uri })
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 10)
    await advance(10)
    return row
  }

  it('shows a shrunken image inside 240 px, with the frame reserved from the header size', async () => {
    setup(IMAGE_OK, { image: FRAME, videoUrl: null })
    await open('file:///Users/me/big.png')
    expect(preview_).toHaveBeenCalledWith('file:///Users/me/big.png')
    const frame = tip()?.querySelector<HTMLElement>('.file-detail-preview')
    expect(frame?.style.width).toBe('240px')
    expect(frame?.style.height).toBe('120px')
    expect(frame?.querySelector('img')?.getAttribute('src')).toBe(FRAME.dataUrl)
  })

  it('does not enlarge a small image', async () => {
    setup({ ...IMAGE_OK, detail: { kind: 'png', image: { width: 64, height: 48 } } }, { image: { ...FRAME, width: 64, height: 48 }, videoUrl: null })
    await open('file:///Users/me/icon.png')
    const frame = tip()?.querySelector<HTMLElement>('.file-detail-preview')
    expect(frame?.style.width).toBe('64px')
    expect(frame?.style.height).toBe('48px')
  })

  it('shows nothing (no error) when the preview fails', async () => {
    setup(IMAGE_OK, null)
    await open('file:///Users/me/a.png')
    expect(tip()?.querySelector('img')).toBeNull()
    expect(tip()?.querySelector('.file-detail-preview')).toBeNull()
    expect(tip()?.textContent).toContain('4000 × 2000')
    expect(tip()?.textContent ?? '').not.toMatch(/error|failed/i)
  })

  it('does not ask for a preview of a file without a picture header (audio)', async () => {
    setup(OK, { image: FRAME, videoUrl: null })
    await open('file:///Users/me/a.wav')
    expect(preview_).not.toHaveBeenCalled()
  })

  it('plays a video muted and looping, and pauses it and drops its source when the bubble closes', async () => {
    setup(VIDEO_OK, { image: FRAME, videoUrl: 'aios-res://local/tok/v.mp4' })
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    const row = await open('file:///Users/me/v.mp4')
    const video = tip()?.querySelector('video') as HTMLVideoElement
    expect(video.getAttribute('src')).toBe('aios-res://local/tok/v.mp4')
    expect(video.muted).toBe(true)
    expect(video.loop).toBe(true)
    expect(video.autoplay).toBe(true)
    expect(video.getAttribute('poster')).toBe(FRAME.dataUrl)
    leave(row)
    await advance(200)
    expect(tip()).toBeNull()
    expect(pause).toHaveBeenCalled()
    expect(video.hasAttribute('src')).toBe(false)
    vi.restoreAllMocks()
  })

  it('shows only the still frame for a video that is too big to play', async () => {
    setup({ ...VIDEO_OK, detail: { kind: 'mp4', video: { codec: 'hevc', width: 7680, height: 4320, audioTracks: 0 } } }, { image: FRAME, videoUrl: 'aios-res://local/tok/v.mp4' })
    await open('file:///Users/me/huge.mp4')
    expect(tip()?.querySelector('video')).toBeNull()
    expect(tip()?.querySelector('img')).not.toBeNull()
  })

  it('R1: no empty frame is left when the preview request rejects, or a video fails with no still frame', async () => {
    setup(IMAGE_OK, null)
    preview_.mockImplementation(async () => Promise.reject(new Error('boom')))
    const row = await open('file:///Users/me/a.png')
    expect(tip()?.querySelector('.file-detail-preview')).toBeNull()
    leave(row)
    await advance(200)
    setup(VIDEO_OK, { image: null, videoUrl: 'aios-res://local/tok/v.mp4' })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    enter(row)
    await advance(FILE_DETAIL_DELAY_MS + 20)
    const video = tip()?.querySelector('video') as HTMLVideoElement
    expect(video).not.toBeNull()
    act(() => void video.dispatchEvent(new Event('error')))
    await advance(10)
    expect(tip()?.querySelector('.file-detail-preview')).toBeNull()
    vi.restoreAllMocks()
  })
})
