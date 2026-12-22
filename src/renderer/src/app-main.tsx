/**
 * The app itself (TODO 807: split out of `main.tsx`). Loaded by the boot entry only after main has registered every handler, so
 * nothing here (nor any store it imports) runs before the DB is open.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { applyTheme, initialTheme } from './themeStore.js'
import { applyLocale, initialLocale } from './localeStore.js'
import { installAsciiInputTracker } from './ascii-input.js'
import { installComposerDraftReport } from './composer-drafts.js'
import { installCarriedDrafts } from './carried-drafts.js'
import { useThreads } from './threadStore.js'
import { useStore } from './store.js'
import { installViewerDraftReport } from './viewer-drafts.js'
import { currentPaneSaver, installViewerDraftsClose } from './viewer-drafts-close.js'
import { reportDamagedSave } from './viewer-save-damaged.js'
import { installFilesDragForgetGuards } from './files-drag.js'
import { applyWindowLayout, installWindowLayoutReport } from './windowLayout.js'
import { DEFAULT_WINDOW_LAYOUT, parseWindowLayout, type WindowLayout } from '@shared/window-layout.js'

// Colors (7.4.1). styles.css switches to dark values with `:root[data-theme="dark"]`.
// TODO 807: loaded by the boot entry (`main.tsx` / `boot.ts`) after main answered, with main's resolved look written into the query.
// **Only the first frame** reads the query main attached (the same value as the window's backgroundColor);
// after that, themeStore rewrites it with the effective theme pushed from main.
applyTheme(initialTheme())
// Display language (7.4.4) is the same. The first frame reads main's query (`?aios-locale=`);
// after that, localeStore rewrites it with the value pushed from main.
applyLocale(initialLocale())
// ASCII input in the search field (TODO 463). Only tells main whether this window's search field has focus.
installAsciiInputTracker((focused) => window.aios.input.asciiForSearch(focused))
// TODO 677 (code-review fix): also reliably forget the memory of a native drag that started from the Files tree, using
// document-wide signals (dragend/drop/mouseup/pointerup/window focus), in case a drop target forgets to clear it.
installFilesDragForgetGuards()
// TODO 526: tell main the set of threads whose Composer has a draft (protects them from the auto-deletion of threads with no input and no answer).
installComposerDraftReport(useThreads, (ids) => window.aios.threads.reportComposerDrafts(ids))
// TODO 103 (code-review): tell main the count of the viewer's draft table (so unsaved drafts of files that were navigated away from
// are not discarded by the auto-update idle restart). Only the count.
installViewerDraftReport(useStore, (uris) => window.aios.viewer.reportStoredDrafts(uris))
// TODO 1333 / 1337 item 3: carry the Composer text and the viewer's unsaved drafts over a restart for an update: answer main's request to collect them,
// and put back what the previous run carried. Installed before the first render, so a viewer opening a file waits for the restore.
installCarriedDrafts(window.aios.update, {
  sources: () => ({
    drafts: useThreads.getState().drafts,
    attachments: useThreads.getState().attachments,
    viewerDrafts: useStore.getState().viewerDrafts
  }),
  apply: (merged) => {
    useThreads.setState({ drafts: merged.drafts })
  },
  applyViewer: (table) => {
    if (table !== useStore.getState().viewerDrafts) useStore.setState({ viewerDrafts: table })
  }
})
// TODO 606: answer main's request, made before closing a window or quitting, to "list the unsaved drafts / write them all out".
installViewerDraftsClose(window.aios.viewer, {
  table: () => useStore.getState().viewerDrafts,
  conflictUri: () => useStore.getState().draftConflict?.uri ?? null,
  forget: (uri, text) => {
    const state = useStore.getState()
    if (state.viewerDrafts[uri]?.text === text) state.forgetDraft(uri)
  },
  damaged: (uri) => useStore.getState().damagedDrafts.has(uri),
  markDamaged: (uri) => reportDamagedSave(uri, false),
  pane: currentPaneSaver,
  open: (uri) => window.aios.viewer.open(uri),
  write: (pluginId, uri, text, baseMtimeMs) => window.aios.viewer.write(pluginId, uri, text, baseMtimeMs),
  close: (pluginId, uri) => window.aios.viewer.close(pluginId, uri)
})

const host = document.getElementById('root')
if (host === null) throw new Error('#root not found')
const root = host

/**
 * TODO 1327: this window's layout (which panes it hides) is main's, per window: put it in place before the first frame so a restored
 * window does not flash both panes, then report each change back. A failure is the default (both shown).
 */
async function windowLayout(): Promise<WindowLayout> {
  try {
    return parseWindowLayout(await window.aios.app.windowLayout()) ?? DEFAULT_WINDOW_LAYOUT
  } catch {
    return DEFAULT_WINDOW_LAYOUT
  }
}

void windowLayout().then((layout) => {
  applyWindowLayout(layout)
  installWindowLayoutReport((next, viewerShown, viewerMaximized) =>
    window.aios.app.setWindowLayout(next, viewerShown, viewerMaximized)
  )
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>
  )
})
