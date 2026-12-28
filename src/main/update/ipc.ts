/**
 * Wire auto-update (TODO 103 stage 1, ARCHITECTURE.md 8.5) to electron. The core is `service.ts` (independent of electron).
 *
 * - The inputs for deciding the install location (`detectInstall`) are taken from `app`. In forms where updating cannot run (a development shell, `npm run dev`, a duplicate)
 *   the IPC is still registered and returns `supported: false` with a reason (the settings screen shows it).
 * - New versions are fetched from the public Release over unauthenticated HTTPS first, then with the user's `gh` (`public-release-source.ts`, `release-source.ts`; TODO 1275). This is the only place in main that reaches the network (plugins do not go through it).
 * - Restart is a restart intent (`RelaunchIntent`, TODO 1337 item 5: `app.relaunch({ execPath: <executable of ~/Applications/Temoto.app> })` is registered
 *   only once the quit can no longer be called off) + `app.quit()`. The swap (rename,
 *   TODO 1050) happens inside the shutdown (`applyAtQuit` on `before-quit`) — the .app is never moved while running. Shutdown runs as usual,
 *   and the windows and threads come back through the next launch's restore (item 36).
 */
import { app, ipcMain, type WebContents } from 'electron'
import { join } from 'node:path'
import { IpcChannel, IpcEvent } from '@shared/ipc.js'
import type { AppSettingsStore } from '../../common/settings.js'
import { guarded } from '../ipc/handlers.js'
import {
  bundleOfExecutable,
  bundleVersion,
  describeInstallForLog,
  executableOf,
  heldVersion,
  linkIsBundle,
  linkedVersion,
  nextBundleOf,
  type InstallDetection
} from './layout.js'
import { detectInstallWithRegistration } from './register.js'
import { ghReleaseSource, runCommand } from './release-source.js'
import { fallbackReleaseSource, publicReleaseSource } from './public-release-source.js'
import { KEEP_VERSIONS, pruneVersions, stageRelease, swapApp, swapPreflight } from './stage.js'
import { detectKeychainPrompt, readRunningSigner, rememberRunningSigner, withRunningSignerPolicy } from './signer-change.js'
import { fetchPluginVersionTable, type PluginReleaseCatalog } from './plugin-versions.js'
import { PLUGIN_SIGNING_PUBLIC_KEYS } from './sums-signature.js'
import { installPluginRelease, type PluginReloader } from './plugin-install.js'
import type { UpdatedPluginStore } from '../plugin/updated-store.js'
import type { PluginSummary } from '@shared/plugin.js'
import { reasonError } from '@shared/reason.js'
import type { NetworkHold } from '@shared/network-hold.js'
import { UpdateService } from './service.js'
import { judgeInstallLocation, readInstallLocationFacts, type InstallLocationProbe } from './location.js'
import { currentUid, fsEntryFacts } from '../../common/os/fs-entry.js'
import type { CarriedDraftsService } from './carried-drafts.js'
import type { CarriedReservationsService } from './carried-reservations.js'
import type { CarriedViewerDraftsStore } from './carried-viewer-drafts.js'
import { hostPlatform } from '../../common/os/platform.js'
import type { RelaunchHooks, RelaunchSpec } from '../relaunch-intent.js'
import { updateRelaunchArgs } from './relaunch-args.js'
import { RESTART_TIMEOUT_FILE, takeRestartTimeout, updateRelaunchHooks } from './restart-timeout.js'

export interface UpdateWiring {
  readonly settings: AppSettingsStore
  readonly defaultUserData: boolean
  readonly getTargets: () => readonly WebContents[]
  /**
   * TODO 1337 item 5: leave "the next quit is a restart" (`RelaunchIntent.request`). `hooks.onCancel` runs if that quit is called off (TODO 1374: with
   * the reason the quit gate gave, for the log), `hooks.onNotRegistered` if the app ends without coming back (TODO 1416). Never `app.relaunch` here.
   */
  readonly requestRelaunch: (spec: RelaunchSpec, hooks: RelaunchHooks) => void
  readonly restartBlocker: (options: { readonly ignoreBackgroundShells: boolean }) => string | null
  /** TODO 1416: the counts behind a held idle restart, for the log (see `UpdateDeps.restartBlockerDetail`). */
  readonly restartBlockerDetail?: (options: { readonly ignoreBackgroundShells: boolean }) => Readonly<Record<string, string | number>> | null
  /** TODO 1333: carrying unsaved drafts over an idle restart (its own handlers are registered here). */
  readonly carriedDrafts: CarriedDraftsService
  /** TODO 1337 item 3: the viewer's carried drafts, handed back to the first window of the next launch and removed once it acknowledges them. */
  readonly carriedViewerDrafts?: Pick<CarriedViewerDraftsStore, 'take' | 'ack'>
  /**
   * TODO 1337: carrying stopped send reservations over an idle restart (main only, no handlers). Required (wave 106 review Z2): `restartBlocker` does not
   * hold the restart for carriable stopped reservations, so they would be lost without it.
   */
  readonly carriedReservations: Pick<CarriedReservationsService, 'carry' | 'discard'>
  /** Wave 105 review: the idle restart marks its quit as decided (no 1004 confirmation) / takes the mark back. */
  readonly armIdleRestart?: () => void
  readonly disarmIdleRestart?: () => void
  /** TODO 1333: whether any window still holds a draft. */
  readonly hasDrafts: () => boolean
  /** TODO 1361: the files with unsaved viewer drafts over all windows (named on the settings screen). */
  readonly viewerDrafts?: () => readonly string[]
  /** TODO 1535: whether automatic downloads must wait for another connection (null = no). */
  readonly networkHold: () => Promise<NetworkHold | null>
  readonly systemIdleSeconds: () => number
  readonly closing: () => boolean
  /** Confirmation before "restart and update" (TODO 606). */
  readonly confirmRestart?: () => Promise<boolean>
  readonly restartAborted?: () => void
  /** TODO 1277: the swap into the install location succeeded (real-copy form only); re-register the login item. */
  readonly afterSwap?: () => void
  /** TODO 1144 stage 1: the extension version table. Rides on the main app's check and fetches `plugins.json` of the latest Release (8.5.1). */
  readonly pluginRelease?: PluginReleaseCatalog
  /**
   * TODO 1144 stage 2: per-extension "update" (8.5.1). The install location (`UpdatedPluginStore`), the list (the renderer's id is re-validated against it), and
   * the reload entry point (`PluginHost`).
   */
  readonly pluginInstall?: {
    readonly store: UpdatedPluginStore
    readonly host: PluginReloader & { summaries(): readonly PluginSummary[] }
  }
}

export function detectCurrentInstall(defaultUserData: boolean): InstallDetection {
  return detectInstallWithRegistration({
    platform: hostPlatform(),
    arch: process.arch,
    isPackaged: app.isPackaged,
    devServer: process.env['ELECTRON_RENDERER_URL'] !== undefined,
    defaultUserData,
    execPath: process.execPath,
    appPath: app.getAppPath()
  })
}

/** TODO 1397: the facts of the install location, read with stat and access only (no test file, no rename). */
export const nodeInstallLocationProbe: InstallLocationProbe = { entry: fsEntryFacts, uid: currentUid }

/** The running .app (an empty path when it cannot be derived, which `readBundleSigner` reads as unreadable). */
const runningBundle = (): string => bundleOfExecutable(process.execPath) ?? ''

export function registerUpdateHandlers(wiring: UpdateWiring): UpdateService {
  const detection = detectCurrentInstall(wiring.defaultUserData)
  const layout = detection.kind === 'versioned' ? detection.layout : null
  const source = layout === null ? null : fallbackReleaseSource(publicReleaseSource(layout.repo), ghReleaseSource(layout.repo))
  const runningSigner = rememberRunningSigner(() => readRunningSigner(runningBundle(), app.getVersion(), bundleVersion, runCommand))
  // TODO 1416: read at launch, while the running .app is still at its path (a reinstall by hand replaces it).
  if (layout !== null) void runningSigner()
  const notSupported = (): never => {
    throw new Error('update unsupported')
  }
  // The install form is read once at launch: a legacy symlink-form swap replaces the symlink with a real copy, so asking again after the swap always says "bundle".
  const launchedAsBundle = layout !== null && linkIsBundle(layout)
  const pluginRelease = wiring.pluginRelease
  if (pluginRelease !== undefined && detection.kind === 'unsupported') pluginRelease.setUnsupported(detection.reason)
  // TODO 1379: a distributed build refuses extension updates while no extension signing key is embedded (the gate lives in the catalog, which every update entry goes through).
  else if (pluginRelease !== undefined) pluginRelease.requireSigningKeys(PLUGIN_SIGNING_PUBLIC_KEYS)
  const timeoutFile = join(app.getPath('userData'), RESTART_TIMEOUT_FILE)
  const service = new UpdateService({
    settings: wiring.settings,
    currentVersion: app.getVersion(),
    detection,
    latestTag: () => (source === null ? notSupported() : source.latestTag()),
    stage: (tag, version) =>
      layout === null || source === null
        ? notSupported()
        : // TODO 1383: the policy follows the signer of the running build. If it cannot be read, skip this round (nothing fetched or removed) instead of judging the update untrusted.
          withRunningSignerPolicy(runningSigner, (policy) => stageRelease(layout, tag, version, source, runCommand, policy)),
    linkedVersion: () => (layout === null ? null : linkedVersion(layout)),
    heldVersion: () => (layout === null ? null : heldVersion(layout)),
    swapLink: (version) => (layout === null ? notSupported() : swapApp(layout, version)),
    // The installed version's real copy lives outside versions, so leave one fewer in versions (same total as install-aios.sh).
    prune: (keep) =>
      layout === null ? [] : pruneVersions(layout.versionsDir, keep, linkIsBundle(layout) ? KEEP_VERSIONS - 1 : KEEP_VERSIONS),
    keychainPromptExpected: (version) =>
      layout === null ? Promise.resolve(false) : detectKeychainPrompt(runningSigner, nextBundleOf(layout, version), runCommand),
    deferSwap: () => layout !== null && linkIsBundle(layout),
    // TODO 1374: the swap left to the shutdown is checked before quitting (a failure there would only log and bring the old version back).
    swapPreflight: (version) => (layout === null ? 'update-unsupported' : (swapPreflight(layout, version)?.code ?? null)),
    takeRestartTimeout: () => takeRestartTimeout(timeoutFile),
    describeInstall: () => describeInstallForLog(layout, process.execPath),
    // TODO 1397: before downloading, whether this user can swap the install location at all (another user's /Applications/Temoto.app cannot be).
    checkLocation: () =>
      layout === null
        ? { kind: 'unknown', step: 'unsupported', errno: null }
        : judgeInstallLocation(readInstallLocationFacts(layout.link, layout.versionsDir, nodeInstallLocationProbe)),
    networkHold: wiring.networkHold,
    // Only in the real-copy form: the running bundle's path is then the install location, which now holds the new version. In the legacy symlink form the
    // running process is the old version's directory, so registering from here would pin the old one; the next launch does it (index.ts).
    ...(wiring.afterSwap === undefined ? {} : { afterSwap: () => (launchedAsBundle ? wiring.afterSwap?.() : undefined) }),
    restartBlocker: wiring.restartBlocker,
    ...(wiring.restartBlockerDetail === undefined ? {} : { restartBlockerDetail: wiring.restartBlockerDetail }),
    carryDrafts: () => wiring.carriedDrafts.carryBeforeRestart(),
    hasDrafts: wiring.hasDrafts,
    ...(wiring.viewerDrafts === undefined ? {} : { viewerDrafts: wiring.viewerDrafts }),
    carryReservations: () => wiring.carriedReservations.carry(),
    ...(wiring.armIdleRestart === undefined ? {} : { armIdleRestart: wiring.armIdleRestart }),
    ...(wiring.disarmIdleRestart === undefined ? {} : { disarmIdleRestart: wiring.disarmIdleRestart }),
    // TODO 1337: drafts and reservations are written for the same restart and removed together (never one without the other).
    discardCarried: () => {
      wiring.carriedDrafts.discard()
      wiring.carriedReservations.discard()
    },
    systemIdleSeconds: wiring.systemIdleSeconds,
    closing: wiring.closing,
    ...(wiring.confirmRestart === undefined ? {} : { confirmRestart: wiring.confirmRestart }),
    ...(wiring.restartAborted === undefined ? {} : { restartAborted: wiring.restartAborted }),
    ...(pluginRelease === undefined || source === null
      ? {}
      : {
          onReleaseChecked: (result: Parameters<PluginReleaseCatalog['releaseChecked']>[0]) => {
            void pluginRelease.releaseChecked(result, (tag) => fetchPluginVersionTable(source, tag))
          }
        }),
    relaunch: (version, trigger) => {
      if (layout === null) return
      // TODO 1337 item 5: an intent only. If this quit is called off, the service goes back to normal and nothing is left registered.
      wiring.requestRelaunch(
        { execPath: executableOf(layout), args: updateRelaunchArgs(trigger) },
        updateRelaunchHooks(timeoutFile, version, (reason) => service.cancelRestart(reason))
      )
      app.quit()
    },
    onChanged: (status) => {
      for (const contents of wiring.getTargets()) {
        if (!contents.isDestroyed()) contents.send(IpcEvent.updateChanged, status)
      }
    }
  })

  ipcMain.handle(IpcChannel.updateStatus, guarded(IpcChannel.updateStatus, () => service.status()))
  ipcMain.handle(
    IpcChannel.updateCheck,
    guarded(IpcChannel.updateCheck, async () => {
      // A failure is carried in the state (`failure`), so it is not thrown. Only `update-unsupported` (a form that cannot run) is thrown.
      await service.check()
      return service.status()
    })
  )
  ipcMain.handle(
    IpcChannel.updateInstall,
    guarded(IpcChannel.updateInstall, async () => {
      await service.install()
      return service.status()
    })
  )
  ipcMain.handle(IpcChannel.updateRestart, guarded(IpcChannel.updateRestart, () => service.restartNow()))
  ipcMain.handle(
    IpcChannel.updateSetAuto,
    guarded(IpcChannel.updateSetAuto, (_event: unknown, on: unknown) => service.setAuto(on === true))
  )
  ipcMain.handle(IpcChannel.updateDismissNotice, guarded(IpcChannel.updateDismissNotice, () => service.dismissNotice()))
  // TODO 1333: the window's answer to a collect request (untrusted: narrowed in `CarriedDraftsService`) and the hand-back of the stored drafts at launch.
  ipcMain.handle(
    IpcChannel.updateSubmitDrafts,
    guarded(IpcChannel.updateSubmitDrafts, (event: { sender: WebContents }, requestId: unknown, reply: unknown) => {
      wiring.carriedDrafts.submit(event.sender.id, requestId, reply)
    })
  )
  ipcMain.handle(IpcChannel.updateTakeCarriedDrafts, guarded(IpcChannel.updateTakeCarriedDrafts, () => wiring.carriedDrafts.take()))
  // TODO 1337 item 3: the viewer's carried drafts go to the first window that asks; its acknowledgement (the token is untrusted: compared in the store)
  // removes the stored copy.
  ipcMain.handle(
    IpcChannel.updateTakeCarriedViewerDrafts,
    guarded(IpcChannel.updateTakeCarriedViewerDrafts, (event: { sender: WebContents }) => wiring.carriedViewerDrafts?.take(event.sender.id) ?? null)
  )
  ipcMain.handle(
    IpcChannel.updateAckCarriedViewerDrafts,
    guarded(IpcChannel.updateAckCarriedViewerDrafts, (event: { sender: WebContents }, token: unknown) => {
      wiring.carriedViewerDrafts?.ack(event.sender.id, token)
    })
  )
  // TODO 1144 stage 2: update one extension. The renderer's id is accepted only if it is a bundled one in main's list (the loaded manifests).
  const pluginInstall = wiring.pluginInstall
  ipcMain.handle(
    IpcChannel.pluginUpdate,
    guarded(IpcChannel.pluginUpdate, async (_event: unknown, pluginId: unknown) => {
      if (typeof pluginId !== 'string' || pluginId.length > 128) throw new Error('invalid pluginId')
      if (pluginRelease === undefined || pluginInstall === undefined || source === null) throw reasonError('update-unsupported')
      if (wiring.closing()) throw new Error('closing')
      const plugin = pluginInstall.host.summaries().find((entry) => entry.id === pluginId)
      if (plugin === undefined) throw new Error('unknown plugin')
      if (!plugin.bundled) throw reasonError('plugin-update-unavailable')
      await pluginRelease.update({ id: plugin.id, version: plugin.version, bundled: plugin.bundled }, (tag, id, entry) =>
        installPluginRelease({ source, store: pluginInstall.store, host: pluginInstall.host, closing: wiring.closing }, tag, id, entry)
      )
    })
  )
  // TODO 1144 stage 3: bulk "update all". The targets are chosen from main's list (nothing is accepted from the renderer). One at a time, through the same path as above.
  ipcMain.handle(
    IpcChannel.pluginUpdateAll,
    guarded(IpcChannel.pluginUpdateAll, async () => {
      if (pluginRelease === undefined || pluginInstall === undefined || source === null) throw reasonError('update-unsupported')
      if (wiring.closing()) throw new Error('closing')
      return pluginRelease.updateAll(
        () => pluginInstall.host.summaries().map((entry) => ({ id: entry.id, version: entry.version, bundled: entry.bundled })),
        (tag, id, entry) =>
          installPluginRelease({ source, store: pluginInstall.store, host: pluginInstall.host, closing: wiring.closing }, tag, id, entry),
        wiring.closing
      )
    })
  )
  return service
}
