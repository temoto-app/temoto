/**
 * The one judgment of whether an idle restart for an update may happen now (TODO 1416, ARCHITECTURE 8.5). Independent of electron; `index.ts` creates one
 * and hands it to the update service. The service asks it every tick, and its `idleRestartHeld` (this, the idle time and the keychain) again after the drafts
 * were carried and at `before-quit` (`QuitConfirm.idleRestartStillOk`), so the three never disagree. **Only the idle restart asks it**: "Restart to Update" and the swap at quit (`applyAtQuit`) do not.
 *
 * `null` means nothing holds the restart. Only a missing manager (still starting) is a reason of its own: written as `sessions?.restartBlocker(...) ?? 'session'`
 * that null became 'session' as well, and the idle restart never happened (from 2026-10-10 to 2026-12-27).
 *
 * `SessionManager.activityBlocker` is not touched: Cmd+Q, the CLI's own update and "repeat while idle" jobs do not wait for a video or an export.
 */
import { isPageInFront, mediaBlocker, NO_MEDIA, type FrontWindow, type MediaActivity, type MediaCounts } from './media-activity.js'

export interface RestartBlockerOptions {
  readonly ignoreBackgroundShells: boolean
}

/** The part of `SessionManager` used here. */
export interface RestartBlockerSource {
  restartBlocker(now: number, options: RestartBlockerOptions): string | null
  restartBlockerDetail(now: number, options: RestartBlockerOptions): object
}

export interface IdleRestartSources {
  readonly sessions: () => RestartBlockerSource | null
  readonly media: () => MediaCounts
  /** Export, import, backup or restore, or saving a conversation or an HTML file as a PDF. */
  readonly exporting: () => boolean
  /** The agent CLI is being updated, or an extension / a CLI plugin is being installed or removed. */
  readonly installing: () => boolean
  /** A scheduled run or a trigger is about to start its conversation (also while it waits for the volumes). */
  readonly startingRun: () => boolean
}

interface Busy {
  readonly busy: boolean
}
interface StartingRun {
  readonly startingRun: boolean
}

/**
 * The parts of the app the guard looks at, each read when asked (most are created during the launch; null = not there yet, or not in this form).
 * `index.ts` only names them; what is looked at in each is decided in `idleRestartSources`, which the tests call too.
 */
export interface IdleRestartParts {
  readonly sessions: () => RestartBlockerSource | null
  readonly dataTransfer: () => Busy | null
  readonly backups: () => Busy | null
  readonly conversationExporter: () => Busy | null
  /** The AI's `htmlToPdf` (TODO 1523). */
  readonly htmlToPdf: () => Busy | null
  readonly agentUpdates: () => { isUpdating(): boolean } | null
  readonly pluginReleases: () => { readonly updating: boolean } | null
  readonly cliPlugins: () => { readonly running: boolean } | null
  readonly jobScheduler: () => StartingRun | null
  readonly triggerService: () => StartingRun | null
  readonly mediaActivity: Pick<MediaActivity, 'counts'>
  readonly webViews: () => { windowShowing(contentsId: number): FrontWindow | null; mediaGranted(contentsId: number): boolean } | null
  readonly windows: () => readonly FrontWindow[]
  readonly viewerShown: (viewId: number) => boolean
}

export function idleRestartSources(parts: IdleRestartParts): IdleRestartSources {
  return {
    sessions: parts.sessions,
    media: () => {
      const web = parts.webViews()
      if (web === null) return NO_MEDIA
      return parts.mediaActivity.counts({
        inFront: (id) =>
          isPageInFront(id, {
            windows: parts.windows,
            webPageWindow: (contentsId) => web.windowShowing(contentsId),
            viewerShown: parts.viewerShown
          }),
        capturing: (id) => web.mediaGranted(id)
      })
    },
    exporting: () => [parts.dataTransfer(), parts.backups(), parts.conversationExporter(), parts.htmlToPdf()].some((part) => part?.busy === true),
    installing: () =>
      parts.agentUpdates()?.isUpdating() === true || parts.pluginReleases()?.updating === true || parts.cliPlugins()?.running === true,
    startingRun: () => [parts.jobScheduler(), parts.triggerService()].some((part) => part?.startingRun === true)
  }
}

export class IdleRestartGuard {
  constructor(
    private readonly sources: IdleRestartSources,
    private readonly now: () => number = Date.now
  ) {}

  /** What holds the idle restart (a word for the log and `UpdateService.waitCodeOf`), or null. */
  blocker(options: RestartBlockerOptions): string | null {
    const sessions = this.sources.sessions()
    if (sessions === null) return 'session'
    const held = sessions.restartBlocker(this.now(), options)
    if (held !== null) return held
    if (this.sources.startingRun()) return 'starting-run'
    if (this.sources.exporting()) return 'export'
    if (this.sources.installing()) return 'install'
    return mediaBlocker(this.sources.media())
  }

  /** The counts behind it for the `update.restart.held` line (numbers and state names only). */
  detail(options: RestartBlockerOptions): Readonly<Record<string, string | number>> | null {
    const sessions = this.sources.sessions()
    if (sessions === null) return null
    return {
      ...(sessions.restartBlockerDetail(this.now(), options) as Record<string, string | number>),
      startingRun: Number(this.sources.startingRun()),
      exporting: Number(this.sources.exporting()),
      installing: Number(this.sources.installing()),
      ...this.sources.media()
    }
  }
}
