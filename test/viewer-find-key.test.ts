/**
 * @vitest-environment jsdom
 *
 * Cmd+F inside the `aios.html` Preview frame (TODO 1354): main's decision (`src/main/viewer-find-key.ts`) and the pane's forwarding
 * (`src/renderer/src/viewer-find.ts`).
 *
 *  - Only the viewer's own find key (Cmd+F on mac, Ctrl+F elsewhere, key down, no Shift / Alt). Ctrl+F on mac is left alone (TODO 1110).
 *  - Only when the focused frame is a srcdoc document directly inside a plugin viewer frame. A frame that throws while being read is not ours.
 *  - The pane forwards `find` only when its own iframe holds the focus.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  isViewerFindInput,
  isViewerNestedFrame,
  shouldForwardViewerFind,
  type FindKeyInput,
  type FrameLike
} from '../src/main/viewer-find-key.js'
import { viewerFindMessageFor } from '../src/renderer/src/viewer-find.js'

const input = (over: Partial<FindKeyInput>): FindKeyInput => ({
  type: 'keyDown',
  key: 'f',
  meta: false,
  control: false,
  shift: false,
  alt: false,
  ...over
})

const top: FrameLike = { url: 'http://localhost:5173/', parent: null }
const viewer: FrameLike = { url: 'aios-plugin://aios.html/viewer/index.html', parent: top }
const nested: FrameLike = { url: 'about:srcdoc', parent: viewer }

describe('isViewerFindInput', () => {
  it('is Cmd+F on mac and Ctrl+F elsewhere, on key down only', () => {
    expect(isViewerFindInput(input({ meta: true }), true)).toBe(true)
    expect(isViewerFindInput(input({ meta: true, key: 'F' }), true)).toBe(true)
    expect(isViewerFindInput(input({ control: true }), true)).toBe(false)
    expect(isViewerFindInput(input({ control: true }), false)).toBe(true)
    expect(isViewerFindInput(input({ meta: true }), false)).toBe(false)
    expect(isViewerFindInput(input({ meta: true, type: 'keyUp' }), true)).toBe(false)
    expect(isViewerFindInput(input({ meta: true, shift: true }), true)).toBe(false)
    expect(isViewerFindInput(input({ meta: true, alt: true }), true)).toBe(false)
    expect(isViewerFindInput(input({ meta: true, control: true }), true)).toBe(false)
    expect(isViewerFindInput(input({ meta: true, key: 'g' }), true)).toBe(false)
  })
})

describe('isViewerNestedFrame', () => {
  it('accepts only a srcdoc document directly inside a plugin viewer', () => {
    expect(isViewerNestedFrame(nested)).toBe(true)
    expect(isViewerNestedFrame({ url: 'about:srcdoc#aios-find-2', parent: viewer })).toBe(true)
    expect(isViewerNestedFrame(null)).toBe(false)
    expect(isViewerNestedFrame(top)).toBe(false)
    expect(isViewerNestedFrame(viewer)).toBe(false)
    expect(isViewerNestedFrame({ url: 'about:srcdoc', parent: top })).toBe(false)
    expect(isViewerNestedFrame({ url: 'about:blank', parent: viewer })).toBe(false)
    expect(isViewerNestedFrame({ url: 'about:srcdocx', parent: viewer })).toBe(false)
    expect(isViewerNestedFrame({ url: 'about:srcdoc', parent: nested })).toBe(false)
  })

  it('accepts only the aios.html viewer, the one that listens for find (review Y 1)', () => {
    const other: FrameLike = { url: 'aios-plugin://aios.markdown/viewer/index.html', parent: top }
    expect(isViewerNestedFrame({ url: 'about:srcdoc', parent: other })).toBe(false)
    const lookalike: FrameLike = { url: 'aios-plugin://aios.html.evil/viewer/index.html', parent: top }
    expect(isViewerNestedFrame({ url: 'about:srcdoc', parent: lookalike })).toBe(false)
    // The viewer frame itself must be a child of the page, not nested deeper.
    const deep: FrameLike = { url: 'aios-plugin://aios.html/viewer/index.html', parent: viewer }
    expect(isViewerNestedFrame({ url: 'about:srcdoc', parent: deep })).toBe(false)
  })
})

describe('shouldForwardViewerFind', () => {
  it('reads the focused frame only after the key matched', () => {
    const focused = vi.fn(() => nested)
    expect(shouldForwardViewerFind(input({ key: 'g', meta: true }), true, focused)).toBe(false)
    expect(focused).not.toHaveBeenCalled()
    expect(shouldForwardViewerFind(input({ meta: true }), true, focused)).toBe(true)
    expect(shouldForwardViewerFind(input({ meta: true }), true, () => viewer)).toBe(false)
  })

  it('treats a frame that throws while being read as not ours', () => {
    const gone = {
      url: 'about:srcdoc',
      get parent(): FrameLike | null {
        throw new Error('Render frame was disposed before WebFrameMain could be accessed')
      }
    }
    expect(shouldForwardViewerFind(input({ meta: true }), true, () => gone)).toBe(false)
    expect(
      shouldForwardViewerFind(input({ meta: true }), true, () => {
        throw new Error('destroyed')
      })
    ).toBe(false)
  })
})

describe('viewerFindMessageFor', () => {
  it('forwards find to the viewer only when its iframe holds the focus', () => {
    const frame = document.createElement('iframe')
    const other = document.createElement('button')
    expect(viewerFindMessageFor(frame, frame, 'file:///w/a.html')).toEqual({ type: 'find', uri: 'file:///w/a.html' })
    expect(viewerFindMessageFor(frame, frame, '')).toEqual({ type: 'find', uri: '' })
    expect(viewerFindMessageFor(other, frame, 'file:///w/a.html')).toBeNull()
    expect(viewerFindMessageFor(frame, null, 'file:///w/a.html')).toBeNull()
    expect(viewerFindMessageFor(frame, frame, null)).toBeNull()
  })
})
