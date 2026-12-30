/**
 * The web page of ViewerPane (TODO 400, ARCHITECTURE 5.2.1).
 *
 * **The page is not drawn in this DOM.** A `WebContentsView` held by main (sandbox, no preload, a dedicated
 * `persist:aios-web` session) is overlaid on this component's body rectangle (`.web-viewer-body`). What this holds is only
 * the heading (back / forward, host name and URL, reload, open in browser), the in-page search field, and the rectangle sync.
 * It does not go through a plugin (the review note of TODO 400: the component that shows the page is our own code, and there is nothing a Broker in between
 * could protect. Isolation is done by the view's settings).
 *
 * - **The URL is `selectedUri`.** History (TODO 369) and memory (item 63) ride in the same column as files. Navigation inside the page
 *   receives main's `navigated` and does `select(url, { replace })` (replacing does not add a step).
 * - **It also loads on memory restore** (TODO 812; the default of TODO 411, "do not load on restore", was removed). `viewerDeferred` (shows only the heading and "Load") is used only when `select` is passed `deferLoad`.
 * - **For stacking order, hide** (`web-cover.ts`): while overlay UI overlaps the page the view is hidden and a snapshot taken before hiding is placed.
 * - When the page has focus keys do not reach the renderer, so for Cmd+F and so on main sends them back with `before-input-event`.
 * - TODO 1367: an isolated local HTML page (`aios-local://<token>/<name>`, opened from the HTML viewer's heading). The address shows the
 *   file's path (main's `web.localFile`, never the token) with a "local file, isolated" mark; the star, the page info and "Open in
 *   Browser" are not shown (it is not a site). Reload reads the file again.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WebPageDialog, WebViewEvent } from '@shared/web-view.js'
import { webHostOf } from '@shared/web-view.js'
import { useStore } from '../store.js'
import { useT } from '../i18n/index.js'
import { useViewerAccentStyle } from '../viewer-accent.js'
import { ContextMenu, useContextMenuState } from './ContextMenu.js'
import { useHeaderFold } from '../viewer-header-fold.js'
import { Tooltip } from './Tooltip.js'
import { OpenExternalIcon } from '../icons/OpenExternalIcon.js'
import { WebReloadIcon } from '../icons/WebReloadIcon.js'
import { ComposerStopIcon } from '../icons/ComposerStopIcon.js'
import { JumpPrevIcon } from '../icons/JumpPrevIcon.js'
import { JumpNextIcon } from '../icons/JumpNextIcon.js'
import { CloseIcon } from '../icons/CloseIcon.js'
import { runViewerShortcut } from '../shortcut-actions.js'
import { openLinkHref } from '../markdown-link.js'
import { onKeybindingsChanged, webViewKeyLabel, webViewShortcuts } from '../shortcuts.js'
import { keyPlatformOf } from '../composer-keys.js'
import { collectCovers, coverTarget, leavesWebFullscreen, shouldHideWebView, watchCovers } from '../web-cover.js'
import { useMainPanel } from '../mainPanel.js'
import { useSettingsJump } from '../settingsJump.js'
import { useSchedule } from '../scheduleStore.js'
import { WEB_BLANK_URL, isLocalPathInput, isWebPageUrl, normalizeAddress, releasedFrontReason } from '@shared/web-tabs.js'
import { acceptViewerPosition } from '@shared/viewer-position.js'
import { recordViewerPosition, revertWebPage, viewerGenerationFor } from '../viewerHistory.js'
import { noteWebShown, takeWebRestore, webPositionOwner } from '../web-position.js'
import { useThreads } from '../threadStore.js'
import { activeTabTitle, initWebRows, isClosingShownWebTab, isFavoriteUrl, toggleFavorite, useWeb } from '../webStore.js'
import { StarIcon } from '../icons/StarIcon.js'
import { markUserLoad, takeUserLoad } from '../user-load.js'
import { useViewerLayout } from '../windowLayout.js'
import { UNTRUSTABLE_CERTIFICATE, isCertificateError, type WebCertificateStatus } from '@shared/web-certs.js'
import { EMPTY_WEB_MEDIA_STATE, type WebMediaState } from '@shared/web-media.js'
import { WebMediaBand, WebSiteInfoButton } from './WebSiteMedia.js'
import { isLocalHtmlUrl, localHtmlFileName } from '@shared/local-html.js'
import { displayPath } from '@shared/uri.js'

const PLATFORM = keyPlatformOf(typeof navigator === 'undefined' ? '' : navigator.platform)

interface FindState {
  readonly open: boolean
  readonly text: string
  readonly matches: number | null
  readonly active: number
}

const CLOSED_FIND: FindState = { open: false, text: '', matches: null, active: 0 }

/** What the blocked URL is, for the band (the host of a web URL, else the scheme such as `mailto:`). */
function externalTargetLabel(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.host : parsed.protocol
  } catch {
    return ''
  }
}

type Failure =
  | { readonly kind: 'failed'; readonly code: number; readonly url: string }
  | { readonly kind: 'gone' }

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function sameRect(a: Rect | null, b: Rect): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function WebViewerPane({
  uri,
  nav
}: {
  readonly uri: string
  /** The back / forward buttons (ViewerPane's are used as is). */
  readonly nav: React.ReactNode
}): React.JSX.Element {
  const t = useT()
  const accent = useViewerAccentStyle()
  // TODO 1514-1: heading buttons that do not fit beside the URL field go into the "…" menu.
  const { ref: headerRef, folded } = useHeaderFold()
  const { point: menuPoint, items: menuItems, openMenu, closeMenu } = useContextMenuState()
  const deferred = useStore((state) => state.viewerDeferred)
  const transient = useStore((state) => state.transient)
  /** A blank tab (TODO 522). No page is loaded, the view is hidden, and only the URL field is shown. */
  const blank = uri === WEB_BLANK_URL
  /** TODO 1367: an isolated local HTML page (not a site: no star, page info or "Open in Browser"). */
  const local = isLocalHtmlUrl(uri)
  /** TODO 1367: the `file:` URI behind the local page (main's answer; null until it arrives or if main does not know the token). */
  const [localFile, setLocalFile] = useState<string | null>(null)
  const homeUri = useStore((state) => state.appInfo?.homeUri ?? '')
  const favorite = useWeb((state) => isFavoriteUrl(state.favorites, uri))
  const activeTabId = useWeb((state) => state.tabs.activeId)
  /**
   * TODO 1388 review fix 1: the front tab was taken back from the AI ("Stop") and still shows the AI's page: nothing is loaded (main
   * refuses a load the person did not start) until the person presses "Load" or goes elsewhere from the URL field.
   */
  const releasedWhy = useWeb((state) => releasedFrontReason(state.tabs, uri))
  /**
   * TODO 1388 (owner decision 2026-12-11): the same wait for a page the AI asked to open while no window showed this conversation
   * (`releasedWhy === 'requested'`); only the line above "Load" says why.
   */
  const released = releasedWhy !== null
  const waiting = deferred || released
  const focusAddress = useWeb((state) => state.focusAddress)
  const addressInput = useRef<HTMLInputElement | null>(null)
  /** What was being typed in the URL field (null = not typing; show the current URL). */
  const [address, setAddress] = useState<string | null>(null)
  const [addressInvalid, setAddressInvalid] = useState(false)
  const body = useRef<HTMLDivElement | null>(null)
  const findInput = useRef<HTMLInputElement | null>(null)
  /** The URL the view is showing now (that it was told to load). If the same as `selectedUri`, it is not reloaded. */
  const viewUrl = useRef<string | null>(null)
  /** The id of the current tab at the time `viewUrl` was loaded. */
  const viewTab = useRef<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  /** TODO 1376 (review): an external open / download the page asked for without the person doing anything (refused; the band offers "Open"). */
  const [externalBlocked, setExternalBlocked] = useState<string | null>(null)
  /** TODO 1404: the page dialog (alert / confirm / beforeunload) the tab in front is waiting on. Main clears it. */
  const [pageDialog, setPageDialog] = useState<WebPageDialog | null>(null)
  /** TODO 547: if the failure is a certificate error, whether that host's certificate can be made an exception (whether main remembers the certificate it refused). */
  const [certificate, setCertificate] = useState<WebCertificateStatus>(UNTRUSTABLE_CERTIFICATE)
  /** TODO 1469: the band was made again because main had seen another certificate than the one the user pressed "trust" for. */
  const [certificateReplaced, setCertificateReplaced] = useState(false)
  const latestFailure = useRef(failure)
  latestFailure.current = failure
  const [snapshot, setSnapshot] = useState<string | null>(null)
  const [find, setFind] = useState<FindState>(CLOSED_FIND)
  /** TODO 1370: the microphone / camera state of the page the window shows (main's `media` notice). */
  const [media, setMedia] = useState<WebMediaState>(EMPTY_WEB_MEDIA_STATE)

  // Sync of the rectangle and show / hide. The latest state is fetched with refs (the watcher's listener is not recreated).
  const lastRect = useRef<Rect | null>(null)
  const visible = useRef(false)
  const blocked = useRef(true)
  blocked.current = waiting || transient !== null || blank
  /** TODO 1221: whether the Web content is full screen (main's `fullscreen` notice). The overlay decision is made for the whole window. */
  const fullscreen = useRef(false)

  const sync = useCallback(() => {
    const element = body.current
    if (element === null) return
    const box = element.getBoundingClientRect()
    const rect: Rect = { x: box.left, y: box.top, width: box.width, height: box.height }
    if (!sameRect(lastRect.current, rect)) {
      lastRect.current = rect
      void window.aios.web.setBounds(rect)
    }
    const covered = shouldHideWebView(
      coverTarget(
        { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
        { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight },
        fullscreen.current
      ),
      collectCovers(document)
    )
    const next = !blocked.current && !covered
    if (next === visible.current) return
    visible.current = next
    if (next) {
      void window.aios.web.setVisible(true, false)
      setSnapshot(null)
      return
    }
    // Only when hiding with an overlay, place the snapshot (to reduce flicker). Not needed when the pane is hidden or nothing is loaded yet.
    const wantSnapshot = !blocked.current && box.width > 0 && box.height > 0
    void window.aios.web.setVisible(false, wantSnapshot).then((image) => {
      if (!visible.current) setSnapshot(image)
    })
  }, [])

  /**
   * TODO 1549-1: leave the Web content's full screen because a screen outside the viewer came up (it would be hidden under the view).
   * The same exit as a cover: hide (main leaves full screen), then re-sync shows the page back in the pane's rectangle.
   */
  const leaveFullscreen = useCallback(() => {
    if (!fullscreen.current) return
    // Main's `fullscreen: null` comes later; a second reason in the meantime (the command, then the panel it opens) must not run again.
    // A new `fullscreen` notice after this one sets it again (the notices arrive in order).
    fullscreen.current = false
    visible.current = false
    void window.aios.web.setVisible(false, false)
    sync()
  }, [sync])

  // By the menu command, so that a screen that is already open (⌘, again) is seen too.
  useEffect(
    () =>
      window.aios.app.onMenuCommand((command) => {
        if (leavesWebFullscreen(command)) leaveFullscreen()
      }),
    [leaveFullscreen]
  )

  // A screen in ThreadPane's place that came up without a menu command: the AI's `openSettings`, a reminder's notification. Also
  // one that is already open and only moves to another item or job.
  const mainPanel = useMainPanel()
  const settingsJump = useSettingsJump((state) => state.seq)
  const scheduleEditing = useSchedule((state) => state.editing)
  useEffect(() => {
    if (mainPanel !== null) leaveFullscreen()
  }, [mainPanel, settingsJump, scheduleEditing, leaveFullscreen])

  // The table of keys to send back, and cleanup. Coming off (switched to a file, the shown tab was closed, etc.) hides the views and keeps
  // them alive (TODO 580; the X that closed them all went away in TODO 1326).
  // The table (keys that main should send back when the page has focus) is built with the current assignments and sent when the pane is shown and when the assignments change
  // (TODO 549) (TODO 589).
  useEffect(() => {
    const sendShortcuts = (): void => void window.aios.web.setShortcuts(webViewShortcuts(PLATFORM))
    sendShortcuts()
    const stopWatching = onKeybindingsChanged(sendShortcuts)
    return () => {
      stopWatching()
      viewUrl.current = null
      viewTab.current = null
      visible.current = false
      lastRect.current = null
      void window.aios.web.close()
    }
  }, [])

  // Rectangle watching: size changes, window size, overlay appearing / disappearing.
  useEffect(() => {
    const element = body.current
    if (element === null) return
    const observer = new ResizeObserver(() => sync())
    observer.observe(element)
    const stop = watchCovers(sync)
    sync()
    return () => {
      observer.disconnect()
      stop()
    }
  }, [sync])

  // When the state changes (not loading yet <-> loading, a temporary display coming / going), re-sync.
  useEffect(() => {
    sync()
  }, [waiting, transient, blank, sync])

  // TODO 1359: maximizing the viewer (and putting the layout back) moves the pane's left edge as well as its size. The ResizeObserver
  // sees the size; this effect runs after the commit that changed the layout, so the page's frame follows even if only the position moved.
  const viewerMaximized = useViewerLayout((state) => state.viewerMaximized)
  useEffect(() => {
    sync()
  }, [viewerMaximized, sync])

  // TODO 1367: ask main which file a local page shows (for the address). Only main knows token -> file.
  useEffect(() => {
    setLocalFile(null)
    if (!local) return
    let live = true
    void window.aios.web.localFile(uri).then(
      (file) => {
        if (live) setLocalFile(file)
      },
      () => undefined
    )
    return () => {
      live = false
    }
  }, [uri, local])

  // When the URL changes, discard the half-typed URL field (TODO 522). But keep it while typing (the field has focus) -
  // so a redirect during loading or navigation inside the page does not wipe what was typed (TODO 554, same as a browser).
  useEffect(() => {
    if (addressInput.current !== null && document.activeElement === addressInput.current) return
    setAddress(null)
    setAddressInvalid(false)
  }, [uri])

  /** Put focus in the URL field and select everything (even if the page has focus, first return to the renderer's document). */
  const focusAddressField = useCallback(() => {
    requestAnimationFrame(() => {
      window.focus()
      addressInput.current?.focus()
      addressInput.current?.select()
    })
  }, [])

  // Put focus in the URL field on a signal (`focusAddress`, a new blank tab / Cmd+L - TODO 522 / 554).
  const seenFocus = useRef(focusAddress)
  useEffect(() => {
    if (seenFocus.current === focusAddress) return
    seenFocus.current = focusAddress
    focusAddressField()
  }, [focusAddress, focusAddressField])

  // When a blank tab is shown, go to the URL field (TODO 554). If + is pressed in a pane that was showing a file, this component is
  // created after the signal, so the signal above alone did not put focus there.
  useEffect(() => {
    if (blank) focusAddressField()
  }, [blank, focusAddressField])

  // TODO 1329: main must know the conversation shown before this pane's first load (the Sidebar usually told it already).
  useEffect(() => initWebRows(), [])

  // Load when the URL changes (nothing if the view is already showing that URL). A blank tab is not loaded.
  // If the current tab changed, load even with the same URL (the same page opened in another tab: so that main's `willLoad` makes the destination of
  // the view's notices the new tab - code-review 2026-10-08). What was loaded while the tab id was not yet known
  // takes over the first id learned (no reload on restore at startup).
  useEffect(() => {
    if (waiting || blank) return
    if (viewUrl.current === uri && (viewTab.current === null || viewTab.current === activeTabId)) {
      viewTab.current = activeTabId
      return
    }
    // 598-4: the current tab changed, but the new current tab's URL differs from the URL being shown - either right after the current tab was closed
    // (main's `onTabsChanged` notice arrives before the `select` of `closeWebTab`) or in the middle of moving to another tab. If we loaded here,
    // the closed page's URL would be loaded in main's new current tab (the right neighbor), swapping the right neighbor out. Wait for the following `select`.
    // TODO 1326: closing the current tab leaves no current tab (`removeTab`) until `closeWebTab` shows its pick, so a null here
    // with the page still on screen is the same wait (loading would make main open a new tab with the closed page).
    // TODO 1329: a conversation switch leaves no current tab too, and this effect (a child's) runs before the restore selects the new
    // conversation's page: loading the previous page here would put it in the new conversation's row. When the new conversation's page
    // is the same URL, the restore loads it itself (`loadShownWebPage`).
    if (viewUrl.current === uri) {
      if (activeTabId === null) return
      const active = useWeb.getState().tabs.tabs.find((tab) => tab.id === activeTabId)
      if (active !== undefined && active.url !== uri) return
    }
    viewUrl.current = uri
    viewTab.current = activeTabId
    setFailure(null)
    setFind(CLOSED_FIND)
    setExternalBlocked(null)
    // The mark comes only from a human handler (address bar, link, History / Favorite); a restored or AI selection finds none.
    void window.aios.web.load(uri, takeUserLoad(uri))
  }, [uri, waiting, blank, activeTabId])

  // TODO 1427 item 10: the display position to return to (the viewer's back / forward, a conversation switch, a restart) goes to main, which
  // scrolls the page only once it shows this same URL and has loaded (owner decision 2026-12-18: another URL opens at its top). Once per
  // instruction, and after the load above (IPC keeps the order). Review R1: "sent" is kept outside this component (`web-position.ts`), so a
  // remount does not send the same instruction again over a page the person has read on.
  const viewerLine = useStore((state) => state.viewerLine)
  useEffect(() => {
    if (!isWebPageUrl(uri)) return
    const position = takeWebRestore(viewerLine, uri)
    if (position !== null) void window.aios.web.restorePosition(uri, position)
  }, [viewerLine, uri])

  // Review R3: which conversation shows this page, so a position read when it is left (and answered after a switch) goes to that conversation.
  const activeThreadId = useThreads((state) => state.activeThreadId)
  useEffect(() => {
    if (activeThreadId !== null && isWebPageUrl(uri)) noteWebShown(uri, activeThreadId)
  }, [uri, activeThreadId])

  /** Enter in the URL field: if it is a loadable URL, open it in the current tab (TODO 522). If the same URL, reload. */
  const submitAddress = useCallback(() => {
    if (address === null) return
    // A file path (`/Users/…`, `~/…`, TODO 771) is opened in the viewer. How it is resolved and the choke point are main's (`fs.resolveLink`).
    if (isLocalPathInput(address)) {
      setAddress(null)
      setAddressInvalid(false)
      addressInput.current?.blur()
      openLinkHref(address.trim(), null, {}, undefined, undefined, true)
      return
    }
    const url = normalizeAddress(address)
    if (url === null) {
      setAddressInvalid(true)
      return
    }
    setAddress(null)
    setAddressInvalid(false)
    addressInput.current?.blur()
    if (url === uri) {
      // Review fix 2-2: a tab taken back from the AI has no view to reload; Enter is the person's load of it.
      if (viewUrl.current === null || released) {
        viewUrl.current = uri
        viewTab.current = activeTabId
        markUserLoad(uri)
        void window.aios.web.load(uri, takeUserLoad(uri))
      } else void window.aios.web.reload()
      return
    }
    markUserLoad(url)
    useStore.getState().select(url)
  }, [address, uri, released, activeTabId])

  const openFind = useCallback(() => {
    setFind((state) => ({ ...state, open: true }))
    // Focus after showing the field (return focus to the renderer's document).
    requestAnimationFrame(() => {
      window.focus()
      findInput.current?.focus()
      findInput.current?.select()
    })
  }, [])

  // Notices from main.
  useEffect(
    () =>
      window.aios.web.onEvent((event: WebViewEvent) => {
        switch (event.kind) {
          case 'navigated': {
            // The shown tab is being closed: this is its own late navigation, not a page to show (TODO 1326 review Y3).
            if (isClosingShownWebTab()) return
            viewUrl.current = event.url
            setFailure(null)
            setExternalBlocked(null)
            const state = useStore.getState()
            if (state.selectedUri !== event.url) state.select(event.url, { replace: event.replace })
            return
          }
          case 'reverted':
            // TODO 1564: only while the address that was not loaded is still the one shown here (the person may have moved on meanwhile).
            if (isClosingShownWebTab() || viewUrl.current !== event.from || useStore.getState().selectedUri !== event.from) return
            // The same address in two tabs: `viewTab` is what was loaded, the tab row what main says is in front.
            for (const front of [viewTab.current, useWeb.getState().tabs.activeId]) {
              if (event.tabId !== null && front !== null && front !== event.tabId) return
            }
            viewUrl.current = event.url
            revertWebPage(event.from, event.url)
            return
          case 'loading':
            setLoading(event.loading)
            return
          case 'failed':
            setFailure({ kind: 'failed', code: event.code, url: event.url })
            return
          case 'gone':
            setFailure({ kind: 'gone' })
            return
          case 'found':
            setFind((state) => (state.open ? { ...state, matches: event.matches, active: event.active } : state))
            return
          case 'shortcut':
            if (event.id === 'webFind') openFind()
            else if (event.id === 'webReload') void window.aios.web.reload()
            else runViewerShortcut(event.id)
            return
          case 'fullscreen':
            // TODO 1221: entering / leaving full screen. The range of the overlay decision changes, so re-sync.
            fullscreen.current = event.mode !== null
            sync()
            return
          case 'external-blocked':
            setExternalBlocked(event.url)
            return
          case 'dialog':
            setPageDialog(event.dialog)
            return
          case 'media':
            // TODO 1370: the band (question / System Settings notice) and the mark of the page shown now.
            setMedia(event.state)
            return
          case 'position': {
            // TODO 1427 item 10: the page's scroll, kept per URL in the viewer history like a viewer's `scroll-position`.
            const position = acceptViewerPosition(event.position)
            if (position === null || !isWebPageUrl(event.url)) return
            const owner = webPositionOwner(event.url)
            recordViewerPosition(event.url, position, owner === null ? undefined : viewerGenerationFor(owner))
            return
          }
        }
      }),
    [openFind, sync]
  )

  const runFind = useCallback((text: string, forward: boolean, findNext: boolean) => {
    if (text === '') {
      void window.aios.web.stopFind()
      setFind((state) => ({ ...state, matches: null, active: 0 }))
      return
    }
    void window.aios.web.find({ text, forward, findNext })
  }, [])

  const closeFind = useCallback(() => {
    void window.aios.web.stopFind()
    setFind(CLOSED_FIND)
    void window.aios.web.focus()
  }, [])

  const loadNow = useCallback(() => {
    useStore.setState({ viewerDeferred: false })
    if (!released) return
    // The person's own load of a tab taken back from the AI (main lets only this one through and removes the mark).
    viewUrl.current = uri
    viewTab.current = activeTabId
    setFailure(null)
    markUserLoad(uri)
    void window.aios.web.load(uri, takeUserLoad(uri))
  }, [released, uri, activeTabId])

  const reload = useCallback(() => {
    setFailure(null)
    if (viewUrl.current === null || released) {
      // Not loaded yet (including right after a load failure, or a tab taken back from the AI) -> load the current URL.
      viewUrl.current = uri
      viewTab.current = activeTabId
      markUserLoad(uri)
      void window.aios.web.load(uri, takeUserLoad(uri))
    } else void window.aios.web.reload()
  }, [uri, released, activeTabId])

  // TODO 547: if it failed with a certificate error, ask main whether it can be made an exception (to decide whether to show the band's button).
  useEffect(() => {
    setCertificate(UNTRUSTABLE_CERTIFICATE)
    setCertificateReplaced(false)
    if (failure?.kind !== 'failed' || !isCertificateError(failure.code)) return
    let live = true
    void window.aios.web.certificateStatus(failure.url).then(
      (status) => {
        if (live) setCertificate(status)
      },
      () => undefined
    )
    return () => {
      live = false
    }
  }, [failure])

  /**
   * "Trust this host's certificate": main remembers the certificate this band is about, and the page reloads. If main has refused another one
   * since, it trusts nothing and the band is made again from the new one (TODO 1469).
   */
  const trustCertificate = useCallback(() => {
    if (failure?.kind !== 'failed') return
    if (certificate.fingerprint === null) return
    const url = failure.url
    void window.aios.web.trustCertificate(url, certificate.fingerprint).then(async (trusted) => {
      if (!trusted) {
        const next = await window.aios.web.certificateStatus(url).catch(() => UNTRUSTABLE_CERTIFICATE)
        // Another failure (or none) is shown by now: its own effect decides.
        if (latestFailure.current !== failure) return
        setCertificate(next)
        setCertificateReplaced(next.trustable)
        return
      }
      setFailure(null)
      viewUrl.current = url
      void window.aios.web.load(url)
    })
  }, [failure, certificate])

  const host = blank || local ? '' : (webHostOf(uri) ?? uri)
  const shownAddress = blank ? '' : local ? (localFile === null ? localHtmlFileName(uri) : displayPath(localFile, homeUri)) : uri
  const findLabel = `${t('web.find.placeholder')} (${webViewKeyLabel('webFind', PLATFORM)})`
  const starLabel = t(favorite ? 'web.favorites.remove' : 'web.favorites.add')
  // TODO 1514-1: the menu of the folded buttons, in the heading's order (the same conditions as the buttons).
  const openMoreMenu = (point: { readonly x: number; readonly y: number }): void => {
    const rows = [
      ...(blank || local
        ? []
        : [{ fold: 'star', key: 'star', label: starLabel, onSelect: () => toggleFavorite(uri, activeTabTitle(useWeb.getState(), uri)) }]),
      ...(blank
        ? []
        : loading
          ? [{ fold: 'reload', key: 'stop', label: t('web.stop'), onSelect: () => void window.aios.web.stop() }]
          : [{ fold: 'reload', key: 'reload', label: t('web.reload'), onSelect: waiting ? loadNow : reload }]),
      ...(blank || local
        ? []
        : [{ fold: 'external', key: 'external', label: t('web.openInBrowser'), onSelect: () => void window.aios.app.openExternal(uri) }])
    ]
    openMenu(
      { preventDefault: () => {}, stopPropagation: () => {}, clientX: point.x, clientY: point.y },
      rows.filter((row) => folded.includes(row.fold))
    )
  }

  return (
    <div className="viewer-pane web-viewer-pane">
      <div ref={headerRef} className="viewer-header" style={accent}>
        {nav}
        {/* TODO 1370: the page info (microphone / camera of this site), left of the address as in Chrome. */}
        {blank || deferred || local ? null : <WebSiteInfoButton granted={media.granted} onReload={reload} />}
        <span className="viewer-path web-viewer-address" title={blank ? undefined : local ? shownAddress : uri}>
          {host === '' ? null : <span className="web-viewer-host">{host}</span>}
          {local ? (
            // TODO 1367: the mark of an isolated local page (in place of the host name).
            <Tooltip content={t('web.local.hint')}>
              <span className="web-viewer-host web-viewer-local-badge">{t('web.local.badge')}</span>
            </Tooltip>
          ) : null}
          {/* TODO 522 / 554 / 691: the URL field. Type and press Enter to open in the current tab (main re-validates); Esc restores.
              In 691 words that are not URLs now go to a Google search, so the Latin-input marker of 556 was removed
              (it got in the way of searching in Japanese). */}
          <input
            ref={addressInput}
            type="text"
            className={`web-viewer-url web-address-input${addressInvalid ? ' invalid' : ''}`}
            value={address ?? shownAddress}
            placeholder={t('web.address.placeholder')}
            aria-label={t('web.address.label')}
            aria-invalid={addressInvalid}
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setAddress(event.target.value)
              setAddressInvalid(false)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                submitAddress()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setAddress(null)
                setAddressInvalid(false)
                event.currentTarget.blur()
              }
            }}
          />
        </span>
        {blank || local ? null : (
          // TODO 522: the Favorite star (to the right of the URL field, as in Chrome).
          <Tooltip content={starLabel}>
            <button
              type="button"
              className={`icon-button web-viewer-star${favorite ? ' active' : ''}`}
              aria-label={starLabel}
              aria-pressed={favorite}
              data-fold="2"
              data-fold-key="star"
              onClick={() => toggleFavorite(uri, activeTabTitle(useWeb.getState(), uri))}
            >
              <StarIcon filled={favorite} />
            </button>
          </Tooltip>
        )}
        {blank ? null : loading ? (
          <Tooltip content={t('web.stop')}>
            <button
              type="button"
              className="icon-button web-viewer-stop"
              data-fold="3"
              data-fold-key="reload"
              onClick={() => void window.aios.web.stop()}
              aria-label={t('web.stop')}
            >
              <ComposerStopIcon />
            </button>
          </Tooltip>
        ) : (
          <Tooltip content={`${t('web.reload')} (${webViewKeyLabel('webReload', PLATFORM)})`}>
            <button
              type="button"
              className="icon-button web-viewer-reload"
              data-fold="3"
              data-fold-key="reload"
              onClick={waiting ? loadNow : reload}
              aria-label={t('web.reload')}
            >
              <WebReloadIcon />
            </button>
          </Tooltip>
        )}
        {blank || local ? null : (
          <Tooltip content={t('web.openInBrowser')}>
            <button
              type="button"
              className="icon-button web-viewer-external"
              data-fold="1"
              data-fold-key="external"
              onClick={() => void window.aios.app.openExternal(uri)}
              aria-label={t('web.openInBrowser')}
            >
              <OpenExternalIcon />
            </button>
          </Tooltip>
        )}
        {folded.length === 0 ? null : (
          <Tooltip content={t('viewer.moreActions')}>
            <button
              type="button"
              className="icon-button viewer-more"
              aria-label={t('viewer.moreActions')}
              aria-haspopup="menu"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                openMoreMenu({ x: rect.left, y: rect.bottom })
              }}
            >
              ⋯
            </button>
          </Tooltip>
        )}
      </div>
      <ContextMenu point={menuPoint} items={menuItems} onClose={closeMenu} />
      {/* TODO 1370: the band under the address bar. A blank tab or a page not loaded yet has no question to show. */}
      {blank || deferred ? null : <WebMediaBand state={media} />}
      {find.open ? (
        <div className="web-find-bar" role="search">
          <input
            ref={findInput}
            type="search"
            className="web-find-input"
            value={find.text}
            placeholder={findLabel}
            aria-label={findLabel}
            onChange={(event) => {
              const text = event.target.value
              setFind((state) => ({ ...state, text }))
              runFind(text, true, true)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                runFind(find.text, !event.shiftKey, false)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                closeFind()
              }
            }}
          />
          <span className="web-find-count">
            {find.matches === null ? '' : find.matches === 0 ? t('web.find.none') : `${find.active}/${find.matches}`}
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={() => runFind(find.text, false, false)}
            aria-label={t('web.find.prev')}
          >
            <JumpPrevIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => runFind(find.text, true, false)}
            aria-label={t('web.find.next')}
          >
            <JumpNextIcon />
          </button>
          <button type="button" className="icon-button" onClick={closeFind} aria-label={t('web.find.close')}>
            <CloseIcon />
          </button>
        </div>
      ) : null}
      {failure !== null ? (
        <div className="viewer-banner error web-viewer-failed" role="alert">
          <span>
            {failure.kind === 'gone'
              ? t('web.gone')
              : certificate.trustable
                ? t(certificateReplaced ? 'web.cert.replaced' : certificate.changed ? 'web.cert.changed' : 'web.cert.failed', {
                    host: webHostOf(failure.url) ?? failure.url,
                    code: failure.code
                  })
                : t('web.failed', { code: failure.code })}
          </span>
          {/* TODO 547: certificate exception (no new dialog; a button inside the band). */}
          {failure.kind === 'failed' && certificate.trustable ? (
            <button type="button" className="web-cert-trust" onClick={trustCertificate}>
              {t('web.cert.trust')}
            </button>
          ) : null}
          {failure.kind === 'failed' && !local ? (
            <button
              type="button"
              className="web-failed-external"
              onClick={() => void window.aios.app.openExternal(failure.url)}
            >
              {t('web.openInBrowser')}
            </button>
          ) : null}
          <button type="button" onClick={reload}>
            {t('web.reload')}
          </button>
        </div>
      ) : null}
      {pageDialog !== null ? (
        <div className="viewer-banner web-viewer-page-dialog" role="alertdialog" data-testid="web-page-dialog">
          <span>
            {pageDialog.type === 'beforeunload'
              ? t('web.dialog.beforeunload', { host: pageDialog.host ?? '' })
              : t('web.dialog.says', { host: pageDialog.host ?? '', message: pageDialog.message })}
          </span>
          {pageDialog.type === 'alert' ? (
            <button type="button" className="web-dialog-accept" onClick={() => void window.aios.web.answerDialog(pageDialog.id, true)}>
              {t('common.close')}
            </button>
          ) : (
            <>
              <button type="button" className="web-dialog-accept" onClick={() => void window.aios.web.answerDialog(pageDialog.id, true)}>
                {pageDialog.type === 'confirm' ? t('web.dialog.ok') : t('web.dialog.leave')}
              </button>
              <button type="button" onClick={() => void window.aios.web.answerDialog(pageDialog.id, false)}>
                {pageDialog.type === 'confirm' ? t('common.cancel') : t('web.dialog.stay')}
              </button>
            </>
          )}
        </div>
      ) : null}
      {externalBlocked !== null ? (
        <div className="viewer-banner web-viewer-external-blocked" role="alert">
          <span>{t('web.externalBlocked', { target: externalTargetLabel(externalBlocked) })}</span>
          <button
            type="button"
            className="web-external-open"
            onClick={() => {
              void window.aios.app.openExternal(externalBlocked)
              setExternalBlocked(null)
            }}
          >
            {t('web.externalBlocked.open')}
          </button>
          <button type="button" onClick={() => setExternalBlocked(null)}>
            {t('common.close')}
          </button>
        </div>
      ) : null}
      <div className="viewer-body web-viewer-body" ref={body} data-testid="web-viewer-body">
        {blank ? (
          <div className="web-viewer-deferred web-viewer-blank">
            <span>{t('web.blank')}</span>
          </div>
        ) : waiting ? (
          <div className="web-viewer-deferred">
            <span>{t(releasedWhy === 'requested' ? 'web.requested' : releasedWhy === 'unverified' ? 'web.unverified' : released ? 'web.released' : 'web.deferred')}</span>
            <button type="button" onClick={loadNow}>
              {t('web.load')}
            </button>
          </div>
        ) : snapshot !== null ? (
          <img className="web-viewer-snapshot" src={snapshot} alt="" aria-hidden="true" />
        ) : null}
      </div>
    </div>
  )
}
