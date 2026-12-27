/**
 * What is playing or being recorded right now (TODO 1416, ARCHITECTURE 8.5): the idle restart for an update must not cut a video, music or a call.
 * `powerMonitor.getSystemIdleTime()` cannot tell (nobody touches the machine while watching). **Does not import electron**: `index.ts` feeds every
 * `webContents` through `web-contents-created` (the windows, so the viewer iframes too, and the Web view's tabs) and says which are in front.
 *
 * - **Audible** (`isCurrentlyAudible`, not muted by the app): holds wherever it is, also in a tab behind. A quiet passage or the gap between two tracks
 *   still counts for `AUDIBLE_GRACE_MS`, counted from when the sound stopped (`audio-state-changed`, about 2 seconds after the last sound; spike 52), not from
 *   the last time somebody asked: the update service asks once a minute, so a grace counted from its last look would always be over at the next one.
 * - **Silent playback**: holds only in the page in front (owner decision 2026-12-27; an advertisement or a looping video in a tab behind must not hold
 *   updates forever). Counted from `media-started-playing` / `media-paused`. Measured with Electron 44 (`spikes/52-media-playing-events`): Chromium sends
 *   exactly one `media-paused` for each player that started - paused, ended, element or iframe removed, navigated away, reloaded, renderer crashed, tab
 *   closed. After a cross-site navigation the pauses of the old page come **after** `did-navigate`, so the count is never reset there: resetting would
 *   subtract them from the new page and lose a video that plays.
 * - **Microphone / camera**: a page that was allowed to use them and is still the same document (`WebMediaGate.granted`). Electron does not report the
 *   capture itself, so a page left open after a call holds until it navigates or closes.
 */

/** How long after its sound stopped a page still counts as audible. */
export const AUDIBLE_GRACE_MS = 60_000

/** The part of electron's `WebContents` used here. */
export interface MediaContents {
  readonly id: number
  isDestroyed(): boolean
  isCurrentlyAudible(): boolean
  isAudioMuted(): boolean
  on(event: 'media-started-playing' | 'media-paused', listener: () => void): unknown
  on(event: 'audio-state-changed', listener: (event: { readonly audible: boolean }) => void): unknown
  once(event: 'destroyed', listener: () => void): unknown
}

/** What the caller knows about a `webContents` by its id. */
export interface MediaFacts {
  /** Whether the person can see the page now (`isPageInFront`). */
  readonly inFront: (contentsId: number) => boolean
  /** Whether the page's current document was allowed to use the microphone or the camera. */
  readonly capturing: (contentsId: number) => boolean
}

/** Counts of pages (numbers only, they go to the log). */
export interface MediaCounts {
  readonly capturing: number
  readonly audible: number
  readonly silentInFront: number
}

export const NO_MEDIA: MediaCounts = { capturing: 0, audible: 0, silentInFront: 0 }

/** What the counts mean for the idle restart. A call comes first (it names what to close). */
export function mediaBlocker(counts: MediaCounts): 'call' | 'media' | null {
  if (counts.capturing > 0) return 'call'
  return counts.audible > 0 || counts.silentInFront > 0 ? 'media' : null
}

interface Tracked {
  readonly contents: MediaContents
  playing: number
  /** When it was last heard: the moment the sound stopped, or a look at it while it sounded. */
  heardAt: number | null
}

export class MediaActivity {
  private readonly tracked = new Map<number, Tracked>()

  constructor(private readonly now: () => number = Date.now) {}

  /** Follow one `webContents` from its creation to its end. */
  track(contents: MediaContents): void {
    const id = contents.id
    const entry: Tracked = { contents, playing: 0, heardAt: null }
    this.tracked.set(id, entry)
    contents.on('media-started-playing', () => {
      entry.playing += 1
    })
    contents.on('media-paused', () => {
      entry.playing = Math.max(0, entry.playing - 1)
    })
    contents.on('audio-state-changed', () => {
      // Both ends count: a sound that begins and ends between two looks is heard too.
      entry.heardAt = this.now()
    })
    contents.once('destroyed', () => {
      if (this.tracked.get(id) === entry) this.tracked.delete(id)
    })
  }

  counts(facts: MediaFacts): MediaCounts {
    const now = this.now()
    let capturing = 0
    let audible = 0
    let silentInFront = 0
    for (const [id, entry] of this.tracked) {
      if (entry.contents.isDestroyed()) {
        this.tracked.delete(id)
        continue
      }
      if (facts.capturing(id)) capturing += 1
      if (this.isAudible(entry, now)) audible += 1
      else if (entry.playing > 0 && facts.inFront(id)) silentInFront += 1
    }
    return { capturing, audible, silentInFront }
  }

  private isAudible(entry: Tracked, now: number): boolean {
    // The app mutes the Web views of a window whose viewer is off the screen (TODO 1327): nobody hears those, and Chromium still calls them audible.
    if (entry.contents.isAudioMuted()) {
      entry.heardAt = null
      return false
    }
    if (entry.contents.isCurrentlyAudible()) entry.heardAt = now
    return entry.heardAt !== null && now - entry.heardAt < AUDIBLE_GRACE_MS
  }
}

/** The part of electron's `BrowserWindow` used here. */
export interface FrontWindow {
  readonly webContents: { readonly id: number }
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
}

export interface FrontPageSources {
  readonly windows: () => readonly FrontWindow[]
  /** The window that shows this Web view page now (its current tab, not covered), or null. */
  readonly webPageWindow: (contentsId: number) => FrontWindow | null
  /** Whether the viewer of the window with this renderer is on the screen. */
  readonly viewerShown: (viewId: number) => boolean
}

/**
 * Whether the person can see what this `webContents` plays: the current tab of a window that is on the screen, or a window's own renderer (its viewer
 * iframe, one file at a time) while the viewer is shown.
 */
export function isPageInFront(contentsId: number, sources: FrontPageSources): boolean {
  const own = sources.windows().find((window) => !window.isDestroyed() && window.webContents.id === contentsId)
  if (own !== undefined) return isOnScreen(own) && sources.viewerShown(contentsId)
  const window = sources.webPageWindow(contentsId)
  return window !== null && isOnScreen(window)
}

function isOnScreen(window: FrontWindow): boolean {
  return !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}
