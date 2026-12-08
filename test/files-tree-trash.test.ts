// @vitest-environment jsdom
/**
 * TODO 1394: moving a Files tree row to the Trash, from the renderer's side (jsdom). Three entrances (the hover icon, the right-click item, the key), one function.
 *
 * Pinned: the key (Delete / Command + Backspace) acts only when the tree container itself has focus and the Files selection is a visible, trashable row
 * (never from an element inside the tree such as a field, never with no selection, never while an IME is composing, never plain Backspace);
 * a failure leaves the row and shows the reason; a success shows the "can be put back" notice; there is no confirmation dialog; shortcut roots and the
 * read-only Trash offer nothing. main re-validates everything (`test/fs-trash.test.ts`). Neither the model nor Electron is started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FileEntry } from '../src/shared/types.js'
import { canTrashRow, isTrashKey, summarizeTrash, trashKeyTarget } from '../src/renderer/src/file-tree-trash.js'
import { useStore } from '../src/renderer/src/store.js'
import { pickFilerRow, useFiler } from '../src/renderer/src/filerHistory.js'
import { trashMenuItem } from '../src/renderer/src/path-context-menu.js'
import { translate } from '../src/renderer/src/i18n/index.js'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (options: { count: number; estimateSize: (index: number) => number }) => ({
    getTotalSize: () => options.count * 24,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        start: index * 24,
        size: options.estimateSize(index),
        key: index
      })),
    scrollToIndex: () => undefined
  })
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('file-tree-trash: pure rules', () => {
  it('the keys are Delete and Command + Backspace only', () => {
    expect(isTrashKey({ key: 'Delete' })).toBe(true)
    expect(isTrashKey({ key: 'Backspace', metaKey: true })).toBe(true)
    expect(isTrashKey({ key: 'Backspace' })).toBe(false)
    expect(isTrashKey({ key: 'Delete', metaKey: true })).toBe(false)
    expect(isTrashKey({ key: 'Delete', shiftKey: true })).toBe(false)
    expect(isTrashKey({ key: 'Delete', altKey: true })).toBe(false)
    expect(isTrashKey({ key: 'Delete', ctrlKey: true })).toBe(false)
    expect(isTrashKey({ key: 'Backspace', metaKey: true, shiftKey: true })).toBe(false)
    expect(isTrashKey({ key: 'Delete', isComposing: true })).toBe(false)
    expect(isTrashKey({ key: 'Delete', keyCode: 229 })).toBe(false)
    expect(isTrashKey({ key: 'Delete', nativeEvent: { isComposing: true } })).toBe(false)
    expect(isTrashKey({ key: 'x' })).toBe(false)
    expect(isTrashKey({ key: 'Delete', repeat: true })).toBe(false)
    expect(isTrashKey({ key: 'Backspace', metaKey: true, repeat: true })).toBe(false)
  })

  it('a row is offered unless searching, read-only, a shortcut root or a "more" row', () => {
    const file = { entry: { uri: 'file:///w/a', shortcut: undefined } }
    expect(canTrashRow(file, { searching: false, readOnly: false })).toBe(true)
    expect(canTrashRow(file, { searching: true, readOnly: false })).toBe(false)
    expect(canTrashRow(file, { searching: false, readOnly: true })).toBe(false)
    expect(canTrashRow({ entry: { uri: 'file:///w', shortcut: 'downloads' } }, { searching: false, readOnly: false })).toBe(false)
    expect(canTrashRow({ ...file, more: {} }, { searching: false, readOnly: false })).toBe(false)
  })

  it('the key target is the Files selection and only when that row is visible and trashable', () => {
    const rows = [{ entry: { uri: 'file:///w/a', shortcut: undefined } }, { entry: { uri: 'file:///w/b', shortcut: undefined } }]
    const ctx = { searching: false, insideReadOnly: () => false }
    expect(trashKeyTarget(rows, 'file:///w/b', 'file:///w/b', ctx)).toBe(rows[1])
    expect(trashKeyTarget(rows, null, null, ctx)).toBeNull()
    // The key position is on another row than the selection: nothing.
    expect(trashKeyTarget(rows, 'file:///w/b', 'file:///w/a', ctx)).toBeNull()
    expect(trashKeyTarget(rows, 'file:///w/b', null, ctx)).toBeNull()
    expect(trashKeyTarget(rows, 'file:///w/hidden', 'file:///w/hidden', ctx)).toBeNull()
    expect(trashKeyTarget(rows, 'file:///w/b', 'file:///w/b', { ...ctx, searching: true })).toBeNull()
    expect(trashKeyTarget(rows, 'file:///w/b', 'file:///w/b', { ...ctx, insideReadOnly: () => true })).toBeNull()
  })

  it('summarizeTrash reports the first failure and treats a missing reply as a failure', () => {
    expect(summarizeTrash(['a'], { outcomes: [{ uri: 'a', ok: true, reason: null }] })).toEqual({ moved: ['a'], failure: null })
    expect(summarizeTrash(['a'], { outcomes: [{ uri: 'a', ok: false, reason: 'trash-protected' }] }).failure).toMatchObject({ reason: 'trash-protected' })
    expect(summarizeTrash(['a'], null).failure).toMatchObject({ uri: 'a', reason: 'trash-failed' })
    expect(summarizeTrash(['a'], { outcomes: [{ uri: 'a', ok: false, reason: 'not a code' }] }).failure).toMatchObject({ reason: 'trash-failed' })
  })

  it('the menu item carries the key notation and both languages have every key', () => {
    const item = trashMenuItem((key) => translate('en', key), () => undefined, '⌘⌫')
    expect(item).toMatchObject({ key: 'trash', label: 'Move to Trash', shortcut: '⌘⌫' })
    for (const key of ['files.trash', 'files.trash.done', 'files.trash.failed', 'files.trash.dismiss', 'reason.trash-protected', 'reason.trash-working-folder', 'reason.trash-failed'] as const) {
      expect(translate('en', key, { name: 'n', count: 2, reason: 'r' })).not.toBe(key)
      expect(translate('ja', key, { name: 'n', count: 2, reason: 'r' })).not.toBe(key)
    }
  })
})

const ROOT = 'file:///w'
function entry(uri: string, isDirectory: boolean, parentUri: string | null, extra: Partial<FileEntry> = {}): FileEntry {
  const name = uri.slice(uri.lastIndexOf('/') + 1)
  return { uri, parentUri, name, isDirectory, size: 0, mtimeMs: 0, ext: '', ...extra }
}
const root = entry(ROOT, true, null)
const fileB = entry(`${ROOT}/b.ts`, false, ROOT)
const fileC = entry(`${ROOT}/c.ts`, false, ROOT)

let reactRoot: Root | null = null
let host: HTMLDivElement
let trash: ReturnType<typeof vi.fn>
let confirm: ReturnType<typeof vi.fn>

async function mount(roots: FileEntry[], children: Record<string, FileEntry[]>): Promise<void> {
  useStore.setState({
    roots,
    children,
    expanded: new Set(roots.map((r) => r.uri)),
    loading: new Set(),
    results: null,
    selectedUri: null,
    revealedUri: null,
    revealTick: 0,
    revealTarget: null,
    select: () => undefined,
    toggle: async () => undefined,
    setQuery: () => undefined,
    refresh: async () => undefined
  })
  host = document.createElement('div')
  document.body.append(host)
  reactRoot = createRoot(host)
  const { FileMode } = await import('../src/renderer/src/components/Sidebar.js')
  act(() => reactRoot?.render(createElement(FileMode)))
}

beforeEach(() => {
  trash = vi.fn(async (uris: string[]) => ({ outcomes: uris.map((uri) => ({ uri, ok: true, reason: null })) }))
  confirm = vi.fn(() => true)
  ;(window as unknown as { confirm: unknown }).confirm = confirm
  ;(window as unknown as { aios: unknown }).aios = {
    editor: { reveal: vi.fn() },
    app: { onMenuCommand: () => () => undefined },
    fs: { startDrag: vi.fn(), trash }
  }
  useFiler.setState({ histories: {} })
})

afterEach(() => {
  if (reactRoot === null) return
  act(() => reactRoot?.unmount())
  host.remove()
  reactRoot = null
})

function tree(): HTMLElement {
  const el = host.querySelector<HTMLElement>('.file-tree')
  if (el === null) throw new Error('no tree')
  return el
}
function rowOf(name: string): HTMLElement {
  const row = [...host.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((el) => el.querySelector('.row-name')?.textContent === name)
  if (row === undefined) throw new Error(`no row ${name}`)
  return row
}
function press(target: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => void target.dispatchEvent(event))
  return event
}
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('Files tree: moving a row to the Trash (TODO 1394)', () => {
  it('Delete on the focused tree moves the Files selection to the Trash with no confirmation, and a notice says it can be put back', async () => {
    await mount([root], { [ROOT]: [fileB, fileC] })
    act(() => pickFilerRow(fileB.uri))
    const event = press(tree(), { key: 'Delete' })
    await flush()
    expect(event.defaultPrevented).toBe(true)
    expect(trash).toHaveBeenCalledWith([fileB.uri])
    expect(confirm).not.toHaveBeenCalled()
    expect(host.querySelector('.files-trash-notice')?.textContent).toContain('put it back')
  })

  it('Command + Backspace works too, and plain Backspace does not', async () => {
    await mount([root], { [ROOT]: [fileB, fileC] })
    act(() => pickFilerRow(fileC.uri))
    press(tree(), { key: 'Backspace' })
    await flush()
    expect(trash).not.toHaveBeenCalled()
    press(tree(), { key: 'Backspace', metaKey: true })
    await flush()
    expect(trash).toHaveBeenCalledWith([fileC.uri])
  })

  it('a key that starts inside the tree (a field, a button) never trashes: only the tree container itself counts', async () => {
    await mount([root], { [ROOT]: [fileB, fileC] })
    act(() => pickFilerRow(fileB.uri))
    const field = document.createElement('input')
    rowOf('b.ts').append(field)
    press(field, { key: 'Delete' })
    press(rowOf('b.ts'), { key: 'Delete' })
    press(field, { key: 'Backspace', metaKey: true })
    await flush()
    expect(trash).not.toHaveBeenCalled()
  })

  it('a key outside the tree (the document, the viewer, the prompt box) never reaches it', async () => {
    await mount([root], { [ROOT]: [fileB] })
    act(() => pickFilerRow(fileB.uri))
    const outside = document.createElement('textarea')
    document.body.append(outside)
    press(outside, { key: 'Delete' })
    press(document.body, { key: 'Backspace', metaKey: true })
    outside.remove()
    await flush()
    expect(trash).not.toHaveBeenCalled()
  })

  it('with no Files selection the key does nothing', async () => {
    await mount([root], { [ROOT]: [fileB] })
    press(tree(), { key: 'Delete' })
    await flush()
    expect(trash).not.toHaveBeenCalled()
  })

  it('a refusal leaves the row in the tree and shows the reason', async () => {
    trash.mockResolvedValueOnce({ outcomes: [{ uri: fileB.uri, ok: false, reason: 'trash-failed' }] })
    await mount([root], { [ROOT]: [fileB, fileC] })
    act(() => pickFilerRow(fileB.uri))
    press(tree(), { key: 'Delete' })
    await flush()
    const notice = host.querySelector('.files-trash-notice.error')
    expect(notice?.textContent).toContain('Nothing was deleted')
    expect(notice?.getAttribute('role')).toBe('alert')
    expect(rowOf('b.ts')).toBeTruthy()
  })

  it('the hover icon and the right-click item go through the same call', async () => {
    await mount([root], { [ROOT]: [fileB, fileC] })
    const button = rowOf('c.ts').querySelector<HTMLButtonElement>('button[aria-label="Move to Trash"]')
    expect(button).not.toBeNull()
    act(() => button?.click())
    await flush()
    expect(trash).toHaveBeenCalledWith([fileC.uri])
    const contextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })
    act(() => void rowOf('b.ts').dispatchEvent(contextEvent))
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Move to Trash'))
    expect(item).toBeDefined()
    act(() => item?.click())
    await flush()
    expect(trash).toHaveBeenLastCalledWith([fileB.uri])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('a repeated keydown does not call the Trash again, and a second press while the first is in flight is ignored', async () => {
    let release: (value: unknown) => void = () => undefined
    trash.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    await mount([root], { [ROOT]: [fileB, fileC] })
    act(() => pickFilerRow(fileB.uri))
    press(tree(), { key: 'Delete' })
    press(tree(), { key: 'Delete', repeat: true })
    press(tree(), { key: 'Delete' })
    expect(trash).toHaveBeenCalledTimes(1)
    release({ outcomes: [{ uri: fileB.uri, ok: true, reason: null }] })
    await flush()
    expect(trash).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.files-trash-notice.error')).toBeNull()
  })

  it('the key does nothing when the key position is on another row than the selection', async () => {
    await mount([root], { [ROOT]: [fileB, fileC] })
    act(() => pickFilerRow(fileB.uri))
    // A right-click moves the key position to c.ts without selecting it.
    act(() => void rowOf('c.ts').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })))
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    press(tree(), { key: 'Delete' })
    await flush()
    expect(trash).not.toHaveBeenCalled()
  })

  it('a shortcut root offers no trash button, and the key does nothing on it', async () => {
    const downloads = entry(`${ROOT}/Downloads`, true, null, { shortcut: 'downloads' })
    await mount([downloads, root], { [ROOT]: [fileB] })
    expect(rowOf('Downloads').querySelector('button[aria-label="Move to Trash"]')).toBeNull()
    act(() => pickFilerRow(downloads.uri))
    press(tree(), { key: 'Delete' })
    await flush()
    expect(trash).not.toHaveBeenCalled()
  })
})
