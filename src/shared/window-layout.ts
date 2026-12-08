/**
 * Which panes a window hides (TODO 1327, ARCHITECTURE 5.5.1 "window layout"). The same two toggles as VS Code's
 * "Toggle Primary Side Bar" (Cmd+B) and "Toggle Secondary Side Bar" (Alt+Cmd+B); in aios the secondary one is ViewerPane.
 *
 * **Per window, not per conversation** (owner decision 2026-11-27): main keeps one value per window (`webContents.id`), so a
 * reload keeps it, the quit record brings it back with the window (item 36), and a new window (Cmd+N) starts from the default.
 * The renderer owns the state and reports every change; main only remembers it (and checks the View menu items).
 */
export interface WindowLayout {
  /** The sidebar (icon bar mode panel) is collapsed. The icon bar stays (5.5.1, T27). */
  readonly sidebarHidden: boolean
  /** ViewerPane is hidden. What it shows (and any draft) is kept; opening something shows it again (5.5). */
  readonly viewerHidden: boolean
  /**
   * TODO 1344 (4): the split of ThreadPane / ViewerPane as a ratio in (0, 1) (`paneRatio.ts`). Absent = this window has no value yet
   * (the renderer then falls back to the old shared `localStorage` value, then to the default).
   */
  readonly paneRatio?: number
  /** TODO 1344 (4): the sidebar's width in px, within `SIDEBAR_WIDTH_MIN..MAX` (`sidebarWidth.ts`). Absent = no value yet, as above. */
  readonly sidebarWidth?: number
  /**
   * TODO 1350 (6): the ids of the role ("Teammates") headings this window has folded in the thread list, sorted and without
   * duplicates. Absent = no value yet (the renderer then reads the old shared `localStorage` list); an empty list is a real value
   * ("nothing folded") and is kept, so a window that unfolded everything does not take another window's folds back after a relaunch.
   */
  readonly rolesCollapsed?: readonly string[]
}

/** The sidebar width limits, shared by the renderer (`sidebarWidth.ts`) and the validation of a value from outside. */
export const SIDEBAR_WIDTH_MIN = 180
export const SIDEBAR_WIDTH_MAX = 640

/**
 * A pane ratio from outside (IPC, the stored record): a finite number strictly inside (0, 1), rounded to 4 places as it is saved
 * in `localStorage`. Anything else is undefined (the field is dropped; the other fields of the layout are kept).
 */
export function parsePaneRatio(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value * 10000) / 10000
  return rounded > 0 && rounded < 1 ? rounded : undefined
}

/** A sidebar width from outside: a finite number within the limits, rounded to whole px. Anything else is undefined. */
export function parseSidebarWidth(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < SIDEBAR_WIDTH_MIN || value > SIDEBAR_WIDTH_MAX) return undefined
  return Math.round(value)
}

/** Limits of the folded-roles list from outside (role ids are short); a list over them is dropped whole, not cut. */
export const ROLES_COLLAPSED_MAX = 200
const ROLE_ID_MAX_LENGTH = 100

/**
 * A folded-roles list from outside (IPC, the stored record): an array of non-empty strings within the limits. It is returned
 * sorted and without duplicates (the canonical form `sameWindowLayout` compares). Anything else is undefined (the field is dropped).
 */
export function parseRolesCollapsed(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > ROLES_COLLAPSED_MAX) return undefined
  for (const item of value) if (typeof item !== 'string' || item.length === 0 || item.length > ROLE_ID_MAX_LENGTH) return undefined
  return [...new Set(value as string[])].sort()
}

/** Both shown, no sizes: a new window with nothing to inherit, a window with no record, and anything unreadable. */
export const DEFAULT_WINDOW_LAYOUT: WindowLayout = { sidebarHidden: false, viewerHidden: false }

/**
 * Reads a layout sent over IPC or stored. The two booleans are required (anything else is null); each size is checked on its own,
 * so a broken size is dropped without losing the booleans (or the other size). Unknown fields are ignored.
 */
export function parseWindowLayout(value: unknown): WindowLayout | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const sidebarHidden = record['sidebarHidden']
  const viewerHidden = record['viewerHidden']
  if (typeof sidebarHidden !== 'boolean' || typeof viewerHidden !== 'boolean') return null
  return withSizes(
    { sidebarHidden, viewerHidden },
    parsePaneRatio(record['paneRatio']),
    parseSidebarWidth(record['sidebarWidth']),
    parseRolesCollapsed(record['rolesCollapsed'])
  )
}

/** A layout with the sizes that exist (absent ones are not written as undefined keys). */
export function withSizes(
  layout: WindowLayout,
  paneRatio: number | undefined,
  sidebarWidth: number | undefined,
  rolesCollapsed?: readonly string[]
): WindowLayout {
  const base: WindowLayout = { sidebarHidden: layout.sidebarHidden, viewerHidden: layout.viewerHidden }
  const withRatio = paneRatio === undefined ? base : { ...base, paneRatio }
  const withWidth = sidebarWidth === undefined ? withRatio : { ...withRatio, sidebarWidth }
  return rolesCollapsed === undefined ? withWidth : { ...withWidth, rolesCollapsed: [...rolesCollapsed] }
}

function sameIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.length === b.length && a.every((id, index) => id === b[index])
}

export function sameWindowLayout(a: WindowLayout, b: WindowLayout): boolean {
  return (
    a.sidebarHidden === b.sidebarHidden &&
    a.viewerHidden === b.viewerHidden &&
    a.paneRatio === b.paneRatio &&
    a.sidebarWidth === b.sidebarWidth &&
    sameIds(a.rolesCollapsed, b.rolesCollapsed)
  )
}

/**
 * What the window shows **now** (TODO 1327 review): the checks of View > Sidebar / Viewer and, for the viewer, whether its Web pages
 * may play. Not a remembered value: `viewer` is also false while a window too narrow for both panes folds the viewer to its strip,
 * which `WindowLayout.viewerHidden` (what the user chose, restored after a relaunch) does not say. Null when no window takes the command.
 */
export interface LayoutChecks {
  readonly sidebar: boolean
  readonly viewer: boolean
  /**
   * TODO 1359: the viewer fills the window (View > Maximize Viewer). A temporary state over the layout, never remembered; while it is
   * on, `sidebar` is false (the sidebar is off the screen whatever the layout says) and `viewer` is true.
   */
  readonly viewerMaximized: boolean
}
