/**
 * `aios.html` — local `.html` / `.htm` files (TODO 401, ARCHITECTURE.md 7.4.10).
 *
 * The same Source / Preview switch as `aios.markdown` (it opens in Preview). The switch buttons are drawn by the host's heading (TODO 969, 7.4.12).
 *
 * - **Preview**: a further `<iframe sandbox="">` is placed inside this iframe and drawn with `srcdoc`. The contents have passed through `buildPreviewDocument`
 *   in `preview.ts` (DOMPurify + a CSP at the top); scripts do not run, and not a single external or other file
 *   (including images and CSS in the same folder) is loaded. The nested document is a separate origin, so the selection report
 *   (item 97), search-term highlighting (TODO 56) and link interception do not work in Preview.
 *   In-document search (Cmd+F, TODO 1354) works by redrawing the frame with the matches marked (`preview-find.ts`). When the nested frame has focus
 *   its keys reach no script, so main catches Cmd+F there and the host forwards it as `find` (`bridge.onFind`).
 * - **Source**: the same CodeMirror as `aios.text` (`@pluginshared/editor.js`). Editing, saving, drafts (TODO 312),
 *   `highlightQuery`, jumping to a line (item 273) and drop `insert-text` (TODO 366 / 407) behave the same as `aios.text`.
 *
 * The body changed in Source is redrawn when switching to Preview (so you see it as a draft).
 *
 * TODO 1367: a page drawn by its scripts (a Plotly export) is blank in Preview, so the viewer offers the host's "Open in Web view"
 * (`reportOpensInWebView`): the host opens the file it is displaying in the Web view's isolated local session. Preview itself is unchanged.
 */
import '@pluginshared/viewer.css'
import './html.css'
import { connect } from '@pluginshared/bridge.js'
import { isViewerDisplayMode } from '@shared/viewer-view-mode.js'
import { createEditor, type Editor } from '@pluginshared/editor.js'
import { DOM_HIT_CLASS } from '@pluginshared/dom-highlight.js'
import { createDomFind, isFindKey } from '@pluginshared/dom-find.js'
import { vt } from '@pluginshared/i18n.js'
import { planResource, receivedOf, refreshEditor, type ReceivedResource } from '@pluginshared/resource-update.js'
import type { Theme } from '@shared/theme.js'
import { INITIAL_MODE, VIEW_MODES, acceptsInsert, revealNeedsRender, type HtmlMode } from './mode.js'
import { hasExternalReferences } from './external.js'
import { FALLBACK_FIND_COLORS, PREVIEW_SANDBOX, buildPreviewDocument, type FindColors } from './preview.js'
import { createPreviewFindEngine, type PreviewFindEngine } from './preview-find.js'

const bridge = connect('aios.html')
const root = document.getElementById('root')
let mode: HtmlMode = INITIAL_MODE
/** The current body (including the draft from Source). */
let source = ''
/** Whether it can be saved (the host's `editable`). Read-only when only the head of a large file was loaded. */
let editable = false
let truncated = false
let uri = ''
let label = 'index.html'
let theme: Theme = 'light'
let highlightQuery: string | null = null
let editor: Editor | null = null
/** The `resource` received last (items 309-2 / 303). So that a resend of the same file does not redraw. */
let received: ReceivedResource | null = null
let banner: HTMLDivElement | null = null
/** The URI of the file whose external-reference banner was closed (TODO 1074). Only while that file stays shown (TODO 1549-3). */
let dismissedUri: string | null = null

/**
 * The colors of the Preview marks, read from viewer.css (the yellow of `.cm-searchHit` and `--search-hit-current-bg`) so this plugin writes
 * no color itself (7.4.1). The nested document cannot see viewer.css, so the values are copied into its style (`findStyle`).
 */
function findColors(): FindColors {
  const probe = document.createElement('mark')
  probe.className = DOM_HIT_CLASS
  probe.style.position = 'absolute'
  probe.style.visibility = 'hidden'
  document.body.append(probe)
  const style = getComputedStyle(probe)
  const colors: FindColors = {
    hitBackground: style.backgroundColor || FALLBACK_FIND_COLORS.hitBackground,
    hitColor: style.color || FALLBACK_FIND_COLORS.hitColor,
    currentBackground:
      getComputedStyle(document.documentElement).getPropertyValue('--search-hit-current-bg').trim() ||
      FALLBACK_FIND_COLORS.currentBackground
  }
  probe.remove()
  return colors
}

/** In-document search of Preview (TODO 1354). Only while in Preview; Source has CodeMirror's search. */
const previewFrame = (): HTMLIFrameElement | null => root?.querySelector<HTMLIFrameElement>('iframe.html-preview') ?? null
// The target is the stable `#root` (the engine swaps the frame element inside it on every redraw, `preview-find.ts`).
/** The engine of the open box (so `render()` can draw the marked document in one go, review Y 4). */
let previewEngine: PreviewFindEngine | null = null
const find = createDomFind({
  host: root ?? document.body,
  target: () => (hasPreview() ? root : null),
  engine: () =>
    (previewEngine = createPreviewFindEngine({ frame: previewFrame, docKey: () => uri, source: () => source, colors: findColors }))
})
/** Preview is drawn (not Source, not a message such as "cannot open" / binary / not text: review Y 2). */
function hasPreview(): boolean {
  return mode === 'preview' && previewFrame() !== null
}
document.addEventListener('keydown', (event) => {
  if (!hasPreview() || !isFindKey(event)) return
  if (find.handleKey(event)) event.preventDefault()
})
/** Cmd+F pressed while the nested Preview frame had focus (main catches it there; TODO 1354). */
bridge.onFind(() => {
  if (hasPreview()) find.open()
})

function relabel(): void {
  if (banner !== null) banner.textContent = vt('htmlTruncated')
}

function readOnly(): boolean {
  return truncated || !editable
}

function message(text: string): void {
  find.close()
  editor?.destroy()
  editor = null
  banner = null
  // When it cannot be opened or is not text, the heading shows no switch (TODO 969) and no "Open in Web view" (TODO 1367).
  bridge.reportViewModes(uri, [], mode)
  if (uri !== '') bridge.reportOpensInWebView(uri, false)
  if (root === null) return
  root.textContent = ''
  const div = document.createElement('div')
  div.className = 'message'
  div.textContent = text
  root.append(div)
}

/** The banner shown when there are external scripts / stylesheets (TODO 1074). "Open in browser" goes through the host (`open-default-app`). */
function externalBanner(): HTMLDivElement {
  const bar = document.createElement('div')
  bar.className = 'ext-banner'
  const text = document.createElement('span')
  text.className = 'ext-banner-text'
  text.textContent = vt('htmlExternalScripts')
  const open = document.createElement('button')
  open.type = 'button'
  open.textContent = vt('htmlOpenInBrowser')
  open.addEventListener('click', () => bridge.openDefaultApp(uri))
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = vt('htmlDismiss')
  close.addEventListener('click', () => {
    dismissedUri = uri
    bar.remove()
  })
  bar.append(text, open, close)
  return bar
}

function render(): void {
  if (root === null) return
  editor?.destroy()
  editor = null
  root.textContent = ''
  banner = null
  // Redrawing drops the selection (switching the view, or another file).
  if (uri !== '') bridge.reportSelection(uri, null)
  // Preview does not accept drop insertion, so tell the host to make drop fall back to "open" (TODO 587, same as aios.markdown).
  if (uri !== '') bridge.reportAcceptsEdits(uri, mode === 'source')

  // The host's heading draws the Preview / Source switch (TODO 969, 7.4.12). Here we only report the current view.
  bridge.reportViewModes(uri, VIEW_MODES, mode)
  // TODO 1367: next to it the host draws "Open in Web view" (the scripts run there, isolated). Only an offer: the host opens its own file.
  if (uri !== '') bridge.reportOpensInWebView(uri, true)

  if (truncated) {
    banner = document.createElement('div')
    banner.className = 'banner'
    banner.textContent = vt('htmlTruncated')
    root.append(banner)
  }

  if (mode === 'preview') {
    if (uri !== '' && dismissedUri !== uri && hasExternalReferences(source)) root.append(externalBanner())
    const frame = document.createElement('iframe')
    frame.className = 'html-preview'
    // Set sandbox before srcdoc (so loading does not start before it is set).
    frame.setAttribute('sandbox', PREVIEW_SANDBOX)
    frame.setAttribute('referrerpolicy', 'no-referrer')
    frame.title = label
    // With the box open the frame gets the marked document right away (one load; `find.refresh()` adopts it).
    frame.srcdoc = (find.isOpen() ? previewEngine?.documentForRedraw() : null) ?? buildPreviewDocument(source)
    root.append(frame)
    // Redrawn with the box open (another revision, the draft from Source): mark the new frame with the same query.
    find.refresh()
    return
  }
  find.close()

  const host = document.createElement('div')
  host.className = 'editor'
  root.append(host)
  editor = createEditor(host, {
    value: source,
    filename: label,
    readOnly: readOnly(),
    theme,
    onChange: (next) => {
      source = next
      bridge.reportDraft(uri, next)
    },
    onSelection: (selection) => bridge.reportSelection(uri, selection),
    // TODO 1424: the top line of the screen, remembered by the host for the viewer's Back / Forward (same as `aios.text`).
    onTopLine: (line) => bridge.reportScrollPosition(uri, { kind: 'line', value: line })
  })
  editor.setHighlight(highlightQuery)
}

bridge.onResource((event) => {
  // Switched to another file. Do not leave the previous file's selection (item 97).
  if (event.uri !== uri && uri !== '') bridge.reportSelection(uri, null)
  const prev = received
  const next = receivedOf(event)
  received = next
  // TODO 1549-3: this iframe lives on from one HTML file to the next; after another file was shown the band comes back.
  if (event.uri !== uri) dismissedUri = null
  uri = event.uri
  if (event.resource.kind === 'error') {
    message(
      event.resource.message === 'binary'
        ? vt('binary')
        : vt('cannotOpen', { reason: event.resource.message })
    )
    return
  }
  if (event.resource.kind !== 'text') {
    message(vt('notText'))
    return
  }
  editable = event.editable
  truncated = event.resource.truncated
  label = event.label
  theme = event.theme
  highlightQuery = event.highlightQuery
  // If it is a resend of the same version of the same file (theme, language, search term, `ready`), do not redraw. The draft, cursor,
  // line marks and the Preview scroll stay (items 303 / 309-2).
  if (prev !== null && planResource(prev, next, source) === 'keep') {
    if (editor !== null) refreshEditor(editor, prev, next, { readOnly: readOnly(), theme })
    relabel()
    return
  }
  // If the host remembered a draft (TODO 312), show it.
  source = event.draft ?? event.resource.text
  render()
})

/**
 * TODO 1424: the position previously viewed in this file, returned by the viewer's Back / Forward (one-shot, after `resource`). Only Source has a
 * position the viewer can set: the Preview frame is a sandboxed document with no scripts and another origin, so its scroll amount can be
 * neither read nor set from here (see `PREVIEW_SANDBOX`). A line position while Preview is drawn switches to Source (TODO 1451); an offset is ignored.
 */
bridge.onRestorePosition((event) => {
  if (event.uri !== uri || root === null || event.position.kind !== 'line') return
  // TODO 1451: a line position means the file was left in Source. The iframe is rebuilt after another kind of viewer was in between and starts in
  // Preview, so draw Source first (the heading's switch follows through `view-modes`).
  if (mode !== 'source') {
    mode = 'source'
    render()
  }
  editor?.restoreTopLine(event.position.value)
})

/** Jump to a line (item 273). In Preview, switch to Source first, then jump (same as `aios.markdown`). */
bridge.onReveal((event) => {
  if (root === null || event.uri !== uri) return
  if (revealNeedsRender(mode, editor !== null)) {
    mode = 'source'
    render()
  }
  editor?.revealLine(event.line, event.column)
})

/** The same search hit was pressed again (TODO 446). In Source, reapply the current search term and center the first match. Preview does not flash. */
bridge.onRecenter(() => {
  editor?.setHighlight(highlightQuery)
})

/** The heading's "view switch" (TODO 969). Redraw with the chosen view (the redraw resends `view-modes`). */
bridge.onSetViewMode((next) => {
  if (root === null || !isViewerDisplayMode(next) || next === mode) return
  mode = next
  render()
  // TODO 1451: Preview cannot report a scroll amount, so the switch itself is what the host remembers for Back: a line means Source, an offset Preview.
  if (uri !== '') bridge.reportScrollPosition(uri, next === 'source' ? { kind: 'line', value: 1 } : { kind: 'offset', value: 0 })
})

/** The raw full path of a dropped file (TODO 366 / 407). Insert at the caret only when Source is editable. */
bridge.onInsertText((event) => {
  if (event.uri !== uri || !acceptsInsert(mode, !readOnly())) return
  editor?.insertText(event.text)
})
