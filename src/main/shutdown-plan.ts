/**
 * The order of the app's shutdown (TODO 1382 stage 1, ARCHITECTURE 12.9). **This table is the only place the order is decided**; each step is
 * registered by name where its service is created (`shutdownSteps.add(...)` in `src/main/index.ts`). The step names are the ones the log keeps
 * (`app.quit.step-failed`), unchanged from the hand-written list this replaced.
 *
 * Adding a service: put its step name in the phase where it belongs (before `db.close` if what it stops can touch the DB), then register it right
 * after the service is created, saying `'db'` or `'no-db'`. `test/shutdown-registry.test.ts` fails if a step of this table is not registered
 * exactly once in `index.ts`, and a `'db'` registration of a step after `db.close` does not compile.
 *
 * Every step is awaited before the next one starts (a step "does not wait" only by returning nothing), one that throws or rejects is logged and
 * the next one goes on, and the whole has the 30 s limit (`shutdown.ts`). The two flags inside the services ("stop this round" and "the app is
 * ending") are theirs; the table only decides when each `stop()` is called.
 */
import type { ShutdownPlan } from './shutdown-registry.js'

export const SHUTDOWN_PLAN = [
  {
    // Write the positions of the open windows and the displayed threads (item 36) **before the DB is closed**. If not written here, it is
    // missed: the `close` of the windows that app.quit() closes comes after the shutdown processing. After `closingDown` is set, the `close`
    // handler does not write (12.9).
    phase: 'windows',
    db: 'open',
    steps: ['persistSession']
  },
  {
    // Finish writing the web tab memory (TODO 522); after that nothing is written (including for the windows `app.quit()` closes).
    phase: 'surfaces',
    db: 'open',
    steps: ['pluginSurfaces.dispose', 'webViews.shutdown', 'webExtras.shutdown']
  },
  {
    // `closingDown`: from here no window is added and nothing more is written to `app_settings`; the Dock / URL inboxes, the hotkeys, the menu
    // bar icon (TODO 1269) and the sleep blocker (TODO 1270) go. Then the timers (the loop watch of TODO 1384, the power values, the index start).
    phase: 'closing',
    db: 'open',
    steps: ['closingDown', 'timers']
  },
  {
    // After this `git` is not called (12.9) and running child processes are stopped: the git summary, the git of "recent files" (TODO 999), the
    // voice transcription child and its temporary WAVs (TODO 934), the hidden window drawing a PDF for the AI (TODO 1523; its half-written file too).
    phase: 'children',
    db: 'open',
    steps: ['gitStatus.dispose', 'recentFiles.dispose', 'voice.dispose', 'htmlPdf.stop']
  },
  {
    // What starts conversations or writes on its own is stopped before SessionManager, while the DB is open.
    // - `sessions.beginStop` first (TODO 1116): only the "about to stop" flag. A scheduled run that fired during a CLI update waits for the
    //   update in `waitBackendUpdate`; without the flag `jobScheduler.stop` would not return and the 30 s limit would end in `app.exit(1)`.
    //   With it the run leaves the wait, throws, and writes `failed` while the DB is still open.
    // - `backups.stop` (TODO 1306) before `dataTransfer.stop` (TODO 1117): the backup waits for its running export / the import of a restore,
    //   which leave at a boundary. Export / import stop before `sessions.stop` so the notification of the threads that were added arrives.
    // - `credentials.stop` (TODO 1344): the plugin credentials write nothing more (returns at once; never waits for a keychain dialog).
    // - `jobScheduler.stop` (TODO 323) and `triggers.stop` (TODO 1216): not accepted from then on, and the one about to start is waited for.
    // - `agentUpdates.stop` (TODO 774): nothing runs afterwards, and settings are not written.
    phase: 'writers',
    db: 'open',
    steps: [
      'sessions.beginStop',
      'backups.stop',
      'credentials.stop',
      'dataTransfer.stop',
      'jobScheduler.stop',
      'triggers.stop',
      'proposals.stop',
      'agentUpdates.stop'
    ]
  },
  {
    // The sessions, then the plugins (each `exit` is waited for, 2 s), then the index process: it stops scanning / building, drains its queue
    // and **closes its own DB** before it answers (3.6 / 12.9). Then the gateway socket.
    phase: 'processes',
    db: 'open',
    steps: ['sessions.stop', 'plugins.stop', 'indexClient.stop', 'gateway.stop']
  },
  {
    // Finish writing the accumulated audit log and stop its batching (chapter 8): with `flush()` alone the next entry would re-arm the 16 ms
    // timer after the close. The carried drafts / viewer drafts / reservations (TODO 1333 / 1337) write nothing more (a copy written for a
    // restart stays in the DB).
    phase: 'flush',
    db: 'open',
    steps: ['audit.dispose', 'carriedDrafts.stop', 'carriedViewerDrafts.stop', 'carriedReservations.stop']
  },
  {
    phase: 'db',
    db: 'closes',
    steps: ['db.close']
  },
  {
    // TODO 1337 item 5: the one place a restart is registered with electron (`app.relaunch`), now that the quit can no longer be called off.
    // Before the swap, as before (the relauncher starts from the running bundle). Then, if a version was installed, the symlink is switched
    // (TODO 103), after every child process was stopped. Neither touches the DB.
    phase: 'after-db',
    db: 'closed',
    steps: ['relaunch.commit', 'update.applyAtQuit']
  },
  {
    // The last line, then finish writing the log file (TODO 376; later lines are written synchronously).
    phase: 'log',
    db: 'closed',
    steps: ['log', 'closeLogFile']
  }
] as const satisfies ShutdownPlan

export type AppShutdownPlan = typeof SHUTDOWN_PLAN
