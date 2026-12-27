/**
 * The marks a restart for an update puts on the next launch's command line (ARCHITECTURE 8.5). Independent of electron.
 */

/**
 * A marker added to the next launch started by a restart for an update. If there were 0 windows at the previous exit (the app was left in the Dock),
 * the next launch does not open a window either (no windows appear on their own).
 */
export const UPDATE_RELAUNCH_ARG = '--aios-update-relaunch'

/**
 * TODO 1416: added next to it when nobody asked for the restart (idle). The windows come back without taking the focus: the person may be watching something in
 * another app, or have just come back and be typing there.
 */
export const IDLE_RELAUNCH_ARG = '--aios-idle-relaunch'

export type RestartTrigger = 'idle' | 'manual' | 'relaunch'

export function updateRelaunchArgs(trigger: RestartTrigger): readonly string[] {
  return trigger === 'idle' ? [UPDATE_RELAUNCH_ARG, IDLE_RELAUNCH_ARG] : [UPDATE_RELAUNCH_ARG]
}

export function isIdleRelaunch(argv: readonly string[]): boolean {
  return argv.includes(IDLE_RELAUNCH_ARG)
}

/** The marks that are about one launch only: they reach the next process solely through a restart that asks for them (`updateRelaunchArgs`). */
const ONE_TIME_ARGS: readonly string[] = [UPDATE_RELAUNCH_ARG, IDLE_RELAUNCH_ARG]

/**
 * The arguments for `app.relaunch`. Without its own (`requested` undefined) electron repeats this process's command line, so a restart made later in a process
 * that an update restart started (the screen recording permission, a backup restore) would pass for one too: no window after an exit with none, or windows behind
 * the other apps. Those marks are taken out and every other argument stays. undefined = electron's default is fine.
 */
export function relaunchArgs(requested: readonly string[] | undefined, argv: readonly string[]): string[] | undefined {
  if (requested !== undefined) return [...requested]
  if (!argv.some((arg) => ONE_TIME_ARGS.includes(arg))) return undefined
  return argv.slice(1).filter((arg) => !ONE_TIME_ARGS.includes(arg))
}
