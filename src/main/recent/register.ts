/**
 * The IPC for "recent files" (TODO 999). Kept apart instead of being mixed into `handlers.ts` (so a parallel bundle does not touch the same place -
 * the same practice as `paste/register.ts`). Every value from the renderer is re-checked here or in `RecentFilesService` / `ThumbnailCache`.
 */
import { ipcMain, nativeImage } from 'electron'
import { IpcChannel } from '@shared/ipc.js'
import { asRecentListOptions, type RecentFile } from '@shared/recent-files.js'
import type { AppSettingsStore } from '../../common/settings.js'
import type { FsAccess } from '../fs/access.js'
import type { IndexClient } from '../index/client.js'
import { GitChangeIndex } from './git-changes.js'
import { ScreenshotOfferPreference } from './preference.js'
import { RecentFilesService } from './recent-files.js'
import { THUMBNAIL_SIZE, ThumbnailCache } from './thumbnail.js'
import { nativeThumbnailLoader, type NativeImageApi } from './thumbnail-loader.js'

export interface RecentFilesRegistration {
  readonly service: RecentFilesService
  readonly preference: ScreenshotOfferPreference
  dispose(): void
}

export function registerRecentFilesHandlers(deps: {
  readonly settings: AppSettingsStore
  readonly fs: FsAccess
  readonly index: IndexClient
  /** `SessionManager.recentAiWrittenPaths`. Empty in a launch without the conversation machinery (a verification fake). */
  readonly aiWrittenPaths: (sinceMs: number) => readonly string[]
  /** Called after "Suggest new screenshots" changed (TODO 1060 stage 3: the open settings screen follows). */
  readonly onScreenshotOfferChanged?: () => void
}): RecentFilesRegistration {
  const preference = new ScreenshotOfferPreference(deps.settings)
  const git = new GitChangeIndex()
  const service = new RecentFilesService({
    candidates: (params) => deps.index.recentFiles(params),
    aiWrittenPaths: deps.aiWrittenPaths,
    gitState: (path) => git.stateOf(path),
    screenshotOfferEnabled: () => preference.get()
  })
  const thumbnails = new ThumbnailCache(deps.fs, nativeThumbnailLoader(nativeImage as unknown as NativeImageApi, THUMBNAIL_SIZE), undefined, undefined, undefined, (path) => deps.fs.forbiddenPlace(path))

  ipcMain.handle(IpcChannel.recentList, (_event, options: unknown): Promise<readonly RecentFile[]> => {
    const { kinds, limit } = asRecentListOptions(options)
    return service.list(kinds, limit)
  })
  ipcMain.handle(IpcChannel.recentThumbnail, (_event, uri: unknown) => thumbnails.thumbnailFor(uri))
  ipcMain.handle(IpcChannel.recentOffers, () => service.offers())
  ipcMain.handle(IpcChannel.recentScreenshotOfferEnabledGet, () => preference.get())
  ipcMain.handle(IpcChannel.recentScreenshotOfferEnabledSet, (_event, enabled: unknown) => {
    const saved = preference.set(enabled === true)
    deps.onScreenshotOfferChanged?.()
    return saved
  })
  return {
    service,
    preference,
    dispose: () => git.dispose()
  }
}
