/**
 * The wiring of the viewer's back / forward (TODO 369, wave 20 bundle D, ARCHITECTURE 5.4 "viewer back / forward").
 * Pushing, going back, going forward, and merging are pure functions (`viewer-history.ts`); this only connects the store to the entry points (keys, mouse, gestures).
 *
 * - **Recording is done by subscribing to `selectedUri`** (same form as the memory of item 63). The callers of `select` (tree, search,
 *   links in the body, the gateway's `openFile`, restoring the memory when switching threads) need to know nothing.
 *   Only the up/down keys (item 356) mark it with `select(uri, { byKeys: true })` so that consecutive opens within 1 second merge into one step.
 * - **The history is per thread** (`useStore.viewerHistories`, keyed by thread id). The record goes to the `activeThreadId` at the time of `select`.
 *   The restore on a thread switch (`viewerMemory.ts`) is recorded on the new thread's side.
 * - **The start page (TODO 1521)** is `selectedUri === null`. Emptying the viewer records nothing; only `showStartPage` (Cmd+T) pushes
 *   its step. The one under every history is implied (`viewer-history.ts`).
 * - A `select` opened by back / forward is not recorded (the `navigating` marker. `select` and the subscription are both synchronous, so setting it before and clearing it after is enough).
 * - **Kept in main per conversation (TODO 772, the latest 50 steps).** When a thread is opened, `hydrate` reads it back from main
 *   (`adoptStored`), and changes are written throttled at 300 ms (`ViewerHistoryWriter`). Nothing is written until the read-back finishes.
 *   Reading back only reads; it opens neither URLs nor files - they are loaded only when the user presses the left/right arrows (400).
 * - **The display position per document (TODO 1146).** ViewerPane passes the position the viewer reported (`scroll-position`) to
 *   `recordViewerPosition`, and it is remembered per URI in the history of the conversation being shown (also kept in main). If the destination of a left/right move has a
 *   position, it becomes a one-shot instruction with `select(uri, { restore })`, and ViewerPane returns it to the viewer with `restore-position`.
 * - The temporary diff view (item 104) does not change `selectedUri`, so it is not pushed. "Back" while a diff is in front
 *   closes the diff and returns to the file behind it (looks the same as a browser's "Back").
 */
import { useEffect } from 'react'
import { useStore } from './store.js'
import { useThreads } from './threadStore.js'
import {
  EMPTY_HISTORY,
  ViewerHistoryWriter,
  adoptStored,
  canStep,
  copyHistory,
  recordVisit,
  revertVisit,
  setPosition,
  stepHistory,
  type HistoryDirection,
  type HistoryEntry,
  type ViewerHistory
} from './viewer-history.js'
import {
  isViewerNavId,
  viewerNavMouseButton,
  viewerNavShortcut,
  type ViewerNavId
} from './shortcuts.js'
import { keyPlatformOf } from './composer-keys.js'
import { isNavigating, withNavigating } from './navigating.js'
import type { ViewerScrollPosition } from '@shared/plugin.js'
import { START_PAGE_URI } from '@shared/viewer-history.js'
import { closeViewerUri } from './webStore.js'

const writer = new ViewerHistoryWriter({
  send: (threadId, snapshot) => window.aios.threads.setViewerHistory(threadId, snapshot),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
})

/** Conversations whose read-back has started (read only once per window), with the read-back in flight or done. */
const hydrating = new Map<string, Promise<void>>()
/** Conversations whose read-back has finished. Nothing is written until a conversation is in here (so the saved history is not overwritten). */
const hydrated = new Set<string>()

const PLATFORM = keyPlatformOf(typeof navigator === 'undefined' ? '' : navigator.platform)

function historyOf(threadId: string): ViewerHistory {
  return useStore.getState().viewerHistories[threadId] ?? EMPTY_HISTORY
}

/** Pushes the current viewer file as one step on the history of the thread being shown (does nothing if unchanged). */
function recordCurrent(threadId: string): void {
  const { selectedUri, highlightQuery, selectByKeys, selectReplace, setViewerHistory } = useStore.getState()
  if (selectedUri === null) return
  const history = historyOf(threadId)
  const next = recordVisit(history, {
    uri: selectedUri,
    highlight: highlightQuery,
    now: Date.now(),
    byKeys: selectByKeys,
    // The replace step for a web page (TODO 400).
    replace: selectReplace
  })
  if (next !== history) setViewerHistory(threadId, next)
}

/** TODO 1564: when each step last stopped being the current one of its conversation (a rising number; steps are immutable objects). */
const leftAt = new WeakMap<HistoryEntry, number>()
let leaves = 0
// Every move goes through the store (back / forward, a new step, closing), so none of them needs to say where it came from.
useStore.subscribe((state, previous) => {
  if (state.viewerHistories === previous.viewerHistories) return
  for (const [threadId, history] of Object.entries(state.viewerHistories)) {
    const before = previous.viewerHistories[threadId]
    if (before === undefined || before === history) continue
    const left = before.entries[before.index]
    if (left !== undefined && left !== history.entries[history.index]) leftAt.set(left, (leaves += 1))
  }
})

/** TODO 1564: the Web page at `from` never came up and `to` is still on screen: shows `to` as the selection again, on its own step. */
export function revertWebPage(from: string, to: string): void {
  let highlight: string | null = null
  const threadId = useThreads.getState().activeThreadId
  if (threadId !== null) {
    const history = revertVisit(historyOf(threadId), from, to, (entry) => leftAt.get(entry))
    if (history !== historyOf(threadId)) useStore.getState().setViewerHistory(threadId, history)
    // The step's own search term goes along, so that the recording finds nothing to change (and keeps the later steps).
    const entry = history.entries[history.index]
    if (entry?.uri === to) highlight = entry.highlight
  }
  useStore.getState().select(to, { replace: true, keepTransient: true, ...(highlight === null ? {} : { highlight }) })
}

/**
 * TODO 1521: Cmd+T shows the start page as a new step (like a browser's new tab): the file on screen stays behind it for "back".
 * On the start page already, nothing is pushed.
 */
export function showStartPage(): void {
  const threadId = useThreads.getState().activeThreadId
  if (threadId !== null && useStore.getState().selectedUri !== null) {
    recordCurrent(threadId)
    const history = historyOf(threadId)
    const next = recordVisit(history, { uri: START_PAGE_URI, highlight: null, now: Date.now(), byKeys: false })
    useStore.getState().setViewerHistory(threadId, next)
  }
  // Also closes a temporary view. A null selection is not recorded by the subscription.
  useStore.getState().select(null)
}

/**
 * Reads a conversation's history back from main (TODO 772). Once per conversation per window. On failure (it runs on the current history only),
 * that conversation is not written, and it is read again the next time it is opened. What was read back is marked as "sent" with `markSynced`, so it does not create a write-back round trip.
 * The returned promise settles when the read-back is over (a second call during it gets the same one - the handoff's copy waits on it).
 */
export function hydrateViewerHistory(threadId: string): Promise<void> {
  const running = hydrating.get(threadId)
  if (running !== undefined) return running
  // Registered before the read starts, so a synchronous failure inside cannot be overwritten by the registration.
  const reading = Promise.resolve().then(() => readBack(threadId))
  hydrating.set(threadId, reading)
  return reading
}

async function readBack(threadId: string): Promise<void> {
  try {
    const stored = await window.aios.threads.viewerHistory(threadId)
    const adopted = adoptStored(historyOf(threadId), stored)
    if (adopted !== null) {
      useStore.getState().setViewerHistory(threadId, adopted)
      writer.markSynced(threadId, adopted)
    } else if (historyOf(threadId).entries.length > 1) {
      // The current history won (the user moved while waiting for the read-back): the stored side is stale, so rewrite it.
      hydrated.add(threadId)
      writer.schedule(threadId, () => historyOf(threadId))
    }
    hydrated.add(threadId)
  } catch {
    // Even if it could not be read, the history works in the renderer's memory. But **a conversation that could not be read back is not written** (not marked hydrated):
    // the saved 50 steps would be overwritten by 1 to 2 steps in memory. It is read again the next time that conversation is opened.
    hydrating.delete(threadId)
  }
}

/**
 * TODO 1334: the handoff to a lighter conversation copies the source conversation's ← → history (steps, current step and the
 * per-document positions) to the new one. A copy, not a move: the source keeps its own, and the two change independently.
 *
 * - The source's read-back is waited for first, so what is copied includes the steps kept in main, not only this session's.
 * - The new conversation has nothing stored in main (it was just created), so it counts as read back: the copy is written to
 *   main through the usual throttled write, and main re-validates every step (`sanitizeViewerHistory`) as for any write.
 * - Position reports need no re-pointing: a report for the file on screen goes to the conversation on screen (`recordViewerPosition`).
 * - Does nothing to the history when the new conversation already has a read-back started or steps of its own.
 */
export async function copyViewerHistoryTo(fromId: string, toId: string): Promise<void> {
  await hydrateViewerHistory(fromId)
  if (hydrating.has(toId) || historyOf(toId).entries.length > 0) return
  hydrating.set(toId, Promise.resolve())
  hydrated.add(toId)
  const source = historyOf(fromId)
  if (source.entries.length === 0) return
  useStore.getState().setViewerHistory(toId, copyHistory(source))
  writer.schedule(toId, () => historyOf(toId))
}

/**
 * TODO 1442 ("Clear Viewer History", like VS Code's Clear Editor History): empties the back / forward list and the remembered display
 * positions of ONE conversation. The file on screen stays: it becomes the only step (or nothing, when no file is shown), so the arrows
 * cannot be pressed. Other conversations, the Web tab row and the open file are not touched.
 *
 * - The read-back is settled first (or forced): a later read-back must not bring the stored steps back (`adoptStored` takes the stored
 *   list when the current one has at most one step). A conversation whose read-back failed is marked read back, because the cleared
 *   state is what the user asked to be stored.
 * - A pending "return to the remembered position" instruction (`viewerLine` with a position) is dropped, so it cannot scroll to an old position afterwards.
 * - The result goes to main through the usual throttled write (an empty list deletes the stored row; main re-validates anyway).
 */
export async function clearViewerHistory(threadId: string): Promise<void> {
  // Main deletes the saved row and tells every window (`foldClearedHistory` below), so a second window showing the same conversation
  // folds its own list too and cannot write it back later. Failing to reach main still clears this window.
  try {
    await window.aios.threads.clearViewerHistory?.(threadId)
  } catch {
    // The local fold below still happens and is written like any change.
  }
  await foldClearedHistory(threadId)
}

/**
 * Folds one conversation's list in this window to the file on screen (see `clearViewerHistory`). Also what a window runs when main says
 * another window cleared that conversation. Does nothing for a conversation this window never loaded, or one already folded (folding twice is harmless: the same list is
 * written, which the writer's signature check skips).
 */
export async function foldClearedHistory(threadId: string): Promise<void> {
  if (!hydrating.has(threadId) && !hydrated.has(threadId) && useStore.getState().viewerHistories[threadId] === undefined) return
  await hydrateViewerHistory(threadId)
  hydrating.set(threadId, Promise.resolve())
  hydrated.add(threadId)
  const store = useStore.getState()
  const isActive = useThreads.getState().activeThreadId === threadId
  const before = historyOf(threadId)
  const current = before.entries[before.index]
  // A start step folds to nothing (`recordVisit`): the bottom of the empty list is the start page.
  const shown = isActive ? store.selectedUri : (current?.uri ?? null)
  const next =
    shown === null
      ? EMPTY_HISTORY
      : recordVisit(EMPTY_HISTORY, {
          uri: shown,
          highlight: isActive ? store.highlightQuery : (current?.highlight ?? null),
          now: Date.now(),
          byKeys: false
        })
  store.setViewerHistory(threadId, next)
  if (isActive && store.viewerLine !== null && 'position' in store.viewerLine) useStore.setState({ viewerLine: null })
  writer.schedule(threadId, () => historyOf(threadId))
}

/**
 * Whether a list holds anything a clear would remove: more than one step, or a remembered position for a file other than the one kept
 * (the kept file's own position is reported again by scrolling, so it does not make the list "clearable" right after a clear).
 */
export function hasHistoryToClear(history: ViewerHistory, keptUri: string | null): boolean {
  // Nothing is kept on the start page (TODO 1521), so one step is already something to clear.
  if (history.entries.length > (keptUri === null || keptUri === START_PAGE_URI ? 0 : 1)) return true
  return Object.keys(history.positions ?? {}).some((uri) => uri !== keptUri)
}

/** Back / forward. true if it moved. */
export function navigateViewer(direction: HistoryDirection): boolean {
  const store = useStore.getState()
  // The temporary diff view (item 104) is not in the history. If it is in front, "back" closes it and goes to the file behind.
  if (direction === 'back' && store.transient !== null) {
    store.closeTransient()
    return true
  }
  const threadId = useThreads.getState().activeThreadId
  if (threadId === null) return false
  const step = stepHistory(historyOf(threadId), store.selectedUri, direction)
  if (step === null) return false
  store.setViewerHistory(threadId, step.history)
  // Changes during the `select` of back / forward are not pushed to the history (the marker is shared with the global back / forward, TODO 801).
  // If there is a previously viewed position, it is returned as a one-shot instruction (TODO 1146).
  withNavigating(() =>
    store.select(step.entry.uri === START_PAGE_URI ? null : step.entry.uri, {
      ...(step.entry.highlight === null ? {} : { highlight: step.entry.highlight }),
      ...(step.position === null ? {} : { restore: step.position })
    })
  )
  return true
}

/**
 * Closes the view in front like a browser tab (TODO 1297; reached by ⌘W since TODO 1326 removed the heading's X). The closed URI
 * leaves the conversation's history and focus moves to the view seen just before it; with nothing left the pane shows its empty
 * state (`closeViewerUri`, the same rule as closing a Web tab). The move is not recorded as a new step.
 */
export function closeShownView(): void {
  const uri = useStore.getState().selectedUri
  if (uri === null) return
  closeViewerUri(uri)
}

/**
 * Cmd+W on a start page Cmd+T opened (TODO 1521, owner decision 2026-12-27): back to the view before it, so that "open and close"
 * does not lose the window. false (nothing done) when the start page on screen is not such a step - then the window closes as before.
 */
export function closeStartStep(): boolean {
  const threadId = useThreads.getState().activeThreadId
  if (threadId === null || useStore.getState().selectedUri !== null) return false
  const history = historyOf(threadId)
  if (history.entries[history.index]?.uri !== START_PAGE_URI) return false
  closeViewerUri(START_PAGE_URI)
  return true
}

/**
 * The conversation at the time each URI was last handed to the viewer (review of TODO 1146). The bridge sends the previous file's position when the next `resource` arrives
 * (up to 200 ms later), so a report right after a conversation switch is attributed to "the conversation at the time it was handed over", not "the conversation at arrival".
 */
const pushedThread = new Map<string, string>()

/**
 * Opaque per-conversation tokens (TODO 1337 item 12): `viewerGenerationFor` gives a conversation's token (the same one every time), and
 * `threadOfGeneration` maps a token the viewer echoed back to the conversation. Tokens are random, so a viewer cannot name a conversation it was never shown. Bounded; an evicted / unknown token falls back to the guess in `recordViewerPosition`.
 */
const generationOfThread = new Map<string, string>()
const threadOfToken = new Map<string, string>()

export function viewerGenerationFor(threadId: string): string {
  const known = generationOfThread.get(threadId)
  if (known !== undefined) return known
  // Unguessable on purpose: a viewer (a sandboxed plugin iframe) can then only echo tokens the host handed to it, never one of another conversation.
  const token = crypto.randomUUID()
  generationOfThread.set(threadId, token)
  threadOfToken.set(token, threadId)
  if (generationOfThread.size > 256) {
    const oldest = generationOfThread.keys().next().value as string
    const oldToken = generationOfThread.get(oldest)
    generationOfThread.delete(oldest)
    if (oldToken !== undefined) threadOfToken.delete(oldToken)
  }
  return token
}

/** The token of the conversation on screen, or undefined when there is none. */
export function activeViewerGeneration(): string | undefined {
  const active = useThreads.getState().activeThreadId
  return active === null ? undefined : viewerGenerationFor(active)
}

export function threadOfGeneration(token: string): string | null {
  return threadOfToken.get(token) ?? null
}

/** Called every time ViewerPane hands over a `resource`. Remembers the conversation being shown as the owner of that URI. */
export function noteViewerPushed(uri: string): void {
  const threadId = useThreads.getState().activeThreadId
  if (threadId === null) return
  // Drop from the oldest (a Map keeps insertion order). Re-inserting moves it to the end.
  pushedThread.delete(uri)
  pushedThread.set(uri, threadId)
  if (pushedThread.size > 64) pushedThread.delete(pushedThread.keys().next().value as string)
}

/**
 * Remembers the display position the viewer reported (TODO 1146). The caller (ViewerPane) has already validated the value with
 * `acceptViewerPosition`. A URI that is not among the history's steps is not remembered (`setPosition`). Whose history it goes to:
 *
 * - **The file on screen (`selectedUri`) → the conversation on screen.** Switching to a conversation that shows the same file does
 *   not hand it to the viewer again, so the conversation it was handed over in can be another one (TODO 1334 review Y: after a
 *   handoff and back, and any two conversations showing the same file).
 * - Any other file (the previous file's last report, sent when the next `resource` arrives) → the conversation it was handed over
 *   in (`pushedThread`), else the conversation on screen.
 */
export function recordViewerPosition(uri: string, position: ViewerScrollPosition, generation?: string): void {
  const active = useThreads.getState().activeThreadId
  const onScreen = active !== null && useStore.getState().selectedUri === uri
  // A generation the host gave names the conversation the scroll was made in; the guesses above are for a viewer that does not echo it.
  const stamped = typeof generation === 'string' ? threadOfGeneration(generation) : null
  const threadId = stamped ?? (onScreen ? active : (pushedThread.get(uri) ?? active))
  if (threadId === null) return
  const history = historyOf(threadId)
  const next = setPosition(history, uri, position)
  if (next !== history) useStore.getState().setViewerHistory(threadId, next)
}

export function runViewerNav(id: ViewerNavId): void {
  navigateViewer(id === 'viewerBack' ? 'back' : 'forward')
}

/** Whether the heading's buttons are enabled or disabled (ViewerPane). The selector returns only booleans (avoiding the React #185 pitfall). */
export function useViewerNavState(): { readonly back: boolean; readonly forward: boolean; readonly clearable: boolean } {
  const threadId = useThreads((state) => state.activeThreadId)
  // Select only booleans: with the position reports (TODO 1146) the history value changes on every scroll, but the buttons are not redrawn.
  const historyIn = (state: ReturnType<typeof useStore.getState>): ViewerHistory =>
    threadId === null ? EMPTY_HISTORY : (state.viewerHistories[threadId] ?? EMPTY_HISTORY)
  const back = useStore((state) => threadId !== null && canStep(historyIn(state), state.selectedUri, 'back'))
  const forward = useStore((state) => threadId !== null && canStep(historyIn(state), state.selectedUri, 'forward'))
  // TODO 1442: anything to clear = more than one step or a remembered position.
  const clearable = useStore((state) => {
    const history = historyIn(state)
    return hasHistoryToClear(history, state.selectedUri === null ? null : (history.entries[history.index]?.uri ?? null))
  })
  return { back, forward, clearable }
}

/** Placed in App only once. Call it **after `useViewerMemory()`** (record after the restore on a thread switch). */
export function useViewerHistory(): void {
  const activeThreadId = useThreads((state) => state.activeThreadId)

  // The thread was switched: make the display after the memory restore (the `useViewerMemory` effect, which runs first) a step of that thread's
  // history. If the restore's `select` already pushed it, it is the same URI so nothing happens. This guards against a miss
  // when the display is the same file as the previous thread and no `select` occurred.
  useEffect(() => {
    if (activeThreadId === null) return
    recordCurrent(activeThreadId)
    void hydrateViewerHistory(activeThreadId)
  }, [activeThreadId])

  // When the history changes, write it to main throttled per conversation (TODO 772). Only conversations whose read-back has finished.
  useEffect(() => {
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.viewerHistories === previous.viewerHistories) return
      for (const [threadId, history] of Object.entries(state.viewerHistories)) {
        if (history === previous.viewerHistories[threadId] || !hydrated.has(threadId)) continue
        writer.schedule(threadId, () => historyOf(threadId))
      }
    })
    // Right before the window closes or reloads, send what is waiting for the throttle.
    const onHide = (): void => writer.flushAll()
    window.addEventListener('pagehide', onHide)
    return () => {
      unsubscribe()
      window.removeEventListener('pagehide', onHide)
    }
  }, [])

  // The file changed (the search term changed) -> to the history of the thread being shown. Closing (null) is not pushed.
  useEffect(
    () =>
      useStore.subscribe((state, previous) => {
        if (isNavigating()) return
        if (state.selectedUri === previous.selectedUri && state.highlightQuery === previous.highlightQuery) return
        const threadId = useThreads.getState().activeThreadId
        if (threadId !== null) recordCurrent(threadId)
      }),
    []
  )

  // Another window cleared a conversation (TODO 1442): fold this window's list for it so it cannot be written back over the clear.
  useEffect(() => window.aios.threads.onViewerHistoryCleared?.((threadId) => void foldClearedHistory(threadId)), [])

  // Keys (Ctrl+- / Ctrl+Shift+-, otherwise Alt+Left / Alt+Right) and the mouse's back / forward buttons (mac). Those pressed inside the viewer (OOPIF)
  // are sent back by the bridge and come from `runViewerShortcut` to the same `runViewerNav`.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const id = viewerNavShortcut(event, PLATFORM)
      if (id === null) return
      event.preventDefault()
      runViewerNav(id)
    }
    const onMouse = (event: MouseEvent): void => {
      const id = viewerNavMouseButton(event.button, PLATFORM)
      if (id === null) return
      // Stop the default action (moving through the document's history). It moves only on release.
      event.preventDefault()
      if (event.type === 'mouseup') runViewerNav(id)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onMouse)
    window.addEventListener('mouseup', onMouse)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onMouse)
      window.removeEventListener('mouseup', onMouse)
    }
  }, [])

  // Gestures the window received (a three-finger swipe on macOS, an app-command on Windows / Linux) arrive from main.
  useEffect(
    () =>
      window.aios.app.onMenuCommand((command) => {
        if (isViewerNavId(command)) runViewerNav(command)
      }),
    []
  )
}
